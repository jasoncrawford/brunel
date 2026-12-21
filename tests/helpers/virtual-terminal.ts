import stringWidth from "string-width";

/**
 * A minimal terminal emulator for behavioral TUI tests. Interprets the subset
 * of output that our views emit — printable text with auto-wrap at `cols`,
 * \r, \n, \b, and CSI A/B/C/D (cursor moves), K/J (erase), m (SGR, ignored) —
 * so tests can assert on what the user would actually see on screen.
 *
 * Auto-wrap follows xterm semantics: writing into the last column leaves the
 * cursor there in a "pending wrap" state; the wrap happens only when the next
 * printable character arrives, and \r / \n / cursor moves cancel it.
 *
 * Wide characters (CJK, most emoji) occupy two cells. As in xterm, a wide
 * character that doesn't fit in the last column wraps to the next row first.
 *
 * The screen is unbounded downward and never scrolls.
 */
export class VirtualTerminal {
  private grid: string[][] = [[]];
  private row = 0;
  private col = 0;
  private pendingWrap = false;

  constructor(readonly cols: number) {}

  write(data: string): void {
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\x1b" && data[i + 1] === "[") {
        const m = /^\x1b\[([0-9;]*)([A-Za-z])/.exec(data.slice(i));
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

  private ensureRow(r: number): string[] {
    while (this.grid.length <= r) this.grid.push([]);
    return this.grid[r];
  }

  private moveTo(r: number, c: number): void {
    this.row = Math.max(0, r);
    this.col = Math.min(Math.max(0, c), this.cols - 1);
    this.pendingWrap = false;
    this.ensureRow(this.row);
  }

  private print(char: string): void {
    const width = stringWidth(char);
    if (width === 0) return; // combining marks etc.: not modelled
    if (this.pendingWrap) this.moveTo(this.row + 1, 0);
    if (width === 2 && this.col === this.cols - 1) this.moveTo(this.row + 1, 0);
    const row = this.ensureRow(this.row);
    row[this.col] = char;
    if (width === 2) row[this.col + 1] = "";
    const last = this.col + width - 1;
    if (last >= this.cols - 1) { this.col = this.cols - 1; this.pendingWrap = true; }
    else this.col = last + 1;
  }

  private csi(cmd: string, param: string): void {
    const n = param === "" ? 1 : Math.max(1, parseInt(param, 10) || 0);
    switch (cmd) {
      case "A": this.moveTo(this.row - n, this.col); break;
      case "B": this.moveTo(this.row + n, this.col); break;
      case "C": this.moveTo(this.row, this.col + n); break;
      case "D": this.moveTo(this.row, this.col - n); break;
      case "K": this.ensureRow(this.row).length = Math.min(this.ensureRow(this.row).length, this.col); break;
      case "J": {
        this.ensureRow(this.row).length = Math.min(this.grid[this.row].length, this.col);
        this.grid.length = this.row + 1;
        break;
      }
      default: break; // SGR and anything else: no visible effect
    }
  }
}
