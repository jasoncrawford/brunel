import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { Picker, PickerCancelledError, PickerAbortedError } from "../src/agent/views/picker.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { Display } from "../src/agent/views/display.js";
import { getConfig } from "../src/config.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

// ── Bar management ────────────────────────────────────────────────────────────
//
// The bug: Picker.pick() writes its menu starting at the cursor's resting
// position, which is the blank separator row immediately above the status bar.
// Without bar management, picker options overwrite the status bar lines.
//
// The fix: display.startPicker() is called before any options are written to
// stdout, and display.stopPicker() is called after the user selects. These tests
// verify that the option text appears in stdout *after* startPicker fires and
// *before* stopPicker fires — confirming options land on freshly-cleared lines.

describe("Picker bar management", () => {
  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
  });

  /** Returns a tracking display and a spy on stdout.write. */
  function setup(optionText: string) {
    const events: Array<"startPicker" | "option" | "stopPicker"> = [];

    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      if (String(chunk).includes(optionText)) events.push("option");
      return true;
    });

    const display = {
      startPicker: vi.fn(() => { events.push("startPicker"); }),
      stopPicker:  vi.fn(() => { events.push("stopPicker"); }),
    };

    return { events, display };
  }

  it("pick(): options are written to stdout after startPicker and before stopPicker", async () => {
    const { events, display } = setup("Option A");
    const picker = new Picker(display);

    const promise = picker.pick(["Option A", "Option B"]);
    process.stdin.emit("data", "\r");
    await promise;

    expect(events).toEqual(["startPicker", "option", "stopPicker"]);
  });

  it("pickMultiple(): options are written to stdout after startPicker and before stopPicker", async () => {
    const { events, display } = setup("Choice A");
    const picker = new Picker(display);

    const promise = picker.pickMultiple(["Choice A", "Choice B"]);
    process.stdin.emit("data", "\r");
    await promise;

    expect(events).toEqual(["startPicker", "option", "stopPicker"]);
  });

  it("pickQuestion(): options are written to stdout after startPicker and before stopPicker", async () => {
    const { events, display } = setup("Yes");
    const picker = new Picker(display);
    const opts = [{ label: "Yes", description: "Proceed" }];

    const promise = picker.pickQuestion(opts);
    process.stdin.emit("data", "\r");
    await promise;

    expect(events).toEqual(["startPicker", "option", "stopPicker"]);
  });

  it("works with no display (no bar methods called, pick still resolves)", async () => {
    const picker = new Picker();

    const promise = picker.pick(["A", "B"]);
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toBe(0);
  });
});

// ── Issue #832: status bar corruption when ask() is active ───────────────────
//
// Bug: when the picker runs while ask() owns the screen (e.g. SIGINT fires
// during the "[agent] > " prompt), display.clearBar() exits early because
// inputPrint is set. Picker options overwrite the status bar rows. After the
// picker, drawBar() routes through the no-op inputPrint callback and never
// redraws the status bar below the options.
//
// Fix: Picker accepts an optional onStart callback called before startPicker().
// The composition root wires this to input.cancel(), which nulls inputPrint so
// startPicker() erases the old bar and stopPicker() redraws it below the options.
//
// Behavioral test: start a real persistent status bar, simulate ask() being
// active, run a picker, then verify that the status bar text appears in stdout
// *after* the picker options. Without the fix, stopPicker() routes through the
// no-op inputPrint and never writes status bar text after the options — meaning
// the bar was not redrawn below the picker (it was left on top of it, corrupted).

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

    // Simulate ask() owning the screen: clearBar() and drawBar() become no-ops
    // or route through these callbacks instead of writing bar text directly.
    display.inputPrint = () => {};

    // onStart tears down ask() state so clearBar()/drawBar() operate normally
    const onStart = () => {
      display.inputPrint = null;
      display.inputStatus = null;
      display.inputClear = null;
    };

    return { display, written, onStart };
  }

  // "status-b" is the first 8 chars of agentId "status-bar-test", which the
  // status bar renders as "worker status-b". It appears in stdout whenever
  // drawBar() runs the normal (non-inputPrint) code path.
  const BAR_MARKER = "status-b";

  it("pick(): status bar text appears after picker options in stdout", async () => {
    const { display, written, onStart } = setup();
    const picker = new Picker(display, onStart);

    const promise = picker.pick(["Option A", "Option B"]);
    process.stdin.emit("data", "\r");
    await promise;

    const all = written.join("");
    const afterOptions = all.indexOf(BAR_MARKER, all.indexOf("Option A"));
    expect(afterOptions).toBeGreaterThan(-1);
  });

  it("pickMultiple(): status bar text appears after picker options in stdout", async () => {
    const { display, written, onStart } = setup();
    const picker = new Picker(display, onStart);

    const promise = picker.pickMultiple(["Choice A", "Choice B"]);
    process.stdin.emit("data", "\r");
    await promise;

    const all = written.join("");
    const afterOptions = all.indexOf(BAR_MARKER, all.indexOf("Choice A"));
    expect(afterOptions).toBeGreaterThan(-1);
  });

  it("pickQuestion(): status bar text appears after picker options in stdout", async () => {
    const { display, written, onStart } = setup();
    const picker = new Picker(display, onStart);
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
    const picker = new Picker();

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
    const picker = new Picker();

    const promise = picker.pick(["Option A", "Claim a task...", "Option C"], { textEntryIndex: 1 });
    // Navigate down twice to index 2 (regular option after text-entry option)
    process.stdin.emit("data", "\x11"); // index 1 (text mode)
    process.stdin.emit("data", "\x11"); // index 2 (exit text mode, regular selection)
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "selected", index: 2 });
  });

  it("textEntryIndex: ^C in text mode resolves with { type: 'cancelled' }", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = new Picker();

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
    const picker = new Picker();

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
    const picker = new Picker();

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
    const picker = new Picker();

    const promise = picker.pick(["Allow", "Deny"]);
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toBe(-1);
  });

  it("pick() with config: ^C resolves with { type: 'cancelled' } instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = new Picker();

    const promise = picker.pick(["Allow", "Deny"], { escapable: true });
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
  });

  it("pick() with config (non-escapable): ^C resolves with { type: 'cancelled' } instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = new Picker();

    const promise = picker.pick(["Allow", "Deny"], {});
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
  });

  it("pick() without config in text mode: ^C resolves with -1 instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = new Picker();

    const promise = picker.pick(["Option A", "Other"], { lastIsTextEntry: true });
    // Navigate to "Other" to enter text mode, then ^C
    process.stdin.emit("data", "\x11"); // down arrow → select "Other" (text mode)
    process.stdin.emit("data", "\x03");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
  });

  it("pickMultiple(): ^C rejects with PickerCancelledError instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = new Picker();

    const promise = picker.pickMultiple(["A", "B"]);
    process.stdin.emit("data", "\x03");
    await expect(promise).rejects.toBeInstanceOf(PickerCancelledError);
  });

  it("pickQuestion(): ^C rejects with PickerCancelledError instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = new Picker();
    const opts = [{ label: "Yes", description: "Proceed" }];

    const promise = picker.pickQuestion(opts);
    process.stdin.emit("data", "\x03");
    await expect(promise).rejects.toBeInstanceOf(PickerCancelledError);
  });

  it("pickQuestion() in text mode: ^C rejects with PickerCancelledError instead of exiting", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const picker = new Picker();
    const opts = [{ label: "Yes", description: "Proceed" }];

    const promise = picker.pickQuestion(opts);
    // Navigate to "Other:" option to enter text mode, then ^C
    // "Other:" is second-to-last, "Let's discuss" is last
    // Down twice from "Yes" → past "Let's discuss" ... actually let's just send ^C directly in normal mode
    process.stdin.emit("data", "\x11"); // down → "Other:" (text mode)
    process.stdin.emit("data", "\x03");
    await expect(promise).rejects.toBeInstanceOf(PickerCancelledError);
  });

  it("pick() without config: stopPicker() is called after ^C cancellation", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const display = { startPicker: vi.fn(), stopPicker: vi.fn() };
    const picker = new Picker(display);

    const promise = picker.pick(["Allow", "Deny"]);
    process.stdin.emit("data", "\x03");
    await promise;

    expect(display.stopPicker).toHaveBeenCalled();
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
    const picker = new Picker();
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
    const picker = new Picker();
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
    const picker = new Picker();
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
    const picker = new Picker();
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
    const picker = new Picker();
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
    const picker = new Picker();
    const promise = picker.pick([long("Alpha"), long("Beta")], { escapable: true });
    process.stdin.emit("data", DOWN);
    process.stdin.emit("data", "\x1b");
    await expect(promise).resolves.toEqual({ type: "cancelled" });
    expect(term.text()).toBe("");
  });

  it("pickMultiple(): arrowing and toggling leaves exactly one copy of each wrapped option", async () => {
    const picker = new Picker();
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
    const picker = new Picker();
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
    const picker = new Picker();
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
    const picker = new Picker();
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

  it("pickSettingsMenu(): arrowing leaves exactly one copy of each wrapped row", async () => {
    const picker = new Picker();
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
// erase its menu, and restore the status bar — instead of lingering invisibly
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
  const newDisplay = () => ({ startPicker: vi.fn(), stopPicker: vi.fn() });

  type Case = { name: string; start: (p: Picker, signal: AbortSignal) => Promise<unknown> };
  const cases: Case[] = [
    { name: "pick() without config", start: (p, signal) => p.pick(["Allow", "Deny"], undefined, signal) },
    { name: "pick() with config", start: (p, signal) => p.pick(["A", "B", "C"], { escapable: true }, signal) },
    { name: "pickMultiple()", start: (p, signal) => p.pickMultiple(["A", `B — ${long}`], undefined, signal) },
    { name: "pickQuestion()", start: (p, signal) => p.pickQuestion([{ label: "Yes", description: long }], signal) },
  ];

  for (const { name, start } of cases) {
    it(`${name}: abort rejects with PickerAbortedError, removes the stdin listener, erases the menu, and calls stopPicker`, async () => {
      const display = newDisplay();
      const before = process.stdin.listenerCount("data");
      const ac = new AbortController();

      const promise = start(new Picker(display), ac.signal);
      expect(process.stdin.listenerCount("data")).toBe(before + 1);
      expect(term.text()).not.toBe("");

      ac.abort();
      await expect(promise).rejects.toBeInstanceOf(PickerAbortedError);

      expect(process.stdin.listenerCount("data")).toBe(before);
      expect(display.stopPicker).toHaveBeenCalledTimes(1);
      expect(term.text()).toBe("");
    });

    it(`${name}: abort removes the resize listener`, async () => {
      const before = process.stdout.listenerCount("resize");
      const ac = new AbortController();
      const promise = start(new Picker(newDisplay()), ac.signal);
      expect(process.stdout.listenerCount("resize")).toBe(before + 1);

      ac.abort();
      await expect(promise).rejects.toBeInstanceOf(PickerAbortedError);
      expect(process.stdout.listenerCount("resize")).toBe(before);
    });

    it(`${name}: stdin data after abort produces no output`, async () => {
      const ac = new AbortController();
      const promise = start(new Picker(newDisplay()), ac.signal);
      ac.abort();
      await promise.catch(() => {});
      writes.length = 0;

      process.stdin.emit("data", "1");
      process.stdin.emit("data", "2");
      process.stdin.emit("data", "\r");

      expect(writes).toEqual([]);
    });

    it(`${name}: an already-aborted signal rejects without rendering or listening`, async () => {
      const display = newDisplay();
      const before = process.stdin.listenerCount("data");
      const ac = new AbortController();
      ac.abort();

      await expect(start(new Picker(display), ac.signal)).rejects.toBeInstanceOf(PickerAbortedError);

      expect(process.stdin.listenerCount("data")).toBe(before);
      expect(display.startPicker).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    });
  }

  it("pickQuestion() in Other: text mode: abort erases the whole menu", async () => {
    const ac = new AbortController();
    const promise = new Picker().pickQuestion([{ label: "Yes", description: long }], ac.signal);
    process.stdin.emit("data", "\x1b[B"); // down → "Other:" (text mode; cursor parked on that row)
    process.stdin.emit("data", "typed answer");

    ac.abort();
    await promise.catch(() => {});

    expect(term.text()).toBe("");
  });

  it("completing normally removes the abort listener (later abort is a no-op)", async () => {
    const display = newDisplay();
    const ac = new AbortController();
    const promise = new Picker(display).pickQuestion([{ label: "Yes", description: "Proceed" }], ac.signal);
    process.stdin.emit("data", "\r");
    await expect(promise).resolves.toEqual({ type: "answer", value: "Yes" });
    writes.length = 0;

    ac.abort();

    expect(writes).toEqual([]);
    expect(display.stopPicker).toHaveBeenCalledTimes(1);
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
      const picker = new Picker();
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
      const picker = new Picker();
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
    const picker = new Picker();
    const promise = picker.pickQuestion([{ label: "Ella", description: long("Ella") }]);
    resize(30, "reflow");
    expect(term.lines()[0]).toBe("Which singer?");
    expect(count(term.text(), "1. Ella")).toBe(1);
    process.stdin.emit("data", "\r");
    await promise;
  });

  it("pickMultiple() and pickSettingsMenu() redraw cleanly on resize", async () => {
    start(80);
    const picker = new Picker();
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
    const picker = new Picker();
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
    const picker = new Picker();
    const promise = picker.pickQuestion([{ label: "Yes", description: "Proceed" }]);
    expect(process.stdout.listenerCount("resize")).toBe(baselineResizeListeners + 1);
    process.stdin.emit("data", "\r");
    await promise;
    expect(process.stdout.listenerCount("resize")).toBe(baselineResizeListeners);
  });
});
