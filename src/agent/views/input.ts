import { EventEmitter } from "node:events";
import { c } from "./style.js";
import { readKeys, stopReadingKeys } from "./interrupt.js";
import { displayWidth, layout, padEnd, truncate } from "./text-layout.js";
import type { Display } from "./display.js";
import type { Frame } from "./live-region.js";
import { type CommandSuggestion, filterCommands } from "../controllers/command-controller.js";

// ── Input class ───────────────────────────────────────────────────────────────

/** How a pasted newline is shown: a line break and a continuation indent. */
const CONTINUATION = "\r\n    ";

/**
 * View class for interactive terminal input: the prompt line with the typed
 * buffer, and the command suggestions below it.
 *
 * Input holds the state and handles keystrokes; it never writes to stdout.
 * While ask() is active it registers the "prompt" and "suggestions" layers of
 * the display's live region, and after each change asks the region to redraw.
 * Output printed while the prompt is showing goes above it, and the prompt is
 * redrawn below. While a query runs no ask() is active, so the prompt is
 * simply not on screen.
 */
export class Input extends EventEmitter {
  /** Buffer stashed by ^S, restored as the initial value of the next ask() call. */
  private _stash: string | null = null;

  // ── Per-call state (reset at the start of each ask() call) ─────────────────
  //
  // ask() is non-reentrant by design (cancel() ensures only one call is active
  // at a time), so instance fields for per-call state are safe.
  private _buffer = "";
  private _cursor = 0;
  private _done = false;
  private _selectedSuggestion = -1;
  private _pasteBuffer = "";
  private _inPaste = false;
  /** The prompt's visible line (promptStr after any leading newlines). */
  private _promptLine = "";
  private _promptVisualLen = 0;
  /**
   * Blank rows above the prompt (from leading "\n"s in promptStr). They
   * separate the prompt from earlier output; once output is printed above
   * the prompt, they are dropped (issue #418).
   */
  private _prefixRows = 0;
  private _commands: CommandSuggestion[] = [];
  /** Resolve function of the current ask() Promise; null when ask() is not active. */
  private _resolve: ((value: string | null) => void) | null = null;
  /** Bound data listener, stored so it can be removed in _cleanup(). */
  private _dataListener: ((chunk: string) => void) | null = null;
  private readonly _onPrint = () => { this._prefixRows = 0; };

  constructor(private readonly display: Display) { super(); }

  private get _region() { return this.display.region; }

  /**
   * Cancel the currently-running ask() call. The promise resolves with null
   * and the prompt is erased. No-op if ask() is not currently active.
   */
  cancel(): void {
    if (!this._resolve || this._done) return;
    this._done = true;
    const resolve = this._resolve;
    this._cleanup();
    this._region.redraw();
    // Auto-stash: if the user had typed something, save it so the next ask()
    // call restores it — prevents input from being silently lost when a
    // foreman message interrupts the prompt (issue #777).
    if (this._buffer) {
      this._stash = this._buffer;
      this.display.print(c.darkGray("✦ Prompt stashed — will be restored on next input"));
    }
    resolve(null);
  }

  // ── Raw input with bracketed paste support ──────────────────────────────────
  //
  // Bracketed paste mode: the terminal wraps pasted text in escape markers
  // (\x1b[200~ ... \x1b[201~), letting us collect it as a single input
  // rather than having each newline submit a separate prompt.

  ask(
    promptStr: string,
    getCommands: () => CommandSuggestion[] = () => [],
  ): Promise<string | null> {
    return new Promise((resolve) => {
      // Initialize per-call state
      this._buffer = this._stash ?? "";
      this._pasteBuffer = "";
      this._inPaste = false;
      this._done = false;
      this._promptLine = promptStr.slice(promptStr.lastIndexOf("\n") + 1);
      this._promptVisualLen = displayWidth(this._promptLine);
      this._prefixRows = promptStr.match(/^\n+/)?.[0]?.length ?? 0;
      this._commands = [];
      try { this._commands = getCommands(); } catch { /* graceful: use empty */ }
      this._cursor = this._buffer.length; // start cursor at end of any pre-populated stash
      this._selectedSuggestion = -1;
      this._stash = null; // consume the stash
      this._resolve = resolve;

      this._region.setLayer("prompt", () => this._renderPrompt());
      this._region.setLayer("suggestions", () => this._renderSuggestions());
      this._region.on("print", this._onPrint);
      this._redraw();

      this._dataListener = (chunk: string) => this._onData(chunk);
      readKeys(this._dataListener);
    });
  }

  // ── Rendering ──────────────────────────────────────────────────────────────

  /** The buffer as shown on screen: pasted newlines get a continuation indent. */
  private _displayText(text: string): string {
    return text.replace(/\n/g, CONTINUATION);
  }

  /**
   * The blank prefix rows and the prompt line with the buffer. The prompt
   * line is terminal-wrapped, so copying a long prompt gives one unbroken
   * line. Nothing is shown when both the prompt and the buffer are empty
   * (a worker waiting for a task), and then the cursor is hidden.
   */
  private _renderPrompt(): Frame {
    const text = this._promptLine + this._displayText(this._buffer);
    if (!text) return { lines: [] };
    const offset = this._promptLine.length + this._displayText(this._buffer.slice(0, this._cursor)).length;
    return {
      lines: [...Array<string>(this._prefixRows).fill(""), { text, wrap: "terminal" }],
      cursor: { line: this._prefixRows, offset },
    };
  }

  /**
   * One line per matching command. Names are padded so descriptions start at
   * the same column; a description too long for the terminal ends in "…".
   */
  private _renderSuggestions(): Frame {
    const suggestions = this._computeMatches();
    if (suggestions.length === 0) return { lines: [] };
    const width = this._columns() - 1;
    const maxNameWidth = Math.max(...suggestions.map(s => displayWidth(s.name)));
    const lines = suggestions.map((s, i) => {
      const isSelected = i === this._selectedSuggestion;
      const marker = isSelected ? "▶ /" : "  /";
      const prefix = marker + padEnd(s.name, maxNameWidth + 2);
      const remaining = width - displayWidth(prefix);
      const desc = remaining > 3 && s.description ? truncate(s.description, remaining, "…") : "";
      return isSelected ? prefix + desc : c.darkGray(prefix + desc);
    });
    return { lines };
  }

  /** Bring the screen up to date after a change of state. */
  private _redraw(): void {
    if (!this._done) this._region.redraw();
  }

  // ── Multiline-aware screen position ────────────────────────────────────────
  //
  // The (row, col) of buffer position `pos` relative to the start of the
  // prompt line, accounting for wrapping at the terminal width and for
  // pasted newlines (shown with a continuation indent). Used to move the
  // cursor up and down between rows.

  private _screenPosOf(pos: number): { row: number; col: number } {
    const disp = this._displayText(this._buffer.slice(0, pos));
    return layout(disp, this._promptVisualLen, this._columns()).positionOf(disp.length);
  }

  private static readonly graphemes = new Intl.Segmenter();

  /** Buffer index of the grapheme boundary before `pos` (0 if none). */
  private _prevBoundary(pos: number): number {
    let prev = 0;
    for (const { index } of Input.graphemes.segment(this._buffer)) {
      if (index >= pos) break;
      prev = index;
    }
    return prev;
  }

  /** Buffer index of the grapheme boundary after `pos` (buffer length if none). */
  private _nextBoundary(pos: number): number {
    for (const { index, segment } of Input.graphemes.segment(this._buffer)) {
      if (index + segment.length > pos) return index + segment.length;
    }
    return this._buffer.length;
  }

  private _columns(): number {
    return this.display.getColumns() || 80;
  }

  private _cleanup() {
    this._region.removeLayer("prompt");
    this._region.removeLayer("suggestions");
    this._region.off("print", this._onPrint);
    this._resolve = null;
    if (this._dataListener) {
      stopReadingKeys(this._dataListener);
      this._dataListener = null;
    }
  }

  /**
   * Finish ask() with `value`. The prompt line (with `suffix`, e.g. "^C")
   * stays on screen as output, without the suggestions; the cursor ends on
   * the row below it, where the region draws anything it still shows.
   */
  private _submit(value: string, suffix = "") {
    if (this._done) return;
    this._done = true;
    const line = this._promptLine + this._displayText(this._buffer) + suffix;
    const resolve = this._resolve!;
    this._cleanup();
    if (line) {
      this.display.print("\n".repeat(this._prefixRows) + line, { timestamp: false });
    } else {
      this._region.redraw();
    }
    resolve(value.trim());
  }

  private _exit() {
    // Resolve with the EOF sentinel so callers can run workspace cleanup
    // before process.exit().  _submit() handles terminal cursor/clear output,
    // removes the stdin listener, and resolves the promise.
    this._submit("__eof__");
  }

  // ── Autocomplete ──────────────────────────────────────────────────────────

  private _computeMatches(): CommandSuggestion[] {
    if (!this._buffer.startsWith("/")) return [];
    if (this._buffer.slice(1).includes(" ")) return [];
    const query = this._buffer.slice(1).split(/\s+/)[0];
    // query is "" when buffer is exactly "/" — filterCommands("", ...) returns all
    return filterCommands(query, this._commands).slice(0, 5);
  }

  // ── Editing operations (each ends with _redraw) ─────────────────────────────

  private _replaceBuffer(newText: string) {
    this._buffer = newText;
    this._cursor = newText.length;
    this._selectedSuggestion = -1;
    this._redraw();
  }

  private _insert(ch: string) {
    const wasEmpty = this._buffer.length === 0;
    this._buffer = this._buffer.slice(0, this._cursor) + ch + this._buffer.slice(this._cursor);
    this._cursor += ch.length;
    this._selectedSuggestion = -1;
    this._redraw();
    if (wasEmpty) this.emit("firstKeystroke");
  }

  private _deleteBack() {
    if (this._cursor === 0) return;
    const start = this._prevBoundary(this._cursor);
    this._buffer = this._buffer.slice(0, start) + this._buffer.slice(this._cursor);
    this._cursor = start;
    this._selectedSuggestion = -1;
    this._redraw();
  }

  private _deleteForward() {
    if (this._cursor === this._buffer.length) return;
    this._buffer = this._buffer.slice(0, this._cursor) + this._buffer.slice(this._nextBoundary(this._cursor));
    this._selectedSuggestion = -1;
    this._redraw();
  }

  private _moveTo(pos: number) {
    pos = Math.max(0, Math.min(this._buffer.length, pos));
    if (pos === this._cursor) return;
    this._cursor = pos;
    this._redraw();
  }

  private _killToEnd() {
    this._buffer = this._buffer.slice(0, this._cursor);
    this._redraw();
  }

  private _killToStart() {
    this._buffer = this._buffer.slice(this._cursor);
    this._cursor = 0;
    this._redraw();
  }

  private _deleteWord() {
    if (this._cursor === 0) return;
    let pos = this._cursor;
    while (pos > 0 && this._buffer[pos - 1] === " ") pos--;
    while (pos > 0 && this._buffer[pos - 1] !== " ") pos--;
    this._buffer = this._buffer.slice(0, pos) + this._buffer.slice(this._cursor);
    this._cursor = pos;
    this._redraw();
  }

  private _moveWordLeft() {
    let pos = this._cursor;
    while (pos > 0 && this._buffer[pos - 1] === " ") pos--;
    while (pos > 0 && this._buffer[pos - 1] !== " ") pos--;
    this._moveTo(pos);
  }

  private _moveWordRight() {
    let pos = this._cursor;
    while (pos < this._buffer.length && this._buffer[pos] === " ") pos++;
    while (pos < this._buffer.length && this._buffer[pos] !== " ") pos++;
    this._moveTo(pos);
  }

  // Find the buffer position at (targetRow, targetCol), clamping to the
  // nearest reachable position on that row.  Returns -1 if targetRow doesn't
  // exist in the current buffer.
  private _bufPosAtRow(targetRow: number, targetCol: number): number {
    let bestPos = -1;
    let bestColDiff = Infinity;
    const positions = [...Input.graphemes.segment(this._buffer)].map(s => s.index);
    positions.push(this._buffer.length);
    for (const pos of positions) {
      const { row, col } = this._screenPosOf(pos);
      if (row === targetRow) {
        const diff = Math.abs(col - targetCol);
        if (diff < bestColDiff) { bestColDiff = diff; bestPos = pos; }
      } else if (row > targetRow && bestPos !== -1) {
        break; // past target row
      }
    }
    return bestPos;
  }

  private _moveLineUp() {
    const { row, col } = this._screenPosOf(this._cursor);
    if (row === 0) return; // already on top row
    const pos = this._bufPosAtRow(row - 1, col);
    if (pos !== -1) this._moveTo(pos);
  }

  private _moveLineDown() {
    const { row, col } = this._screenPosOf(this._cursor);
    const pos = this._bufPosAtRow(row + 1, col);
    if (pos !== -1) this._moveTo(pos);
    // if row+1 doesn't exist, no-op
  }

  private _stashBuffer() {
    if (!this._buffer) return;
    this._stash = this._buffer;
    this._buffer = "";
    this._cursor = 0;
    this._selectedSuggestion = -1;
    // Printing redraws the prompt, now empty, below the notice.
    this.display.print(c.darkGray("✦ Prompt stashed — will be restored on next submit"));
  }

  private _processTyped(data: string) {
    // Substitute known sequences with placeholder chars before stripping
    data = data.replace(/\x1b\[1;3D/g, "\x1c"); // iTerm2 option+left  → 0x1C
    data = data.replace(/\x1b\[1;3C/g, "\x1d"); // iTerm2 option+right → 0x1D
    data = data.replace(/\x1b\[A/g,    "\x10"); // up arrow             → 0x10
    data = data.replace(/\x1b\[B/g,    "\x11"); // down arrow           → 0x11
    data = data.replace(/\x1b\[D/g,    "\x1e"); // left arrow           → 0x1E
    data = data.replace(/\x1b\[C/g,    "\x1f"); // right arrow          → 0x1F
    data = data.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""); // strip remaining CSI
    data = data.replace(/\x1bb/g,      "\x1c"); // Terminal.app option+left
    data = data.replace(/\x1bf/g,      "\x1d"); // Terminal.app option+right
    data = data.replace(/\x1b./gs, "");          // strip remaining escapes

    for (const ch of data) {
      const code = ch.charCodeAt(0);
      if (ch === "\r" || ch === "\n") {
        const matches = this._computeMatches();
        if (this._selectedSuggestion >= 0 && this._selectedSuggestion < matches.length) {
          this._replaceBuffer("/" + matches[this._selectedSuggestion].name);
        } else if (matches.length > 0) {
          this._replaceBuffer("/" + matches[0].name);
        }
        this._submit(this._buffer);
        return;
      }
      else if (ch === "\x7f" || ch === "\x08")      { this._deleteBack(); }
      else if (ch === "\x03") { if (this._buffer) { this._replaceBuffer(""); } else { this._submit("__ctrl_c__", "^C"); } }
      else if (ch === "\x04") { if (this._buffer) { this._deleteForward(); } else if (this._promptLine) { this._exit(); } }
      else if (ch === "\x01")                       { this._moveTo(0); }                      // ^A
      else if (ch === "\x05")                       { this._moveTo(this._buffer.length); }    // ^E
      else if (ch === "\x0b")                       { this._killToEnd(); }                    // ^K
      else if (ch === "\x15")                       { this._killToStart(); }                  // ^U
      else if (ch === "\x17")                       { this._deleteWord(); }                   // ^W
      else if (ch === "\x10") {                                                                // ↑
        if (this._selectedSuggestion > 0) {
          this._selectedSuggestion--;
          this._redraw();
        } else if (this._selectedSuggestion === 0) {
          this._selectedSuggestion = -1;
          this._redraw();
        } else {
          this._moveLineUp();
        }
      }
      else if (ch === "\x11") {                                                                // ↓
        const matches = this._computeMatches();
        if (matches.length > 0 && this._selectedSuggestion < matches.length - 1) {
          this._selectedSuggestion++;
          this._redraw();
        } else if (matches.length === 0) {
          this._moveLineDown();
        }
      }
      else if (ch === "\x13")                       { this._stashBuffer(); }                  // ^S
      else if (ch === "\x1c")                       { this._moveWordLeft(); }                 // option+←
      else if (ch === "\x1d")                       { this._moveWordRight(); }                // option+→
      else if (ch === "\x1e")                       { this._moveTo(this._prevBoundary(this._cursor)); } // ←
      else if (ch === "\x1f")                       { this._moveTo(this._nextBoundary(this._cursor)); } // →
      else if (ch === "\x09") {                                                                // Tab
        const matches = this._computeMatches();
        if (this._selectedSuggestion >= 0 && this._selectedSuggestion < matches.length) {
          this._replaceBuffer("/" + matches[this._selectedSuggestion].name + " ");
        } else if (matches.length > 0) {
          this._replaceBuffer("/" + matches[0].name + " ");
        }
      }
      else if (code >= 32)                          { this._insert(ch); }
    }
  }

  private _normalizePaste(str: string) {
    return str.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  private _insertPaste(str: string) {
    this._buffer = this._buffer.slice(0, this._cursor) + str + this._buffer.slice(this._cursor);
    this._cursor += str.length;
    this._redraw();
  }

  private _onData(chunk: string) {
    if (this._inPaste) {
      const end = chunk.indexOf("\x1b[201~");
      if (end !== -1) {
        this._pasteBuffer += chunk.slice(0, end);
        this._inPaste = false;
        const normalized = this._normalizePaste(this._pasteBuffer);
        this._pasteBuffer = "";
        this._insertPaste(normalized);
      } else {
        this._pasteBuffer += chunk;
      }
      return;
    }

    const start = chunk.indexOf("\x1b[200~");
    if (start !== -1) {
      this._processTyped(chunk.slice(0, start));
      const rest = chunk.slice(start + 6);
      const end = rest.indexOf("\x1b[201~");
      if (end !== -1) {
        this._insertPaste(this._normalizePaste(rest.slice(0, end)));
      } else {
        this._pasteBuffer = rest;
        this._inPaste = true;
      }
      return;
    }

    this._processTyped(chunk);
  }

}
