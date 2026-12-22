// Bracketed-paste mode (turned on for the session by Display) makes the
// terminal wrap every paste in these markers, so pasted text can be told apart
// from typed keys: a pasted newline is text, not Enter.
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** A run of raw-mode stdin: keys the user typed, or text they pasted. */
export type InputSegment =
  | { type: "typed"; text: string }
  /** Pasted text, markers removed and line endings normalised to "\n". */
  | { type: "paste"; text: string };

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

const CTRL_C = "\x03";

/**
 * Length of the longest proper prefix of `marker` that `text` ends with: the
 * part of `text` that may be the start of a marker completed by a later chunk.
 */
function partialMarkerAtEnd(text: string, marker: string): number {
  for (let n = Math.min(text.length, marker.length - 1); n > 0; n--) {
    if (text.endsWith(marker.slice(0, n))) return n;
  }
  return 0;
}

/**
 * Splits raw-mode stdin into typed input and bracketed pastes. Stateful, so a
 * paste, or one of its markers, split across chunks is still recognised.
 * Every view that reads stdin (`Input`, `Picker`) decodes it here, so they
 * agree on what counts as a paste.
 *
 * Typed input ending in what may be the first part of a start marker is held
 * back until the next chunk shows whether it is. A chunk that is a lone ESC is
 * never held: it is the Escape key.
 *
 * A ^C while a paste is unfinished abandons the paste and is passed on as
 * typed input, so a lost end marker can never leave input dead.
 */
export class PasteDecoder {
  /** Text of a paste whose end marker hasn't arrived yet; null outside a paste. */
  private pending: string | null = null;
  /** Typed input held back because it may be the start of a paste marker. */
  private held = "";

  /** Drops any unfinished paste or held-back input. */
  reset(): void {
    this.pending = null;
    this.held = "";
  }

  feed(chunk: string): InputSegment[] {
    const segments: InputSegment[] = [];
    let rest = this.held + chunk;
    this.held = "";
    while (rest) {
      if (this.pending !== null) {
        // Search the joined text, so a marker split across chunks is found.
        const text = this.pending + rest;
        const end = text.indexOf(PASTE_END, Math.max(0, this.pending.length - PASTE_END.length + 1));
        if (end === -1) {
          const ctrlC = rest.indexOf(CTRL_C);
          if (ctrlC !== -1) {
            this.pending = null;
            rest = rest.slice(ctrlC);
            continue;
          }
          this.pending = text;
          break;
        }
        segments.push({ type: "paste", text: normalizeNewlines(text.slice(0, end)) });
        this.pending = null;
        rest = text.slice(end + PASTE_END.length);
      } else {
        const start = rest.indexOf(PASTE_START);
        if (start === -1) {
          const partial = rest === "\x1b" ? 0 : partialMarkerAtEnd(rest, PASTE_START);
          const typed = rest.slice(0, rest.length - partial);
          if (typed) segments.push({ type: "typed", text: typed });
          this.held = rest.slice(typed.length);
          break;
        }
        if (start > 0) segments.push({ type: "typed", text: rest.slice(0, start) });
        this.pending = "";
        rest = rest.slice(start + PASTE_START.length);
      }
    }
    return segments;
  }
}
