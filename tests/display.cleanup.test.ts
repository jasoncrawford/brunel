import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PassThrough } from "stream";
import { stripAnsi } from "./helpers/output.js";
import { getConfig } from "../src/config.js";
import { fmtTime } from "../shared/formatters.js";
import { s } from "../src/agent/views/style.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { Input } from "../src/agent/views/input.js";
import { captureScreen } from "./helpers/screen.js";
import type { VirtualTerminal } from "./helpers/virtual-terminal.js";

let testDisplay: Display;

beforeEach(() => {
  testDisplay = new Display(getConfig(), new AgentStatus({ agentId: "test-agent" }));
  testDisplay.stopBar();
  getConfig().verbose = false;
});

afterEach(() => {
  testDisplay.stopBar();
  getConfig().verbose = false;
  vi.restoreAllMocks();
});

// ── Bug #1: fmtTime() variable shadowing ─────────────────────────────────────
// The local `s` variable in fmtTime() shadowed the module-level `s` style
// object. After renaming it to `sec`, s.bold() remains callable from any
// context after fmtTime() has been called.

describe("fmtTime() - no variable shadowing", () => {
  it("fmtTime returns HH:MM:SS formatted string", () => {
    const result = fmtTime();
    expect(result).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it("module-level s.bold() is callable after fmtTime() is called", () => {
    // Calling fmtTime() must not corrupt the module-level s style object
    fmtTime();
    const result = s.bold("test");
    expect(result).toContain("\x1b[1m");
    expect(stripAnsi(result)).toBe("test");
  });
});

// ── Simplification #4: printLine helper extraction ─────────────────────────────
// The verbose-timestamp logic was duplicated in two branches of print().
// After extraction into a helper, printing while ask() owns the screen must
// produce the same timestamps as printing normally.

describe("print() while ask() is running - verbose timestamp", () => {
  let origStdin: NodeJS.ReadStream;
  let stdin: PassThrough;
  let term: VirtualTerminal;
  let answer: Promise<string | null>;

  beforeEach(() => {
    origStdin = process.stdin;
    stdin = new PassThrough();
    stdin.setEncoding("utf8");
    Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
    testDisplay.getColumns = () => 80;
    term = captureScreen(80);
    answer = new Input(testDisplay).ask("> ");
  });

  afterEach(async () => {
    stdin.push("\r");
    await answer;
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  });

  it("verbose=true: the printed line gets an HH:MM:SS timestamp, above the redrawn prompt", () => {
    getConfig().verbose = true;
    testDisplay.print("hello");
    expect(term.lines()).toHaveLength(2);
    expect(term.lines()[0]).toMatch(/^\d{2}:\d{2}:\d{2} hello$/);
    expect(term.lines()[1]).toBe(">");
  });

  it("verbose=false: no timestamp", () => {
    getConfig().verbose = false;
    testDisplay.print("world");
    expect(term.lines()).toEqual(["world", ">"]);
  });

  it("verbose=true: multi-line output gets a timestamp on each line", () => {
    getConfig().verbose = true;
    testDisplay.print("line one\nline two");
    const lines = term.lines();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^\d{2}:\d{2}:\d{2} line one$/);
    expect(lines[1]).toMatch(/^\d{2}:\d{2}:\d{2} line two$/);
    expect(lines[2]).toBe(">");
  });
});
