import { s } from "./style.js";
import { CancelledError, readKeys, stopReadingKeys } from "./interrupt.js";
import { displayWidth, padEnd, prevGraphemeBoundary } from "./text-layout.js";
import { PasteDecoder } from "./paste-decoder.js";
import type { LiveRegion, Frame, FrameLine } from "./live-region.js";

// ── Errors ────────────────────────────────────────────────────────────────────

/** Thrown when the user cancels a picker with Ctrl+C. */
export class PickerCancelledError extends Error {
  constructor() {
    super("Picker cancelled by user");
    this.name = "PickerCancelledError";
  }
}

/**
 * Thrown when a picker's abort signal fires before the user answers — e.g. the
 * SDK gave up waiting on the PreToolUse hook that opened it. The picker has
 * already removed its stdin listener and taken its menu off the screen.
 */
export class PickerAbortedError extends Error {
  constructor() {
    super("Picker aborted");
    this.name = "PickerAbortedError";
  }
}

/**
 * Subscribes to `signal` for the lifetime of one picker. Returns an unsubscribe
 * function that every completion path must call so a later abort is a no-op.
 */
function onAbort(signal: AbortSignal | undefined, handler: () => void): () => void {
  if (!signal) return () => {};
  signal.addEventListener("abort", handler, { once: true });
  return () => signal.removeEventListener("abort", handler);
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type PickConfig = {
  /** Index of the "current" item — shows ✓ marker when not focused. */
  currentIdx?: number;
  /** Allow Escape to cancel (erases menu, returns { type: "cancelled" }). */
  escapable?: boolean;
  /** Treat the last option as an inline text-entry row ("Other:"). */
  lastIsTextEntry?: boolean;
  /** Treat the option at this index as an inline text-entry row. Takes precedence over lastIsTextEntry. */
  textEntryIndex?: number;
  /** Prefix shown in the text-entry row while typing. Defaults to "Other: ". */
  textEntryPrefix?: string;
};

export type PickResult =
  | { type: "selected"; index: number }
  | { type: "other"; text: string }
  | { type: "cancelled" };

export type SettingsMenuEntry = {
  label: string;
  display: string;
  cycleValues?: string[];
};

export type SettingsMenuResult = { type: "cancelled" };

export type PickQuestionResult =
  | { type: "answer"; value: string }
  | { type: "other"; text: string }
  | { type: "discuss" };

// ── MenuFrame ─────────────────────────────────────────────────────────────────

/**
 * One picker's menu as the "picker" layer of the live region. The region
 * draws it (hard-wrapping long option lines so they stay fully readable,
 * issue #1331), redraws it on resize, and keeps the status bars below it.
 */
class MenuFrame {
  constructor(private readonly region: LiveRegion, private readonly render: () => Frame) {
    region.setLayer("picker", render);
    region.redraw();
  }

  redraw(): void {
    this.region.redraw();
  }

  /** Takes the menu off the screen. */
  erase(): void {
    this.region.removeLayer("picker");
    this.region.redraw();
  }

  /** Leaves the menu as it is now on screen, above the region. */
  keep(): void {
    const { lines } = this.render();
    this.region.removeLayer("picker");
    this.region.printLinesAbove(lines);
  }
}

/** A menu line: hard-wrapped by the region rather than truncated. */
function menuLine(text: string): FrameLine {
  return { text, wrap: "hard" };
}

/** A frame of menu lines, with the cursor at the end of line `cursorAt` (inline text entry), if given. */
function menuFrame(lines: string[], cursorAt: number | null = null): Frame {
  return {
    lines: lines.map(menuLine),
    ...(cursorAt !== null ? { cursor: { line: cursorAt, offset: lines[cursorAt].length } } : {}),
  };
}

// ── Keys ──────────────────────────────────────────────────────────────────────

/** One keystroke, or one whole paste, decoded from raw-mode stdin. */
type Key =
  | { type: "up" | "down" | "left" | "right" | "tab" | "shift-tab" | "enter" | "escape" | "ctrl-c" | "backspace" }
  | { type: "char"; char: string }
  | { type: "paste"; text: string };

/** Arrow keys arrive as CSI sequences, which look like cursor movement written out. */
const CSI = "\x1b[";

const NAMED_KEYS: Record<string, Key> = {
  [`${CSI}A`]: { type: "up" },
  [`${CSI}B`]: { type: "down" },
  [`${CSI}C`]: { type: "right" },
  [`${CSI}D`]: { type: "left" },
  [`${CSI}Z`]: { type: "shift-tab" },
  // ^P and ^Q also move up and down (long-standing aliases that tests rely on).
  "\x10": { type: "up" },
  "\x11": { type: "down" },
  "\t": { type: "tab" },
  "\r": { type: "enter" },
  "\n": { type: "enter" },
  "\x03": { type: "ctrl-c" },
  "\x7f": { type: "backspace" },
  "\x08": { type: "backspace" },
};

/**
 * Splits one chunk of stdin into keys. A paste (see `PasteDecoder`) is one
 * key, so its characters are never taken as keystrokes.
 */
function decodeKeys(decoder: PasteDecoder, raw: string): Key[] {
  return decoder.feed(raw).flatMap((segment): Key[] =>
    segment.type === "paste" ? [{ type: "paste", text: segment.text }] : decodeTyped(segment.text));
}

/**
 * Splits typed input into keys. Typed input that is a lone ESC is the Escape
 * key; other escape sequences and control bytes are dropped.
 */
function decodeTyped(raw: string): Key[] {
  if (raw === "\x1b") return [{ type: "escape" }];
  const keys: Key[] = [];
  for (const [token] of raw.matchAll(/\x1b\[[0-9;]*[A-Za-z]|\x1b[^]?|[^]/gu)) {
    const named = NAMED_KEYS[token];
    if (named) keys.push(named);
    else if (!token.startsWith("\x1b") && token.codePointAt(0)! >= 32) keys.push({ type: "char", char: token });
  }
  return keys;
}

// ── Selection ─────────────────────────────────────────────────────────────────

/**
 * The highlighted row of a menu, moved with up/down (wrapping round), plus an
 * optional inline text-entry row: while that row is highlighted, typing and
 * pasting go into `text`, and leaving the row clears it.
 */
class Selection {
  text = "";

  constructor(
    private readonly count: number,
    public idx = 0,
    private readonly textEntryIdx = -1,
  ) {}

  get inTextEntry(): boolean {
    return this.idx === this.textEntryIdx;
  }

  moveTo(idx: number): void {
    if (this.inTextEntry) this.text = "";
    this.idx = idx;
  }

  /** Handles navigation and text entry. Returns false for a key it leaves to the menu. */
  handleKey(key: Key): boolean {
    switch (key.type) {
      case "up":
        this.moveTo((this.idx - 1 + this.count) % this.count);
        return true;
      case "down":
        this.moveTo((this.idx + 1) % this.count);
        return true;
      case "char":
        if (!this.inTextEntry) return false;
        this.text += key.char;
        return true;
      case "backspace":
        if (!this.inTextEntry) return false;
        this.text = this.text.slice(0, prevGraphemeBoundary(this.text, this.text.length));
        return true;
      case "paste":
        // The text-entry row is one line, so pasted newlines become spaces.
        // Outside text entry a paste is ignored as a whole.
        if (this.inTextEntry) this.text += key.text.replace(/\n/g, " ");
        return true;
      default:
        return false;
    }
  }
}

// ── Session ───────────────────────────────────────────────────────────────────

/** What happens to the menu when a pick ends: left on screen, or taken off it. */
type Ending = "keep" | "erase";

/** How a pick method's key handler ends the pick. */
interface PickEnd<T> {
  finish(result: T, ending: Ending): void;
  fail(error: Error, ending: Ending): void;
}

// ── Picker class ──────────────────────────────────────────────────────────────

/**
 * Arrow-key picker menus. Instantiate once in startup (index.ts) and inject
 * where needed.
 *
 * Every pick method runs on one shared session (`run`): it reads keys, draws
 * the menu as the "picker" layer of the live region (`display.region`, so the
 * status bars stay visible below it), redraws after each chunk of input, and
 * tears down. A pick method supplies only its state (usually a `Selection`), a
 * render function and its key bindings.
 *
 * How a pick ends is the same for every method:
 * - **Enter** answers. The menu is left on screen, above the region.
 * - **^C** (and **Escape**, where a menu allows it) cancels. The menu is taken
 *   off the screen, since it holds no answer. How the cancellation is reported
 *   is part of each method's result type: `pick()` and `pickSettingsMenu()`
 *   resolve with a cancelled result (for `pick()` without config, -1), while
 *   `pickMultiple()` and `pickQuestion()` reject with `PickerCancelledError`,
 *   which unwinds `AgentController`'s loop over the remaining questions.
 * - **Abort** (`signal`, for pickers opened from SDK callbacks): the menu is
 *   taken off the screen and the promise rejects with `PickerAbortedError`. An
 *   already-aborted signal rejects before anything is drawn.
 *
 * The optional onStart callback is called at the very start of each pick
 * method. The composition root wires this to input.cancel() so that any
 * active ask() prompt is taken off the screen while the picker is open
 * (issue #832).
 */
export class Picker {
  constructor(
    private readonly region: LiveRegion,
    private readonly onStart?: () => void,
  ) {}

  /** Formats a single picker row: adds marker and dims non-selected rows. */
  private static pickerLine(text: string, isSelected: boolean, marker?: string): string {
    const prefix = isSelected ? "▶ " : (marker ?? "  ");
    const full = prefix + text;
    return isSelected ? full : s.dim(full);
  }

  /**
   * Runs one pick: draws `render`'s menu, passes each key to `onKey` until it
   * ends the pick, and redraws after each chunk of input.
   */
  private run<T>(
    render: () => Frame,
    onKey: (key: Key, end: PickEnd<T>) => void,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(new PickerAbortedError());
    this.onStart?.();

    return new Promise<T>((resolve, reject) => {
      let done = false;
      const decoder = new PasteDecoder();
      const menu = new MenuFrame(this.region, render);

      const end = (ending: Ending, settle: () => void) => {
        done = true;
        unsubscribeAbort();
        stopReadingKeys(onData);
        if (ending === "erase") menu.erase(); else menu.keep();
        settle();
      };
      const pickEnd: PickEnd<T> = {
        finish: (result, ending) => end(ending, () => resolve(result)),
        fail: (error, ending) => end(ending, () => reject(error)),
      };

      const unsubscribeAbort = onAbort(signal, () => {
        if (!done) pickEnd.fail(new PickerAbortedError(), "erase");
      });

      function onData(raw: string) {
        if (done) return;
        for (const key of decodeKeys(decoder, raw)) {
          onKey(key, pickEnd);
          if (done) return;
        }
        menu.redraw();
      }

      readKeys(onData);
    });
  }

  /**
   * Single-selection arrow-key picker. Assumes stdin is already in raw mode.
   *
   * Without config: returns the selected index (number), or -1 on ^C.
   * With config: returns a PickResult (supports escape, text entry, current marker).
   */
  pick(options: string[], config?: undefined, signal?: AbortSignal): Promise<number>;
  pick(options: string[], config: PickConfig, signal?: AbortSignal): Promise<PickResult>;
  pick(options: string[], config?: PickConfig, signal?: AbortSignal): Promise<number | PickResult> {
    const hasConfig = config != null;
    const currentIdx = config?.currentIdx ?? -1;
    const textEntryIdx = config?.textEntryIndex ?? (config?.lastIsTextEntry ? options.length - 1 : -1);
    const textEntryPrefix = config?.textEntryPrefix ?? "Other: ";
    const cancelled: number | PickResult = hasConfig ? { type: "cancelled" } : -1;
    const sel = new Selection(options.length, hasConfig && currentIdx >= 0 ? currentIdx : 0, textEntryIdx);

    const render = () => menuFrame(
      options.map((option, i) => {
        const text = i === textEntryIdx && sel.inTextEntry ? `${textEntryPrefix}${sel.text}` : option;
        return Picker.pickerLine(text, i === sel.idx, i === currentIdx ? "✓ " : undefined);
      }),
      sel.inTextEntry ? textEntryIdx : null,
    );

    return this.run<number | PickResult>(render, (key, end) => {
      if (sel.handleKey(key)) return;
      if (key.type === "enter") {
        if (sel.inTextEntry) end.finish({ type: "other", text: sel.text }, "keep");
        else end.finish(hasConfig ? { type: "selected", index: sel.idx } : sel.idx, "keep");
      } else if (key.type === "ctrl-c" || (key.type === "escape" && config?.escapable)) {
        end.finish(cancelled, "erase");
      }
    }, signal);
  }

  /**
   * Multi-selection arrow-key picker. Returns an array of selected indices.
   * Up/down arrows move the cursor; Space toggles selection; Enter confirms.
   */
  pickMultiple(options: string[], promptStr?: string, signal?: AbortSignal): Promise<number[]> {
    const sel = new Selection(options.length);
    const selected = new Set<number>();

    const render = () => {
      const lines = options.map((opt, i) => {
        const check = selected.has(i) ? "◉" : "○";
        return Picker.pickerLine(`${check} ${opt}`, i === sel.idx);
      });
      // The prompt is part of the menu so it stays with the options
      return menuFrame(promptStr ? [promptStr, ...lines] : lines);
    };

    return this.run<number[]>(render, (key, end) => {
      if (sel.handleKey(key)) return;
      if (key.type === "char" && key.char === " ") {
        if (selected.has(sel.idx)) selected.delete(sel.idx);
        else selected.add(sel.idx);
      } else if (key.type === "enter") {
        end.finish([...selected].sort((a, b) => a - b), "keep");
      } else if (key.type === "ctrl-c") {
        end.fail(new PickerCancelledError(), "erase");
      }
    }, signal);
  }

  /**
   * Single-selection picker for AskUserQuestion tool calls.
   * Options are rendered as numbered items with bold label and description.
   * Non-selected rows are dim; the selected row is normal weight.
   * "Other:" (free-text entry) and "Let's discuss" (deny) are always appended.
   * Digit keys 1–9 jump the cursor to that 1-based index (outside text entry).
   */
  pickQuestion(
    options: Array<{ label: string; description: string }>,
    signal?: AbortSignal,
  ): Promise<PickQuestionResult> {
    const all = [
      ...options,
      { label: "Other:",        description: "" },
      { label: "Let's discuss", description: "" },
    ];
    const count = all.length;
    const otherIdx   = count - 2;
    const discussIdx = count - 1;
    const sel = new Selection(count, 0, otherIdx);

    const renderLine = (i: number): string => {
      const num = i + 1;
      const numStr = num <= 9 ? `${num}` : " ";
      const opt = all[i];
      if (i === sel.idx) {
        // Selected: bold label, normal weight description — no dim
        let text: string;
        if (sel.inTextEntry) {
          text = `${s.bold("Other:")} ${sel.text}`;
        } else if (opt.description) {
          text = `${s.bold(opt.label)}. ${opt.description}`;
        } else {
          text = s.bold(opt.label);
        }
        return Picker.pickerLine(`${numStr}. ${text}`, true);
      }
      // Non-selected: entire line dim, no bold (bold resets dim via \x1b[22m)
      const text = opt.description ? `${opt.label}. ${opt.description}` : opt.label;
      return Picker.pickerLine(`${numStr}. ${text}`, false);
    };

    // When Other: is selected, the cursor goes at the end of the text entry
    const render = () => menuFrame(all.map((_, i) => renderLine(i)), sel.inTextEntry ? otherIdx : null);

    return this.run<PickQuestionResult>(render, (key, end) => {
      if (sel.handleKey(key)) return;
      if (key.type === "enter") {
        if (sel.idx === discussIdx) end.finish({ type: "discuss" }, "keep");
        else if (sel.inTextEntry) end.finish({ type: "other", text: sel.text }, "keep");
        else end.finish({ type: "answer", value: options[sel.idx].label }, "keep");
      } else if (key.type === "ctrl-c") {
        end.fail(new PickerCancelledError(), "erase");
      } else if (key.type === "char" && key.char >= "1" && key.char <= "9") {
        const n = parseInt(key.char, 10) - 1;
        if (n < count) sel.moveTo(n);
      }
    }, signal);
  }

  /**
   * Hidden single-line input for a secret, such as a GitHub token: what is
   * typed or pasted is never drawn, only a dot per character. Enter resolves
   * with the text (surrounding whitespace removed); ^C or Escape rejects with
   * CancelledError. Either way the prompt is taken off the screen, so the
   * secret never reaches the scrollback.
   */
  readSecret(prompt: string, signal?: AbortSignal): Promise<string> {
    let secret = "";
    const render = (): Frame => {
      const line = prompt + "•".repeat([...secret].length);
      return { lines: [line], cursor: { line: 0, offset: line.length } };
    };

    return this.run<string>(render, (key, end) => {
      switch (key.type) {
        case "char": secret += key.char; break;
        case "paste": secret += key.text.replace(/\s/g, ""); break;
        case "backspace": secret = secret.slice(0, prevGraphemeBoundary(secret, secret.length)); break;
        case "enter": end.finish(secret.trim(), "erase"); break;
        case "ctrl-c":
        case "escape": end.fail(new CancelledError(), "erase"); break;
      }
    }, signal);
  }

  /**
   * Settings overview picker: shows all settings with current values.
   * Up/down arrows navigate; Tab/Right cycles through valid values forward;
   * Shift-Tab/Left cycles backward (calling onCycle immediately).
   *
   * Opens with a heading row selected. Arrowing into a setting expands it
   * inline showing all cycle values. Enter leaves the menu in place showing
   * the final un-highlighted state. Escape/Ctrl-C erases the menu.
   */
  pickSettingsMenu(
    entries: SettingsMenuEntry[],
    onCycle: (entryIndex: number, newValue: string) => void,
    signal?: AbortSignal,
  ): Promise<SettingsMenuResult> {
    // Row 0 is the heading; row i + 1 is entries[i].
    const sel = new Selection(1 + entries.length);
    const entryIdx = () => sel.idx - 1;

    const displays = entries.map(e => e.display);
    const tabPositions = entries.map((e) => {
      if (!e.cycleValues || e.cycleValues.length === 0) return 0;
      const pos = e.cycleValues.indexOf(e.display);
      return pos >= 0 ? pos : 0;
    });

    const labelWidth = Math.max(...entries.map(e => displayWidth(e.label)));
    const HEADING = "Arrows to choose settings, Enter when done";
    let finished = false;

    const renderLine = (row: number): string => {
      const selected = !finished && row === sel.idx;
      if (row === 0) {
        if (finished) return `  ${HEADING}`;
        return selected ? `▶ ${HEADING}` : s.dim(`  ${HEADING}`);
      }
      const i = row - 1;
      const entry = entries[i];
      const label = padEnd(entry.label, labelWidth);
      if (finished) return `  ${label}  ${displays[i]}`;
      if (selected && entry.cycleValues && entry.cycleValues.length > 0) {
        const currentPos = tabPositions[i];
        const valuesStr = entry.cycleValues.map((v, vi) =>
          vi === currentPos ? s.bold(v) : s.dim(v)
        ).join("  ");
        return `▶ ${label}  ${valuesStr}`;
      }
      return selected ? `▶ ${label}  ${displays[i]}` : s.dim(`  ${label}  ${displays[i]}`);
    };

    const render = () => menuFrame(Array.from({ length: 1 + entries.length }, (_, row) => renderLine(row)));

    function cycle(direction: 1 | -1) {
      const i = entryIdx();
      const values = entries[i]?.cycleValues;
      if (!values?.length) return;
      tabPositions[i] = (tabPositions[i] + direction + values.length) % values.length;
      displays[i] = values[tabPositions[i]];
      onCycle(i, displays[i]);
    }

    return this.run<SettingsMenuResult>(render, (key, end) => {
      if (sel.handleKey(key)) return;
      if (key.type === "tab" || key.type === "right") cycle(1);
      else if (key.type === "shift-tab" || key.type === "left") cycle(-1);
      else if (key.type === "enter") {
        // Enter leaves the menu in place in its finished, un-highlighted state
        finished = true;
        end.finish({ type: "cancelled" }, "keep");
      } else if (key.type === "escape" || key.type === "ctrl-c") {
        end.finish({ type: "cancelled" }, "erase");
      }
    }, signal);
  }
}
