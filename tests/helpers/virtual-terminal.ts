import stringWidth from "string-width";

/**
 * A minimal terminal emulator for behavioral TUI tests. Interprets the subset
 * of output that our views emit — printable text with auto-wrap at `cols`,
 * \r, \n, \b, and CSI A/B/C/D (cursor moves), K/J (erase), m (SGR) — so tests
 * can assert on what the user would actually see on screen.
 *
 * Of SGR, the foreground and background colours are modelled (see
 * foreground() and background()); other attributes are ignored. As in xterm,
 * \x1b[K and \x1b[J fill the erased cells with the current background
 * ("background colour erase"), so a coloured row stays coloured past any text
 * later written over it until it is erased again with the default background.
 *
 * Auto-wrap follows xterm semantics: writing into the last column leaves the
 * cursor there in a "pending wrap" state; the wrap happens only when the next
 * printable character arrives, and \r / \n / cursor moves cancel it.
 *
 * Wide characters (CJK, most emoji) occupy two cells. As in xterm, a wide
 * character that doesn't fit in the last column wraps to the next row first.
 *
 * The screen is unbounded downward and never scrolls.
 *
 * resize() models the two ways real terminals handle a width change:
 * - "reflow" (iTerm2, Terminal.app, VS Code, kitty, …): rows joined by
 *   auto-wrap are treated as one logical line and re-wrapped at the new width;
 *   the cursor stays on the same character of its logical line.
 * - "truncate" (classic xterm): rows stay put; narrowing cuts off cells
 *   beyond the new width.
 */
export class VirtualTerminal {
  private grid: string[][] = [[]];
  /** wrapped[r] is true when row r continues row r-1 via auto-wrap. */
  private wrapped: boolean[] = [false];
  /** bgGrid[r][c] is the background of cell (r, c); a hole means "same as tailBg[r]". */
  private bgGrid: (string | null)[][] = [[]];
  /** Background of row r's cells past its explicitly written ones (set by erasing). */
  private tailBg: (string | null)[] = [null];
  /** fgGrid[r][c] is the foreground of the character in cell (r, c). */
  private fgGrid: (string | null)[][] = [[]];
  /** Current SGR background, e.g. "48;5;22"; null for the default. */
  private bg: string | null = null;
  /** Current SGR foreground, e.g. "90" or "38;5;246"; null for the default. */
  private fg: string | null = null;
  private row = 0;
  private col = 0;
  private pendingWrap = false;

  constructor(private _cols: number) {}

  get cols(): number { return this._cols; }

  write(data: string): void {
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\x1b" && data[i + 1] === "[") {
        const m = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(data.slice(i));
        if (!m) { i++; continue; }
        this.csi(m[2], m[1]);
        i += m[0].length;
        continue;
      }
      const cp = data.codePointAt(i)!;
      const char = String.fromCodePoint(cp);
      i += char.length;
      if (char === "\r") { this.col = 0; this.pendingWrap = false; }
      else if (char === "\n") { this.moveTo(this.row + 1, this.col); }
      else if (char === "\b") { this.moveTo(this.row, Math.max(0, this.col - 1)); }
      else if (cp >= 32) this.print(char);
    }
  }

  /** Change the terminal width, reflowing wrapped lines or truncating rows. */
  resize(cols: number, mode: "reflow" | "truncate" = "reflow"): void {
    if (mode === "truncate") {
      for (const r of this.grid) if (r.length > cols) r.length = cols;
      for (const r of this.bgGrid) if (r.length > cols) r.length = cols;
      for (const r of this.fgGrid) if (r.length > cols) r.length = cols;
      this._cols = cols;
      this.col = Math.min(this.col, cols - 1);
      this.pendingWrap = false;
      return;
    }

    const oldCols = this._cols;
    // Group rows into logical lines (a row that isn't a wrap continuation starts one).
    // Erased-cell backgrounds (tailBg) don't survive a reflow: only the
    // backgrounds of cells that were printed are carried over.
    type Colours = (string | null)[];
    const logical: { cells: string[]; bgs: Colours; fgs: Colours; cursorOffset: number | null }[] = [];
    for (let r = 0; r < this.grid.length; r++) {
      if (r === 0 || !this.wrapped[r]) logical.push({ cells: [], bgs: [], fgs: [], cursorOffset: null });
      const line = logical[logical.length - 1];
      const rowStart = line.cells.length;
      const cells = Array.from({ length: oldCols }, (_, c) => this.grid[r][c] ?? " ");
      line.cells.push(...cells);
      line.bgs.push(...Array.from({ length: oldCols }, (_, c) => this.grid[r][c] === undefined ? null : this.bgGrid[r][c] ?? null));
      line.fgs.push(...Array.from({ length: oldCols }, (_, c) => this.fgGrid[r][c] ?? null));
      if (r === this.row) line.cursorOffset = rowStart + this.col + (this.pendingWrap ? 1 : 0);
    }

    const grid: string[][] = [];
    const bgGrid: (string | null)[][] = [];
    const fgGrid: (string | null)[][] = [];
    const wrapped: boolean[] = [];
    for (const line of logical) {
      let len = line.cells.length;
      while (len > 0 && line.cells[len - 1] === " " && line.bgs[len - 1] === null) len--;
      // Lay the cells out at the new width. A wide character (a cell followed
      // by its "" continuation) that would straddle the edge moves to the next row.
      const start = grid.length;
      let r = 0, c = 0;
      const place = (cell: string, i: number) => {
        if (c === cols) { r++; c = 0; }
        while (grid.length <= start + r) { grid.push([]); bgGrid.push([]); fgGrid.push([]); wrapped.push(grid.length - 1 > start); }
        bgGrid[start + r][c] = line.bgs[i];
        fgGrid[start + r][c] = line.fgs[i];
        grid[start + r][c++] = cell;
      };
      let cursorPos: { row: number; col: number } | null = null;
      for (let i = 0; i < len; i++) {
        if (i === line.cursorOffset) cursorPos = c === cols ? { row: r + 1, col: 0 } : { row: r, col: c };
        const cell = line.cells[i];
        if (cell === "") continue; // continuation: placed with its wide character
        if (line.cells[i + 1] === "" && c === cols - 1) { r++; c = 0; }
        place(cell, i);
        if (line.cells[i + 1] === "") place("", i);
      }
      if (grid.length === start) { grid.push([]); bgGrid.push([]); fgGrid.push([]); wrapped.push(false); }
      if (line.cursorOffset !== null) {
        if (!cursorPos) {
          // Cursor past the line's content: keep its offset beyond the last character.
          const offset = r * cols + c + (line.cursorOffset - len);
          cursorPos = { row: Math.floor(offset / cols), col: offset % cols };
        }
        while (grid.length <= start + cursorPos.row) { grid.push([]); bgGrid.push([]); fgGrid.push([]); wrapped.push(true); }
        this.row = start + cursorPos.row;
        this.col = cursorPos.col;
      }
    }
    this.grid = grid;
    this.bgGrid = bgGrid;
    this.fgGrid = fgGrid;
    this.tailBg = grid.map(() => null);
    this.wrapped = wrapped;
    this._cols = cols;
    this.pendingWrap = false;
  }

  /** Visible screen contents, one string per row, trailing blank rows dropped. */
  lines(): string[] {
    // Continuation cells of wide characters hold "" so they add nothing to the text.
    const out = this.grid.map(r => Array.from(r, c => c ?? " ").join("").trimEnd());
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return out;
  }

  /** Visible screen contents as a single string (rows joined with \n). */
  text(): string {
    return this.lines().join("\n");
  }

  /**
   * The background colour of cell (row, col) as its SGR parameters
   * (e.g. "48;5;22" or "41"), or null for the default background.
   */
  background(row: number, col: number): string | null {
    if (row >= this.grid.length) return null;
    const bg = this.bgGrid[row][col];
    return bg !== undefined ? bg : this.tailBg[row];
  }

  /**
   * The foreground colour of the character in cell (row, col) as its SGR
   * parameters (e.g. "90" or "38;5;246"), or null for the default.
   */
  foreground(row: number, col: number): string | null {
    return this.fgGrid[row]?.[col] ?? null;
  }

  /** Whether row `row` continues the row above it via auto-wrap (the terminal wrapped it, not a line break). */
  isWrapped(row: number): boolean {
    return this.wrapped[row] ?? false;
  }

  /** Current cursor position. */
  cursor(): { row: number; col: number } {
    return { row: this.row, col: this.col };
  }

  private ensureRow(r: number): string[] {
    while (this.grid.length <= r) {
      this.grid.push([]);
      this.bgGrid.push([]);
      this.fgGrid.push([]);
      this.tailBg.push(null);
      this.wrapped.push(false);
    }
    return this.grid[r];
  }

  private moveTo(r: number, c: number): void {
    this.row = Math.max(0, r);
    this.col = Math.min(Math.max(0, c), this._cols - 1);
    this.pendingWrap = false;
    this.ensureRow(this.row);
  }

  private print(char: string): void {
    const width = stringWidth(char);
    if (width === 0) return; // combining marks etc.: not modelled
    if (this.pendingWrap) this.softWrap();
    if (width === 2 && this.col === this._cols - 1) this.softWrap();
    const row = this.ensureRow(this.row);
    const bgRow = this.bgGrid[this.row];
    // Cells skipped over keep the background they had as part of the tail.
    for (let c = bgRow.length; c < this.col; c++) bgRow[c] = this.tailBg[this.row];
    row[this.col] = char;
    const fgRow = this.fgGrid[this.row];
    bgRow[this.col] = this.bg;
    fgRow[this.col] = this.fg;
    if (width === 2) { row[this.col + 1] = ""; bgRow[this.col + 1] = this.bg; fgRow[this.col + 1] = this.fg; }
    const last = this.col + width - 1;
    if (last >= this._cols - 1) { this.col = this._cols - 1; this.pendingWrap = true; }
    else this.col = last + 1;
  }

  /** Auto-wrap to the start of the next row, marking it as a continuation. */
  private softWrap(): void {
    this.moveTo(this.row + 1, 0);
    this.wrapped[this.row] = true;
  }

  /** Erase from the cursor to the end of its row, filling with the current background. */
  private eraseLine(): void {
    const row = this.ensureRow(this.row);
    const bgRow = this.bgGrid[this.row];
    for (let c = bgRow.length; c < this.col; c++) bgRow[c] = this.tailBg[this.row];
    row.length = Math.min(row.length, this.col);
    bgRow.length = Math.min(bgRow.length, this.col);
    const fgRow = this.fgGrid[this.row];
    fgRow.length = Math.min(fgRow.length, this.col);
    this.tailBg[this.row] = this.bg;
  }

  private sgr(param: string): void {
    const codes = param === "" ? [0] : param.split(";").map(p => parseInt(p, 10) || 0);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 38 || code === 48) {
        // Extended colour: 5;n (256-colour) or 2;r;g;b (truecolour).
        const len = codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
        const colour = codes.slice(i, i + 1 + len).join(";");
        if (code === 48) this.bg = colour; else this.fg = colour;
        i += len;
      } else if (code === 0) { this.bg = null; this.fg = null; }
      else if (code === 49) this.bg = null;
      else if (code === 39) this.fg = null;
      else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) this.bg = String(code);
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) this.fg = String(code);
    }
  }

  private csi(cmd: string, param: string): void {
    if (param.startsWith("?")) return; // private modes (cursor show/hide): no visible effect
    if (cmd === "m") { this.sgr(param); return; }
    const n = param === "" ? 1 : Math.max(1, parseInt(param, 10) || 0);
    switch (cmd) {
      case "A": this.moveTo(this.row - n, this.col); break;
      case "B": this.moveTo(this.row + n, this.col); break;
      case "C": this.moveTo(this.row, this.col + n); break;
      case "D": this.moveTo(this.row, this.col - n); break;
      case "K": this.eraseLine(); break;
      case "J": {
        this.eraseLine();
        if (this.col === 0) this.wrapped[this.row] = false;
        this.grid.length = this.row + 1;
        this.bgGrid.length = this.row + 1;
        this.fgGrid.length = this.row + 1;
        this.tailBg.length = this.row + 1;
        this.wrapped.length = this.row + 1;
        break;
      }
      default: break; // anything else: no visible effect
    }
  }
}
