/**
 * Polls until `predicate` returns true, yielding to the event loop between
 * checks. For state that changes as a side effect of I/O the test can't hook
 * into directly; prefer a spy-based wait (`./spy.js`) when there is a method
 * to watch.
 */
export async function waitUntil(predicate: () => boolean): Promise<void> {
  while (!predicate()) {
    await new Promise(r => setImmediate(r));
  }
}
