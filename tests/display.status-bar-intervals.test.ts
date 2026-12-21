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
  // A ghost interval draws stale text between the live interval's frames:
  // visible as a blink. Each getText below counts its calls so that every
  // tick has new text to draw.
  const ticking = (label: string) => { let n = 0; return () => `${label}-${n++}`; };

  it("only shows the second getText after startBar() is called twice without stopBar()", () => {
    display.startBar(ticking("text-A"));

    // Second call without stopBar() — should replace the first interval, not add a second.
    display.startBar(ticking("text-B"));

    const frames = framesOfOneTick();

    expect(frames.some(f => f.includes("text-A"))).toBe(false);
    expect(frames.every(f => f.includes("text-B"))).toBe(true);
    expect(term.lines()).toEqual(["", "text-B-1"]);
  });

  it("stopBar() followed by startBar() still works correctly", () => {
    display.startBar(ticking("text-A"));
    display.stopBar();
    display.startBar(ticking("text-B"));

    const frames = framesOfOneTick();

    expect(frames.some(f => f.includes("text-A"))).toBe(false);
    expect(frames.every(f => f.includes("text-B"))).toBe(true);
    expect(term.lines()).toEqual(["", "text-B-1"]);
  });

  it("three startBar() calls in a row produce only the last getText text", () => {
    display.startBar(ticking("text-A"));
    display.startBar(ticking("text-B"));
    display.startBar(ticking("text-C"));

    const frames = framesOfOneTick();

    expect(frames.some(f => f.includes("text-A") || f.includes("text-B"))).toBe(false);
    expect(frames.every(f => f.includes("text-C"))).toBe(true);
    expect(term.lines()).toEqual(["", "text-C-1"]);
  });

  it("a tick whose text hasn't changed writes nothing", () => {
    display.startBar(() => "same text");
    const frames = framesOfOneTick();
    expect(frames).toEqual([]);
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
