import { describe, it, expect } from "vitest";
import { displayWidth, padEnd, truncate, hardWrap, layout } from "../src/agent/views/text-layout.js";

const RED = "\x1b[31m";
const RESET = "\x1b[0m";

describe("displayWidth", () => {
  it("counts ASCII as one column each", () => {
    expect(displayWidth("hello")).toBe(5);
  });

  it("counts CJK and emoji as two columns", () => {
    expect(displayWidth("日本")).toBe(4);
    expect(displayWidth("a🎉b")).toBe(4);
  });

  it("ignores ANSI codes", () => {
    expect(displayWidth(`${RED}red${RESET}`)).toBe(3);
  });

  it("counts a multi-code-point grapheme once", () => {
    expect(displayWidth("👨‍👩‍👧")).toBe(2);
    expect(displayWidth("é")).toBe(1);
  });
});

describe("padEnd", () => {
  it("pads to the display width", () => {
    expect(padEnd("ab", 5)).toBe("ab   ");
  });

  it("counts wide characters as two columns", () => {
    expect(padEnd("日本", 6)).toBe("日本  ");
  });

  it("ignores ANSI codes", () => {
    expect(padEnd(`${RED}ab${RESET}`, 4)).toBe(`${RED}ab${RESET}  `);
  });

  it("leaves a string that is already wide enough unchanged", () => {
    expect(padEnd("abcdef", 3)).toBe("abcdef");
  });
});

describe("truncate", () => {
  it("returns text that fits unchanged", () => {
    expect(truncate("hello", 5)).toBe("hello");
    expect(truncate("hello", 5, "…")).toBe("hello");
  });

  it("cuts to the width", () => {
    expect(truncate("hello world", 5)).toBe("hello");
  });

  it("reserves room for the ellipsis", () => {
    expect(truncate("hello world", 5, "…")).toBe("hell…");
  });

  it("never splits a wide character", () => {
    expect(truncate("日本語", 3)).toBe("日");
    expect(truncate("日本語", 4, "…")).toBe("日…");
    expect(displayWidth(truncate("日本語", 5, "…"))).toBeLessThanOrEqual(5);
  });

  it("never splits a grapheme cluster", () => {
    expect(truncate("aéb", 2)).toBe("aé");
  });

  it("keeps ANSI codes, which take no columns", () => {
    expect(truncate(`${RED}hello${RESET}`, 3)).toBe(`${RED}hel${RESET}`);
  });

  it("returns an empty string when not even the ellipsis fits", () => {
    expect(truncate("hello", 0, "…")).toBe("");
    expect(truncate("hello", 0)).toBe("");
  });
});

describe("hardWrap", () => {
  it("returns a single line when the text fits", () => {
    expect(hardWrap("hello", 10)).toEqual(["hello"]);
  });

  it("returns one empty line for empty text", () => {
    expect(hardWrap("", 10)).toEqual([""]);
  });

  it("splits at the width, ignoring word boundaries", () => {
    expect(hardWrap("hello world", 4)).toEqual(["hell", "o wo", "rld"]);
  });

  it("fills a row exactly without adding an empty row", () => {
    expect(hardWrap("abcdef", 3)).toEqual(["abc", "def"]);
  });

  it("moves a wide character that would straddle the edge to the next line", () => {
    expect(hardWrap("ab日本", 3)).toEqual(["ab", "日", "本"]);
  });

  it("keeps ANSI codes with the text they precede", () => {
    const lines = hardWrap(`${RED}abcdef${RESET}`, 3);
    expect(lines.map(l => displayWidth(l))).toEqual([3, 3]);
    expect(lines.join("")).toBe(`${RED}abcdef${RESET}`);
  });

  it("breaks at embedded newlines", () => {
    expect(hardWrap("ab\ncdef", 3)).toEqual(["ab", "cde", "f"]);
  });
});

describe("layout", () => {
  it("lays out short text on one row", () => {
    const l = layout("abc", 0, 10);
    expect(l.rows).toBe(1);
    expect(l.positionOf(0)).toEqual({ row: 0, col: 0 });
    expect(l.positionOf(3)).toEqual({ row: 0, col: 3 });
  });

  it("starts at the given column", () => {
    const l = layout("abc", 4, 10);
    expect(l.positionOf(0)).toEqual({ row: 0, col: 4 });
    expect(l.positionOf(3)).toEqual({ row: 0, col: 7 });
  });

  it("wraps at the terminal width", () => {
    const l = layout("abcdefg", 0, 5);
    expect(l.rows).toBe(2);
    expect(l.positionOf(5)).toEqual({ row: 0, col: 5 });
    expect(l.positionOf(6)).toEqual({ row: 1, col: 1 });
    expect(l.positionOf(7)).toEqual({ row: 1, col: 2 });
  });

  it("an exactly full row leaves the cursor pending-wrap on that row", () => {
    const l = layout("abcde", 0, 5);
    expect(l.rows).toBe(1);
    expect(l.positionOf(5)).toEqual({ row: 0, col: 5 });
  });

  it("counts wide characters as two columns", () => {
    const l = layout("日本", 0, 10);
    expect(l.positionOf(1)).toEqual({ row: 0, col: 2 });
    expect(l.positionOf(2)).toEqual({ row: 0, col: 4 });
  });

  it("moves a wide character that would start in the last column to the next row", () => {
    const l = layout("abcd日", 0, 5);
    expect(l.rows).toBe(2);
    expect(l.positionOf(4)).toEqual({ row: 0, col: 4 });
    expect(l.positionOf(5)).toEqual({ row: 1, col: 2 });
  });

  it("a wide character that exactly fills the row leaves the cursor pending-wrap", () => {
    const l = layout("abc日", 0, 5);
    expect(l.rows).toBe(1);
    expect(l.positionOf(4)).toEqual({ row: 0, col: 5 });
  });

  it("the character after an exactly full row starts the next row", () => {
    const l = layout("abcdef", 0, 5);
    expect(l.rows).toBe(2);
    expect(l.positionOf(6)).toEqual({ row: 1, col: 1 });
  });

  it("ignores ANSI codes, keeping offsets into the original text", () => {
    const text = `${RED}ab${RESET}c`;
    const l = layout(text, 0, 10);
    expect(l.positionOf(text.length)).toEqual({ row: 0, col: 3 });
    expect(l.positionOf(RED.length + 1)).toEqual({ row: 0, col: 1 });
  });

  it("positions an offset inside a grapheme at the grapheme's start", () => {
    const l = layout("a🎉b", 0, 10);
    expect(l.positionOf(2)).toEqual({ row: 0, col: 1 }); // between the surrogates
    expect(l.positionOf(3)).toEqual({ row: 0, col: 3 });
  });

  it("treats \\r\\n as a new row at column 0", () => {
    const l = layout("ab\r\n    cd", 3, 10);
    expect(l.rows).toBe(2);
    expect(l.positionOf(2)).toEqual({ row: 0, col: 5 });
    expect(l.positionOf(10)).toEqual({ row: 1, col: 6 });
  });

  it("a newline after an exactly full row moves down only one row", () => {
    const l = layout("abcde\r\nf", 0, 5);
    expect(l.rows).toBe(2);
    expect(l.positionOf(8)).toEqual({ row: 1, col: 1 });
  });

  it("empty text takes one row", () => {
    expect(layout("", 0, 10).rows).toBe(1);
  });

  it("clamps out-of-range offsets", () => {
    const l = layout("abc", 0, 10);
    expect(l.positionOf(99)).toEqual({ row: 0, col: 3 });
    expect(l.positionOf(-1)).toEqual({ row: 0, col: 0 });
  });
});
