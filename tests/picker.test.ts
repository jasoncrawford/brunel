import { describe, it, expect, vi, afterEach } from "vitest";
import { Picker, PickerCancelledError } from "../src/agent/views/picker.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { Display } from "../src/agent/views/display.js";
import { getConfig } from "../src/config.js";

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

    const prefix = "Claim a specific task: "; // 23 chars → cursor col = 3 + 23 = 26
    const promise = picker.pick(
      ["Option A", "Claim a specific task:", "Option C"],
      { textEntryIndex: 1, textEntryPrefix: prefix },
    );
    process.stdin.emit("data", "\x11"); // navigate → triggers positionTextCursor with empty buf
    process.stdin.emit("data", "\x03"); // cancel
    await promise;

    const all = written.join("");
    // Cursor should move right by 3 (▶ space) + 23 (prefix) = 26 columns
    expect(all).toContain("\x1b[26C");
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

// ── Issue #1331: wrapped question options corrupt the redraw ─────────────────
//
// Bug: redraw() moved the cursor up by the number of options, not the number
// of terminal rows they occupy. With a description that wraps, the first line
// takes two rows, so the cursor landed inside the previous frame and each
// arrow press rewrote the options below the old copy.
//
// Fix: count visual rows of each rendered line for the up move and clear.

describe("Picker: wrapped question options keep the redraw anchored (issue #1331)", () => {
  afterEach(() => {
    process.stdin.removeAllListeners("data");
    vi.restoreAllMocks();
  });

  it("pickQuestion(): moves up by the rows of the options, not the option count", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    const display = { startPicker: vi.fn(), stopPicker: vi.fn(), getColumns: () => 20 };
    const picker = new Picker(display);
    // 37 visible columns on 20 column rows: the selected option takes 2 rows.
    const opts = [
      { label: "A".repeat(20), description: "d".repeat(10) },
      { label: "B", description: "" },
      { label: "C", description: "" },
    ];

    const promise = picker.pickQuestion(opts);
    process.stdin.emit("data", "\x11"); // down
    process.stdin.emit("data", "\r");
    await promise;

    expect(writes).toContain("\x1b[6A\r");
    expect(writes).not.toContain("\x1b[5A\r");
  });
});
