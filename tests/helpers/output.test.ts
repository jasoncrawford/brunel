import { describe, it, expect, vi, afterEach } from "vitest";
import { captureOutput } from "./output.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("captureOutput", () => {
  it("returns what fn wrote to stdout and console.log, in order", () => {
    const output = captureOutput(() => {
      process.stdout.write("\x1b[1mbold\x1b[0m ");
      console.log("logged");
    });
    expect(output).toBe("\x1b[1mbold\x1b[0m logged\n");
  });

  it("restores its own spies but leaves the test's other mocks in place", () => {
    const writeBefore = process.stdout.write;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    captureOutput(() => {});
    expect(process.stdout.write).toBe(writeBefore);
    console.error("still mocked");
    expect(errorSpy).toHaveBeenCalledWith("still mocked");
  });

  it("restores its spies when fn throws", () => {
    const writeBefore = process.stdout.write;
    expect(() => captureOutput(() => { throw new Error("boom"); })).toThrow("boom");
    expect(process.stdout.write).toBe(writeBefore);
  });
});
