import { hardWrap, layout, truncate } from "./text-layout.js";

// ── Frames ───────────────────────────────────────────────────────────────────

/**
 * How a line that is too wide for the terminal is fitted:
 * - "truncate" (default): cut to the terminal width minus one.
 * - "hard": broken into rows of at most the terminal width minus one.
 * - "terminal": written as is and left for the terminal to wrap, so copying
 *   it gives one unbroken line. Its rows and the cursor position within it
 *   are predicted by `layout()`.
 *
 * Either of the first two leaves every row short of the last column, so the
 * terminal never auto-wraps it and it takes exactly one row.
 */
export type Wrap = "truncate" | "hard" | "terminal";

export type FrameLine = string | { text: string; wrap: Wrap };

export interface Frame {
  lines: FrameLine[];
  /**
   * Where to put the cursor: `offset` into the text of `lines[line]`. The
   * cursor is shown when a frame supplies one, and hidden otherwise.
   */
  cursor?: { line: number; offset: number };
}

/**
 * The layers of the region, top to bottom. A blank separator row is drawn
 * above the status layer whenever it has lines.
 */
export const LAYERS = ["prompt", "suggestions", "status"] as const;
export type Layer = typeof LAYERS[number];

export type RenderFn = () => Frame;

// ── LiveRegion ───────────────────────────────────────────────────────────────

/** A line as it was written: the text sent to the terminal and how it was fitted. */
/** A written row and a text offset in it. */
interface CursorLine {
  index: number;
  offset: number;
}

interface WrittenRow {
  text: string;
  terminalWrapped: boolean;
}

/**
 * The single owner of the bottom of the screen. Components register a render
 * function per layer; the region stacks their frames, erases what it last
 * drew and redraws, with one `process.stdout.write` per frame. A frame
 * identical to the last one is not written at all.
 *
 * Output printed above the region goes through `printAbove()`, which erases
 * the region, writes the output and redraws below it.
 *
 * When nothing in the frame supplies a cursor, the cursor is parked, hidden,
 * at the start of the region's first row.
 */
export class LiveRegion {
  private readonly _layers = new Map<Layer, RenderFn>();
  /** The rows last written, or [] when nothing of ours is on screen. */
  private _drawn: WrittenRow[] = [];
  /** Identifies the frame last written, for skipping unchanged frames. */
  private _lastKey = "";
  /** The cursor's row and column within the region, as last drawn. */
  private _cursor = { row: 0, col: 0 };
  /** The written row the cursor was placed on and its text offset there (for resize). */
  private _cursorLine: CursorLine | null = null;
  /** Whether the cursor is hidden; null when unknown (nothing drawn yet, or after another view drew). */
  private _cursorHidden: boolean | null = null;
  private _suspended = false;
  private _listening = false;
  private readonly _onResize = () => this._handleResize();

  constructor(private readonly _getColumns: () => number) {}

  /** Register (or replace) the render function of a layer. */
  setLayer(layer: Layer, render: RenderFn): void {
    this._layers.set(layer, render);
  }

  /** Remove a layer. Call `redraw()` afterwards to take it off the screen. */
  removeLayer(layer: Layer): void {
    this._layers.delete(layer);
  }

  /** Render all layers and bring the screen up to date. Writes nothing if the frame is unchanged. */
  redraw(): void {
    if (this._suspended) return;
    const cols = this._getColumns();
    const { rows, cursorLine } = this._compose(cols);
    const draw = this._drawSequence(rows, cursorLine, cols);
    const key = cols + "\0" + draw.text;
    if (key === this._lastKey && rows.length > 0) return;
    const hidden = rows.length > 0 && !cursorLine;
    // An empty frame leaves an unknown cursor state alone: there may be nothing of ours on screen at all.
    const unchanged = hidden === this._cursorHidden || (rows.length === 0 && this._cursorHidden === null);
    const visibility = unchanged ? "" : hidden ? "\x1b[?25l" : "\x1b[?25h";
    const data = this._eraseSequence() + draw.text + visibility;
    if (data) process.stdout.write(data);
    this._drawn = rows;
    this._lastKey = rows.length > 0 ? key : "";
    this._cursor = draw.cursor;
    this._cursorLine = cursorLine;
    if (!unchanged) this._cursorHidden = hidden;
    if (rows.length > 0) this._startListening(); else this._stopListening();
  }

  /**
   * Erase the region, run `write` (which prints output ending in a newline),
   * and redraw the region below the output.
   */
  printAbove(write: () => void): void {
    if (this._suspended) { write(); return; }
    this.erase();
    write();
    this.redraw();
  }

  /**
   * Erase everything the region has drawn, leaving the cursor where its
   * first row was. The next `redraw()` draws from there.
   */
  erase(): void {
    if (this._suspended || this._drawn.length === 0) return;
    process.stdout.write(this._eraseSequence());
    this._forget();
  }

  /**
   * Hand the bottom of the screen to a view that still draws itself (the
   * transitional adapter for Input and Picker). The region stops drawing
   * until `resume()`. It doesn't erase what it drew: Input draws over it.
   * Call `erase()` first if the other view expects a clear screen.
   */
  suspend(): void {
    this._suspended = true;
  }

  /**
   * Take the bottom of the screen back. The view that had it must leave the
   * cursor at the start of a row with nothing below it; the region draws
   * from there on the next `redraw()`.
   */
  resume(): void {
    if (!this._suspended) return;
    this._suspended = false;
    this._forget();
    // The other view may have shown or hidden the cursor.
    this._cursorHidden = null;
  }

  /**
   * The text of the region's status layer, formatted for a view that draws
   * itself (the transitional adapter): a blank separator row and each status
   * line, each preceded by "\r\n". Returns the text and its row count.
   */
  renderStatusRows(): { text: string; rows: number } {
    const cols = this._getColumns();
    const render = this._layers.get("status");
    const lines = render ? render().lines.flatMap(l => fitLine(l, cols)) : [];
    if (lines.length === 0) return { text: "", rows: 0 };
    const all = [{ text: "", terminalWrapped: false }, ...lines];
    return { text: all.map(r => "\r\n" + finishRow(r.text)).join(""), rows: all.length };
  }

  /**
   * Erase everything the region has drawn and show the cursor. Call on every
   * exit path so nothing is left on the command line.
   */
  teardown(): void {
    this.erase();
    process.stdout.write("\x1b[?25h");
    this._cursorHidden = false;
    this._stopListening();
  }

  // ── Composition ─────────────────────────────────────────────────────────

  private _compose(cols: number): { rows: WrittenRow[]; cursorLine: CursorLine | null } {
    const rows: WrittenRow[] = [];
    let cursorLine: CursorLine | null = null;
    for (const name of LAYERS) {
      const render = this._layers.get(name);
      if (!render) continue;
      const frame = render();
      if (frame.lines.length === 0) continue;
      if (name === "status") rows.push({ text: "", terminalWrapped: false });
      frame.lines.forEach((line, i) => {
        const fitted = fitLine(line, cols);
        if (frame.cursor && frame.cursor.line === i && !cursorLine) {
          // The cursor goes on the first written row of this line.
          cursorLine = { index: rows.length, offset: frame.cursor.offset };
        }
        rows.push(...fitted);
      });
    }
    return { rows, cursorLine };
  }

  // ── Drawing ─────────────────────────────────────────────────────────────

  /** The text that writes `rows` from column 0 of the current row and places the cursor. */
  private _drawSequence(
    rows: WrittenRow[],
    cursorLine: CursorLine | null,
    cols: number,
  ): { text: string; cursor: { row: number; col: number } } {
    if (rows.length === 0) return { text: "", cursor: { row: 0, col: 0 } };
    let text = "\r" + rows.map(r => finishRow(r.text)).join("\r\n");
    // Screen row where each written row starts, and the total height.
    const starts: number[] = [];
    let height = 0;
    for (const r of rows) {
      starts.push(height);
      height += r.terminalWrapped ? layout(r.text, 0, cols).rows : 1;
    }
    let target = { row: 0, col: 0 };
    if (cursorLine) {
      const r = rows[cursorLine.index];
      const pos = layout(r.text, 0, cols).positionOf(cursorLine.offset);
      // A cursor in the pending-wrap state is shown on the last column, as the terminal does.
      target = { row: starts[cursorLine.index] + pos.row, col: Math.min(pos.col, cols - 1) };
    }
    const up = height - 1 - target.row;
    if (up > 0) text += `\x1b[${up}A`;
    text += "\r";
    if (target.col > 0) text += `\x1b[${target.col}C`;
    return { text, cursor: target };
  }

  /** Moves from the cursor to the region's first row and erases to the end of the screen. */
  private _eraseSequence(up = this._cursor.row): string {
    if (this._drawn.length === 0) return "";
    return (up > 0 ? `\x1b[${up}A` : "") + "\r\x1b[J";
  }

  private _forget(): void {
    this._drawn = [];
    this._lastKey = "";
    this._cursor = { row: 0, col: 0 };
    this._cursorLine = null;
  }

  // ── Resize ──────────────────────────────────────────────────────────────

  private _startListening(): void {
    if (this._listening) return;
    process.stdout.on("resize", this._onResize);
    this._listening = true;
  }

  private _stopListening(): void {
    if (!this._listening) return;
    process.stdout.off("resize", this._onResize);
    this._listening = false;
  }

  /**
   * Terminals differ on a width change: most reflow wrapped lines to the new
   * width, some leave rows where they were. Neither row count alone is
   * reliable, so move up by the larger of the cursor's row at the old and the
   * new width, erase to the end of the screen and redraw (issue #1343). At
   * worst this also erases a few rows of output above the region.
   */
  private _handleResize(): void {
    if (this._suspended || this._drawn.length === 0) return;
    const cols = this._getColumns();
    const up = Math.max(this._cursor.row, this._cursorRowAt(cols));
    process.stdout.write(this._eraseSequence(up));
    this._forget();
    this.redraw();
  }

  /** The cursor's row within the region if the terminal reflowed what we drew to `cols`. */
  private _cursorRowAt(cols: number): number {
    let row = 0;
    const end = this._cursorLine ? this._cursorLine.index : 0;
    for (let i = 0; i < end; i++) row += layout(this._drawn[i].text, 0, cols).rows;
    if (this._cursorLine) {
      row += layout(this._drawn[end].text, 0, cols).positionOf(this._cursorLine.offset).row;
    }
    return row;
  }
}

// ── Line fitting ─────────────────────────────────────────────────────────────

/** Ends a written row: clear the rest of it (in the line's own background) and reset styles. */
function finishRow(text: string): string {
  return `${text}\x1b[K\x1b[0m`;
}

function fitLine(line: FrameLine, cols: number): WrittenRow[] {
  const { text, wrap } = typeof line === "string" ? { text: line, wrap: "truncate" as const } : line;
  const width = Math.max(1, cols - 1);
  if (wrap === "terminal") return [{ text, terminalWrapped: true }];
  if (wrap === "hard") return hardWrap(text, width).map(t => ({ text: t, terminalWrapped: false }));
  return [{ text: truncate(text.split("\n")[0], width), terminalWrapped: false }];
}
