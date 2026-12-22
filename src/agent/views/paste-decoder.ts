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

/**
 * Splits raw-mode stdin into typed input and bracketed pastes. Stateful, so a
 * paste whose end marker arrives in a later chunk is joined into one segment.
 * Every view that reads stdin (`Input`, `Picker`) decodes it here, so they
 * agree on what counts as a paste.
 */
export class PasteDecoder {
  /** Text of a paste whose end marker hasn't arrived yet; null outside a paste. */
  private pending: string | null = null;

  /** Drops any unfinished paste. */
  reset(): void {
    this.pending = null;
  }

  feed(chunk: string): InputSegment[] {
    const segments: InputSegment[] = [];
    let rest = chunk;
    while (rest) {
      if (this.pending !== null) {
        const end = rest.indexOf(PASTE_END);
        if (end === -1) {
          this.pending += rest;
          break;
        }
        segments.push({ type: "paste", text: normalizeNewlines(this.pending + rest.slice(0, end)) });
        this.pending = null;
        rest = rest.slice(end + PASTE_END.length);
      } else {
        const start = rest.indexOf(PASTE_START);
        if (start === -1) {
          segments.push({ type: "typed", text: rest });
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
