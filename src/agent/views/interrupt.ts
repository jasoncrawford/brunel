/**
 * ^C handling. Stdin is in raw mode, so ^C arrives as a \x03 byte rather than
 * SIGINT, and exactly one thing acts on each ^C:
 *
 * - a prompt or picker reading keys (it claims them with `claimKeys()` and
 *   handles ^C itself, e.g. "cancel this picker"), otherwise
 * - the `Foreground` operation (command, query, workspace preparation) that the
 *   routing loop is running: ^C aborts its signal.
 */

/**
 * The one way to report that the user cancelled an operation: by ^C (it is
 * the abort reason of a foreground signal) or by declining a confirmation.
 */
export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

// Prompts and pickers currently reading keys. Stdin is process-wide, so this is too.
let keyReaders = 0;

/**
 * Claim the keyboard for a prompt or picker that handles ^C itself, so the
 * foreground operation doesn't also act on it. Returns an (idempotent) release.
 */
export function claimKeys(): () => void {
  keyReaders++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    keyReaders--;
  };
}

type KeyListener = (chunk: string) => void;
const keyClaims = new Map<KeyListener, () => void>();

/** Start reading keys from stdin as a prompt or picker (claims the keys; see claimKeys). */
export function readKeys(listener: KeyListener): void {
  if (keyClaims.has(listener)) return;
  keyClaims.set(listener, claimKeys());
  process.stdin.on("data", listener);
}

/** Stop reading keys started with readKeys(). Safe to call repeatedly. */
export function stopReadingKeys(listener: KeyListener): void {
  process.stdin.removeListener("data", listener);
  keyClaims.get(listener)?.();
  keyClaims.delete(listener);
}

/**
 * Owns ^C while a foreground operation runs: listens to stdin only for the
 * duration of `run()`, and aborts the operation's signal on ^C unless a
 * prompt or picker has claimed the keys.
 */
export class Foreground {
  private current: AbortController | null = null;

  get isRunning(): boolean { return this.current !== null; }

  /**
   * Run `fn` as the foreground operation. Resolves with its result, or with
   * undefined if it was cancelled (it threw CancelledError, e.g. the abort
   * reason after ^C). Other errors propagate, even if thrown after ^C: what
   * counts is the error, not whether the signal aborted. A nested run shares
   * the outer operation's signal.
   */
  async run<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (this.current) return fn(this.current.signal);
    const ac = new AbortController();
    this.current = ac;
    const onData = (chunk: Buffer | string) => {
      if (keyReaders === 0 && String(chunk).includes("\x03")) ac.abort(new CancelledError());
    };
    // Prepended so it sees ^C before any picker opened during the operation
    // handles it (and releases its claim).
    process.stdin.prependListener("data", onData);
    try {
      return await fn(ac.signal);
    } catch (err) {
      if (err instanceof CancelledError) return undefined;
      throw err;
    } finally {
      process.stdin.removeListener("data", onData);
      this.current = null;
    }
  }

  /** Abort the foreground operation, as ^C would. Returns false if none is running. */
  interrupt(): boolean {
    if (!this.current) return false;
    this.current.abort(new CancelledError());
    return true;
  }
}
