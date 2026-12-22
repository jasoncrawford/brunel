import { s, W } from "./style.js";
import { readKeys, stopReadingKeys } from "./interrupt.js";
import { displayWidth, padEnd } from "./text-layout.js";
import { LiveRegion, type Frame, type FrameLine } from "./live-region.js";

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

// ── Picker class ──────────────────────────────────────────────────────────────

/**
 * Arrow-key picker menus. Stateless — each method runs an independent raw-mode
 * stdin loop. Instantiate once in startup (index.ts) and inject where needed.
 *
 * Each pick method keeps its own selection state and key handling, and draws
 * its menu as the "picker" layer of the live region (`display.region`), so
 * the status bars stay visible below it. When the pick finishes, the menu is
 * either left on screen above the region or taken off it.
 *
 * The optional onStart callback is called at the very start of each pick
 * method. The composition root wires this to input.cancel() so that any
 * active ask() prompt is taken off the screen while the picker is open
 * (issue #832).
 */
export class Picker {
  constructor(
    private readonly region: LiveRegion = new LiveRegion(() => process.stdout.columns || W),
    private readonly onStart?: () => void,
  ) {}

  /** Formats a single picker row: adds marker and dims non-selected rows. */
  private static pickerLine(text: string, isSelected: boolean, marker?: string): string {
    const prefix = isSelected ? "▶ " : (marker ?? "  ");
    const full = prefix + text;
    return isSelected ? full : s.dim(full);
  }

  /**
   * Single-selection arrow-key picker. Assumes stdin is already in raw mode.
   *
   * Without config: returns the selected index (number).
   * With config: returns a PickResult (supports escape, text entry, current marker).
   *
   * If `signal` aborts before the user answers, the menu is torn down and the
   * promise rejects with PickerAbortedError (same for pickMultiple/pickQuestion).
   */
  pick(options: string[], config?: undefined, signal?: AbortSignal): Promise<number>;
  pick(options: string[], config: PickConfig, signal?: AbortSignal): Promise<PickResult>;
  pick(options: string[], config?: PickConfig, signal?: AbortSignal): Promise<number | PickResult> {
    const currentIdx = config?.currentIdx ?? -1;
    const escapable = config?.escapable ?? false;
    const lastIsTextEntry = config?.lastIsTextEntry ?? false;
    const hasConfig = config != null;
    const { region } = this;
    if (signal?.aborted) return Promise.reject(new PickerAbortedError());

    this.onStart?.();

    return new Promise((resolve, reject) => {
      let idx = hasConfig && currentIdx >= 0 ? currentIdx : 0;
      let done = false;
      const count = options.length;
      const otherIdx = config?.textEntryIndex ?? (lastIsTextEntry ? count - 1 : -1);
      const textEntryPrefix = config?.textEntryPrefix ?? "Other: ";
      let textMode = false;
      let textBuf = "";

      const renderLine = (i: number): string => {
        const marker = (i === currentIdx) ? "✓ " : undefined;
        const text = (i === otherIdx && textMode) ? `${textEntryPrefix}${textBuf}` : options[i];
        return Picker.pickerLine(text, i === idx, marker);
      };

      const menu = new MenuFrame(region, () => menuFrame(
        Array.from({ length: count }, (_, i) => renderLine(i)),
        idx === otherIdx && textMode ? otherIdx : null,
      ));
      const redraw = () => menu.redraw();

      function navigateTo(newIdx: number) {
        if (idx === otherIdx && textMode) {
          textMode = false;
          textBuf = "";
        }
        idx = newIdx;
        if (idx === otherIdx) textMode = true;
        redraw();
      }

      function teardown() {
        done = true;
        unsubscribeAbort();
        stopReadingKeys(onData);
      }

      function finish(result: number | PickResult, erase = false) {
        teardown();
        if (erase) menu.erase(); else menu.keep();
        resolve(result);
      }

      const unsubscribeAbort = onAbort(signal, () => {
        if (done) return;
        teardown();
        menu.erase();
        reject(new PickerAbortedError());
      });

      function onData(raw: string) {
        if (done) return;
        let data = raw;
        data = data.replace(/\x1b\[A/g, "\x10"); // up arrow
        data = data.replace(/\x1b\[B/g, "\x11"); // down arrow

        if (escapable && raw === "\x1b") {
          finish({ type: "cancelled" }, true);
          return;
        }

        data = data.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
        data = data.replace(/\x1b./gs, "");

        for (const ch of data) {
          if (textMode) {
            if (ch === "\r" || ch === "\n") {
              finish({ type: "other", text: textBuf });
              return;
            } else if (ch === "\x10") { navigateTo((idx - 1 + count) % count); }
            else if (ch === "\x11")   { navigateTo((idx + 1) % count); }
            else if (ch === "\x7f" || ch === "\x08") {
              if (textBuf.length > 0) { textBuf = textBuf.slice(0, -1); redraw(); }
            } else if (ch === "\x03") {
              finish(hasConfig ? { type: "cancelled" } : -1, true);
              return;
            } else if (ch.charCodeAt(0) >= 32) { textBuf += ch; redraw(); }
          } else {
            if (ch === "\x10") { navigateTo((idx - 1 + count) % count); }
            else if (ch === "\x11") { navigateTo((idx + 1) % count); }
            else if (ch === "\r" || ch === "\n") {
              if (idx === otherIdx) {
                finish({ type: "other", text: textBuf });
              } else if (hasConfig) {
                finish({ type: "selected", index: idx });
              } else {
                finish(idx);
              }
              return;
            } else if (ch === "\x03") {
              finish(hasConfig ? { type: "cancelled" } : -1, true);
              return;
            }
          }
        }
      }

      readKeys(onData);
    });
  }

  /**
   * Multi-selection arrow-key picker. Returns an array of selected indices.
   * Up/down arrows move the cursor; Space toggles selection; Enter confirms.
   * Ctrl-C exits the process.
   */
  pickMultiple(options: string[], promptStr?: string, signal?: AbortSignal): Promise<number[]> {
    const { region } = this;
    if (signal?.aborted) return Promise.reject(new PickerAbortedError());
    this.onStart?.();

    return new Promise((resolve, reject) => {
      let idx = 0;
      let done = false;
      const count = options.length;
      const selected = new Set<number>();

      const menu = new MenuFrame(region, () => {
        const lines = options.map((opt, i) => {
          const check = selected.has(i) ? "◉" : "○";
          return Picker.pickerLine(`${check} ${opt}`, i === idx);
        });
        // The prompt is part of the menu so it stays with the options
        return menuFrame(promptStr ? [promptStr, ...lines] : lines);
      });
      const redraw = () => menu.redraw();

      /** Stops listening; the menu is left on screen. */
      function teardown() {
        done = true;
        unsubscribeAbort();
        stopReadingKeys(onData);
        menu.keep();
      }

      const unsubscribeAbort = onAbort(signal, () => {
        if (done) return;
        done = true;
        stopReadingKeys(onData);
        menu.erase();
        reject(new PickerAbortedError());
      });

      function onData(raw: string) {
        if (done) return;
        let data = raw;
        data = data.replace(/\x1b\[A/g, "\x10"); // up arrow
        data = data.replace(/\x1b\[B/g, "\x11"); // down arrow
        data = data.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
        data = data.replace(/\x1b./gs, "");
        for (const ch of data) {
          if (ch === "\x10") { idx = (idx - 1 + count) % count; redraw(); }
          else if (ch === "\x11") { idx = (idx + 1) % count; redraw(); }
          else if (ch === " ") {
            if (selected.has(idx)) selected.delete(idx);
            else selected.add(idx);
            redraw();
          } else if (ch === "\r" || ch === "\n") {
            teardown();
            resolve([...selected].sort((a, b) => a - b));
            return;
          } else if (ch === "\x03") {
            teardown();
            reject(new PickerCancelledError());
            return;
          }
        }
      }

      readKeys(onData);
    });
  }

  /**
   * Single-selection picker for AskUserQuestion tool calls.
   * Options are rendered as numbered items with bold label and description.
   * Non-selected rows are dim; the selected row is normal weight.
   * "Other:" (free-text entry) and "Let's discuss" (deny) are always appended.
   * Digit keys 1–9 jump the cursor to that 1-based index.
   */
  pickQuestion(
    options: Array<{ label: string; description: string }>,
    signal?: AbortSignal,
  ): Promise<PickQuestionResult> {
    const { region } = this;
    if (signal?.aborted) return Promise.reject(new PickerAbortedError());
    this.onStart?.();

    return new Promise((resolve, reject) => {
      const extras = [
        { label: "Other:",        description: "" },
        { label: "Let's discuss", description: "" },
      ];
      const all = [...options, ...extras];
      const count = all.length;
      const otherIdx   = count - 2;
      const discussIdx = count - 1;

      let idx = 0;
      let done = false;
      let textMode = false; // true when typing inline answer for Other:
      let textBuf = "";

      const renderLine = (i: number): string => {
        const num = i + 1;
        const numStr = num <= 9 ? `${num}` : " ";
        const opt = all[i];
        if (i === idx) {
          // Selected: bold label, normal weight description — no dim
          let text: string;
          if (i === otherIdx && textMode) {
            text = `${s.bold("Other:")} ${textBuf}`;
          } else if (opt.description) {
            text = `${s.bold(opt.label)}. ${opt.description}`;
          } else {
            text = s.bold(opt.label);
          }
          return Picker.pickerLine(`${numStr}. ${text}`, true);
        } else {
          // Non-selected: entire line dim, no bold (bold resets dim via \x1b[22m)
          const text = opt.description ? `${opt.label}. ${opt.description}` : opt.label;
          return Picker.pickerLine(`${numStr}. ${text}`, false);
        }
      };

      // When Other: is selected, the cursor goes at the end of the text entry
      const menu = new MenuFrame(region, () => menuFrame(all.map((_, i) => renderLine(i)), idx === otherIdx ? otherIdx : null));
      const redraw = () => menu.redraw();

      function navigateTo(newIdx: number) {
        if (idx === otherIdx && textMode) {
          textMode = false;
          textBuf = "";
        }
        idx = newIdx;
        if (idx === otherIdx) textMode = true;
        redraw();
      }

      /** Stops listening; the menu is left on screen. */
      function teardown() {
        done = true;
        unsubscribeAbort();
        stopReadingKeys(onData);
        menu.keep();
      }

      function finish(result: PickQuestionResult) {
        teardown();
        resolve(result);
      }

      const unsubscribeAbort = onAbort(signal, () => {
        if (done) return;
        done = true;
        stopReadingKeys(onData);
        menu.erase();
        reject(new PickerAbortedError());
      });

      function onData(raw: string) {
        if (done) return;
        let data = raw;
        data = data.replace(/\x1b\[A/g, "\x10"); // up
        data = data.replace(/\x1b\[B/g, "\x11"); // down
        data = data.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
        data = data.replace(/\x1b./gs, "");
        for (const ch of data) {
          if (textMode) {
            // Inline text entry for Other:
            if (ch === "\r" || ch === "\n") {
              finish({ type: "other", text: textBuf });
              return;
            } else if (ch === "\x10") { navigateTo((idx - 1 + count) % count); }
            else if (ch === "\x11")   { navigateTo((idx + 1) % count); }
            else if (ch === "\x7f" || ch === "\x08") {
              if (textBuf.length > 0) {
                textBuf = textBuf.slice(0, -1);
                redraw();
              }
            } else if (ch === "\x03") {
              teardown();
              reject(new PickerCancelledError());
              return;
            } else if (ch.charCodeAt(0) >= 32) {
              textBuf += ch;
              redraw();
            }
          } else {
            if (ch === "\x10") { navigateTo((idx - 1 + count) % count); }
            else if (ch === "\x11") { navigateTo((idx + 1) % count); }
            else if (ch === "\r" || ch === "\n") {
              if (idx === discussIdx) {
                finish({ type: "discuss" });
              } else if (idx === otherIdx) {
                // Already in textMode; Enter submits (textBuf is empty if they just navigated here)
                finish({ type: "other", text: textBuf });
              } else {
                finish({ type: "answer", value: options[idx].label });
              }
              return;
            } else if (ch === "\x03") {
              teardown();
              reject(new PickerCancelledError());
              return;
            } else if (ch >= "1" && ch <= "9") {
              const n = parseInt(ch, 10) - 1;
              if (n < count) { navigateTo(n); }
            }
          }
        }
      }

      readKeys(onData);
    });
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
  ): Promise<SettingsMenuResult> {
    const { region } = this;
    this.onStart?.();

    return new Promise((resolve) => {
      let idx = -1; // -1 = heading row, 0..count-1 = settings entry
      let done = false;
      const count = entries.length;
      const totalRows = 1 + count; // heading row + settings rows

      const displays = entries.map(e => e.display);
      const tabPositions = entries.map((e) => {
        if (!e.cycleValues || e.cycleValues.length === 0) return 0;
        const pos = e.cycleValues.indexOf(e.display);
        return pos >= 0 ? pos : 0;
      });

      const labelWidth = Math.max(...entries.map(e => displayWidth(e.label)));
      const HEADING = "Arrows to choose settings, Enter when done";

      const renderLine = (row: number, finished: boolean): string => {
        if (row === 0) {
          if (finished) return `  ${HEADING}`;
          const selected = idx === -1;
          return selected ? `▶ ${HEADING}` : s.dim(`  ${HEADING}`);
        }
        const i = row - 1;
        const entry = entries[i];
        const label = padEnd(entry.label, labelWidth);
        if (finished) return `  ${label}  ${displays[i]}`;
        const selected = idx === i;
        if (selected && entry.cycleValues && entry.cycleValues.length > 0) {
          const currentPos = tabPositions[i];
          const valuesStr = entry.cycleValues.map((v, vi) =>
            vi === currentPos ? s.bold(v) : s.dim(v)
          ).join("  ");
          return `▶ ${label}  ${valuesStr}`;
        }
        const full = `  ${label}  ${displays[i]}`;
        return selected ? `▶ ${label}  ${displays[i]}` : s.dim(full);
      };

      let finished = false;
      const menu = new MenuFrame(region, () => menuFrame(Array.from({ length: totalRows }, (_, row) => renderLine(row, finished))));
      const redraw = () => menu.redraw();

      function cycle(direction: 1 | -1) {
        if (idx < 0) return;
        const entry = entries[idx];
        if (!entry?.cycleValues?.length) return;
        tabPositions[idx] = (tabPositions[idx] + direction + entry.cycleValues.length) % entry.cycleValues.length;
        const newValue = entry.cycleValues[tabPositions[idx]];
        displays[idx] = newValue;
        onCycle(idx, newValue);
        redraw();
      }

      function finish(erase: boolean) {
        done = true;
        stopReadingKeys(onData);
        // Enter leaves the menu in place in its finished, un-highlighted state
        finished = true;
        if (erase) menu.erase(); else menu.keep();
        resolve({ type: "cancelled" });
      }

      function onData(raw: string) {
        if (done) return;
        let data = raw;
        data = data.replace(/\x1b\[A/g, "\x10"); // up arrow
        data = data.replace(/\x1b\[B/g, "\x11"); // down arrow
        data = data.replace(/\x1b\[C/g, "\x12"); // right arrow → cycle forward
        data = data.replace(/\x1b\[D/g, "\x13"); // left arrow → cycle backward
        data = data.replace(/\x1b\[Z/g, "\x14"); // shift-tab → cycle backward
        data = data.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
        data = data.replace(/\x1b./gs, "");

        for (const ch of data) {
          if (ch === "\x10") {
            idx = idx === -1 ? count - 1 : idx - 1;
            redraw();
          } else if (ch === "\x11") {
            idx = idx === count - 1 ? -1 : idx + 1;
            redraw();
          } else if (ch === "\x09" || ch === "\x12") { cycle(1); }  // Tab / Right
          else if (ch === "\x13" || ch === "\x14") { cycle(-1); }   // Left / Shift-Tab
          else if (ch === "\r" || ch === "\n") { finish(false); return; }
          else if (ch === "\x1b" || ch === "\x03") { finish(true); return; }
        }
      }

      readKeys(onData);
    });
  }
}
