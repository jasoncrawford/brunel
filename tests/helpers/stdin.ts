/**
 * A fake `process.stdin` for tests of code that reads keys (prompts, pickers).
 * Push keystrokes to it with `stdin.push(...)` (delivered to "data" listeners
 * synchronously) or `stdin.write(...)` (delivered on a later tick).
 */
import { PassThrough } from "stream";
import { vi } from "vitest";

/** A utf8 stream with a no-op `setRawMode`, standing in for a tty's stdin. */
function makeStdin(): PassThrough {
  const stream = new PassThrough();
  stream.setEncoding("utf8");
  (stream as PassThrough & { setRawMode: unknown }).setRawMode = vi.fn();
  return stream;
}

/**
 * Replaces `process.stdin` with a fake one until `restore()` is called. For
 * suites that install it in `beforeEach` and restore it in `afterEach`.
 */
export function installFakeStdin(): { stdin: PassThrough; restore: () => void } {
  const original = process.stdin;
  const stdin = makeStdin();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  return {
    stdin,
    restore() {
      Object.defineProperty(process, "stdin", { value: original, configurable: true });
    },
  };
}

/** Runs `fn` with a fake `process.stdin`, restoring the real one when it settles. */
export async function withFakeStdin(fn: (stdin: PassThrough) => Promise<void>): Promise<void> {
  const { stdin, restore } = installFakeStdin();
  try {
    await fn(stdin);
  } finally {
    restore();
  }
}
