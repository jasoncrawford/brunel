import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PassThrough } from "stream";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { Display } from "../src/agent/views/display.js";
import { Input } from "../src/agent/views/input.js";
import { Picker } from "../src/agent/views/picker.js";
import { getConfig } from "../src/config.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

// Terminal resize (issue #1343): every component that redraws in place — the
// status bars, the ask() prompt and its suggestions, and pickers — must leave a
// clean screen when the window gets narrower or wider, whether the terminal
// reflows wrapped lines or truncates them.

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

let term: VirtualTerminal;
let display: Display;
let agentStatus: AgentStatus;
let originalColumns: number | undefined;
let origStdin: NodeJS.ReadStream;
let stdin: PassThrough;

function setColumns(cols: number) {
  Object.defineProperty(process.stdout, "columns", { value: cols, configurable: true, writable: true });
}

function start(cols: number) {
  term = new VirtualTerminal(cols);
  setColumns(cols);
}

function resize(cols: number, mode: "reflow" | "truncate") {
  term.resize(cols, mode);
  setColumns(cols);
  process.stdout.emit("resize");
}

/** Lets queued stdin "data" events reach their listeners. */
const flush = () => new Promise(r => setImmediate(r));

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
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    term.write(args.join(" ") + "\n");
  });
  agentStatus = new AgentStatus({ agentId: "7c254628-abcd-1234-efgh-000000000000" });
  agentStatus.setWorkerModeActive(true);
  agentStatus.update({ connectionStatus: "connected" });
  display = new Display(getConfig(), agentStatus);
});

afterEach(() => {
  display.dispose();
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  vi.restoreAllMocks();
  setColumns(originalColumns as number);
});

const cases: Array<[string, number, number, "reflow" | "truncate"]> = [
  ["narrower, reflowing terminal", 80, 30, "reflow"],
  ["wider, reflowing terminal", 30, 100, "reflow"],
  ["narrower, truncating terminal", 80, 30, "truncate"],
  ["wider, truncating terminal", 30, 100, "truncate"],
];

/** The bar's last row, as drawn at the current width. */
const barLine = () => term.lines()[term.lines().length - 1];

for (const [name, from, to, mode] of cases) {
  describe(`resize: ${name}`, () => {
    it("persistent status bar redraws once at the new width, below printed output", () => {
      start(from);
      display.startPersistentBar();
      display.print("first line of output");
      display.print("second line of output");
      resize(to, mode);
      display.print("third line of output");

      const screen = term.text();
      expect(count(screen, "worker 7c254628")).toBe(1);
      expect(count(screen, "Connected")).toBe(1);
      expect(barLine()).toContain("Connected");
      expect(barLine().length).toBeLessThan(to);
      for (const l of ["first", "second", "third"]) expect(count(screen, `${l} line of output`)).toBe(1);
    });

    it("query-progress bar alone (no persistent bar) redraws cleanly", () => {
      start(from);
      const long = "Working… a long progress message that is wider than a narrow terminal 12s";
      display.startBar(() => long.slice(0, (process.stdout.columns ?? 80) - 1));
      display.print("some output");
      resize(to, mode);

      const screen = term.text();
      expect(count(screen, "Working…")).toBe(1);
      expect(count(screen, "some output")).toBe(1);
      display.stopBar();
      expect(term.text()).not.toContain("Working…");
    });

    it("ask() prompt with a wrapped buffer, suggestions and the status bar redraws cleanly", async () => {
      start(from);
      display.startPersistentBar();
      display.print("earlier output");
      const input = new Input(display);
      const commands = [
        { name: "worker:start", description: "Start worker mode and wait for a task to be assigned" },
        { name: "worker:stop", description: "Stop worker mode" },
      ];
      const p = input.ask("\n[agent] > ", () => commands);
      stdin.write("/worker");
      await flush();
      resize(to, mode);

      let screen = term.text();
      expect(count(screen, "[agent] > /worker")).toBe(1);
      expect(count(screen, "/worker:start")).toBe(1);
      expect(count(screen, "/worker:stop")).toBe(1);
      expect(count(screen, "Connected")).toBe(1);

      // Typing after the resize keeps a single prompt, and a long buffer that wraps stays clean
      stdin.write("\x15"); // ^U: clear
      stdin.write("a long prompt that is going to wrap across the rows of a narrow terminal");
      await flush();
      resize(from, mode);
      stdin.write("!");
      await flush();
      screen = term.text();
      expect(count(screen, "[agent] > a long")).toBe(1);
      expect(count(term.lines().join(""), "narrow terminal!")).toBe(1);
      expect(count(screen, "Connected")).toBe(1);
      expect(count(screen, "/worker:start")).toBe(0);

      stdin.write("\r");
      await expect(p).resolves.toContain("narrow terminal!");
    });
  });
}

describe("resize: other cases", () => {
  it("ask() without any status bar (REPL mode) redraws a wrapped prompt", async () => {
    start(80);
    const input = new Input(display);
    const p = input.ask("> ");
    stdin.write("a long prompt that is going to wrap across the rows of a narrow terminal");
    await flush();
    resize(30, "reflow");
    stdin.write("!");
    await flush();
    expect(count(term.text(), "> a long")).toBe(1);
    expect(count(term.lines().join(""), "narrow terminal!")).toBe(1);
    stdin.write("\r");
    await p;
  });

  it("ask() content above the prompt survives narrowing in a reflowing terminal", async () => {
    start(80);
    display.startPersistentBar();
    display.print("earlier output");
    const input = new Input(display);
    const p = input.ask("\n[agent] > ");
    stdin.write("hello");
    await flush();
    resize(30, "reflow");
    expect(term.lines()[0]).toBe("earlier output");
    expect(count(term.text(), "[agent] > hello")).toBe(1);
    stdin.write("\r");
    await p;
  });

  it("ask() stops listening for resize when it finishes", async () => {
    start(80);
    const before = process.stdout.listenerCount("resize");
    const input = new Input(display);
    const p = input.ask("> ");
    expect(process.stdout.listenerCount("resize")).toBe(before + 1);
    stdin.write("\r");
    await p;
    expect(process.stdout.listenerCount("resize")).toBe(before);
  });

  it("resizing while a picker is open redraws the menu and the bar below it once, at the new width", async () => {
    start(80);
    display.startPersistentBar();
    display.print("earlier output");
    const picker = new Picker(display.region);
    const p = picker.pickQuestion([{ label: "Yes", description: "Proceed" }]);
    process.stdin.emit("data", "\x1b[B"); // Other: (cursor on the text-entry row)
    resize(30, "reflow");
    let screen = term.text();
    expect(count(screen, "1. Yes")).toBe(1);
    expect(count(screen, "2. Other:")).toBe(1);
    expect(count(screen, "3. Let's discuss")).toBe(1);
    expect(count(screen, "Connected")).toBe(1);
    expect(barLine().length).toBeLessThan(30);

    process.stdin.emit("data", "\x1b[A");
    process.stdin.emit("data", "\r");
    await p;
    screen = term.text();
    expect(count(screen, "Connected")).toBe(1);
    expect(barLine().length).toBeLessThan(30);
  });
});
