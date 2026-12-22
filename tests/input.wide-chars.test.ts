import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PassThrough } from "stream";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { Display } from "../src/agent/views/display.js";
import { Input } from "../src/agent/views/input.js";
import { getConfig } from "../src/config.js";
import type { CommandSuggestion } from "../src/agent/controllers/command-controller.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

// The ask() prompt must lay out wide characters (CJK, emoji) as two columns
// when its buffer wraps, as the terminal does (issue #1351).

let term: VirtualTerminal;
let display: Display;
let originalColumns: number | undefined;
let origStdin: NodeJS.ReadStream;
let stdin: PassThrough;

function setColumns(cols: number) {
  Object.defineProperty(process.stdout, "columns", { value: cols, configurable: true, writable: true });
}

/** Lets queued stdin "data" events reach their listeners. */
const flush = () => new Promise(r => setImmediate(r));

async function type(data: string) {
  stdin.write(data);
  await flush();
}

const LEFT = "\x1b[D";

beforeEach(() => {
  originalColumns = process.stdout.columns;
  origStdin = process.stdin;
  stdin = new PassThrough();
  stdin.setEncoding("utf8");
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    term.write(String(chunk));
    return true;
  });
  display = new Display(getConfig(), new AgentStatus({ agentId: "7c254628-abcd-1234-efgh-000000000000" }));
});

afterEach(() => {
  display.dispose();
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  vi.restoreAllMocks();
  setColumns(originalColumns as number);
});

function start(cols: number) {
  term = new VirtualTerminal(cols);
  setColumns(cols);
}

describe("ask() with wide characters", () => {
  it("places the cursor correctly when typed CJK text wraps", async () => {
    start(10);
    const input = new Input(display);
    const p = input.ask("> ");
    // "> a" fills 3 columns; three CJK characters take 6 more, leaving one
    // column, so the fourth wraps to the next row.
    await type("a日本語漢字");
    expect(term.lines()).toEqual(["> a日本語", "漢字"]);
    expect(term.cursor()).toEqual({ row: 1, col: 4 });

    // Move back over the wrapped characters and insert in the middle.
    // "ZZ" leaves "語" starting in the last column, so it moves down a row.
    await type(LEFT + LEFT + LEFT + "ZZ");
    expect(term.lines()).toEqual(["> a日本ZZ", "語漢字"]);
    expect(term.cursor()).toEqual({ row: 0, col: 9 });

    await type("\r");
    await expect(p).resolves.toBe("a日本ZZ語漢字");
  });

  it("deleting wrapped wide characters leaves no stale rows", async () => {
    start(10);
    const input = new Input(display);
    const p = input.ask("> ");
    await type("日本語日本語日本語日");
    expect(term.lines()).toEqual(["> 日本語日", "本語日本語", "日"]);
    await type("\x7f".repeat(8));
    expect(term.lines()).toEqual(["> 日本"]);
    expect(term.cursor()).toEqual({ row: 0, col: 6 });
    await type("\r");
    await p;
  });

  it("treats a typed emoji as a single character", async () => {
    start(9);
    const input = new Input(display);
    const p = input.ask("> ");
    await type("ab😀😀😀");
    expect(term.lines()).toEqual(["> ab😀😀", "😀"]);
    expect(term.cursor()).toEqual({ row: 1, col: 2 });
    await type(LEFT + "x");
    expect(term.lines()).toEqual(["> ab😀😀x", "😀"]);
    await type("\x7f\x7f");
    expect(term.lines()).toEqual(["> ab😀😀"]);
    await type("\r");
    await expect(p).resolves.toBe("ab😀😀");
  });

  it("pads and truncates suggestions by display width", async () => {
    start(20);
    const commands: CommandSuggestion[] = [
      { name: "日本", description: "abcdefghijklmnop" },
      { name: "abcd", description: "日本語日本語日本語" },
    ];
    const input = new Input(display);
    const p = input.ask("> ", () => commands);
    await type("/");
    // The region keeps every row short of the last column.
    expect(term.lines()).toEqual(["> /", "  /日本  abcdefghi…", "  /abcd  日本語日…"]);
    await type("\x15\r");
    await p;
  });
});
