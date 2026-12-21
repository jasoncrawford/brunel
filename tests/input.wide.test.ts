import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PassThrough } from "stream";
import { Input } from "../src/agent/views/input.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { getConfig } from "../src/config.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

const flush = () => new Promise(r => setImmediate(r));

let term: VirtualTerminal;
let stdin: PassThrough;
let input: Input;
let origStdin: NodeJS.ReadStream;
let origColumns: number | undefined;

beforeEach(() => {
  origStdin = process.stdin;
  origColumns = process.stdout.columns;
  stdin = new PassThrough();
  stdin.setEncoding("utf8");
  (stdin as any).setRawMode = vi.fn();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, "columns", { value: 10, configurable: true, writable: true });
  term = new VirtualTerminal(10);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    term.write(String(chunk));
    return true;
  });
  input = new Input(new Display(getConfig(), new AgentStatus({ agentId: "test-agent" })));
});

afterEach(() => {
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  Object.defineProperty(process.stdout, "columns", { value: origColumns, configurable: true, writable: true });
  vi.restoreAllMocks();
});

describe("ask() with wide characters", () => {
  it("wraps wide input and leaves the cursor after the last character", async () => {
    const answer = input.ask("> ", () => []);
    stdin.push("abcd漢字");
    await flush();

    // "> abcd" fills columns 0-6; each CJK glyph takes two columns. The second
    // glyph ends in the last column, so the terminal is in pending-wrap state.
    expect(term.lines()[0]).toBe("> abcd漢字");
    expect(term.cursor()).toEqual({ row: 0, col: 9 });

    stdin.push("X");
    await flush();
    expect(term.cursor()).toEqual({ row: 1, col: 1 });

    stdin.push("\r");
    await expect(answer).resolves.toBe("abcd漢字X");
  });
});
