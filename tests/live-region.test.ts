import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { LiveRegion, type Frame } from "../src/agent/views/live-region.js";
import { captureScreen, recordFrames } from "./helpers/screen.js";
import type { VirtualTerminal } from "./helpers/virtual-terminal.js";

let term: VirtualTerminal;
let cols: number;
let region: LiveRegion;
let writes: string[];

function start(width: number) {
  cols = width;
  term = captureScreen(width);
  // Keep a record of each write as well as feeding the terminal.
  writes = [];
  const write = term.write.bind(term);
  term.write = (data: string) => { writes.push(data); write(data); };
  region = new LiveRegion(() => cols);
}

function resize(width: number, mode: "reflow" | "truncate") {
  term.resize(width, mode);
  cols = width;
  process.stdout.emit("resize");
}

/** Print a line above the region, as Display.print() does. */
function print(text: string) {
  region.printAbove(text + "\n");
}

const lastShowHide = () => {
  const all = writes.join("");
  return all.lastIndexOf("\x1b[?25h") > all.lastIndexOf("\x1b[?25l") ? "shown" : "hidden";
};

beforeEach(() => start(40));

afterEach(() => {
  region.teardown();
  vi.restoreAllMocks();
});

describe("LiveRegion: redrawing", () => {
  it("draws the status layer below a blank separator row, with the cursor parked on it", () => {
    region.setLayer("status", () => ({ lines: ["bar one", "bar two"] }));
    region.redraw();
    expect(term.lines()).toEqual(["", "bar one", "bar two"]);
    expect(term.cursor()).toEqual({ row: 0, col: 0 });
    expect(lastShowHide()).toBe("hidden");
  });

  it("stacks layers in order: prompt, suggestions, separator, status", () => {
    region.setLayer("status", () => ({ lines: ["status"] }));
    region.setLayer("suggestions", () => ({ lines: ["suggestion"] }));
    region.setLayer("prompt", () => ({ lines: ["> typed"], cursor: { line: 0, offset: 7 } }));
    region.redraw();
    expect(term.lines()).toEqual(["> typed", "suggestion", "", "status"]);
    expect(term.cursor()).toEqual({ row: 0, col: 7 });
    expect(lastShowHide()).toBe("shown");
  });

  it("draws the picker layer above the prompt", () => {
    region.setLayer("status", () => ({ lines: ["status"] }));
    region.setLayer("prompt", () => ({ lines: ["> typed"] }));
    region.setLayer("picker", () => ({ lines: ["▶ option"] }));
    region.redraw();
    expect(term.lines()).toEqual(["▶ option", "> typed", "", "status"]);
  });

  it("redraws a taller frame and then a shorter one in place", () => {
    let lines = ["one"];
    region.setLayer("status", () => ({ lines }));
    region.redraw();
    lines = ["one", "two", "three"];
    region.redraw();
    expect(term.lines()).toEqual(["", "one", "two", "three"]);
    lines = ["only"];
    region.redraw();
    expect(term.lines()).toEqual(["", "only"]);
  });

  it("redraws with the cursor on a later row", () => {
    let frame: Frame = { lines: ["first", "second"], cursor: { line: 1, offset: 3 } };
    region.setLayer("prompt", () => frame);
    region.redraw();
    expect(term.cursor()).toEqual({ row: 1, col: 3 });
    frame = { lines: ["a"], cursor: { line: 0, offset: 1 } };
    region.redraw();
    expect(term.lines()).toEqual(["a"]);
    expect(term.cursor()).toEqual({ row: 0, col: 1 });
  });

  it("writes each frame with a single write", () => {
    let text = "a";
    region.setLayer("status", () => ({ lines: [text] }));
    region.redraw();
    const frames = recordFrames(term);
    text = "b";
    region.redraw();
    expect(frames).toEqual(["\nb"]);
  });

  it("writes nothing when the frame is unchanged", () => {
    region.setLayer("status", () => ({ lines: ["same"] }));
    region.redraw();
    const before = writes.length;
    region.redraw();
    region.redraw();
    expect(writes.length).toBe(before);
  });

  it("erases itself and shows the cursor when the frame becomes empty", () => {
    let lines = ["bar"];
    region.setLayer("status", () => ({ lines }));
    region.redraw();
    lines = [];
    region.redraw();
    expect(term.lines()).toEqual([]);
    expect(lastShowHide()).toBe("shown");
  });

  it("writes nothing at all when there is nothing to draw", () => {
    region.redraw();
    print("output");
    expect(writes.join("")).not.toContain("\x1b[");
  });
});

describe("LiveRegion: wrapping", () => {
  it("truncates a long line to the width minus one by default", () => {
    region.setLayer("status", () => ({ lines: ["x".repeat(100)] }));
    region.redraw();
    expect(term.lines()).toEqual(["", "x".repeat(39)]);
  });

  it("hard-wraps a line marked \"hard\" into rows short of the last column", () => {
    region.setLayer("suggestions", () => ({ lines: [{ text: "y".repeat(50), wrap: "hard" }] }));
    region.redraw();
    expect(term.lines()).toEqual(["y".repeat(39), "y".repeat(11)]);
  });

  it("places the cursor on the row of a hard-wrapped line its offset falls in", () => {
    const text = "Other: " + "x".repeat(50);
    region.setLayer("picker", () => ({ lines: [{ text, wrap: "hard" }, "below"], cursor: { line: 0, offset: text.length } }));
    region.redraw();
    expect(term.lines()).toEqual(["Other: " + "x".repeat(32), "x".repeat(18), "below"]);
    expect(term.cursor()).toEqual({ row: 1, col: 18 });
  });

  it("places the cursor at a hard-wrapped line's start when its offset is 0", () => {
    const text = "y".repeat(50);
    region.setLayer("picker", () => ({ lines: [{ text, wrap: "hard" }], cursor: { line: 0, offset: 0 } }));
    region.redraw();
    expect(term.cursor()).toEqual({ row: 0, col: 0 });
  });

  it("leaves a terminal-wrapped line with wide characters to the terminal and places the cursor in it", () => {
    // 10 columns: "> " plus 6 wide characters (12 columns). The fifth wide
    // character would straddle the edge, so the terminal moves it down a row.
    start(10);
    const text = "> 漢字漢字漢字";
    let frame: Frame = { lines: [{ text, wrap: "terminal" }], cursor: { line: 0, offset: text.length } };
    region.setLayer("prompt", () => frame);
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    expect(term.lines()).toEqual(["> 漢字漢字", "漢字", "", "bar"]);
    expect(term.cursor()).toEqual({ row: 1, col: 4 });

    // Shorter again: the region knew it took two rows, so nothing is left behind.
    frame = { lines: [{ text: "> 漢", wrap: "terminal" }], cursor: { line: 0, offset: 3 } };
    region.redraw();
    expect(term.lines()).toEqual(["> 漢", "", "bar"]);
    expect(term.cursor()).toEqual({ row: 0, col: 4 });
  });

  it("keeps the last character of a terminal-wrapped line that exactly fills a row (issue #1449)", () => {
    start(10);
    const text = "> 12345678";
    region.setLayer("prompt", () => ({ lines: [{ text, wrap: "terminal" }], cursor: { line: 0, offset: text.length } }));
    region.redraw();
    expect(term.lines()).toEqual(["> 12345678"]);
    expect(term.cursor()).toEqual({ row: 0, col: 9 });
  });

  it("keeps the last character of a terminal-wrapped line that fills a whole number of rows", () => {
    start(10);
    const text = "> 12345678abcdefghij";
    region.setLayer("prompt", () => ({ lines: [{ text, wrap: "terminal" }], cursor: { line: 0, offset: text.length } }));
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    expect(term.lines()).toEqual(["> 12345678", "abcdefghij", "", "bar"]);
    expect(term.cursor()).toEqual({ row: 1, col: 9 });
  });

  it("keeps the last character of a terminal-wrapped line printed above that exactly fills a row", () => {
    start(10);
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    region.printLinesAbove([{ text: "> 12345678", wrap: "terminal" }]);
    expect(term.lines()).toEqual(["> 12345678", "", "bar"]);
  });
});

describe("LiveRegion: printing above", () => {
  it("prints output above the region and redraws it below", () => {
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    print("first");
    print("second");
    expect(term.lines()).toEqual(["first", "second", "", "bar"]);
  });

  it("prints above a region with the cursor below its first row", () => {
    region.setLayer("prompt", () => ({ lines: ["line 1", "line 2"], cursor: { line: 1, offset: 6 } }));
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    print("output");
    expect(term.lines()).toEqual(["output", "line 1", "line 2", "", "bar"]);
  });

  it("emits 'print' before composing the frame below the output, so a layer can respond", () => {
    let prefix = true;
    region.setLayer("prompt", () => ({ lines: prefix ? ["", "> "] : ["> "], cursor: { line: prefix ? 1 : 0, offset: 2 } }));
    region.on("print", () => { prefix = false; });
    region.redraw();
    expect(term.lines()).toEqual(["", ">"]);
    print("output");
    expect(term.lines()).toEqual(["output", ">"]);
  });

  it("prints with a single write, so the region never leaves the screen (issue #1459)", () => {
    region.setLayer("prompt", () => ({ lines: ["> typed"], cursor: { line: 0, offset: 7 } }));
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    const frames = recordFrames(term);
    print("output");
    expect(frames).toEqual(["output\n> typed\n\nbar"]);
  });

  it("redraws an unchanged region after printing above it", () => {
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    print("one");
    print("two");
    expect(term.lines()).toEqual(["one", "two", "", "bar"]);
  });
});

describe("LiveRegion: printing lines above", () => {
  it("prints the lines, fitted to the width, above the region and redraws it below", () => {
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    region.printLinesAbove(["short", { text: "z".repeat(45), wrap: "hard" }]);
    expect(term.lines()).toEqual(["short", "z".repeat(39), "z".repeat(6), "", "bar"]);
    expect(term.cursor()).toEqual({ row: 3, col: 0 });
  });

  it("prints the lines and redraws the region with a single write", () => {
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    const frames = recordFrames(term);
    region.printLinesAbove(["kept"]);
    expect(frames).toEqual(["kept\n\nbar"]);
  });

  it("leaves the cursor below the lines when the region is empty", () => {
    region.printLinesAbove(["kept"]);
    process.stdout.write("NEXT");
    expect(term.lines()).toEqual(["kept", "NEXT"]);
  });
});

describe("LiveRegion: resize", () => {
  const cases: Array<[string, number, number, "reflow" | "truncate"]> = [
    ["narrower, reflowing", 60, 20, "reflow"],
    ["wider, reflowing", 20, 60, "reflow"],
    ["narrower, truncating", 60, 20, "truncate"],
    ["wider, truncating", 20, 60, "truncate"],
  ];
  const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

  for (const [name, from, to, mode] of cases) {
    it(`${name}: redraws the status bars once at the new width`, () => {
      start(from);
      region.setLayer("status", () => ({ lines: ["status bar " + "=".repeat(100)] }));
      region.redraw();
      print("output above");
      resize(to, mode);
      print("more output");
      const lines = term.lines();
      expect(count(term.text(), "status bar")).toBe(1);
      expect(lines[0]).toBe("output above");
      expect(lines[lines.length - 1].length).toBe(to - 1);
      expect(count(term.text(), "more output")).toBe(1);
    });

    it(`${name}: redraws a terminal-wrapped prompt once, with the cursor at its end`, () => {
      start(from);
      const text = "> a long prompt that wraps across rows of a narrow terminal";
      region.setLayer("prompt", () => ({ lines: [{ text, wrap: "terminal" }], cursor: { line: 0, offset: text.length } }));
      region.setLayer("status", () => ({ lines: ["bar"] }));
      print("earlier output");
      region.redraw();
      resize(to, mode);
      const screen = term.lines();
      expect(count(screen.join(""), "> a long")).toBe(1);
      expect(count(screen.join(""), "narrow terminal")).toBe(1);
      // Moving up by the larger of the two cursor rows erases a row or two of
      // output above the region when the prompt's rows didn't actually move
      // up: narrowing a truncating terminal, or widening a reflowing one.
      if ((mode === "reflow") === (to < from)) expect(screen[0]).toBe("earlier output");
      expect(count(term.text(), "bar")).toBe(1);
      expect(screen[screen.length - 1]).toBe("bar");
      // The cursor is just after the last character of the prompt.
      const row = term.cursor().row;
      expect(screen[row].endsWith("terminal")).toBe(true);
      expect(term.cursor().col).toBe(screen[row].length);
    });
  }

  it("stops listening for resize once it has nothing on screen", () => {
    const before = process.stdout.listenerCount("resize");
    region.setLayer("status", () => ({ lines: ["bar"] }));
    region.redraw();
    expect(process.stdout.listenerCount("resize")).toBe(before + 1);
    region.teardown();
    expect(process.stdout.listenerCount("resize")).toBe(before);
  });
});

describe("LiveRegion: teardown", () => {
  it("erases everything it drew and shows the cursor", () => {
    region.setLayer("prompt", () => ({ lines: ["prompt"], cursor: { line: 0, offset: 6 } }));
    region.setLayer("status", () => ({ lines: ["bar one", "", "bar two"] }));
    print("output");
    region.teardown();
    expect(term.lines()).toEqual(["output"]);
    expect(term.cursor()).toEqual({ row: 1, col: 0 });
    expect(lastShowHide()).toBe("shown");
  });
});
