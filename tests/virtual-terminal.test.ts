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

describe("VirtualTerminal background colours", () => {
  it("records the background each character was printed with", () => {
    const t = new VirtualTerminal(10);
    t.write("a\x1b[48;5;22mb\x1b[49mc");
    expect([0, 1, 2].map(c => t.background(0, c))).toEqual([null, "48;5;22", null]);
  });

  it("erase-to-end-of-line fills the rest of the row with the current background", () => {
    const t = new VirtualTerminal(10);
    t.write("\x1b[48;5;22mbar\x1b[K\x1b[0m");
    expect(t.background(0, 2)).toBe("48;5;22");
    expect(t.background(0, 9)).toBe("48;5;22");
  });

  it("text written over an erased row keeps the old background past its end", () => {
    const t = new VirtualTerminal(10);
    t.write("\x1b[48;5;22mbar\x1b[K\x1b[0m\rxy");
    expect(t.lines()).toEqual(["xyr"]);
    expect(t.background(0, 1)).toBeNull();
    expect(t.background(0, 5)).toBe("48;5;22");
  });

  it("erasing with the default background clears colour to the end of the row", () => {
    const t = new VirtualTerminal(10);
    t.write("\x1b[48;5;22mbar\x1b[K\x1b[0m\rx\x1b[K");
    expect([0, 1, 5, 9].map(c => t.background(0, c))).toEqual([null, null, null, null]);
  });

  it("SGR reset (0 or empty) clears the background; foreground codes don't touch it", () => {
    const t = new VirtualTerminal(10);
    t.write("\x1b[48;5;52ma\x1b[38;5;117mb\x1b[0mc\x1b[41md\x1b[me");
    expect([0, 1, 2, 3, 4].map(c => t.background(0, c))).toEqual(["48;5;52", "48;5;52", null, "41", null]);
  });

  it("erase-to-end-of-screen removes rows below, including their colour", () => {
    const t = new VirtualTerminal(10);
    t.write("top\r\n\x1b[48;5;22mbar\x1b[K\x1b[0m\x1b[1A\r\x1b[J");
    expect(t.lines()).toEqual([]);
    expect(t.background(1, 0)).toBeNull();
  });

  it("reflow keeps each character's background", () => {
    const t = new VirtualTerminal(4);
    t.write("ab\x1b[48;5;22mcdef\x1b[0m");
    t.resize(10);
    expect(t.lines()).toEqual(["abcdef"]);
    expect([1, 2, 5].map(c => t.background(0, c))).toEqual([null, "48;5;22", "48;5;22"]);
  });
});

describe("VirtualTerminal foreground colours", () => {
  it("records the foreground each character was printed with; 39 and 0 reset it", () => {
    const t = new VirtualTerminal(10);
    t.write("\x1b[90ma\x1b[39mb\x1b[38;5;246mc\x1b[48;5;22md\x1b[0me");
    expect([0, 1, 2, 3, 4].map(c => t.foreground(0, c))).toEqual(["90", null, "38;5;246", "38;5;246", null]);
  });

  it("erasing doesn't spread the foreground", () => {
    const t = new VirtualTerminal(10);
    t.write("\x1b[31mab\x1b[K");
    expect(t.foreground(0, 1)).toBe("31");
    expect(t.foreground(0, 5)).toBeNull();
  });

  it("reflow keeps each character's foreground", () => {
    const t = new VirtualTerminal(4);
    t.write("ab\x1b[31mcdef\x1b[0m");
    t.resize(10);
    expect([1, 2, 5].map(c => t.foreground(0, c))).toEqual([null, "31", "31"]);
  });
});
