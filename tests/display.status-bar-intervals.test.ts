import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getConfig } from "../src/config.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { captureScreen, recordFrames } from "./helpers/screen.js";
import type { VirtualTerminal } from "./helpers/virtual-terminal.js";

let display: Display;
let agentStatus: AgentStatus;
let term: VirtualTerminal;

beforeEach(() => {
  vi.useFakeTimers();
  agentStatus = new AgentStatus({ agentId: "test-agent" });
  display = new Display(getConfig(), agentStatus);
  display.getColumns = () => 80;
  term = captureScreen(80);
});

/** The screens shown while one 500ms animation tick runs. */
function framesOfOneTick(): string[] {
  const frames = recordFrames(term);
  vi.advanceTimersByTime(500);
  return frames;
}

afterEach(() => {
  display.stopBar();
  display.stopPersistentBar();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Bug #986: ghost interval from repeated startBar() calls ──────────────────
//
// startBar() did not clear this._interval before creating a new setInterval.
// A second startBar() call (e.g. after a tool-permission prompt) left the
// first interval running with its own captured getText closure. Two intervals
// then fired alternately — each writing different text — producing the rapid
// back-and-forth blink described in the bug report.

describe("startBar() – no ghost interval on repeated calls", () => {
  // Each tick erases the bar once and redraws it once. A ghost interval adds a
  // second erase/redraw (or draws stale text): visible as a blink.
  const erasedFrames = (frames: string[], text: string) => frames.filter(f => !f.includes(text)).length;

  it("only shows the second getText after startBar() is called twice without stopBar()", () => {
    display.startBar(() => "text-A");

    // Second call without stopBar() — should replace the first interval, not add a second.
    display.startBar(() => "text-B");

    const frames = framesOfOneTick();

    expect(frames.some(f => f.includes("text-A"))).toBe(false);
    expect(erasedFrames(frames, "text-B")).toBe(1);
    expect(term.lines()).toEqual(["", "text-B"]);
  });

  it("stopBar() followed by startBar() still works correctly", () => {
    display.startBar(() => "text-A");
    display.stopBar();
    display.startBar(() => "text-B");

    const frames = framesOfOneTick();

    expect(frames.some(f => f.includes("text-A"))).toBe(false);
    expect(erasedFrames(frames, "text-B")).toBe(1);
    expect(term.lines()).toEqual(["", "text-B"]);
  });

  it("three startBar() calls in a row produce only the last getText text", () => {
    display.startBar(() => "text-A");
    display.startBar(() => "text-B");
    display.startBar(() => "text-C");

    const frames = framesOfOneTick();

    expect(frames.some(f => f.includes("text-A") || f.includes("text-B"))).toBe(false);
    expect(erasedFrames(frames, "text-C")).toBe(1);
    expect(term.lines()).toEqual(["", "text-C"]);
  });
});

// ── Bug #986: _updatePersistent() causing redundant redraws while interval runs
//
// When the 500ms animation interval is running it already redraws both bars on
// every tick. _updatePersistent() (called on every agentStatus "change" event)
// used to erase and redraw both bars as well, causing extra erase/redraw
// cycles between interval ticks — the visual flicker reported as "two
// different models/views with overlapping timers".
//
// Fix: when the primary-bar interval is active, an agentStatus change leaves
// the screen alone and the next interval tick shows the new text.

describe("agentStatus changes while the animation interval is running", () => {
  it("leave the screen untouched between ticks", () => {
    display.startBar(() => "primary-text");
    display.startPersistentBar();
    const before = term.text();

    const frames = recordFrames(term);
    agentStatus.update({ connectionStatus: "handshaking" });

    expect(frames.every(f => f === before)).toBe(true);
  });

  it("are shown at once when no interval is running", () => {
    // Only the persistent bar is running — no animation interval.
    agentStatus.setWorkerModeActive(true);
    display.startPersistentBar();
    expect(term.text()).not.toContain("Connected");

    agentStatus.update({ connectionStatus: "connected" });

    const lines = term.lines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("Connected");
  });

  it("are shown on the next interval tick", () => {
    display.startBar(() => "primary-text");
    display.startPersistentBar();

    agentStatus.update({ connectionStatus: "connected" });
    agentStatus.setWorkerModeActive(true);
    expect(term.text()).not.toContain("Connected");

    vi.advanceTimersByTime(500);

    const lines = term.lines();
    expect(lines.slice(0, 3)).toEqual(["", "primary-text", ""]);
    expect(lines[3]).toContain("Connected");
    expect(lines).toHaveLength(4);
  });
});
