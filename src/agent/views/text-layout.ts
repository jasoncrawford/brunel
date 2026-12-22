import stringWidth from "string-width";

// Terminal text measurement and layout. Pure functions, shared by every view
// that has to know how many columns or rows a string takes on screen.
//
// All of them walk the text grapheme by grapheme (so a multi-code-point emoji
// or a combining accent is never split), measure with string-width (wide
// characters such as CJK and most emoji take two columns), and treat ANSI
// escape sequences as taking no space.

/** A position on screen, relative to the row the text starts on. */
export interface ScreenPos {
  row: number;
  col: number;
}

export interface TextLayout {
  /** Rows the text occupies. */
  rows: number;
  /**
   * Where the cursor is after writing `text.slice(0, offset)`. An offset
   * inside a grapheme or escape sequence is treated as the start of it. After
   * a row that is exactly full, `col` equals the terminal width: the
   * terminal's pending-wrap state, where the cursor sits on the last column
   * and the next character wraps.
   */
  positionOf(offset: number): ScreenPos;
}

/** Terminal columns `text` takes. */
export function displayWidth(text: string): number {
  return stringWidth(text);
}

/** Pads `text` with spaces on the right to `width` columns. Text already that wide is unchanged. */
export function padEnd(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

/**
 * Cuts `text` to at most `width` columns. When it has to cut, `ellipsis` is
 * appended and counts towards the width. Escape sequences are kept.
 */
export function truncate(text: string, width: number, ellipsis = ""): string {
  if (displayWidth(text) <= width) return text;
  const room = width - displayWidth(ellipsis);
  if (room < 0) return "";
  let out = "", used = 0, full = false;
  for (const token of tokens(text)) {
    if (token.ansi) { out += token.text; continue; }
    if (full) continue;
    const w = stringWidth(token.text);
    if (used + w > room) { full = true; continue; }
    out += token.text;
    used += w;
  }
  return out + ellipsis;
}

/**
 * Splits `text` into lines of at most `width` columns, breaking anywhere
 * (not at word boundaries) and at embedded newlines. A wide character that
 * would straddle the edge starts the next line. Escape sequences stay with the
 * text that follows them.
 */
export function hardWrap(text: string, width: number): string[] {
  const lines = [""];
  let used = 0;
  for (const token of tokens(text)) {
    if (token.ansi) { lines[lines.length - 1] += token.text; continue; }
    if (isNewline(token.text)) { lines.push(""); used = 0; continue; }
    const w = stringWidth(token.text);
    if (used > 0 && used + w > width) { lines.push(""); used = 0; }
    lines[lines.length - 1] += token.text;
    used += w;
  }
  return lines;
}

/**
 * Lays `text` out as the terminal would when it is written starting at column
 * `startCol` of a terminal `cols` wide, with auto-wrap: wide characters take
 * two columns, one that would start in the last column moves to the next row,
 * and a row that is exactly full leaves the cursor in the pending-wrap state
 * (the wrap happens only when the next character arrives). `\r` returns to
 * column 0 and `\n` starts a new row at column 0.
 */
export function layout(text: string, startCol: number, cols: number): TextLayout {
  // ends[i] is the text offset where the i-th token ends; positions[i] is
  // the cursor position after it.
  const ends: number[] = [0];
  const positions: ScreenPos[] = [{ row: 0, col: startCol }];
  let row = 0, col = startCol, pendingWrap = false;
  for (const token of tokens(text)) {
    if (!token.ansi) {
      if (token.text === "\r") { col = 0; pendingWrap = false; }
      else if (isNewline(token.text)) { row++; col = 0; pendingWrap = false; }
      else {
        const w = stringWidth(token.text);
        if (w > 0) {
          if (pendingWrap) { row++; col = 0; pendingWrap = false; }
          if (col > 0 && col + w > cols) { row++; col = 0; }
          col += w;
          if (col >= cols) { col = cols; pendingWrap = true; }
        }
      }
    }
    ends.push(token.index + token.text.length);
    positions.push({ row, col });
  }
  return {
    rows: row + 1,
    positionOf(offset: number): ScreenPos {
      // Last token that ends at or before `offset`.
      let lo = 0, hi = ends.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (ends[mid] <= offset) lo = mid; else hi = mid - 1;
      }
      return { ...positions[lo] };
    },
  };
}

const graphemes = new Intl.Segmenter();

// ── Grapheme boundaries ───────────────────────────────────────────────────────
// For plain text being edited (no escape sequences): the offsets a cursor may
// sit at, so that moving or deleting never splits a grapheme.

/** Every grapheme boundary in `text`, in order, from 0 to `text.length`. */
export function graphemeBoundaries(text: string): number[] {
  const boundaries = [...graphemes.segment(text)].map(s => s.index);
  boundaries.push(text.length);
  return boundaries;
}

/** The last grapheme boundary before `pos` (0 if none). */
export function prevGraphemeBoundary(text: string, pos: number): number {
  let prev = 0;
  for (const { index } of graphemes.segment(text)) {
    if (index >= pos) break;
    prev = index;
  }
  return prev;
}

/** The first grapheme boundary after `pos` (`text.length` if none). */
export function nextGraphemeBoundary(text: string, pos: number): number {
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > pos) return index + segment.length;
  }
  return text.length;
}

// ── Tokenizing ────────────────────────────────────────────────────────────────

interface Token {
  /** Offset of the token in the original text. */
  index: number;
  text: string;
  /** True for an escape sequence, false for a grapheme. */
  ansi: boolean;
}

// CSI sequences (colors, cursor moves, erases), OSC sequences (hyperlinks,
// titles) and other two-byte escapes.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function isNewline(segment: string): boolean {
  return segment === "\n" || segment === "\r\n";
}

/** The text as escape sequences and graphemes, in order. */
function* tokens(text: string): Generator<Token> {
  let last = 0;
  for (const match of text.matchAll(ANSI)) {
    yield* graphemesOf(text.slice(last, match.index), last);
    yield { index: match.index, text: match[0], ansi: true };
    last = match.index + match[0].length;
  }
  yield* graphemesOf(text.slice(last), last);
}

function* graphemesOf(chunk: string, base: number): Generator<Token> {
  for (const { segment, index } of graphemes.segment(chunk)) {
    yield { index: base + index, text: segment, ansi: false };
  }
}
