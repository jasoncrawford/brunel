import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PassThrough } from "stream";
import { Input } from "../src/agent/views/input.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { getConfig } from "../src/config.js";
import { captureScreen } from "./helpers/screen.js";
import type { VirtualTerminal } from "./helpers/virtual-terminal.js";

// Input renders through the live region: its prompt, buffer and suggestions
// are a frame the region draws, not writes of its own (issue #1380).

let origStdin: NodeJS.ReadStream;
let stdin: PassThrough;
let display: Display;
let agentStatus: AgentStatus;
let input: Input;

function startScreen(cols: number): VirtualTerminal {
  display.getColumns = () => cols;
  const term = captureScreen(cols);
  term.write("earlier\r\n");
  return term;
}

beforeEach(() => {
  origStdin = process.stdin;
  stdin = new PassThrough();
  stdin.setEncoding("utf8");
  (stdin as any).setRawMode = vi.fn();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  agentStatus = new AgentStatus({ agentId: "test-agent" });
  display = new Display(getConfig(), agentStatus);
  input = new Input(display);
});

afterEach(() => {
  input.cancel();
  display.dispose();
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  vi.restoreAllMocks();
});

describe("Input on the live region", () => {
  it("each keystroke redraws the prompt with a single write", () => {
    const term = startScreen(80);
    void input.ask("\n> ");
    const write = vi.spyOn(process.stdout, "write");
    write.mockClear();
    stdin.push("a");
    expect(write).toHaveBeenCalledTimes(1);
    expect(term.lines()).toEqual(["earlier", "", "> a"]);
  });

  it("a status-bar change while prompting redraws with a single write, below the prompt", () => {
    const term = startScreen(80);
    display.startPersistentBar();
    void input.ask("\n[agent] > ");
    stdin.push("hi");
    const write = vi.spyOn(process.stdout, "write");
    write.mockClear();
    agentStatus.update({ branch: "feature-x" });
    expect(write).toHaveBeenCalledTimes(1);
    const lines = term.lines();
    expect(lines.slice(0, 4)).toEqual(["earlier", "", "[agent] > hi", ""]);
    expect(lines[4]).toContain("worker");
    expect(term.cursor()).toEqual({ row: 2, col: 12 });
  });

  it("lets the terminal wrap a long buffer, so it copies as one line", () => {
    const term = startScreen(20);
    void input.ask("> ");
    stdin.push("abcdefghijklmnopqrstuvwxyz");
    expect(term.lines()).toEqual(["earlier", "> abcdefghijklmnopqr", "stuvwxyz"]);
    expect(term.isWrapped(2)).toBe(true);
    expect(term.cursor()).toEqual({ row: 2, col: 8 });
  });

  it("the submitted prompt stays on screen as a terminal-wrapped line", async () => {
    const term = startScreen(20);
    const p = input.ask("> ");
    stdin.push("abcdefghijklmnopqrstuvwxyz\r");
    expect(await p).toBe("abcdefghijklmnopqrstuvwxyz");
    expect(term.lines()).toEqual(["earlier", "> abcdefghijklmnopqr", "stuvwxyz"]);
    expect(term.isWrapped(2)).toBe(true);
    expect(term.cursor()).toEqual({ row: 3, col: 0 });
  });

  it("^C on an empty buffer leaves '^C' after the prompt", async () => {
    const term = startScreen(80);
    const p = input.ask("> ");
    stdin.push("\x03");
    expect(await p).toBe("__ctrl_c__");
    expect(term.lines()).toEqual(["earlier", "> ^C"]);
  });

  it("^S prints the stash notice above a fresh, empty prompt", () => {
    const term = startScreen(80);
    void input.ask("> ");
    stdin.push("draft");
    stdin.push("\x13");
    expect(term.lines()).toEqual(["earlier", "✦ Prompt stashed — will be restored on next submit", ">"]);
    expect(term.cursor()).toEqual({ row: 2, col: 2 });
  });

  it("cancel() with a buffer erases the prompt and prints the auto-stash notice", async () => {
    const term = startScreen(80);
    display.startPersistentBar();
    const p = input.ask("\n> ");
    stdin.push("draft");
    input.cancel();
    expect(await p).toBeNull();
    const lines = term.lines();
    expect(lines.slice(0, 3)).toEqual(["earlier", "✦ Prompt stashed — will be restored on next input", ""]);
    expect(lines[3]).toContain("worker");
    expect(lines).toHaveLength(4);
  });

  it("typing at an empty prompt (worker waiting) still shows the typed text", async () => {
    const term = startScreen(80);
    const p = input.ask("");
    expect(term.lines()).toEqual(["earlier"]);
    stdin.push("hi");
    expect(term.lines()).toEqual(["earlier", "hi"]);
    stdin.push("\r");
    expect(await p).toBe("hi");
    expect(term.lines()).toEqual(["earlier", "hi"]);
    expect(term.cursor()).toEqual({ row: 2, col: 0 });
  });

  it("a resize redraws the prompt in place", () => {
    const term = startScreen(20);
    void input.ask("\n> ");
    stdin.push("abcdefghijklmnopqrstuvwxyz");
    display.getColumns = () => 40;
    term.resize(40, "truncate");
    process.stdout.emit("resize");
    expect(term.lines()).toEqual(["earlier", "", "> abcdefghijklmnopqrstuvwxyz"]);
    expect(term.cursor()).toEqual({ row: 2, col: 28 });
  });
});
