/**
 * ^C handling for long-running steps that run while no prompt is listening.
 * Stdin is in raw mode, so ^C arrives as a \x03 byte rather than SIGINT.
 */

/** Call `onInterrupt` whenever ^C is typed. Returns a function that stops listening. */
export function onCtrlC(onInterrupt: () => void): () => void {
  const onData = (chunk: Buffer | string) => {
    if (String(chunk).includes("\x03")) onInterrupt();
  };
  process.stdin.on("data", onData);
  return () => { process.stdin.removeListener("data", onData); };
}

/** Run `fn` with a signal that aborts when ^C is typed, listening only while `fn` runs. */
export async function withCtrlCAbort<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const stop = onCtrlC(() => ac.abort());
  try {
    return await fn(ac.signal);
  } finally {
    stop();
  }
}
