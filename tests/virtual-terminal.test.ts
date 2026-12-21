import { describe, it, expect } from "vitest";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

describe("VirtualTerminal.resize()", () => {
  it("reflow: narrowing re-wraps a long line and keeps the cursor on the same character", () => {
    const t = new VirtualTerminal(10);
    t.write("abcdefghij12345\r\nnext");
    t.resize(5);
    expect(t.lines()).toEqual(["abcde", "fghij", "12345", "next"]);
    expect(t.cursor()).toEqual({ row: 3, col: 4 });
  });

  it("reflow: widening rejoins auto-wrapped rows but not hard line breaks", () => {
    const t = new VirtualTerminal(5);
    t.write("abcdefghij12\r\nxy");
    t.resize(20);
    expect(t.lines()).toEqual(["abcdefghij12", "xy"]);
    expect(t.cursor()).toEqual({ row: 1, col: 2 });
  });

  it("truncate: narrowing cuts rows off and leaves row positions alone", () => {
    const t = new VirtualTerminal(10);
    t.write("abcdefghij12\r\nnext");
    t.resize(4, "truncate");
    expect(t.lines()).toEqual(["abcd", "12", "next"]);
    expect(t.cursor()).toEqual({ row: 2, col: 3 });
  });

  it("ignores private-mode sequences like cursor show/hide", () => {
    const t = new VirtualTerminal(10);
    t.write("\x1b[?25lhi\x1b[?25h");
    expect(t.lines()).toEqual(["hi"]);
  });
});

describe("VirtualTerminal.resize() with wide characters", () => {
  it("reflow never splits a wide character across rows", () => {
    const t = new VirtualTerminal(10);
    t.write("abcd漢字かな");
    t.resize(5);
    expect(t.lines()).toEqual(["abcd", "漢字", "かな"]);
  });
});
