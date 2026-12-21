import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getConfig } from "../src/config.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { captureScreen } from "./helpers/screen.js";
import type { VirtualTerminal } from "./helpers/virtual-terminal.js";

let testDisplay: Display;
let term: VirtualTerminal;

const TS = /^\d{2}:\d{2}:\d{2} /;

beforeEach(() => {
  testDisplay = new Display(getConfig(), new AgentStatus({ agentId: "test-agent" }));
  testDisplay.stopBar();
  getConfig().verbose = false;
  term = captureScreen(80);
});

afterEach(() => {
  testDisplay.stopBar();
  getConfig().verbose = false;
  vi.restoreAllMocks();
});

/** Screen column where `text` starts on `row`. */
const colOf = (row: number, text: string) => term.lines()[row].indexOf(text);

describe("print() timestamps", () => {
  it("verbose=false: no timestamp prepended", () => {
    testDisplay.print("hello");
    expect(term.lines()).toEqual(["hello"]);
  });

  it("verbose=true: prepends HH:MM:SS timestamp before the message", () => {
    getConfig().verbose = true;
    testDisplay.print("hello");
    expect(term.lines()).toHaveLength(1);
    expect(term.lines()[0]).toMatch(/^\d{2}:\d{2}:\d{2} hello$/);
  });

  it("verbose=true: timestamp is dark gray and doesn't change the message's colours", () => {
    getConfig().verbose = true;
    testDisplay.print("styled");
    expect(term.foreground(0, 0)).toBe("90");
    expect(term.foreground(0, colOf(0, "styled"))).toBeNull();
  });

  it("verbose=true: the timestamp resets only the foreground, so a background carries onto continuation lines", () => {
    getConfig().verbose = true;
    testDisplay.print("plain \x1b[48;5;22mgreen\nstill green\x1b[49m");
    expect(term.background(0, colOf(0, "green"))).toBe("48;5;22");
    expect(term.background(1, colOf(1, "still green"))).toBe("48;5;22");
  });

  it("verbose=true: opening color is re-applied to continuation lines", () => {
    getConfig().verbose = true;
    // A color-wrapped multi-line block like c.gray() produces
    testDisplay.print("\x1b[38;5;246m\nline one\nline two\x1b[0m");
    expect(term.lines()).toHaveLength(3);
    expect(term.foreground(1, colOf(1, "line one"))).toBe("38;5;246");
    expect(term.foreground(2, colOf(2, "line two"))).toBe("38;5;246");
  });

  it("verbose=true: each line of multi-line output gets a timestamp", () => {
    getConfig().verbose = true;
    testDisplay.print("line one\nline two\nline three");
    const lines = term.lines();
    expect(lines).toHaveLength(3);
    expect(lines.map(l => l.replace(TS, ""))).toEqual(["line one", "line two", "line three"]);
    for (const l of lines) expect(l).toMatch(TS);
  });

  it("verbose=true: print(null) still no-ops", () => {
    getConfig().verbose = true;
    testDisplay.print(null);
    expect(term.lines()).toEqual([]);
    expect(term.cursor()).toEqual({ row: 0, col: 0 });
  });
});
