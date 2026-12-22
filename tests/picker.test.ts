import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { Picker, PickerCancelledError, PickerAbortedError } from "../src/agent/views/picker.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { Display } from "../src/agent/views/display.js";
import { Input } from "../src/agent/views/input.js";
import { getConfig } from "../src/config.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";
import { captureScreen } from "./helpers/screen.js";
import { CancelledError, Foreground } from "../src/agent/views/interrupt.js";

// ── Pickers for tests that don't care about the display ─────────────────────
//
// A Picker draws through a display's region. Tests that only look at the menu
// use a fresh Display (no bars started) for each picker, disposed after the
// test. Disposal writes a show-cursor escape, so it is swallowed here: the
// describe blocks' own afterEach hooks restore their stdout mocks first.

const pickerDisplays: Display[] = [];

function newPicker(): Picker {
  const display = new Display(getConfig(), new AgentStatus({ agentId: "picker-test" }));
  pickerDisplays.push(display);
  return new Picker(display.region);
}

afterEach(() => {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    for (const display of pickerDisplays.splice(0)) display.dispose();
  } finally {
    write.mockRestore();
  }
});

// ── Status bars ──────────────────────────────────────────────────────────────
//
// A picker is a layer of the display's live region, drawn above the status
// bars. The bars stay visible below the menu while it is open (they used to be
// cleared for the duration) and are redrawn below whatever the menu leaves on
// screen when it finishes.

describe("Picker: status bars stay visible below the menu", () => {
  const COLS = 60;
  let term: VirtualTerminal;
  let display: Display;
  let originalColumns: number | undefined;

  beforeEach(() => {
    originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", { value: COLS, configurable: true, writable: true });
    term = captureScreen(COLS);
    display = new Display(getConfig(), new AgentStatus({ agentId: "status-bar-test" }));
    display.startPersistentBar();
  });

  afterEach(() => {
    display.dispose();
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, "columns", { value: originalColumns, configurable: true, writable: true });
  });

  // The status bar renders the agentId's first 8 chars ("worker status-b").
  const BAR_MARKER = "status-b";
  const barRow = () => term.lines().findIndex(l => l.includes(BAR_MARKER));
  const barCount = () => term.text().split(BAR_MARKER).length - 1;

  type Case = { name: string; start: (p: Picker) => Promise<unknown>; first: string };
  const cases: Case[] = [
    { name: "pick()", start: p => p.pick(["Option A", "Option B"]), first: "Option A" },
    { name: "pickMultiple()", start: p => p.pickMultiple(["Choice A", "Choice B"]), first: "○ Choice A" },
    { name: "pickQuestion()", start: p => p.pickQuestion([{ label: "Yes", description: "Proceed" }]), first: "1. Yes. Proceed" },
    { name: "pickSettingsMenu()", start: p => p.pickSettingsMenu([{ label: "model", display: "opus" }], () => {}), first: "Arrows to choose settings, Enter when done" },
  ];

  for (const { name, start, first } of cases) {
    it(`${name}: the bar is drawn below the open menu, and below the menu it leaves on Enter`, async () => {
      const promise = start(new Picker(display.region));
      expect(term.lines()[0]).toBe(`▶ ${first}`);
      expect(barRow()).toBeGreaterThan(1);
      expect(term.lines()[barRow() - 1]).toBe("");
      expect(barCount()).toBe(1);

      process.stdin.emit("data", "\r");
      await promise;
      expect(term.lines()[0]).toContain(first);
      expect(barRow()).toBeGreaterThan(1);
      expect(term.lines()[barRow() - 1]).toBe("");
      expect(barCount()).toBe(1);
    });
  }

  it("Escape takes the menu off the screen and leaves the bar", async () => {
    const promise = new Picker(display.region).pick(["Option A", "Option B"], { escapable: true });
    process.stdin.emit("data", "\x1b");
    await promise;
    expect(term.lines()).toEqual(["", expect.stringContaining(BAR_MARKER)]);
  });

  it("^C in pick() without config takes the menu off the screen and leaves the bar", async () => {
    const promise = new Picker(display.region).pick(["Allow", "Deny"]);
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toBe(-1);
    expect(term.lines()).toEqual(["", expect.stringContaining(BAR_MARKER)]);
  });

  // ^C cancels: a cancelled menu holds no answer, so every picker takes it off
  // the screen (pickMultiple() and pickQuestion() used to leave it, #1451).
  const cancelCases: Case[] = [
    ...cases.filter(c => c.name !== "pickQuestion()"),
    { name: "pickQuestion() in Other: text entry", start: p => {
      const promise = p.pickQuestion([{ label: "Yes", description: "Proceed" }]);
      process.stdin.emit("data", "\x1b[B");
      process.stdin.emit("data", "half an answer");
      return promise;
    }, first: "" },
    cases.find(c => c.name === "pickQuestion()")!,
  ];
  for (const { name, start } of cancelCases) {
    it(`${name}: ^C takes the menu off the screen and leaves the bar`, async () => {
      const promise = start(new Picker(display.region));
      process.stdin.emit("data", "\x03");
      await promise.catch(() => {});
      expect(term.lines()).toEqual(["", expect.stringContaining(BAR_MARKER)]);
    });
  }

  it("abort takes the menu off the screen and leaves the bar", async () => {
    const ac = new AbortController();
    const promise = new Picker(display.region).pickQuestion([{ label: "Yes", description: "Proceed" }], ac.signal);
    ac.abort();
    await expect(promise).rejects.toBeInstanceOf(PickerAbortedError);
    expect(term.lines()).toEqual(["", expect.stringContaining(BAR_MARKER)]);
  });
});

// A Picker has no region of its own: it draws only through the display's
// region, so there is never a second owner of the bottom of the screen.
describe("Picker requires a region", () => {
  it("cannot be constructed without one", () => {
    // @ts-expect-error — the region argument is required
    const construct = () => new Picker();
    expect(construct).toBeTypeOf("function");
  });
});

// ── Issue #832: status bar corruption when ask() is active ───────────────────
//
// Bug: when the picker ran while ask() owned the screen (e.g. SIGINT fired
// during the "[agent] > " prompt), picker options overwrote the status bar
// rows, and the bar was never redrawn below the options.
//
// Fix: Picker accepts an optional onStart callback called before it draws.
// The composition root wires this to input.cancel(), which takes the prompt
// off the screen, so the bar is drawn below the options.
//
// Behavioral test: start a real persistent status bar and a real ask(), run a
// picker, then verify that the status bar text appears in stdout *after* the
// picker options.

describe("Picker: status bar not corrupted when ask() is active (issue #832)", () => {
  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
  });

  function setup() {
    const agentStatus = new AgentStatus({ agentId: "status-bar-test" });
    const display = new Display(getConfig(), agentStatus);

    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });

    // Start the persistent bar — writes initial bar text (including "status-b",
    // the first 8 chars of the agentId) to stdout before the picker runs.
    display.startPersistentBar();

    // ask() owns the prompt, as it does at the "[agent] > " prompt.
    const input = new Input(display);
    void input.ask("\n[agent] > ");

    // As wired by the composition root.
    const onStart = () => input.cancel();

    return { display, written, onStart };
  }

  // "status-b" is the first 8 chars of agentId "status-bar-test", which the
  // status bar renders as "worker status-b". It appears in stdout whenever
  // the status layer is drawn.
  const BAR_MARKER = "status-b";

  it("pick(): status bar text appears after picker options in stdout", async () => {
    const { display, written, onStart } = setup();
    const picker = new Picker(display.region, onStart);

    const promise = picker.pick(["Option A", "Option B"]);
    process.stdin.emit("data", "\r");
    await promise;

    const all = written.join("");
    const afterOptions = all.indexOf(BAR_MARKER, all.indexOf("Option A"));
    expect(afterOptions).toBeGreaterThan(-1);
  });

  it("pickMultiple(): status bar text appears after picker options in stdout", async () => {
    const { display, written, onStart } = setup();
    const picker = new Picker(display.region, onStart);

    const promise = picker.pickMultiple(["Choice A", "Choice B"]);
    process.stdin.emit("data", "\r");
    await promise;

    const all = written.join("");
    const afterOptions = all.indexOf(BAR_MARKER, all.indexOf("Choice A"));
    expect(afterOptions).toBeGreaterThan(-1);
  });

  it("pickQuestion(): status bar text appears after picker options in stdout", async () => {
    const { display, written, onStart } = setup();
    const picker = new Picker(display.region, onStart);
    const opts = [{ label: "Yes", description: "Proceed" }];

    const promise = picker.pickQuestion(opts);
    process.stdin.emit("data", "\r");
    await promise;

    const all = written.join("");
    const afterOptions = all.indexOf(BAR_MARKER, all.indexOf("Yes"));
    expect(afterOptions).toBeGreaterThan(-1);
  });
});

// ── Issue #887: ^C at picker should not exit the process ──────────────────────
//
// Bug: All picker methods called process.exit(0) when Ctrl+C was pressed, which
// killed the whole agent instead of just cancelling the current operation.
//
// Fix: On ^C, picker methods should clean up and resolve/reject gracefully:
// - pick() without config → resolves with -1 (sentinel for "cancelled")
// - pick() with config → resolves with { type: "cancelled" } (same as Escape)
// - pickMultiple() → rejects with PickerCancelledError
// - pickQuestion() → rejects with PickerCancelledError

describe("Picker: textEntryIndex allows text entry on any option", () => {
  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
  });

  it("non-last option with textEntryIndex: typing text and Enter returns { type: 'other', text }", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pick(["Option A", "Claim a task...", "Option C"], { textEntryIndex: 1 });
    // Navigate down to index 1 (text entry)
    process.stdin.emit("data", "\x11");
    // Type a task ID
    process.stdin.emit("data", "t");
    process.stdin.emit("data", "a");
    process.stdin.emit("data", "s");
    process.stdin.emit("data", "k");
    process.stdin.emit("data", "-");
    process.stdin.emit("data", "4");
    process.stdin.emit("data", "2");
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "task-42" });
  });

  it("non-last option with textEntryIndex: non-text-entry options still return { type: 'selected', index }", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pick(["Option A", "Claim a task...", "Option C"], { textEntryIndex: 1 });
    // Navigate down twice to index 2 (regular option after text-entry option)
    process.stdin.emit("data", "\x11"); // index 1 (text mode)
    process.stdin.emit("data", "\x11"); // index 2 (exit text mode, regular selection)
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "selected", index: 2 });
  });

  it("textEntryIndex: ^C in text mode resolves with { type: 'cancelled' }", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pick(["Option A", "Claim a task...", "Option C"], { textEntryIndex: 1 });
    process.stdin.emit("data", "\x11"); // navigate to text-entry option
    process.stdin.emit("data", "\x03"); // Ctrl+C
    await expect(promise).resolves.toEqual({ type: "cancelled" });
  });
});

// ── Issue #1007: textEntryPrefix preserves option label during text entry ──────
//
// Bug: the text-entry row replaced its label with "Other: <typed text>" as soon
// as the user started typing. A meaningful label like "Claim a specific task:"
// disappeared mid-interaction.
//
// Fix: PickConfig accepts an optional textEntryPrefix. When set, it is used as
// the visible prefix in text mode instead of the hard-coded "Other: " string.
// The cursor-positioning math in positionTextCursor() also uses the actual
// prefix length rather than the hard-coded 10.

describe("Picker: textEntryPrefix option (issue #1007)", () => {
  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
  });

  it("renders custom prefix in text mode instead of 'Other: '", async () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    const picker = newPicker();

    const prefix = "Claim a specific task: ";
    const promise = picker.pick(
      ["Option A", "Claim a specific task:", "Option C"],
      { textEntryIndex: 1, textEntryPrefix: prefix },
    );
    process.stdin.emit("data", "\x11"); // navigate to index 1 → text mode
    process.stdin.emit("data", "t");
    process.stdin.emit("data", "\r");
    await promise;

    const all = written.join("");
    expect(all).toContain("Claim a specific task: ");
    expect(all).not.toContain("Other: t");
  });

  it("positions cursor after actual prefix length, not hard-coded 10", async () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    const picker = newPicker();

    const prefix = "Claim a specific task: "; // 23 chars → cursor col = 2 ("▶ ") + 23 = 25
    const promise = picker.pick(
      ["Option A", "Claim a specific task:", "Option C"],
      { textEntryIndex: 1, textEntryPrefix: prefix },
    );
    process.stdin.emit("data", "\x11"); // navigate → triggers positionTextCursor with empty buf
    process.stdin.emit("data", "\x03"); // cancel
    await promise;

    const all = written.join("");
    // Cursor should move right by 2 ("▶ ") + 23 (prefix) = 25 columns
    expect(all).toContain("\x1b[25C");
    // Must NOT use the old hard-coded 10 value for this prefix
    expect(all).not.toContain("\x1b[10C");
  });
});

describe("Picker: ^C cancels cleanly without calling process.exit (issue #887)", () => {
  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
  });

  it("pick() without config: ^C resolves with -1 instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pick(["Allow", "Deny"]);
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toBe(-1);
  });

  it("pick() with config: ^C resolves with { type: 'cancelled' } instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pick(["Allow", "Deny"], { escapable: true });
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
  });

  it("pick() with config (non-escapable): ^C resolves with { type: 'cancelled' } instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pick(["Allow", "Deny"], {});
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
  });

  it("pick() without config in text mode: ^C resolves with -1 instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pick(["Option A", "Other"], { lastIsTextEntry: true });
    // Navigate to "Other" to enter text mode, then ^C
    process.stdin.emit("data", "\x11"); // down arrow → select "Other" (text mode)
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
  });

  it("pickMultiple(): ^C rejects with PickerCancelledError instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();

    const promise = picker.pickMultiple(["A", "B"]);
    process.stdin.emit("data", "\x03");
    await expect(promise).rejects.toBeInstanceOf(PickerCancelledError);
  });

  it("pickQuestion(): ^C rejects with PickerCancelledError instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();
    const opts = [{ label: "Yes", description: "Proceed" }];

    const promise = picker.pickQuestion(opts);
    process.stdin.emit("data", "\x03");
    await expect(promise).rejects.toBeInstanceOf(PickerCancelledError);
  });

  it("pickQuestion() in text mode: ^C rejects with PickerCancelledError instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = newPicker();
    const opts = [{ label: "Yes", description: "Proceed" }];

    const promise = picker.pickQuestion(opts);
    // Navigate to "Other:" option to enter text mode, then ^C
    // "Other:" is second-to-last, "Let's discuss" is last
    // Down twice from "Yes" → past "Let's discuss" ... actually let's just send ^C directly in normal mode
    process.stdin.emit("data", "\x11"); // down → "Other:" (text mode)
    process.stdin.emit("data", "\x03");
    await expect(promise).rejects.toBeInstanceOf(PickerCancelledError);
  });

});

// ── Wrapped rows (issue #1331) ────────────────────────────────────────────────
//
// The bug: redraws moved the cursor up by the number of *options*, not the
// number of *terminal rows* they occupy. Options long enough to wrap left stale
// copies on screen every time the selection moved.

describe("Picker: options that wrap across multiple terminal rows (issue #1331)", () => {
  const COLS = 40;
  let term: VirtualTerminal;
  let originalColumns: number | undefined;

  const UP = "\x1b[A";
  const DOWN = "\x1b[B";
  const long = (name: string) =>
    `${name} has a fairly long description that will certainly wrap across several rows of a narrow terminal.`;

  beforeEach(() => {
    term = new VirtualTerminal(COLS);
    originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", { value: COLS, configurable: true, writable: true });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      term.write(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, "columns", { value: originalColumns, configurable: true, writable: true });
  });

  const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

  it("pickQuestion(): arrowing up and down leaves exactly one copy of each option", async () => {
    const picker = newPicker();
    const opts = [
      { label: "Ella", description: long("Ella") },
      { label: "Billie", description: long("Billie") },
      { label: "Sarah", description: long("Sarah") },
    ];
    const promise = picker.pickQuestion(opts);
    for (const key of [DOWN, DOWN, UP, DOWN, DOWN, UP, UP, UP]) process.stdin.emit("data", key);

    const screen = term.text();
    expect(count(screen, "1. Ella")).toBe(1);
    expect(count(screen, "2. Billie")).toBe(1);
    expect(count(screen, "3. Sarah")).toBe(1);
    expect(count(screen, "4. Other:")).toBe(1);
    expect(count(screen, "5. Let's discuss")).toBe(1);
    expect(count(screen, "▶")).toBe(1);
    // Last key press landed back on option 1 (Ella), from Other: via Sarah, Billie.
    expect(term.lines()[0]).toMatch(/^▶ 1\. Ella/);

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "answer", value: "Ella" });
  });

  it("pickQuestion(): typing into Other: below wrapped options writes on the Other: row", async () => {
    const picker = newPicker();
    const opts = [
      { label: "Ella", description: long("Ella") },
      { label: "Billie", description: long("Billie") },
    ];
    const promise = picker.pickQuestion(opts);
    process.stdin.emit("data", "3"); // jump to Other:
    process.stdin.emit("data", "hi");
    process.stdin.emit("data", UP); // leave text mode
    process.stdin.emit("data", DOWN); // and come back

    const screen = term.text();
    expect(count(screen, "1. Ella")).toBe(1);
    expect(count(screen, "2. Billie")).toBe(1);
    expect(count(screen, "Other:")).toBe(1);
    expect(count(screen, "▶")).toBe(1);

    process.stdin.emit("data", "yo");
    expect(term.lines()).toContain("▶ 3. Other: yo");

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "yo" });

    // Submitting parks the cursor below the menu, so later output doesn't overwrite it
    process.stdout.write("NEXT");
    const lines = term.lines();
    expect(lines[lines.length - 1]).toBe("NEXT");
    expect(term.text()).toContain("4. Let's discuss");
  });

  it("pickQuestion(): typing an Other: answer long enough to wrap does not duplicate rows", async () => {
    const picker = newPicker();
    const promise = picker.pickQuestion([{ label: "Yes", description: "Proceed" }]);
    process.stdin.emit("data", DOWN); // Other:
    const answer = "an answer that is long enough to wrap past the edge of the terminal";
    for (const ch of answer) process.stdin.emit("data", ch);
    process.stdin.emit("data", DOWN); // Let's discuss
    process.stdin.emit("data", UP); // back to Other: (text cleared)
    process.stdin.emit("data", UP); // Yes

    const screen = term.text();
    expect(count(screen, "1. Yes")).toBe(1);
    expect(count(screen, "Other:")).toBe(1);
    expect(count(screen, "Let's discuss")).toBe(1);
    expect(screen).not.toContain("edge of");
    expect(term.lines()).toHaveLength(3);

    process.stdin.emit("data", "\r");
    await promise;
  });

  it("pick(): arrowing leaves exactly one copy of each wrapped option", async () => {
    const picker = newPicker();
    const promise = picker.pick([long("Alpha"), long("Beta"), long("Gamma")]);
    for (const key of [DOWN, DOWN, DOWN, UP]) process.stdin.emit("data", key);

    const screen = term.text();
    expect(count(screen, "Alpha has")).toBe(1);
    expect(count(screen, "Beta has")).toBe(1);
    expect(count(screen, "Gamma has")).toBe(1);
    expect(count(screen, "▶")).toBe(1);

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toBe(2);
  });

  it("pick(): text entry row above wrapped options keeps typed text on its own row", async () => {
    const picker = newPicker();
    const promise = picker.pick(
      ["Short", "Other:", long("Alpha"), long("Beta")],
      { textEntryIndex: 1 },
    );
    process.stdin.emit("data", DOWN); // text entry
    process.stdin.emit("data", "x");
    process.stdin.emit("data", DOWN); // Alpha
    process.stdin.emit("data", UP); // back to text entry
    process.stdin.emit("data", "ok");

    const screen = term.text();
    expect(count(screen, "Alpha has")).toBe(1);
    expect(count(screen, "Beta has")).toBe(1);
    expect(count(screen, "Other:")).toBe(1);
    expect(term.lines()[1]).toBe("▶ Other: ok");

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "ok" });
  });

  it("pick(): Escape erases all wrapped rows", async () => {
    const picker = newPicker();
    const promise = picker.pick([long("Alpha"), long("Beta")], { escapable: true });
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", "\x1b");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
    expect(term.text()).toBe("");
  });

  it("pickMultiple(): arrowing and toggling leaves exactly one copy of each wrapped option", async () => {
    const picker = newPicker();
    const promise = picker.pickMultiple([long("Alpha"), long("Beta")]);
    for (const key of [DOWN, " ", UP, DOWN]) process.stdin.emit("data", key);

    const screen = term.text();
    expect(count(screen, "Alpha has")).toBe(1);
    expect(count(screen, "Beta has")).toBe(1);
    expect(count(screen, "▶")).toBe(1);

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual([1]);
  });

  // Wide characters (CJK, most emoji) take two columns each (issue #1344).
  const cjk = (name: string) => `${name} ${"東京大阪京都".repeat(4)}`; // 1 + name + 48 cols: wraps at 40

  it("pick(): arrowing leaves exactly one copy of options containing wide characters", async () => {
    const picker = newPicker();
    const promise = picker.pick([cjk("A"), cjk("B"), `C ${"🎉".repeat(20)}`]);
    for (const key of [DOWN, DOWN, UP, UP, DOWN]) process.stdin.emit("data", key);

    const screen = term.text();
    expect(count(screen, "A 東京")).toBe(1);
    expect(count(screen, "B 東京")).toBe(1);
    expect(count(screen, "C 🎉")).toBe(1);
    expect(count(screen, "▶")).toBe(1);

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toBe(1);
  });

  it("pick(): a wide character that doesn't fit the last column wraps early and is counted", async () => {
    const picker = newPicker();
    // "▶ a" (3 cols) + 18 wide chars fills 39 cols; the 19th can't fit in the
    // last column, so it starts row 2, which 20 wide chars fill; "b" is on row 3.
    // Total width is 80 = 2 × 40, but the line occupies three rows.
    const tricky = `a${"東".repeat(38)}b`;
    const promise = picker.pick([tricky, "Second"]);
    for (const key of [DOWN, UP, DOWN]) process.stdin.emit("data", key);

    const screen = term.text();
    expect(count(screen, "Second")).toBe(1);
    expect(count(screen, "▶")).toBe(1);
    expect(term.lines()).toHaveLength(4);

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toBe(1);
  });

  it("pickQuestion(): typing wide characters into Other: keeps them on the Other: row", async () => {
    const picker = newPicker();
    const promise = picker.pickQuestion([{ label: "Yes", description: cjk("Proceed") }]);
    process.stdin.emit("data", DOWN); // Other:
    for (const ch of "日本語".repeat(7)) process.stdin.emit("data", ch); // wraps
    process.stdin.emit("data", DOWN); // Let's discuss
    process.stdin.emit("data", UP); // back to Other: (text cleared)
    process.stdin.emit("data", "ok");

    const screen = term.text();
    expect(count(screen, "1. Yes")).toBe(1);
    expect(count(screen, "Other:")).toBe(1);
    expect(count(screen, "Let's discuss")).toBe(1);
    expect(term.lines()).toContain("▶ 2. Other: ok");

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "ok" });
  });

  it.each([
    ["an emoji", "😀"],
    ["a skin-tone emoji", "👍🏽"],
    ["a flag", "🇫🇷"],
    ["a combining accent", "é"],
  ])("pickQuestion(): backspace in Other: deletes %s as one character", async (_name, grapheme) => {
    const picker = newPicker();
    const promise = picker.pickQuestion([{ label: "Yes", description: "Proceed" }]);
    process.stdin.emit("data", DOWN); // Other:
    process.stdin.emit("data", "ok");
    process.stdin.emit("data", grapheme);
    process.stdin.emit("data", "\x7f");

    expect(term.lines()).toContain("▶ 2. Other: ok");

    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "ok" });
  });

  it("pickSettingsMenu(): arrowing leaves exactly one copy of each wrapped row", async () => {
    const picker = newPicker();
    const promise = picker.pickSettingsMenu(
      [
        { label: "model", display: long("Model") },
        { label: "effort", display: long("Effort") },
      ],
      () => {},
    );
    for (const key of [DOWN, DOWN, UP]) process.stdin.emit("data", key);

    const screen = term.text();
    expect(count(screen, "Model has")).toBe(1);
    expect(count(screen, "Effort has")).toBe(1);
    expect(count(screen, "Arrows to choose")).toBe(1);

    process.stdin.emit("data", "\x1b");
    await promise;
    expect(term.text()).toBe("");
  });
});

// ── Abort signal (issue #1342) ────────────────────────────────────────────────
//
// When the SDK gives up on a PreToolUse hook (timeout), it aborts the hook's
// signal. The picker must then tear itself down — remove its stdin listener,
// and take its menu off the screen — instead of lingering invisibly
// and swallowing keystrokes typed later at the prompt.

describe("Picker: abort signal tears the picker down (issue #1342)", () => {
  const COLS = 40;
  let term: VirtualTerminal;
  let writes: string[];
  let originalColumns: number | undefined;

  beforeEach(() => {
    term = new VirtualTerminal(COLS);
    writes = [];
    originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", { value: COLS, configurable: true, writable: true });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      term.write(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, "columns", { value: originalColumns, configurable: true, writable: true });
  });

  const long = "a fairly long description that will certainly wrap across several rows of a narrow terminal";

  type Case = { name: string; start: (p: Picker, signal: AbortSignal) => Promise<unknown> };
  const cases: Case[] = [
    { name: "pick() without config", start: (p, signal) => p.pick(["Allow", "Deny"], undefined, signal) },
    { name: "pick() with config", start: (p, signal) => p.pick(["A", "B", "C"], { escapable: true }, signal) },
    { name: "pickMultiple()", start: (p, signal) => p.pickMultiple(["A", `B — ${long}`], undefined, signal) },
    { name: "pickQuestion()", start: (p, signal) => p.pickQuestion([{ label: "Yes", description: long }], signal) },
    { name: "pickSettingsMenu()", start: (p, signal) => p.pickSettingsMenu([{ label: "model", display: long }], () => {}, signal) },
  ];

  for (const { name, start } of cases) {
    it(`${name}: abort rejects with PickerAbortedError, removes the stdin listener, and erases the menu`, async () => {
      const before = process.stdin.listenerCount("data");
      const ac = new AbortController();

      const promise = start(newPicker(), ac.signal);
      expect(process.stdin.listenerCount("data")).toBe(before + 1);
      expect(term.text()).not.toBe("");

      ac.abort();
      await expect(promise).rejects.toBeInstanceOf(PickerAbortedError);

      expect(process.stdin.listenerCount("data")).toBe(before);
      expect(term.text()).toBe("");
    });

    it(`${name}: abort removes the resize listener`, async () => {
      const before = process.stdout.listenerCount("resize");
      const ac = new AbortController();
      const promise = start(newPicker(), ac.signal);
      expect(process.stdout.listenerCount("resize")).toBe(before + 1);

      ac.abort();
      await expect(promise).rejects.toBeInstanceOf(PickerAbortedError);
      expect(process.stdout.listenerCount("resize")).toBe(before);
    });

    it(`${name}: stdin data after abort produces no output`, async () => {
      const ac = new AbortController();
      const promise = start(newPicker(), ac.signal);
      ac.abort();
      await promise.catch(() => {});
      writes.length = 0;

      process.stdin.emit("data", "1");
      process.stdin.emit("data", "2");
      process.stdin.emit("data", "\r");

      expect(writes).toEqual([]);
    });

    it(`${name}: an already-aborted signal rejects without rendering or listening`, async () => {
      const before = process.stdin.listenerCount("data");
      const ac = new AbortController();
      ac.abort();

      await expect(start(newPicker(), ac.signal)).rejects.toBeInstanceOf(PickerAbortedError);

      expect(process.stdin.listenerCount("data")).toBe(before);
      expect(writes).toEqual([]);
    });
  }

  it("pickQuestion() in Other: text mode: abort erases the whole menu", async () => {
    const ac = new AbortController();
    const promise = newPicker().pickQuestion([{ label: "Yes", description: long }], ac.signal);
    process.stdin.emit("data", "\x1b[B"); // down → "Other:" (text mode; cursor parked on that row)
    process.stdin.emit("data", "typed answer");

    ac.abort();
    await promise.catch(() => {});

    expect(term.text()).toBe("");
  });

  it("completing normally removes the abort listener (later abort is a no-op)", async () => {
    const ac = new AbortController();
    const promise = newPicker().pickQuestion([{ label: "Yes", description: "Proceed" }], ac.signal);
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "answer", value: "Yes" });
    writes.length = 0;

    ac.abort();

    expect(writes).toEqual([]);
  });
});

// ── Terminal resize (issue #1343) ─────────────────────────────────────────────
//
// The bug: MenuArea measured wrapped row counts at the width in effect when the
// menu was drawn. After a resize the terminal reflows (or truncates) those rows,
// so the next redraw moved the cursor up the wrong distance, duplicating or
// leaving stale menu lines. Pickers now redraw on resize, erasing generously.

describe("Picker: terminal resize (issue #1343)", () => {
  let term: VirtualTerminal;
  let originalColumns: number | undefined;
  let baselineResizeListeners: number;

  const UP = "\x1b[A";
  const DOWN = "\x1b[B";
  const long = (name: string) =>
    `${name} has a fairly long description that will certainly wrap across several rows of a narrow terminal.`;
  const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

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

  beforeEach(() => {
    originalColumns = process.stdout.columns;
    baselineResizeListeners = process.stdout.listenerCount("resize");
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      term.write(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, "columns", { value: originalColumns, configurable: true, writable: true });
  });

  const cases: Array<[string, number, number, "reflow" | "truncate"]> = [
    ["narrower, reflowing terminal", 80, 30, "reflow"],
    ["wider, reflowing terminal", 30, 100, "reflow"],
    ["narrower, truncating terminal", 80, 30, "truncate"],
    ["wider, truncating terminal", 30, 100, "truncate"],
  ];

  for (const [name, from, to, mode] of cases) {
    it(`pickQuestion(): ${name} leaves one copy of each option`, async () => {
      start(from);
      const picker = newPicker();
      const opts = [
        { label: "Ella", description: long("Ella") },
        { label: "Billie", description: long("Billie") },
        { label: "Sarah", description: long("Sarah") },
      ];
      const promise = picker.pickQuestion(opts);
      process.stdin.emit("data", DOWN);
      resize(to, mode);
      // Every option shows exactly once right after the resize…
      let screen = term.text();
      for (const label of ["1. Ella", "2. Billie", "3. Sarah", "4. Other:", "5. Let's discuss"]) {
        expect(count(screen, label)).toBe(1);
      }
      expect(count(screen, "▶")).toBe(1);
      expect(term.lines()[0]).toMatch(/^ {2}1\. Ella/);

      // …and after further redraws at the new width.
      for (const key of [DOWN, UP, UP]) process.stdin.emit("data", key);
      screen = term.text();
      for (const label of ["1. Ella", "2. Billie", "3. Sarah", "4. Other:", "5. Let's discuss"]) {
        expect(count(screen, label)).toBe(1);
      }
      expect(count(screen, "▶")).toBe(1);
      expect(term.lines()[0]).toMatch(/^▶ 1\. Ella/);

      process.stdin.emit("data", "\r");
      await expect(promise).resolves.toEqual({ type: "answer", value: "Ella" });
    });

    it(`pick(): ${name} keeps typed text-entry on its own row`, async () => {
      start(from);
      const picker = newPicker();
      const promise = picker.pick([long("Alpha"), "Other:", long("Beta")], { textEntryIndex: 1 });
      process.stdin.emit("data", DOWN);
      process.stdin.emit("data", "hello");
      resize(to, mode);
      process.stdin.emit("data", " there");

      const screen = term.text();
      expect(count(screen, "Alpha has")).toBe(1);
      expect(count(screen, "Beta has")).toBe(1);
      expect(count(screen, "Other:")).toBe(1);
      expect(term.lines()).toContain("▶ Other: hello there");

      process.stdin.emit("data", "\r");
      await expect(promise).resolves.toEqual({ type: "other", text: "hello there" });
    });
  }

  it("reflowing terminal, narrower: content printed above the menu survives", async () => {
    start(80);
    process.stdout.write("Which singer?\r\n");
    const picker = newPicker();
    const promise = picker.pickQuestion([{ label: "Ella", description: long("Ella") }]);
    resize(30, "reflow");
    expect(term.lines()[0]).toBe("Which singer?");
    expect(count(term.text(), "1. Ella")).toBe(1);
    process.stdin.emit("data", "\r");
    await promise;
  });

  it("pickMultiple() and pickSettingsMenu() redraw cleanly on resize", async () => {
    start(80);
    const picker = newPicker();
    const multi = picker.pickMultiple([long("Alpha"), long("Beta")], "Pick some:");
    resize(30, "reflow");
    process.stdin.emit("data", DOWN);
    let screen = term.text();
    expect(count(screen, "Pick some:")).toBe(1);
    expect(count(screen, "Alpha has")).toBe(1);
    expect(count(screen, "Beta has")).toBe(1);
    process.stdin.emit("data", "\r");
    await multi;

    start(80);
    const settings = picker.pickSettingsMenu(
      [{ label: "model", display: long("Model") }, { label: "effort", display: long("Effort") }],
      () => {},
    );
    resize(30, "reflow");
    process.stdin.emit("data", DOWN);
    screen = term.text();
    expect(count(screen, "Model has")).toBe(1);
    expect(count(screen, "Effort has")).toBe(1);
    expect(count(screen, "Arrows to choose")).toBe(1);
    process.stdin.emit("data", "\x1b");
    await settings;
    expect(term.text()).toBe("");
  });

  it("options with wide characters redraw cleanly after narrowing", async () => {
    start(80);
    const picker = newPicker();
    const wide = "漢字のオプションはとても長い説明があり狭い端末では折り返されます";
    const promise = picker.pickQuestion([{ label: "Kanji", description: wide }, { label: "Kana", description: wide }]);
    resize(25, "reflow");
    process.stdin.emit("data", DOWN);
    const flat = term.lines().join("");
    expect(count(flat, "1. Kanji")).toBe(1);
    expect(count(flat, "2. Kana")).toBe(1);
    expect(count(flat, wide)).toBe(2);
    expect(count(flat, "▶")).toBe(1);
    process.stdin.emit("data", "\r");
    await promise;
  });

  it("stops listening for resize once the picker finishes", async () => {
    start(80);
    const picker = newPicker();
    const promise = picker.pickQuestion([{ label: "Yes", description: "Proceed" }]);
    expect(process.stdout.listenerCount("resize")).toBe(baselineResizeListeners + 1);
    process.stdin.emit("data", "\r");
    await promise;
    expect(process.stdout.listenerCount("resize")).toBe(baselineResizeListeners);
  });
});

// ── Bracketed paste (issue #1458) ────────────────────────────────────────────
//
// Bracketed-paste mode is on for the whole session, so a paste arrives wrapped
// in \x1b[200~ ... \x1b[201~. In a text-entry row the pasted text is inserted
// (newlines become spaces: the row is one line); elsewhere it is ignored.

describe("Picker: bracketed paste (issue #1458)", () => {
  const COLS = 60;
  const DOWN = "\x1b[B";
  const START = "\x1b[200~";
  const END = "\x1b[201~";
  let term: VirtualTerminal;

  beforeEach(() => {
    term = captureScreen(COLS);
  });

  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
  });

  it("pickQuestion(): a paste into Other: is inserted without the markers", async () => {
    const promise = newPicker().pickQuestion([{ label: "Yes", description: "Proceed" }]);
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", `${START}use the staging db${END}`);
    expect(term.lines()).toContain("▶ 2. Other: use the staging db");
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "use the staging db" });
  });

  it("pick(): a paste into the text-entry row is inserted after typed text", async () => {
    const promise = newPicker().pick(["A", "Other:"], { lastIsTextEntry: true });
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", `x${START}yz${END}`);
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "xyz" });
  });

  it("pickQuestion(): pasted newlines become spaces and do not submit", async () => {
    const promise = newPicker().pickQuestion([{ label: "Yes", description: "Proceed" }]);
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", `${START}line one\r\nline two\nthree${END}`);
    expect(term.lines()).toContain("▶ 2. Other: line one line two three");
    process.stdin.emit("data", "!\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "line one line two three!" });
  });

  it("pickQuestion(): a paste split across chunks is joined", async () => {
    const promise = newPicker().pickQuestion([{ label: "Yes", description: "Proceed" }]);
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", `${START}use the\r`); // a pasted newline doesn't submit
    process.stdin.emit("data", "staging");
    process.stdin.emit("data", ` db${END}`);
    expect(term.lines()).toContain("▶ 2. Other: use the staging db");
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "other", text: "use the staging db" });
  });

  it("pickQuestion(): a paste outside Other: is ignored, digits and newlines included", async () => {
    const promise = newPicker().pickQuestion([
      { label: "Yes", description: "Proceed" },
      { label: "No", description: "Stop" },
    ]);
    process.stdin.emit("data", `${START}2 and 3\n${END}`);
    expect(term.lines()).toContain("▶ 1. Yes. Proceed");
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "answer", value: "Yes" });
  });

  it("pickMultiple(): a pasted space does not toggle the row", async () => {
    const promise = newPicker().pickMultiple(["A", "B"]);
    process.stdin.emit("data", `${START} ${END}`);
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual([]);
  });

  it("a paste left unfinished by one picker does not leak into the next", async () => {
    // Until the end marker arrives, everything (even ^C) is pasted text, so
    // the first picker is ended by its abort signal.
    const controller = new AbortController();
    const first = newPicker().pickQuestion([{ label: "Yes", description: "Proceed" }], controller.signal);
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", `${START}half`);
    controller.abort();
    await expect(first).rejects.toThrow(PickerAbortedError);

    const second = newPicker().pickQuestion([{ label: "Yes", description: "Proceed" }]);
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", "ok\r");
    await expect(second).resolves.toEqual({ type: "other", text: "ok" });
  });
});

// ── readSecret: hidden input for a GitHub token (#1475) ─────────────────────

describe("Picker.readSecret", () => {
  const COLS = 60;
  const SECRET = "ghp_SECRETtoken123";
  let term: VirtualTerminal;
  let display: Display;
  let originalColumns: number | undefined;

  beforeEach(() => {
    originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", { value: COLS, configurable: true, writable: true });
    term = captureScreen(COLS);
    display = new Display(getConfig(), new AgentStatus({ agentId: "secret-test" }));
    display.startPersistentBar();
  });

  afterEach(() => {
    display.dispose();
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, "columns", { value: originalColumns, configurable: true, writable: true });
  });

  const BAR_MARKER = "secret-t";

  it("never shows what is typed, only a dot per character, and returns it on Enter", async () => {
    const promise = new Picker(display.region).readSecret("GitHub token: ");
    expect(term.lines()[0]).toBe("GitHub token:");
    for (const ch of SECRET) process.stdin.emit("data", ch);
    expect(term.text()).not.toContain("SECRET");
    expect(term.lines()[0]).toBe(`GitHub token: ${"•".repeat(SECRET.length)}`);
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toBe(SECRET);
  });

  it("takes the prompt off the screen when it finishes, leaving the bar", async () => {
    const promise = new Picker(display.region).readSecret("GitHub token: ");
    process.stdin.emit("data", SECRET);
    process.stdin.emit("data", "\r");
    await promise;
    expect(term.lines()).toEqual(["", expect.stringContaining(BAR_MARKER)]);
  });

  it("takes a bracketed paste as the token, without its surrounding whitespace, and doesn't show it", async () => {
    const promise = new Picker(display.region).readSecret("GitHub token: ");
    process.stdin.emit("data", `\x1b[200~ ${SECRET}\n\x1b[201~`);
    expect(term.text()).not.toContain("SECRET");
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toBe(SECRET);
  });

  it("backspace deletes the last character", async () => {
    const promise = new Picker(display.region).readSecret("Token: ");
    process.stdin.emit("data", "abcx");
    process.stdin.emit("data", "\x7f");
    expect(term.lines()[0]).toBe("Token: •••");
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toBe("abc");
  });

  for (const [name, key] of [["^C", "\x03"], ["Escape", "\x1b"]]) {
    it(`${name} cancels with CancelledError and takes the prompt off the screen`, async () => {
      const promise = new Picker(display.region).readSecret("GitHub token: ");
      process.stdin.emit("data", "abc");
      process.stdin.emit("data", key);
      await expect(promise).rejects.toBeInstanceOf(CancelledError);
      expect(term.lines()).toEqual(["", expect.stringContaining(BAR_MARKER)]);
    });
  }

  it("claims the keys, so ^C doesn't also abort the foreground operation", async () => {
    const foreground = new Foreground();
    let signal: AbortSignal | undefined;
    const run = foreground.run(async (s) => {
      signal = s;
      return new Picker(display.region).readSecret("GitHub token: ");
    });
    process.stdin.emit("data", "\x03");
    await run;
    expect(signal!.aborted).toBe(false);
  });

  it("stops reading keys once it finishes", async () => {
    const before = process.stdin.listenerCount("data");
    const promise = new Picker(display.region).readSecret("GitHub token: ");
    expect(process.stdin.listenerCount("data")).toBe(before + 1);
    process.stdin.emit("data", "\r");
    await promise;
    expect(process.stdin.listenerCount("data")).toBe(before);
  });

  it("an aborted signal takes the prompt down with PickerAbortedError", async () => {
    const ac = new AbortController();
    const promise = new Picker(display.region).readSecret("GitHub token: ", ac.signal);
    ac.abort();
    await expect(promise).rejects.toBeInstanceOf(PickerAbortedError);
    expect(term.lines()).toEqual(["", expect.stringContaining(BAR_MARKER)]);
  });
});
