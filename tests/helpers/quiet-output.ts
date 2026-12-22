import { beforeEach, onTestFailed } from "vitest";

/**
 * Hide what the code under test writes straight to `process.stdout` and
 * `process.stderr` (e.g. `Display`'s output and status bars), unless
 * BRUNEL_TEST_LOGS is set. Vitest's `silent: "passed-only"` covers `console.*`
 * but not direct writes, so this does the same for them: each test's writes
 * are buffered, and replayed to the real stream only if the test fails.
 *
 * The streams' `write` is replaced by plain assignment, not `vi.spyOn`, so a
 * test's `vi.restoreAllMocks()` doesn't undo it; a test that spies on
 * `process.stdout.write` (e.g. `captureScreen()`) wraps the buffering write
 * and restores it afterwards. Writes outside a test (module load, `beforeAll`)
 * are discarded.
 */
export function quietDirectOutput(): void {
  if (process.env.BRUNEL_TEST_LOGS) return;

  let buffered: Array<[NodeJS.WriteStream, string | Uint8Array]> = [];
  const realWrites = new Map<NodeJS.WriteStream, NodeJS.WriteStream["write"]>();

  for (const stream of [process.stdout, process.stderr]) {
    realWrites.set(stream, stream.write.bind(stream));
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      buffered.push([stream, chunk]);
      const callback = rest.find((arg) => typeof arg === "function") as (() => void) | undefined;
      if (callback) queueMicrotask(callback);
      return true;
    }) as NodeJS.WriteStream["write"];
  }

  beforeEach(() => {
    buffered = [];
    onTestFailed(() => {
      for (const [stream, chunk] of buffered) realWrites.get(stream)!(chunk);
      buffered = [];
    });
  });
}
