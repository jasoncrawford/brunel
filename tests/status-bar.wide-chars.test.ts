import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import stringWidth from "string-width";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { Display } from "../src/agent/views/display.js";
import { getConfig } from "../src/config.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

// Issue #1377: the status bar truncated and padded by .length, so a branch
// name with wide characters (CJK, emoji) made it wider than the terminal.

const COLS = 60;
const WIDE_BRANCH = "修复-状态栏-宽字符-显示问题-🎉🎉🎉-以及更多的中文字符";

let term: VirtualTerminal;
let display: Display;
let agentStatus: AgentStatus;
let originalColumns: number | undefined;

function setColumns(cols: number) {
  Object.defineProperty(process.stdout, "columns", { value: cols, configurable: true, writable: true });
}

beforeEach(() => {
  originalColumns = process.stdout.columns;
  term = new VirtualTerminal(COLS);
  setColumns(COLS);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    term.write(String(chunk));
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    term.write(args.join(" ") + "\n");
  });
  agentStatus = new AgentStatus({ agentId: "7c254628-abcd-1234-efgh-000000000000" });
  display = new Display(getConfig(), agentStatus);
});

afterEach(() => {
  display.dispose();
  vi.restoreAllMocks();
  setColumns(originalColumns as number);
});

/** Non-empty screen rows. */
const rows = () => term.lines().filter(l => l.trim() !== "");

describe("status bar with wide characters", () => {
  it("worker-mode bar stays on one row with the right side visible", () => {
    agentStatus.setWorkerModeActive(true);
    agentStatus.update({ connectionStatus: "connected", taskNumber: 1377, branch: WIDE_BRANCH });
    display.startPersistentBar();

    const barRows = rows();
    expect(barRows).toHaveLength(1);
    expect(barRows[0]).toContain("worker 7c254628");
    expect(barRows[0]).toContain("…");
    expect(barRows[0].trimEnd().endsWith("Connected")).toBe(true);
    expect(stringWidth(barRows[0])).toBeLessThan(COLS);
  });

  it("minimal bar stays on one row", () => {
    agentStatus.update({ branch: WIDE_BRANCH });
    display.startPersistentBar();

    const barRows = rows();
    expect(barRows).toHaveLength(1);
    expect(barRows[0]).toContain("worker 7c254628");
    expect(barRows[0]).toContain("…");
    expect(stringWidth(barRows[0])).toBeLessThan(COLS);
  });
});
