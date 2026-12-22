import type * as Wire from "../../../shared/wire.js";
import type { BrunelConfig } from "../../config.js";
import { fmtTime, fmtArgs } from "../../../shared/formatters.js";
import { c, s, W } from "./style.js";
import { Renderer } from "./renderer.js";
import type {
  ToolUseBlock,
  ToolResultBlock,
  ContentBlock,
} from "./renderer.js";
import { AgentStatus } from "../models/agent-status.js";
import type { Settings } from "../models/settings.js";
import { LiveRegion } from "./live-region.js";

// ── Display class ──────────────────────────────────────────────────────────

/** Visible width of the verbose timestamp prefix "HH:mm:ss " */
const VERBOSE_PREFIX_LEN = 9;

/**
 * View class for terminal I/O. Receives config and agentStatus in its
 * constructor so both are injected rather than globally accessed.
 *
 * Renderer (renderer.ts) produces strings; Display is the single doorway
 * through which everything reaches stdout. Output is printed above the live
 * region (the bottom of the screen, owned by `LiveRegion`), and verbose-mode
 * lines are prefixed with a timestamp.
 *
 * The two status bars are a layer of the live region: startBar()/stopBar()
 * for the animated query-progress bar and startPersistentBar()/
 * stopPersistentBar() for the persistent worker status bar only update state
 * and ask the region to redraw, as does an agentStatus "change".
 *
 * Transitional adapter: Input and Picker still draw themselves. While either
 * is active (the inputPrint/inputClear/inputStatus callbacks are set, or
 * between startPicker() and stopPicker()) the region is suspended, and Input
 * draws the status bars itself with drawRaw().
 */
export class Display {
  /** The color object, exposed as an instance property for convenience. */
  readonly c = c;
  /** The style object, exposed as an instance property for convenience. */
  readonly s = s;
  /** Format tool call arguments for display, truncating long values. */
  readonly fmtArgs = fmtArgs;

  private readonly _toolUseNames = new Map<string, string>();
  private readonly _toolUseInputs = new Map<string, Record<string, unknown>>();
  readonly renderer: Renderer;

  /**
   * Returns the current terminal column count. Defaults to reading
   * `process.stdout.columns`; override in tests to avoid global patching.
   */
  getColumns: () => number | undefined = () => process.stdout.columns;

  /** The bottom of the screen: the status bars, and output printed above them. */
  readonly region = new LiveRegion(() => this.getColumns() ?? W);

  // ── Primary (animated query-progress) bar ──────────────────────────────────
  /** Whether the primary animated status bar is currently active. */
  active = false;
  private _text = "";
  private _getText: (() => string) | null = null;
  private _interval: ReturnType<typeof setInterval> | null = null;

  // ── Persistent (worker) bar ────────────────────────────────────────────────
  /** Whether the persistent worker status bar is currently active. */
  persistentActive = false;

  // ── Transitional adapter for Input and Picker ──────────────────────────────
  // They still draw themselves; while either owns the screen the region is
  // suspended. Removed once they render through the region (#1380, #1381).

  /** Set while a Picker is active. */
  private _pickerActive = false;
  private _inputPrint: (() => void) | null = null;
  private _inputStatus: (() => void) | null = null;
  private _inputClear: (() => void) | null = null;

  // Registered by ask() while it is active. print() routes through these so
  // output doesn't corrupt the interactive prompt/suggestion area.

  /** Fired after print() writes output, at a fresh line: ask() redraws its prompt there. */
  get inputPrint(): (() => void) | null { return this._inputPrint; }
  set inputPrint(fn: (() => void) | null) { this._inputPrint = fn; this._syncSuspended(); }
  /** Called while the cursor is in the prompt: ask() redraws in place with the status bars below. */
  get inputStatus(): (() => void) | null { return this._inputStatus; }
  set inputStatus(fn: (() => void) | null) { this._inputStatus = fn; this._syncSuspended(); }
  /** Called by print() before writing output, to clear the prompt area (see issue #418). */
  get inputClear(): (() => void) | null { return this._inputClear; }
  set inputClear(fn: (() => void) | null) { this._inputClear = fn; this._syncSuspended(); }

  /** Whether Input or a Picker is drawing the bottom of the screen itself. */
  private get _adapterActive(): boolean {
    return !!(this._inputPrint || this._inputStatus || this._inputClear) || this._pickerActive;
  }

  /**
   * Suspend the region when Input or a Picker takes the screen, and resume it
   * when they give it back. Both leave the cursor at the start of a row with
   * nothing below it when they finish, which is what resume() expects.
   */
  private _syncSuspended(): void {
    if (this._adapterActive) this.region.suspend();
    else this.region.resume();
  }

  constructor(readonly config: BrunelConfig, readonly agentStatus: AgentStatus, private readonly _settings?: Settings) {
    this.renderer = new Renderer(this);
    this.region.setLayer("status", () => ({ lines: this._statusLines() }));
    // Subscribe to agentStatus changes for reactive status bar redraws.
    agentStatus.on("change", this._onStatusChange);
  }

  private readonly _onStatusChange = (): void => { this._updatePersistent(); };

  /**
   * Stop all bars, unsubscribe from agentStatus, and erase everything the
   * live region has drawn, re-showing the cursor. Called on every exit path
   * so no status bar is left on the command line (issue #1372), and when
   * discarding a Display in tests.
   */
  dispose(): void {
    this.agentStatus.off("change", this._onStatusChange);
    if (this._interval) { clearInterval(this._interval); this._interval = null; }
    this.active = false;
    this._getText = null;
    this.persistentActive = false;
    this.region.teardown();
  }

  /** Public accessor for tests to clear tool-use state between tests. */
  get toolUseNames(): Map<string, string> { return this._toolUseNames; }

  get verbose(): boolean { return this._settings?.verbose ?? this.config.verbose; }

  /** The resolved think-out-loud value: uses Settings when available, falls back to config. */
  get effectiveThinkOutLoud(): boolean {
    if (this._settings) return this._settings.effectiveThinkOutLoud;
    return this.config.thinkOutLoud ?? this.config.verbose;
  }

  effectiveWidth(fallback = W): number {
    return (this.getColumns() ?? fallback) - (this.verbose ? VERBOSE_PREFIX_LEN : 0);
  }

  private _printLine(line: string): void {
    if (this.config.verbose) {
      const ts = `\x1b[90m${fmtTime()} \x1b[39m`;
      const parts = line.split("\n");
      const openColor = (line.match(/^(\x1b\[[0-9;]*m)+/) ?? [""])[0];
      console.log(parts.map((p, i) => ts + (i > 0 ? openColor : "") + p).join("\n"));
    } else {
      console.log(line);
    }
  }

  /** Print a line to stdout above the live region. */
  print(line: string | null): void {
    if (line === null) return;
    const inputPrint = this.inputPrint;
    if (inputPrint) {
      // ask() is active: erase from current cursor position to end of screen
      // (clears the prompt, suggestion row, and status bars), write the new
      // content line, then let drawFresh redraw the prompt + status bars below.
      const inputClear = this.inputClear;
      if (inputClear) {
        inputClear();
      } else {
        process.stdout.write("\r\x1b[J");
      }
      this._printLine(line);
      inputPrint();
      return;
    }
    this.region.printAbove(() => this._printLine(line));
  }

  /** Print a single content block from an assistant/user message. */
  printBlock(b: ContentBlock, role: "assistant" | "user", msg?: Record<string, unknown>): void {
    if (b.type === "tool_use") {
      const tu = b as ToolUseBlock;
      this._toolUseNames.set(tu.id, tu.name);
      this._toolUseInputs.set(tu.id, tu.input);
      this.print(this.renderer.formatToolCall(tu));
      return;
    }
    if (b.type === "tool_result") {
      const tr = b as ToolResultBlock;
      const name = this._toolUseNames.get(tr.tool_use_id) ?? "";
      const _input = this._toolUseInputs.get(tr.tool_use_id);
      this.print(this.renderer.formatToolResult({ ...tr, _input }, name, msg));
      // Fire after the tool result is printed — tool has just finished running.
      this.agentStatus.fireOnToolResult(name);
      return;
    }
    this.print(this.renderer.formatContentBlock(b, role, !!(msg?.isSynthetic), this.effectiveThinkOutLoud));
  }

  /** Print a full SDK message (system, assistant, user, result, etc.). */
  printMessage(msg: unknown): void {
    if (msg === null || typeof msg !== "object") return;
    const m = msg as Record<string, unknown>;

    if (m.parent_tool_use_id != null) return;

    if (m.type === "system") {
      const subtype = typeof m.subtype === "string" ? m.subtype : "_default";
      if (subtype === "task_started" || subtype === "task_notification" || subtype === "task_progress") {
        if (m.skip_transcript === true) return;
        const toolUseId = typeof m.tool_use_id === "string" ? m.tool_use_id : null;
        if (toolUseId != null) {
          const toolName = this._toolUseNames.get(toolUseId);
          if (toolName !== undefined && toolName !== "Agent") return;
        }
      }
      this.print(this.renderer.formatSystemEvent(subtype, m));
      return;
    }

    if (m.type === "assistant" || m.type === "user") {
      const role = m.type as "assistant" | "user";
      const message = m.message as { content?: ContentBlock[] } | undefined;
      const content = message?.content ?? [];
      if (!content.length) { this.print(this.renderer.formatMessageEvent("_empty", m)); return; }
      for (const b of content) this.printBlock(b, role, m);
      return;
    }

    const type = typeof m.type === "string" ? m.type : "_default";
    this.print(this.renderer.formatMessageEvent(type, m));
  }

  /** Print a foreman→worker wire message. */
  printForemanMessage(msg: Wire.ForemanMessage): void {
    this.print(this.renderer.formatForemanMessage(msg));
  }

  // ── Status bars ─────────────────────────────────────────────────────────────

  /** The status layer's lines: the query-progress bar and the worker bar, with a blank row between. */
  private _statusLines(): string[] {
    const lines: string[] = [];
    if (this.active) lines.push(this._text);
    if (this.active && this.persistentActive) lines.push("");
    if (this.persistentActive) lines.push(this.renderer.fmtStatusBar(this.agentStatus, (this.getColumns() ?? W) - 1));
    return lines;
  }

  /** Show the current state of the status bars. */
  private _redrawBars(): void {
    // ask() owns the screen: it redraws in place, with the bars below its prompt.
    if (this.inputStatus) { this.inputStatus(); return; }
    this.region.redraw();
  }

  /** Called by Picker at the start of any pick operation: erases the status bars
   * and hands the screen to the picker until stopPicker() is called. */
  startPicker(): void {
    this.region.erase();
    this._pickerActive = true;
    this._syncSuspended();
  }

  /** Called by Picker when a pick operation finishes: takes the screen back and
   * redraws the status bars. */
  stopPicker(): void {
    this._pickerActive = false;
    this._syncSuspended();
    this._redrawBars();
  }

  /**
   * Write the status bar rows starting from the current cursor position, for
   * ask() to draw them below its prompt and suggestions. Returns the number
   * of rows written (0 if no bars are active, or 1+n for blank-separator + n
   * bar rows).
   */
  drawRaw(): number {
    const { text, rows } = this.region.renderStatusRows();
    if (text) process.stdout.write(text);
    return rows;
  }

  // ── Primary (animated) status bar ─────────────────────────────────────────

  /** Start the animated query-progress bar, polling getText() every 500ms. */
  startBar(getText: () => string): void {
    // Clear any existing interval before creating a new one. Without this, a
    // second startBar() call (e.g. after a tool-permission prompt restarts the
    // bar) leaves the old interval running with its stale getText closure. Two
    // intervals firing at the same 500ms cadence then alternate between
    // different getText outputs, producing the rapid back-and-forth blink
    // reported in issue #986.
    if (this._interval) { clearInterval(this._interval); this._interval = null; }
    this.active = true;
    this._getText = getText;
    this._text = getText();
    this._redrawBars();
    this._interval = setInterval(() => {
      this._text = this._getText!();
      this._redrawBars();
    }, 500);
  }

  /** Stop the animated bar and redraw any persistent bar. */
  stopBar(): void {
    if (this._interval) { clearInterval(this._interval); this._interval = null; }
    this.active = false;
    this._getText = null;
    this._text = "";
    this._redrawBars();
  }

  // ── Persistent (worker) status bar ────────────────────────────────────────

  /**
   * Show the worker status bar. Renders immediately using the current state
   * and redraws automatically whenever agentStatus emits "change" or the
   * terminal is resized.
   */
  startPersistentBar(): void {
    this.persistentActive = true;
    this._redrawBars();
  }

  /** Stop the persistent bar and redraw the primary bar if still active. */
  stopPersistentBar(): void {
    this.persistentActive = false;
    this._redrawBars();
  }

  /** Redraw the persistent status bar. Called on agentStatus "change". */
  private _updatePersistent(): void {
    if (!this.persistentActive) return;
    // While the animation interval is running, its next tick shows the new
    // text; redrawing now as well would add redraws between ticks (issue #986).
    // When inputStatus is set, ask() owns the screen and redraws in place
    // through that callback, so redraw now.
    if (this.active && !this.inputStatus) return;
    this._redrawBars();
  }
}
