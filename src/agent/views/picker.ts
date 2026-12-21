import stringWidth from "string-width";
import stripAnsi from "strip-ansi";
import { s } from "./style.js";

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
 * already removed its stdin listener, erased its menu, and restored the bar.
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

/** Minimal display interface needed to clear/restore the status bar around picker menus. */
export type PickerDisplay = { startPicker(): void; stopPicker(): void };

// ── MenuArea ──────────────────────────────────────────────────────────────────

/**
 * Owns the block of terminal rows a picker menu occupies, so it can be redrawn
 * or erased in place. Lines longer than the terminal width wrap onto several
 * physical rows; MenuArea measures each line and tracks the cursor in physical
 * rows, so cursor movement stays correct however the lines wrap (issue #1331).
 * Wide characters (CJK, most emoji) count as two columns (issue #1344).
 *
 * Assumes nothing below the menu needs preserving (the status bar is cleared
 * by display.startPicker() while a picker is active), so redraws erase to the
 * end of the screen — this also clears leftover rows when a redraw is shorter.
 *
 * Redraws itself when the terminal is resized (issue #1343). Terminals differ
 * on resize: most reflow wrapped lines to the new width, some (xterm) leave the
 * rows where they were. The cursor's distance from the top of the menu is
 * therefore taken as the larger of the two, so the erase always covers the old
 * menu — at worst it also erases a few rows of earlier output above it.
 * Call close() when the picker finishes to stop listening for resizes.
 */
class MenuArea {
  private lines: string[] = [];
  /** Width the lines were last drawn at. */
  private drawnCols = Infinity;
  /** Line whose end the cursor sits at (inline text entry), or null when it is below the menu. */
  private cursorLine: number | null = null;
  private listening = false;
  private readonly onResize = () => this.redrawAfterResize();

  /** Draws the menu (first call) or redraws it in place; leaves the cursor below the last line. */
  draw(lines: string[]): void {
    let out = this.lines.length > 0 ? MenuArea.up(this.cursorRowAt(this.drawnCols)) + "\x1b[J" : "";
    for (const line of lines) out += line + "\x1b[K\r\n";
    process.stdout.write(out);
    this.lines = lines;
    this.drawnCols = MenuArea.columns();
    this.cursorLine = null;
    if (!this.listening) {
      process.stdout.on("resize", this.onResize);
      this.listening = true;
    }
  }

  /** Erases the menu, leaving the cursor where the menu started. */
  erase(): void {
    process.stdout.write(MenuArea.up(this.cursorRowAt(this.drawnCols)) + "\x1b[J");
    this.lines = [];
    this.cursorLine = null;
    this.close();
  }

  /** Stops listening for terminal resizes. Call when the picker finishes. */
  close(): void {
    if (!this.listening) return;
    process.stdout.off("resize", this.onResize);
    this.listening = false;
  }

  /** Moves the cursor to just after the last visible character of line `i` (for inline text entry). */
  cursorToEndOf(i: number): void {
    const cols = this.drawnCols;
    const current = this.cursorRowAt(cols);
    const target = this.endOfLinePos(i, cols);
    const delta = target.row - current;
    let out = delta < 0 ? `\x1b[${-delta}A` : delta > 0 ? `\x1b[${delta}B` : "";
    out += "\r";
    if (target.col > 0) out += `\x1b[${target.col}C`;
    process.stdout.write(out);
    this.cursorLine = i;
  }

  private redrawAfterResize(): void {
    if (this.lines.length === 0) return;
    const cursorLine = this.cursorLine;
    // Rows between the cursor and the menu top: as drawn (terminal didn't
    // reflow) or re-wrapped at the new width (terminal reflowed). Use the larger.
    const up = Math.max(this.cursorRowAt(this.drawnCols), this.cursorRowAt(MenuArea.columns()));
    process.stdout.write(MenuArea.up(up) + "\x1b[J");
    const lines = this.lines;
    this.lines = [];
    this.draw(lines);
    if (cursorLine !== null) this.cursorToEndOf(cursorLine);
  }

  /** Physical rows from the top of the menu to the cursor, if the lines were wrapped at `cols`. */
  private cursorRowAt(cols: number): number {
    if (this.cursorLine === null) return this.heightsAt(cols).reduce((a, b) => a + b, 0);
    return this.endOfLinePos(this.cursorLine, cols).row;
  }

  private heightsAt(cols: number): number[] {
    return this.lines.map(line => MenuArea.layout(line, cols).rows);
  }

  /** Screen position (relative to the menu top) just after the last visible character of line `i`. */
  private endOfLinePos(i: number, cols: number): { row: number; col: number } {
    const above = this.heightsAt(cols).slice(0, i).reduce((a, b) => a + b, 0);
    const { endRow, endCol } = MenuArea.layout(this.lines[i], cols);
    return { row: above + endRow, col: endCol };
  }

  private static up(rows: number): string {
    return (rows > 0 ? `\x1b[${rows}A` : "") + "\r";
  }

  private static columns(): number {
    const cols = process.stdout.columns;
    return cols && cols > 0 ? cols : Infinity;
  }

  private static readonly graphemes = new Intl.Segmenter();

  /**
   * Lays `line` out on a terminal `cols` wide, as xterm would: wide characters
   * take two columns, and one that doesn't fit in the last column starts the
   * next row. Returns the rows used and where the cursor ends up after the
   * last character (a line that exactly fills its last row rests the cursor on
   * the final column, as the terminal's pending wrap does).
   */
  private static layout(line: string, cols: number): { rows: number; endRow: number; endCol: number } {
    let row = 0, col = 0, pendingWrap = false;
    for (const { segment } of MenuArea.graphemes.segment(stripAnsi(line))) {
      const w = stringWidth(segment);
      if (w === 0) continue;
      if (pendingWrap) { row++; col = 0; pendingWrap = false; }
      if (w > cols - col) { row++; col = 0; }
      col += w;
      if (col >= cols) { col = cols - 1; pendingWrap = true; }
    }
    return { rows: row + 1, endRow: row, endCol: col };
  }
}

// ── Picker class ──────────────────────────────────────────────────────────────

/**
 * Arrow-key picker menus. Stateless — each method runs an independent raw-mode
 * stdin loop. Instantiate once in startup (index.ts) and inject where needed.
 *
 * When a display is provided, each pick method clears the status bar before
 * rendering its menu and restores it after the user makes a selection. This
 * prevents the picker options from overwriting the status bar rows.
 *
 * The optional onStart callback is called at the very start of each pick method,
 * before clearBar(). The composition root wires this to input.cancel() so that
 * any active ask() prompt is torn down before the picker renders — otherwise
 * display.clearBar() silently no-ops while ask() owns the screen, causing picker
 * options to overwrite the status bar lines (issue #832).
 */
export class Picker {
  constructor(private display?: PickerDisplay, private onStart?: () => void) {}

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
    const { display } = this;
    if (signal?.aborted) return Promise.reject(new PickerAbortedError());

    this.onStart?.();
    display?.startPicker();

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

      const menu = new MenuArea();
      const lines = () => Array.from({ length: count }, (_, i) => renderLine(i));

      function redraw() {
        menu.draw(lines());
        if (idx === otherIdx && textMode) menu.cursorToEndOf(otherIdx);
      }

      redraw();

      function navigateTo(newIdx: number) {
        if (idx === otherIdx && textMode) {
          textMode = false;
          textBuf = "";
        }
        idx = newIdx;
        if (idx === otherIdx) textMode = true;
        redraw();
      }

      function eraseMenu() {
        menu.erase();
      }

      function teardown() {
        done = true;
        unsubscribeAbort();
        menu.close();
        process.stdin.removeListener("data", onData);
        display?.stopPicker();
      }

      function finish(result: number | PickResult) {
        teardown();
        resolve(result);
      }

      const unsubscribeAbort = onAbort(signal, () => {
        if (done) return;
        eraseMenu();
        teardown();
        reject(new PickerAbortedError());
      });

      function onData(raw: string) {
        if (done) return;
        let data = raw;
        data = data.replace(/\x1b\[A/g, "\x10"); // up arrow
        data = data.replace(/\x1b\[B/g, "\x11"); // down arrow

        if (escapable && raw === "\x1b") {
          eraseMenu();
          finish({ type: "cancelled" });
          return;
        }

        data = data.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
        data = data.replace(/\x1b./gs, "");

        for (const ch of data) {
          if (textMode) {
            if (ch === "\r" || ch === "\n") {
              menu.draw(lines()); // park the cursor below the menu
              finish({ type: "other", text: textBuf });
              return;
            } else if (ch === "\x10") { navigateTo((idx - 1 + count) % count); }
            else if (ch === "\x11")   { navigateTo((idx + 1) % count); }
            else if (ch === "\x7f" || ch === "\x08") {
              // Redraw on each edit (rather than echoing) so wrapped text and resizes stay tracked
              if (textBuf.length > 0) { textBuf = textBuf.slice(0, -1); redraw(); }
            } else if (ch === "\x03") {
              eraseMenu();
              if (hasConfig) { finish({ type: "cancelled" }); } else { finish(-1); }
              return;
            } else if (ch.charCodeAt(0) >= 32) { textBuf += ch; redraw(); }
          } else {
            if (ch === "\x10") { navigateTo((idx - 1 + count) % count); }
            else if (ch === "\x11") { navigateTo((idx + 1) % count); }
            else if (ch === "\r" || ch === "\n") {
              if (idx === otherIdx) {
                process.stdout.write("\r\n");
                finish({ type: "other", text: textBuf });
              } else if (hasConfig) {
                finish({ type: "selected", index: idx });
              } else {
                finish(idx);
              }
              return;
            } else if (ch === "\x03") {
              eraseMenu();
              if (hasConfig) { finish({ type: "cancelled" }); } else { finish(-1); }
              return;
            }
          }
        }
      }

      process.stdin.on("data", onData);
    });
  }

  /**
   * Multi-selection arrow-key picker. Returns an array of selected indices.
   * Up/down arrows move the cursor; Space toggles selection; Enter confirms.
   * Ctrl-C exits the process.
   */
  pickMultiple(options: string[], promptStr?: string, signal?: AbortSignal): Promise<number[]> {
    const { display } = this;
    if (signal?.aborted) return Promise.reject(new PickerAbortedError());
    this.onStart?.();
    display?.startPicker();

    return new Promise((resolve, reject) => {
      let idx = 0;
      let done = false;
      const count = options.length;
      const selected = new Set<number>();

      const menu = new MenuArea();
      function redraw() {
        const lines = options.map((opt, i) => {
          const check = selected.has(i) ? "◉" : "○";
          return Picker.pickerLine(`${check} ${opt}`, i === idx);
        });
        // The prompt is part of the menu block so a resize redraw keeps it with the options
        menu.draw(promptStr ? [promptStr, ...lines] : lines);
      }

      redraw();

      function eraseMenu() {
        menu.erase();
      }

      function teardown() {
        done = true;
        unsubscribeAbort();
        menu.close();
        process.stdin.removeListener("data", onData);
        display?.stopPicker();
      }

      const unsubscribeAbort = onAbort(signal, () => {
        if (done) return;
        eraseMenu();
        teardown();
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

      process.stdin.on("data", onData);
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
    const { display } = this;
    if (signal?.aborted) return Promise.reject(new PickerAbortedError());
    this.onStart?.();
    display?.startPicker();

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

      const menu = new MenuArea();

      function redraw() {
        menu.draw(all.map((_, i) => renderLine(i)));
        // When Other: is selected, put the terminal cursor at the end of the text entry
        if (idx === otherIdx) menu.cursorToEndOf(otherIdx);
      }

      redraw();

      function navigateTo(newIdx: number) {
        if (idx === otherIdx && textMode) {
          textMode = false;
          textBuf = "";
        }
        idx = newIdx;
        if (idx === otherIdx) textMode = true;
        redraw();
      }

      function eraseMenu() {
        menu.erase();
      }

      function teardown() {
        done = true;
        unsubscribeAbort();
        menu.close();
        process.stdin.removeListener("data", onData);
        display?.stopPicker();
      }

      function finish(result: PickQuestionResult) {
        teardown();
        resolve(result);
      }

      const unsubscribeAbort = onAbort(signal, () => {
        if (done) return;
        eraseMenu();
        teardown();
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
            // Inline text entry for Other: — each edit redraws, so a wrapping answer stays tracked
            if (ch === "\r" || ch === "\n") {
              menu.draw(all.map((_, i) => renderLine(i))); // park the cursor below the menu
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
                menu.draw(all.map((_, i) => renderLine(i))); // park the cursor below the menu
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

      process.stdin.on("data", onData);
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
    this.onStart?.();
    this.display?.startPicker();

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

      const labelWidth = Math.max(...entries.map(e => e.label.length));
      const HEADING = "Arrows to choose settings, Enter when done";

      const renderLine = (row: number, finished: boolean): string => {
        if (row === 0) {
          if (finished) return `  ${HEADING}`;
          const selected = idx === -1;
          return selected ? `▶ ${HEADING}` : s.dim(`  ${HEADING}`);
        }
        const i = row - 1;
        const entry = entries[i];
        const label = entry.label.padEnd(labelWidth);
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

      const menu = new MenuArea();

      function redraw(finished = false) {
        menu.draw(Array.from({ length: totalRows }, (_, row) => renderLine(row, finished)));
      }

      redraw();

      function eraseMenu() {
        menu.erase();
      }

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

      const { display } = this;
      function finish(erase: boolean) {
        done = true;
        process.stdin.removeListener("data", onData);
        if (erase) { eraseMenu(); } else { redraw(true); }
        menu.close();
        display?.stopPicker();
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

      process.stdin.on("data", onData);
    });
  }
}
