import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PassThrough } from "stream";
import { Input } from "../src/agent/views/input.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { getConfig } from "../src/config.js";
import { captureScreen } from "./helpers/screen.js";
import type { VirtualTerminal } from "./helpers/virtual-terminal.js";

function makeStdin() {
  const stream = new PassThrough();
  stream.setEncoding("utf8");
  (stream as any).setRawMode = vi.fn();
  return stream;
}

let origStdin: NodeJS.ReadStream;

function withFakeStdin(fn: (stdin: PassThrough) => Promise<void>): Promise<void> {
  const stdin = makeStdin();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  return fn(stdin).finally(() => {
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  });
}

function setColumns(n: number) {
  testDisplay.getColumns = () => n;
}

/**
 * Give the display a terminal `cols` wide, with one line of earlier
 * on screen so that a redraw that goes up too far is visible (it would
 * overwrite "earlier").
 */
function startScreen(cols: number): VirtualTerminal {
  setColumns(cols);
  const term = captureScreen(cols);
  term.write("earlier\r\n");
  return term;
}

let testDisplay: Display;
let testInput: Input;

beforeEach(() => {
  testDisplay = new Display(getConfig(), new AgentStatus({ agentId: "test-agent" }));
  testInput = new Input(testDisplay);
  origStdin = process.stdin;
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  testDisplay.dispose();
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  vi.restoreAllMocks();
});

// ── Multiline rendering ────────────────────────────────────────────────────────
//
// cols=10 and prompt="> " (2 columns), so 8 typed characters fill the prompt's
// row exactly and the 9th lands on the next row.

describe("ask() - multiline rendering", () => {
  it("typing past terminal line boundary redraws from row 0", async () => {
    const term = startScreen(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("12345678"); // fills row 0 exactly (pending-wrap)
      // The last character stays on screen while the row is exactly full (issue #1449).
      expect(term.lines()).toEqual(["earlier", "> 12345678"]);
      expect(term.cursor()).toEqual({ row: 1, col: 9 });
      stdin.push("9");        // goes to row 1
      expect(term.lines()).toEqual(["earlier", "> 12345678", "9"]);
      expect(term.cursor()).toEqual({ row: 2, col: 1 });
      stdin.push("\r");
      expect(await p).toBe("123456789");
    });
  });

  it("pending-wrap: typing the char after a full row doesn't redraw above the prompt", async () => {
    // Bug 1: screenPosOf overcounts rows at the pending-wrap boundary. With
    // the bug, the cursor at the end of a full row was thought to be on the
    // next row, so the redraw went up one row too many and drew the prompt
    // over the line above it.
    const term = startScreen(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("12345678"); // fills row 0 (pending-wrap)
      stdin.push("9");
      expect(term.lines()).toEqual(["earlier", "> 12345678", "9"]);
      stdin.push("\r");
      expect(await p).toBe("123456789");
    });
  });

  it("left arrow from row 1 moves the cursor up to the end of row 0", async () => {
    // Buffer "123456789": cursor=9 is on row 1. Left arrow → cursor=8, the
    // end of row 0.
    const term = startScreen(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("123456789");
      stdin.push("\x1b[D");
      expect(term.cursor().row).toBe(1);
      expect(term.lines()).toEqual(["earlier", "> 12345678", "9"]);
      stdin.push("\r");
      expect(await p).toBe("123456789");
    });
  });

  it("buffer value is correct after inserting across line boundary", async () => {
    // Sanity check: editing across line boundaries yields correct buffer
    setColumns(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("12345678"); // fills row 0
      stdin.push("9");        // row 1, cursor=9
      stdin.push("\x1b[D");   // left → cursor=8 (row 1 → row 0 boundary)
      stdin.push("X");        // insert X at position 8
      stdin.push("\r");
      expect(await p).toBe("12345678X9");
    });
  });

  it("^A (home) from row 1 moves the cursor to the start of the buffer on row 0", async () => {
    const term = startScreen(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("123456789"); // cursor on row 1
      stdin.push("\x01");
      expect(term.cursor()).toEqual({ row: 1, col: 2 });
      expect(term.lines()).toEqual(["earlier", "> 12345678", "9"]);
      stdin.push("\r");
      expect(await p).toBe("123456789");
    });
  });

  it("^E (end) from row 0 of multiline buffer moves the cursor down to row 1", async () => {
    const term = startScreen(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("123456789");
      stdin.push("\x01");      // ^A → row 0
      stdin.push("\x05");      // ^E → end of buffer, row 1
      expect(term.cursor()).toEqual({ row: 2, col: 1 });
      expect(term.lines()).toEqual(["earlier", "> 12345678", "9"]);
      stdin.push("\r");
      expect(await p).toBe("123456789");
    });
  });

  // ── Bug 3: ^U (kill-to-start) on multiline buffer ──────────────────────────

  it("^U on multiline buffer erases every row of the old buffer", async () => {
    // Bug 3: killToStart() mutated the buffer before redrawing, so the redraw
    // thought the cursor was already on row 0 and redrew from row 1, leaving
    // the old row 0 on screen.
    const term = startScreen(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("123456789"); // cursor on row 1
      stdin.push("\x15");      // ^U → kill to start
      expect(term.lines()).toEqual(["earlier", ">"]);
      expect(term.cursor()).toEqual({ row: 1, col: 2 });
      stdin.push("\r");
      expect(await p).toBe("");
    });
  });
});

// ── Bug 2: up/down arrow navigation in multiline input ────────────────────────

describe("ask() - up/down arrow navigation", () => {
  it("up arrow from row 1 moves cursor to row 0", async () => {
    // cols=10, prompt="> " (2 chars), buffer="123456789X" (10 chars).
    // screenPosOf(10) = {row:1, col:2}.  Up arrow → row=0, col=2 → cursor=0.
    // Type "Y" → "Y123456789X".
    setColumns(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("123456789X"); // cursor=10, row=1, col=2
      stdin.push("\x1b[A");    // up arrow → row=0, col=2 → cursor=0
      stdin.push("Y");
      stdin.push("\r");
      expect(await p).toBe("Y123456789X");
    });
  });

  it("down arrow from row 0 moves cursor to row 1", async () => {
    // cols=10, prompt="> " (2 chars), buffer="123456789X" (10 chars).
    // ^A → cursor=0 (row=0, col=2).  Down arrow → row=1, col=2 → cursor=0.
    // But col=2 on row 1 = buffer position past the 8 pending-wrap chars (pos 8) + 0 on row 1 = pos 8.
    // Actually row 1 starts at buf pos 9 ("9"). col=2 on row 1 isn't reachable (only col=1,"9" and col=2,"X").
    // Take closest: col=2 → cursor=10 ("X").  Type "Y" → "123456789XY".
    setColumns(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("123456789X"); // cursor=10, row=1
      stdin.push("\x01");       // ^A → cursor=0, row=0, col=2
      stdin.push("\x1b[B");     // down arrow → row=1, col=2 → cursor=10
      stdin.push("Y");
      stdin.push("\r");
      expect(await p).toBe("123456789XY");
    });
  });

  it("up arrow at row 0 is a no-op", async () => {
    // Already on top row — up arrow should not move cursor.
    setColumns(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("hello");
      stdin.push("\x01");    // ^A → cursor=0
      stdin.push("\x1b[A"); // up arrow at row 0 → no-op
      stdin.push("X");
      stdin.push("\r");
      expect(await p).toBe("Xhello");
    });
  });

  it("down arrow at last row is a no-op", async () => {
    // Already on the last row — down arrow should not move cursor.
    setColumns(10);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("hello");  // single row
      stdin.push("\x01");   // ^A → cursor=0
      stdin.push("\x1b[B"); // down arrow at last row → no-op (stays at cursor=0)
      stdin.push("X");
      stdin.push("\r");
      expect(await p).toBe("Xhello");
    });
  });
});

// ── Issue #893: residual green bar after multi-line paste ─────────────────────
//
// When a multi-line paste causes the buffer to grow past the old status bar
// row, the new buffer content is written over those rows but only replaces
// the characters actually typed. The columns past the last written character
// kept the status bar's green background. Every intermediate buffer row must
// be cleared to the end of the line with the default background.

describe("ask() - intermediate buffer lines cleared after multi-line paste (issue #893)", () => {
  it("no buffer row keeps the status bar's background after a paste over it", async () => {
    // Prompt, blank separator, status bar → the bar is on the prompt's row 2.
    // Pasting 4 lines writes "    c" over the bar's row and continues below.
    const term = startScreen(80);

    testDisplay.startPersistentBar();

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      const barRow = term.lines().length - 1;
      expect(term.background(barRow, 79)).not.toBeNull(); // the bar is coloured

      stdin.push("\x1b[200~a\nb\nc\nd\x1b[201~");

      const lines = term.lines();
      const promptRow = lines.indexOf("> a");
      expect(lines.slice(promptRow, promptRow + 4)).toEqual(["> a", "    b", "    c", "    d"]);
      for (let row = promptRow; row < promptRow + 4; row++) {
        for (let col = 0; col < 80; col++) expect(term.background(row, col), `row ${row}, col ${col}`).toBeNull();
      }
      // The bar is redrawn, coloured, below the buffer.
      expect(term.background(lines.length - 1, 79)).not.toBeNull();

      stdin.push("\r");
      expect(await p).toBe("a\nb\nc\nd");
    });

    testDisplay.stopPersistentBar();
  });

  it("buffer value is correct after multi-line paste with persistent bar active", async () => {
    // Regression: paste should not corrupt the buffer value even when the
    // pasted content spans rows that previously held the status bar.
    setColumns(80);

    testDisplay.startPersistentBar();

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("\x1b[200~foo\nbar\nbaz\x1b[201~");
      stdin.push("\r");
      expect(await p).toBe("foo\nbar\nbaz");
    });

    testDisplay.stopPersistentBar();
  });
});

// ── Status update callback (issue #486: paste + status bar) ──────────────────
//
// When the persistent status bar changes while ask() has a multiline buffer
// displayed, the redraw must start from the prompt's first row. The old code
// redrew as if the cursor were on a fresh line, writing the prompt at the
// cursor's row and leaving status-bar text interleaved with the buffer.

describe("ask() - status update during multiline input (issue #486)", () => {
  it("status update while cursor is on row 1 redraws the prompt in place", async () => {
    const term = startScreen(10);

    testDisplay.startPersistentBar();
    testDisplay.startBar(() => "status");

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("123456789"); // cursor on row 1
      const before = term.lines();
      const cursorBefore = term.cursor();

      testDisplay.agentStatus.update({});

      expect(term.lines()).toEqual(before);
      expect(term.lines().slice(0, 5)).toEqual(["earlier", "> 12345678", "9", "", "status"]);
      expect(term.cursor()).toEqual(cursorBefore);

      stdin.push("\r");
      expect(await p).toBe("123456789");
    });

    testDisplay.stopBar();
    testDisplay.stopPersistentBar();
  });

  it("status update while cursor is on row 0 redraws the prompt in place", async () => {
    const term = startScreen(10);

    testDisplay.startPersistentBar();
    testDisplay.startBar(() => "status");

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("hello"); // stays on row 0
      const before = term.lines();

      testDisplay.agentStatus.update({});

      expect(term.lines()).toEqual(before);
      expect(term.lines().slice(0, 4)).toEqual(["earlier", "> hello", "", "status"]);
      expect(term.cursor()).toEqual({ row: 1, col: 7 });

      stdin.push("\r");
      expect(await p).toBe("hello");
    });

    testDisplay.stopBar();
    testDisplay.stopPersistentBar();
  });
});

// ── print() during ask() (worker mode cursor fix) ─────────────────────────────

describe("display.print() during ask()", () => {
  it("prints the line where the prompt was and redraws the prompt below it", async () => {
    const term = startScreen(80);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("hello");

      testDisplay.print("  Connected to foreman.");

      expect(term.lines()).toEqual(["earlier", "  Connected to foreman.", "> hello"]);
      expect(term.cursor()).toEqual({ row: 2, col: 7 });

      stdin.push("\r");
      expect(await p).toBe("hello");
    });
  });

  it("does not redraw the prompt once ask() has finished", async () => {
    const term = startScreen(80);

    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("hello\r");
      expect(await p).toBe("hello");
    });

    testDisplay.print("after");

    expect(term.lines()).toEqual(["earlier", "> hello", "after"]);
  });
});
