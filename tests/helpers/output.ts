/**
 * Capturing what the code under test prints, for tests that assert on the
 * text (and styling) of output. To assert on what ends up on screen (cursor
 * movement, erasing, redraws), use `captureScreen()` in `./screen.js` instead.
 */
import { vi } from "vitest";

/** Removes SGR (colour/style) escape codes, leaving the visible text. */
export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * Runs `fn` and returns everything it wrote to `process.stdout` and
 * `console.log`, escape codes included. Only this helper's own spies are
 * restored afterwards; other mocks in the test are left in place.
 */
export function captureOutput(fn: () => void): string {
  let output = "";
  const logSpy = vi.spyOn(console, "log").mockImplementation((s: unknown) => { output += String(s) + "\n"; });
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((s: unknown) => { output += String(s); return true; });
  try {
    fn();
  } finally {
    logSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return output;
}

/**
 * Starts capturing `console.log`, `console.error` and `process.stdout.write`
 * as a list of lines (one per call, trailing newline dropped), for tests that
 * check output line by line across several awaits. Call `restore()` when done.
 */
export function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((s: unknown) => { lines.push(String(s)); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((s: unknown) => { lines.push(String(s)); });
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((s: unknown) => { lines.push(String(s).replace(/\n$/, "")); return true; });
  return {
    lines,
    restore() {
      logSpy.mockRestore();
      errSpy.mockRestore();
      writeSpy.mockRestore();
    },
  };
}
