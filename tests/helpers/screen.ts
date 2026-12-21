import { vi } from "vitest";
import { VirtualTerminal } from "./virtual-terminal.js";

/**
 * Route everything the code under test writes to the terminal —
 * `process.stdout.write` and `console.log` — into a fresh VirtualTerminal, so
 * a test can assert on the resulting screen rather than on escape sequences.
 *
 * Like a real tty (whose output processing stays on in raw mode), "\n" is
 * written as "\r\n". Undo with `vi.restoreAllMocks()`.
 */
export function captureScreen(cols: number): VirtualTerminal {
  const term = new VirtualTerminal(cols);
  const write = (s: string) => term.write(s.replace(/\n/g, "\r\n"));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    write(String(chunk));
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    write(args.join(" ") + "\n");
  });
  return term;
}

/**
 * Snapshot the screen text after every write to `term` from now on. Use it
 * to catch what a user sees only briefly, such as a status bar being erased
 * and redrawn (flicker), which the final screen alone can't show.
 */
export function recordFrames(term: VirtualTerminal): string[] {
  const frames: string[] = [];
  const write = term.write.bind(term);
  term.write = (data: string) => { write(data); frames.push(term.text()); };
  return frames;
}
