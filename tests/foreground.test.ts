import { describe, it, expect } from "vitest";
import { Foreground, CancelledError, claimKeys } from "../src/agent/views/interrupt.js";

/** An operation that runs until its signal aborts, then rejects with the abort reason. */
function slowOp(signal: AbortSignal): Promise<string> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("Foreground", () => {
  it("^C aborts the running operation, resolves undefined, and leaves no stdin listener behind", async () => {
    const fg = new Foreground();
    const before = process.stdin.listenerCount("data");
    let seen: AbortSignal | undefined;
    const p = fg.run(signal => { seen = signal; return slowOp(signal); });
    expect(fg.isRunning).toBe(true);
    process.stdin.emit("data", "\x03");
    await expect(p).resolves.toBeUndefined();
    expect(seen!.aborted).toBe(true);
    expect(seen!.reason).toBeInstanceOf(CancelledError);
    expect(fg.isRunning).toBe(false);
    expect(process.stdin.listenerCount("data")).toBe(before);
  });

  it("returns the operation's result when it completes", async () => {
    const fg = new Foreground();
    await expect(fg.run(async () => 42)).resolves.toBe(42);
  });

  it("treats a CancelledError thrown by the operation (e.g. a declined confirmation) as cancellation", async () => {
    const fg = new Foreground();
    await expect(fg.run(async () => { throw new CancelledError(); })).resolves.toBeUndefined();
  });

  it("rethrows other errors", async () => {
    const fg = new Foreground();
    await expect(fg.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  });

  it("rethrows an ordinary error even if thrown after ^C (it isn't the cancellation)", async () => {
    const fg = new Foreground();
    const p = fg.run(signal => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("removal failed")), { once: true });
    }));
    process.stdin.emit("data", "\x03");
    await expect(p).rejects.toThrow("removal failed");
  });

  it("does not act on ^C while a prompt or picker has claimed the keys", async () => {
    const fg = new Foreground();
    let seen: AbortSignal | undefined;
    const p = fg.run(signal => { seen = signal; return slowOp(signal); });
    const release = claimKeys();
    process.stdin.emit("data", "\x03");
    expect(seen!.aborted).toBe(false);
    release();
    release(); // idempotent
    process.stdin.emit("data", "\x03");
    await p;
    expect(seen!.aborted).toBe(true);
  });

  it("a picker that releases its claim on the same ^C doesn't also abort the operation", async () => {
    const fg = new Foreground();
    let seen: AbortSignal | undefined;
    const p = fg.run(signal => { seen = signal; return slowOp(signal); });
    // A picker opened during the operation, which closes on ^C.
    const release = claimKeys();
    const onData = (chunk: string) => { if (chunk.includes("\x03")) { release(); process.stdin.off("data", onData); } };
    process.stdin.on("data", onData);
    process.stdin.emit("data", "\x03");
    expect(seen!.aborted).toBe(false);
    fg.interrupt();
    await p;
  });

  it("ignores ^C when nothing is running", () => {
    const fg = new Foreground();
    const before = process.stdin.listenerCount("data");
    process.stdin.emit("data", "\x03");
    expect(process.stdin.listenerCount("data")).toBe(before);
    expect(fg.interrupt()).toBe(false);
  });

  it("interrupt() aborts the running operation", async () => {
    const fg = new Foreground();
    const p = fg.run(slowOp);
    expect(fg.interrupt()).toBe(true);
    await expect(p).resolves.toBeUndefined();
  });

  it("a nested run shares the outer operation's signal", async () => {
    const fg = new Foreground();
    const before = process.stdin.listenerCount("data");
    let inner: AbortSignal | undefined;
    let outer: AbortSignal | undefined;
    let innerDone!: () => void;
    const innerDoneP = new Promise<void>(r => { innerDone = r; });
    const p = fg.run(async signal => {
      outer = signal;
      await fg.run(async s => { inner = s; });
      expect(process.stdin.listenerCount("data")).toBe(before + 1);
      innerDone();
      return slowOp(signal);
    });
    await innerDoneP;
    expect(inner).toBe(outer);
    process.stdin.emit("data", "\x03");
    await p;
    expect(process.stdin.listenerCount("data")).toBe(before);
  });
});
