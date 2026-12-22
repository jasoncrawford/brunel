# Terminal UI: one compositor for the live region

Milestone: https://github.com/jasoncrawford/brunel/milestone/8

## Goal

All in-place terminal drawing in the worker (the prompt, command suggestions, pickers and the two status bars) goes through a single compositor that owns the bottom of the screen. The milestone is done when no view writes cursor-movement escapes itself and the coordination hooks on `Display` are gone. (Done: see [Final state](#final-state).)

## Why

The terminal UI has had a long run of rendering bugs: stale or duplicated rows, misplaced cursors, extra blank lines, flicker, and breakage on wrap, resize and wide characters (#108, #418, #757, #777, #893, #986, #1331, #1343, #1344, #1351). They share one cause.

Every component draws by moving the cursor relative to where it believes the cursor currently is. To do that it has to predict how the terminal laid out what it wrote earlier: wrapping, the pending wrap at the last column, wide characters, and reflow on resize. Whenever the prediction and the terminal disagree, the cursor lands on the wrong row.

Three things make this worse:

- **No single owner of the bottom of the screen.** The prompt, suggestions, status bars and pickers each write to stdout themselves (`input.ts` alone has about 40 direct writes). They coordinate through hooks on `Display` (`inputClear`, `inputPrint`, `inputStatus`, `_pickerActive`), which `AgentController.runQuery` saves, nulls and restores around each query.
- **Duplicated drawing paths.** `Input._fullRedraw` and `Input._drawFresh` are near-copies, as are `Display.drawBar` and `Display.drawRaw`. A fix to one doesn't reach the other.
- **Layout maths written three times.** The picker, the input and the status bar each measure and wrap text on their own.

## Approach

### Components return frames; they don't write

Each component becomes state plus a pure render function that returns a *frame*: a list of lines and an optional cursor position. Components handle their own keystrokes and state, then ask for a redraw.

### `LiveRegion` owns the bottom of the screen

A new view class, owned by `Display`:

- Stacks the registered frames in a fixed order: picker, prompt, suggestions, blank separator, status bars. (The prompt is cancelled while a picker is open, so in practice it is one or the other.)
- Remembers the height of what it last drew, erases it and redraws.
- Writes each frame with a single `process.stdout.write`, and writes nothing if the frame is unchanged.
- Manages cursor visibility: shown when a frame supplies a cursor position, hidden otherwise.
- `display.print()` becomes: erase the region, write the output, redraw the region, all composed into one write so the region never disappears for a frame (issue #1459). The blank separator row is part of the frame, not an implicit convention between components.
- Handles resize, in this one place. It remembers the width it last drew at; on resize it moves up by the larger of the old-width and new-width cursor rows, erases to the end of the screen and redraws. (Terminals differ on whether they reflow wrapped lines, so neither row count alone is reliable.)

### Wrapping

By default the region hard-wraps or truncates each line to the terminal width minus one before writing it. The terminal then never auto-wraps, so a line always takes exactly one row and there is nothing to predict.

The exception is the typed prompt text. That line is marked *terminal-wrapped*: the terminal wraps it, and the region gets its row count and cursor position from the shared layout module. This keeps one place where wrapping is predicted, in one tested function, in exchange for:

- copying a long prompt gives one unbroken line, with no inserted line breaks
- terminals that reflow on resize re-wrap the prompt cleanly
- it matches how shells handle their input line

Status bars and suggestions are truncated. Picker option lines are hard-wrapped, so long labels stay fully readable.

### One text-layout module

A single module of pure functions provides display width, padding, truncation, hard-wrapping, and layout (rows used and the screen position of any string offset). It measures with `string-width`, walks grapheme by grapheme, and models the terminal's rules: wide characters take two columns, one that would start in the last column moves to the next row, and an exactly-full row leaves the cursor in the pending-wrap state.

### Behaviour changes

- The status bars stay visible while a picker is open. Today they are cleared for the duration.
- The status bar no longer overflows when a branch name or task title contains wide characters (bug fix, in #1377).

Nothing else should change visibly.

### Testing

Tests assert on what ends up on screen, by feeding stdout into `tests/helpers/virtual-terminal.ts`, not on escape sequences or internal hooks. Older tests that check sequences or hooks are converted first (#1378) so they can act as the safety net for the refactor.

## Final state

Done in #1377–#1382:

- `LiveRegion` (`src/agent/views/live-region.ts`) owns the bottom of the screen and is the only code that moves the cursor, erases, toggles cursor visibility or handles `resize`. `Display` owns the region and prints everything else above it, and also owns the terminal mode switches (`enableBracketedPaste()`, and `restoreTerminal()` on exit).
- The status bars, the prompt and suggestions (`Input`) and the pickers are layers of the region. `Display`'s coordination hooks (`inputClear`, `inputPrint`, `inputStatus`, `_pickerActive`), the transitional `suspend()`/`resume()` adapter and `AgentController.runQuery`'s hook juggling are gone.
- There is only one region, the display's: `Input` and `Picker` draw through `display.region` and have no fallback region of their own (#1443), so nothing can become a second owner of the bottom of the screen. `tests/terminal-doorway.test.ts` also fails if `new LiveRegion` appears in any `src/agent/` file other than `display.ts` (#1445).
- The four pick methods share one implementation of the key loop, abort handling, teardown and inline text entry (#1451). Every picker ends the same way: Enter leaves the menu on screen; ^C, Escape (where allowed) and abort take it off. How a cancel is reported (a cancelled result or `PickerCancelledError`) stays part of each method's result type; see the `Picker` class comment.
- `Input` and `Picker` split stdin into typed keys and bracketed pastes with one shared decoder, `PasteDecoder` (#1458), which also joins a paste split across chunks, including one whose start or end marker is split (#1463). Typed input ending in what may be the first part of a start marker is held back until the next chunk, except a lone ESC, which is the Escape key. A ^C while a paste is unfinished abandons it and is passed on as typed input, so a lost end marker can't leave input dead. A paste never counts as keystrokes. In a picker's text-entry row it is inserted, with newlines turned into spaces since the row is a single line. On any other row it is ignored.
- `tests/terminal-doorway.test.ts` scans `src/agent/` and fails if any file other than `display.ts` and `live-region.ts` writes to stdout or contains a cursor-movement, erase or mode escape sequence. Colour and style codes, and escape sequences in input-parsing regexes, are allowed. There is no other allow-list: the bracketed-paste switches and the `version` output in `src/agent/index.ts` go through `Display`.

## Alternatives considered

- **Adopt Ink.** It implements this model, but would mean rewriting the views in React and taking a large dependency, for a small UI.
- **Hard-wrap everything, including the prompt.** Slightly simpler, but copied prompt text would contain line breaks.
- **Keep fixing bugs one at a time.** Each fix has been local; the same class of bug keeps reappearing in the next component.

## Open questions

- ~~Exact `LiveRegion` API.~~ Settled in #1379: `setLayer(layer, render)` with fixed layers `"picker"` (added in #1381), `"prompt"`, `"suggestions"` and `"status"`; a render function returns `{ lines, cursor? }`, where a line is a string (truncated) or `{ text, wrap: "truncate" | "hard" | "terminal" }` and the cursor is `{ line, offset }` (in a hard-wrapped line, it goes on the row its offset falls in). `printLinesAbove(lines)` leaves a finished component's lines on screen above the region, fitted like frame lines. The transitional `suspend()`/`resume()` adapter was removed in #1381.
- Whether the picker's inline text entry should also be terminal-wrapped. Start with hard-wrapping; revisit if copying from it matters.

## Issue breakdown

| Issue | Title | Depends on |
|---|---|---|
| #1377 | Add a shared text-layout module and use it in the status bar, picker, input and renderer | none |
| #1378 | Convert escape-sequence test assertions to virtual-terminal screen assertions | none |
| #1379 | Add the LiveRegion compositor and move the status bars and print() onto it | #1377, #1378 |
| #1380 | Move the input prompt and suggestions onto LiveRegion | #1379 |
| #1381 | Move the pickers onto LiveRegion | #1379, #1380 |
| #1382 | Enforce the single terminal-drawing doorway and update docs | #1380, #1381 |

#1377 and #1378 can be worked in parallel. #1381 depends on #1380 for sequencing only: both remove hooks from `src/agent/views/display.ts`. After #1379, the input and pickers keep working through a thin adapter over the old hooks until #1380 and #1381 remove it.
