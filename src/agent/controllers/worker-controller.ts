import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { WebSocket } from "ws";
import { c } from "../views/style.js";
import { AgentStatus } from "../models/agent-status.js";
import type { Display } from "../views/display.js";
import { buildInitialPrompt, buildEventPrompt } from "../worker-prompts.js";
import * as Wire from "../../../shared/wire.js";
import { fmtError } from "../../utils.js";
import { fmtNum, fmtTaskStats } from "../../../shared/formatters.js";
import { getConfig } from "../../config.js";
import type { CommandRegistry } from "./command-controller.js";
import { Picker, type PickResult } from "../views/picker.js";
import { WorkspaceController } from "./workspace-controller.js";
import { CancelledError } from "../views/interrupt.js";
import { GithubTokenUnavailableError, type GithubAppAuth } from "../models/github-app-auth.js";

const _require = createRequire(import.meta.url);
const { version: PACKAGE_VERSION } = _require("../../../package.json") as { version: string };

// ── WorkerDisplay interface ───────────────────────────────────────────────────

/**
 * Minimal display interface required by worker controllers.
 * Satisfied structurally by Display; tests can pass lightweight stubs.
 */
export interface WorkerDisplay {
  print(line: string | null): void;
  printForemanMessage(msg: Wire.ForemanMessage): void;
}

// ── Wire types ────────────────────────────────────────────────────────────────

export type WsFactory = (agentId: string, taskId?: string) => WebSocket;

/** Task state needed to decide whether and how to prompt before quitting or claiming. */
export type TaskConfirmInfo = {
  taskNumber: number;
  workerId: string;
  issueClosed: boolean;
};

/** A prompt queued by WorkerController for main() to execute. */
export type QueuedPrompt = { prompt: string; fresh: boolean };

/** Options for overriding WorkerController internals, primarily for testing. */
export type WorkerControllerOptions = {
  /** Inject a WS factory (default: builds from config in start()). */
  wsFactory?: WsFactory;
  /** Where to get the GitHub token sent in worker_hello. Resolved afresh for
   *  every hello, so a token refreshed with `gh auth login` is picked up. */
  githubToken?: GithubTokenSource;
  /** Bot credentials manager: applied while a task is assigned, cleared when it ends. */
  githubAppAuth?: GithubAppAuth;
};

/** The user's GitHub token (see GithubToken). */
export type GithubTokenSource = {
  /** The current token, or null if there is none. */
  resolve(): Promise<string | null>;
  /** The foreman rejected this token: prefer another source from now on. */
  reject(token: string): void;
  /** Use this token (pasted with /worker:token) from now on. */
  set(token: string): void;
};

/** How often a worker paused on auth checks whether a new token is available. */
const AUTH_PAUSE_POLL_MS = 5_000;

/** How long to wait for the foreman's github_token reply before giving up. */
const GITHUB_TOKEN_REQUEST_TIMEOUT_MS = 15_000;

// Messages that must wait for hello_ack before being sent.
type BufferableMessage = Extract<Wire.WorkerMessage, { type: "task_complete" }>;

// ── Event classification ───────────────────────────────────────────────────────

/** A /worker:claim request waiting to be sent as claim_task. */
type PendingClaim = { taskId: string; force?: boolean };

/** Parses `/worker:claim` args: a task ID plus an optional `--force`/`-f`, in
 *  either order. Returns null for anything else (missing ID, unknown flags). */
function parseClaimArgs(args: string): PendingClaim | null {
  let taskId: string | undefined;
  let force = false;
  for (const token of args.trim().split(/\s+/).filter(Boolean)) {
    if (token === "--force" || token === "-f") force = true;
    else if (token.startsWith("-") || taskId !== undefined) return null;
    else taskId = token;
  }
  return taskId === undefined ? null : { taskId, force };
}

const BOT_NOISE_LOGINS =new Set(["railway-app[bot]", "vercel[bot]", "socket-security[bot]"]);

/** Known bot-noise signatures (Railway, Vercel, Socket) on a comment or review payload object. */
function isBotNoiseComment(comment: unknown): boolean {
  if (!comment || typeof comment !== "object") return false;
  const { body, user } = comment as { body?: unknown; user?: { login?: unknown } };
  if (typeof user?.login === "string" && BOT_NOISE_LOGINS.has(user.login)) return true;
  if (typeof body !== "string") return false;
  return body.startsWith("<!-- railway-bot-comment")
    || /^\s*\[vc\]:/.test(body)
    // Marketing footer used by GitHub App integrations, e.g. "Learn more about [Vercel for GitHub](...)".
    || /Learn more about \[[^\]\n]+ for GitHub\]/.test(body);
}

export function classifyEvent(event: Wire.WebhookEvent): "actionable" | "log_only" {
  const action = event.payload["action"] as string | undefined;

  switch (event.name) {
    case "check_run":
      return "log_only";

    case "check_suite": {
      if (action !== "completed") return "log_only";
      const conclusion = (event.payload.check_suite as Record<string, unknown> | undefined)?.conclusion;
      return conclusion === "skipped" ? "log_only" : "actionable";
    }

    case "pull_request":
      return (action === "closed" || action === "auto_merge_enabled" || action === "opened") ? "actionable" : "log_only";

    case "pull_request_review":
    case "pull_request_review_comment":
      return "actionable";

    // PR conversation comments (where Railway/Vercel/Socket post) arrive as issue_comment too.
    case "issue_comment":
      return isBotNoiseComment(event.payload["comment"]) ? "log_only" : "actionable";

    default:
      return "log_only";
  }
}

// ── Debounce duration ──────────────────────────────────────────────────────────

function debounceMs(events: Wire.WebhookEvent[]): number {
  if (events.some(e => e.name === "pull_request" && e.payload["action"] === "closed")) {
    return 0;
  }
  if (events.some(e => {
    if (e.name !== "check_suite") return false;
    const conclusion = (e.payload.check_suite as Record<string, unknown> | undefined)?.conclusion as string | undefined;
    return conclusion === "failure" || conclusion === "action_required";
  })) {
    return 3000;
  }
  if (events.length > 0 && events.every(e => e.name === "check_suite")) {
    return 30000;
  }
  return 3000;
}

// ── WorkerController ──────────────────────────────────────────────────────────

/**
 * Worker mode lifecycle manager, WebSocket client, and task protocol handler.
 * Owns the foreman connection, handshake protocol, task state, event debouncing,
 * and prompt queuing. Does NOT execute queries — instead queues prompts and
 * emits "prompts_ready" for index.ts to run via AgentController.
 *
 * Call start() to activate worker mode and connect to the foreman.
 * Call stop() to gracefully disconnect. The class handles reconnect internally.
 *
 * On a fatal foreman error, emits "fatal". When prompts are ready, emits
 * "prompts_ready" — index.ts cancels any live ask() and drains the queue
 * by calling hasPendingPrompts() / takeNextPrompt().
 */
export class WorkerController extends EventEmitter {
  // ── Active session state (set by start(), cleared by stop()) ───────────────
  private _isActive = false;
  private _activeWsFactory: WsFactory | undefined;
  private _activePingIntervalMs = 25_000;
  private _activeMaxReconnectDelayMs = 300_000;

  // ── Task state (cleared by stop()) ────────────────────────────────────────
  private currentTaskId: string | undefined;
  private currentIssue: Wire.TaskIssue | undefined;
  private pendingEvents: Wire.WebhookEvent[] = [];
  private pendingPrompts: QueuedPrompt[] = [];
  private prIsClosed = false;
  private issueClosed = false;
  private lastSeenEventSeqId: number | undefined;

  // ── Pending claim (cleared by stop() and after sending) ───────────────────
  private _pendingClaim: PendingClaim | undefined;

  // ── Connection state (cleared by stop()) ──────────────────────────────────
  private ws: WebSocket | undefined;
  // Handshake lifecycle: "registered" = hello_ack received (or initial state);
  // "hello_sent" = worker_hello was sent but hello_ack not yet received.
  // Initialized to "registered" so instances that never connect (e.g. tests
  // that exercise only task state) behave as if already registered.
  private connectionState: "hello_sent" | "registered" = "registered";
  private bufferedMessages: BufferableMessage[] = [];
  private reconnectAttempts = 0;
  /**
   * Whether a connection failure (a WebSocket error, or the foreman being unable
   * to check our token) has been shown since the last successful connection.
   * Each retry fails the same way while offline, and the status bar already shows
   * the connection state, so only the first failure of an outage is printed.
   */
  private _connectionErrorShown = false;
  // Whether a hello_ack has been received since worker mode started. The first
  // "ready" ack announces the waiting state; later ones (reconnects) stay silent.
  private _hasConnected = false;
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Auth recovery (see handleAuthError): the token sent in the latest hello,
  // auth_rejected replies since the last hello_ack, and, while paused waiting
  // for the user to fix their token, the token that didn't work.
  private _helloToken: string | undefined;
  private _authRejections = 0;
  private _authPause: { failedToken: string | undefined } | undefined;
  private _authPollTimer: ReturnType<typeof setTimeout> | null = null;
  // ── Reserved state ────────────────────────────────────────────────────────
  private _isReserved = false;

  // ── Workspace preparation (see ensureWorkspacePrepared) ───────────────────
  // True while the workspace is a clean checkout of main. Cleared when a task is
  // assigned or any query runs. Survives stop/start, so a restart after a
  // prepared, untouched workspace doesn't redo it.
  private _workspacePrepared = false;
  // A foreman message needs the workspace prepared; the routing loop runs it
  // (runPendingPrepare) before taking prompts, so confirmations and ^C reach it.
  private _prepareRequested = false;
  private _preparing = false;

  // ── Query state ───────────────────────────────────────────────────────────
  private currentAc: AbortController | null = null;
  private _queryRunning = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _eventsPaused = false;

  // ── GitHub App credentials ────────────────────────────────────────────────
  // Serializes apply/clear/fail so async message handlers can't interleave them.
  private _ghChain: Promise<void> = Promise.resolve();
  private _pendingTokenRequest: {
    resolve: (auth: Wire.GithubAuth) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | undefined;

  constructor(
    readonly agentStatus: AgentStatus,
    private readonly display: WorkerDisplay,
    private readonly picker: Picker | undefined,
    private readonly workspaceController: WorkspaceController | undefined,
    private readonly repo: string,
    private readonly options?: WorkerControllerOptions,
  ) {
    super();
    const gh = options?.githubAppAuth;
    if (gh) {
      gh.setTokenSource(() => this.requestGithubToken());
      gh.on("change", () => this.agentStatus.update({ githubAuthWarning: !!gh.failure }));
      gh.on("refresh-failed", (reason: string) => {
        this.display.print(c.amber(`GitHub App credentials unavailable: ${reason}`));
      });
    }
  }

  // ── Public getters ────────────────────────────────────────────────────────

  get agentId(): string { return this.agentStatus.agentId; }
  /** True when worker mode is active (connected or connecting). */
  get isActive(): boolean { return this._isActive; }
  /**
   * True while worker mode is starting: worker_hello may be sent, but the
   * foreman hasn't answered with hello_ack yet. Reconnects don't count.
   */
  get isStarting(): boolean { return this._isActive && !this._hasConnected; }
  /** True while disconnected waiting for the user to fix their GitHub token. */
  get isPaused(): boolean { return this._authPause !== undefined; }
  /** True when the worker has been reserved (waiting but not auto-assignable). */
  get isReserved(): boolean { return this._isReserved; }
  /** True when event auto-processing is paused (after ^C or first keystroke). */
  get eventsPaused(): boolean { return this._eventsPaused; }
  /** Number of paused pending events (non-zero only when paused and events are queued). */
  get pendingEventsCount(): number { return this._eventsPaused ? this.pendingEvents.length : 0; }
  /**
   * Human-readable labels for each pending event while paused, e.g. ["issue_comment/created",
   * "pull_request/closed"]. Returns [] when not paused or when queue is empty.
   */
  get pendingEventDetails(): string[] {
    if (!this._eventsPaused) return [];
    return this.pendingEvents.map(e => {
      const action = e.payload["action"] as string | undefined;
      return action ? `${e.name}/${action}` : e.name;
    });
  }

  // ── Protocol methods (previously required reaching through .session) ───────

  /**
   * Called by main() just before executing a prompt. Stores the AbortController
   * so foreman messages that end the task (fatal error, cancelled task) can
   * abort the query (^C aborts it via the routing loop's Foreground), marks the query as running (suppressing the
   * debounce timer from firing a redundant signal), and cancels any pending
   * debounce (those events will drain into the queue via notifyQueryEnd()).
   */
  notifyQueryStart(ac: AbortController): void {
    // A query can change the workspace, so it is no longer known to be clean.
    this._workspacePrepared = false;
    this.currentAc = ac;
    this._queryRunning = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /**
   * Called by main() after a prompt finishes (or is interrupted). Clears the
   * AbortController, drains any pending events into the prompt queue (unless
   * paused), and refreshes the branch display.
   *
   * If aborted (^C) and there are pending events, enters paused state and
   * prints a one-time notice. If not paused, drains events normally (existing
   * behavior). If already paused, events remain queued.
   */
  notifyQueryEnd(aborted = false): void {
    this.currentAc = null;
    this._queryRunning = false;
    if (aborted) {
      if (this.pendingEvents.length > 0 && !this._eventsPaused) {
        this._eventsPaused = true;
        this._syncPendingEventsStatus();
      }
    } else if (!this._eventsPaused) {
      if (this.pendingEvents.length > 0 && this.currentTaskId && this.currentIssue) {
        const events = this.pendingEvents.splice(0);
        this.enqueueEventPrompt(events);
      }
    }
    void this.agentStatus.refreshBranch();
  }

  /** Returns true if there are queued prompts for main() to execute. */
  hasPendingPrompts(): boolean {
    return this.pendingPrompts.length > 0;
  }

  /** True when a workspace preparation is waiting for runPendingPrepare(). */
  get hasPendingPrepare(): boolean { return this._prepareRequested; }

  /**
   * Dequeues and returns the next prompt, or undefined if empty. Also undefined
   * while a workspace preparation is pending, so a task never starts in a dirty
   * workspace: call runPendingPrepare() first.
   */
  takeNextPrompt(): QueuedPrompt | undefined {
    if (this._prepareRequested) return undefined;
    return this.pendingPrompts.shift();
  }

  // ── Task lifecycle methods ────────────────────────────────────────────────

  /** Returns true if a task is currently assigned to this worker. */
  hasTask(): boolean {
    return this.currentTaskId !== undefined;
  }

  /**
   * Act on ^C typed at a visible prompt (or the empty waiting prompt), which
   * means something different in each worker state:
   * - starting (no hello_ack yet): cancel the start
   * - waiting (no task, not reserved): reserve, so the user gets a prompt
   * - reserved, or working on a task: stop worker mode (confirming first if a task is active)
   * - stopped: nothing
   * ^C while a command or query runs never gets here: it aborts that operation (see Foreground).
   */
  async handleCtrlC(): Promise<void> {
    if (this.isStarting) {
      await this.cancelStart();
    } else if (!this._isActive) {
      return;
    } else if (!this.hasTask() && !this._isReserved) {
      this.reserve();
    } else {
      await this.stop();
    }
  }

  /**
   * Pause event auto-processing. Clears any pending debounce timer so events
   * already queued will not auto-fire. Called when the user starts typing at
   * the input prompt (first keystroke, buffer empty → non-empty).
   */
  pauseEvents(): void {
    if (this._eventsPaused) return;
    this._eventsPaused = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this._syncPendingEventsStatus();
  }

  /**
   * Send worker_goodbye to the foreman if the WebSocket is currently open.
   * Called before clean exits (SIGTERM, /quit) so the foreman can immediately
   * revert the task to pending without waiting for the reclaim timeout.
   */
  sendGoodbye(opts?: { task_complete?: boolean; stats?: { inputTokens: number; outputTokens: number; costUsd?: number } }): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      const msg: Record<string, unknown> = {
        type: "worker_goodbye",
        workerId: this.agentStatus.agentId,
        taskId: this.currentTaskId,
      };
      if (opts?.task_complete) msg.task_complete = true;
      if (opts?.stats) msg.stats = opts.stats;
      this.ws.send(JSON.stringify(msg));
    }
  }

  /** Send worker_ready to opt back into auto-assignment from a reserved state. */
  sendWorkerReady(): void {
    // Clear locally even if not registered yet, so the next hello says "ready".
    this._isReserved = false;
    // Guard with connectionState so this is never sent before hello_ack (e.g. during reconnect).
    if (this.ws?.readyState === WebSocket.OPEN && this.connectionState === "registered") {
      this.ws.send(JSON.stringify({
        type: "worker_ready",
        workerId: this.agentStatus.agentId,
      } satisfies Wire.WorkerMessage));
    }
  }

  /**
   * Reserve the worker: transition from the waiting state (ready, no task) to
   * reserved. The foreman stops auto-assigning tasks, and the user can pick a
   * specific task via /worker:claim. No-op if not active or if a task is assigned.
   */
  reserve(): void {
    if (!this._isActive || this.currentTaskId !== undefined) return;
    this._markReserved();
    this._sendReserved();
    this.display.print(c.sageGreen("Reserved — use /worker:claim to pick a task."));
  }

  private _sendReserved(): void {
    if (this.ws?.readyState === WebSocket.OPEN && this.connectionState === "registered") {
      this.ws.send(JSON.stringify({
        type: "worker_reserved",
        workerId: this.agentStatus.agentId,
      } satisfies Wire.WorkerMessage));
    }
  }

  private async buildCompleteGoodbyeOpts(): Promise<{ task_complete: true; stats?: { inputTokens: number; outputTokens: number; costUsd?: number } }> {
    // No workspace prep here — the workspace will be destroyed when the process exits.
    const { taskInputTokens, taskOutputTokens, taskCostUsd } = this.agentStatus;
    const hasStats = taskInputTokens > 0 || taskOutputTokens > 0 || taskCostUsd != null;
    const statsStr = fmtTaskStats(taskInputTokens, taskOutputTokens, taskCostUsd);
    this.display.print(c.sageGreen(`Task #${this.currentIssue?.number} complete, ${statsStr}`));
    return {
      task_complete: true,
      ...(hasStats && { stats: { inputTokens: taskInputTokens, outputTokens: taskOutputTokens, costUsd: taskCostUsd } }),
    };
  }

  /**
   * Returns task confirm info if a task is currently active, undefined otherwise.
   * Used by the quit/exit and claim handlers to decide whether to prompt the user.
   */
  getTaskConfirmInfo(): TaskConfirmInfo | undefined {
    if (!this.currentTaskId || !this.currentIssue) return undefined;
    return {
      taskNumber: this.currentIssue.number,
      workerId: this.agentId,
      issueClosed: this.issueClosed,
    };
  }

  /**
   * Prompt the user before quitting with an active task.
   *
   * - Issue closed but not complete: asks whether to complete first (default yes).
   * - Issue still open: warns about unassignment and asks to confirm quit (default no).
   *
   * Returns 'quit' to proceed without completing, 'complete-and-quit' to mark
   * the task complete then quit, or 'cancel' to stay in the worker.
   */
  async confirmTaskQuit(
    info: TaskConfirmInfo,
  ): Promise<"quit" | "complete-and-quit" | "cancel"> {
    if (info.issueClosed) {
      this.display.print(c.amber(`\nTask #${info.taskNumber} is closed but not complete. Complete it before exiting?`));
      const idx = await this.picker!.pick(["Yes, complete before exiting", "No, just exit", "Don't exit"]);
      if (idx === 0) return "complete-and-quit";
      if (idx === 1) return "quit";
      return "cancel";
    } else {
      this.display.print(c.amber(`\nTask #${info.taskNumber} is still open. Quitting now will unassign ${info.workerId}. Quit anyway?`));
      const idx = await this.picker!.pick(["No, keep working", "Yes, quit anyway"]);
      if (idx === 1) return "quit";
      return "cancel";
    }
  }

  /**
   * Prompt the user before claiming a new task while already working on one.
   *
   * - Issue closed but not complete: asks whether to complete first (default yes).
   * - Issue still open: warns about unassignment and asks to confirm (default no).
   *
   * Returns 'complete-and-claim' to complete the current task then claim,
   * 'claim' to abandon the current task and claim, or 'cancel' to do nothing.
   */
  async confirmTaskClaim(
    info: TaskConfirmInfo,
  ): Promise<"claim" | "complete-and-claim" | "cancel"> {
    if (info.issueClosed) {
      this.display.print(c.amber(`\nTask #${info.taskNumber} is closed but not complete. Complete it before claiming a new task?`));
      const idx = await this.picker!.pick(["Yes, complete first", "No, just claim", "Don't claim"]);
      if (idx === 0) return "complete-and-claim";
      if (idx === 1) return "claim";
      return "cancel";
    } else {
      this.display.print(c.amber(`\nTask #${info.taskNumber} is still open. Claiming a new task will unassign ${info.workerId}. Proceed?`));
      const idx = await this.picker!.pick(["No, keep working", "Yes, claim anyway"]);
      if (idx === 1) return "claim";
      return "cancel";
    }
  }

  /**
   * Complete the current task, then prompt the user for what to do next.
   *
   * First asks (once) before discarding uncommitted or unpushed work in the
   * workspace: declining throws CancelledError and keeps the task open.
   * Completing doesn't reset the workspace; that happens before the worker
   * becomes ready or claims a task (ensureWorkspacePrepared), or on exit, and
   * won't ask again unless the workspace has changed since (see WorkspaceController.confirmDiscard).
   *
   * Always sends nextState: "reserved" to the foreman so it doesn't auto-assign a new
   * task while the picker is showing. promptAfterTaskComplete() calls sendWorkerReady()
   * only after the user confirms they want to keep waiting and the workspace is prepared.
   *
   * Pass "reserved" explicitly to skip the picker entirely (claim flow — the caller
   * handles the next action, e.g. sendClaimTask).
   *
   * Returns 'task-complete' if the worker should remain (or become) idle,
   * 'exit' if the user chose to quit, or undefined if no task was assigned.
   */
  async completeCurrentTask(nextState: "ready" | "reserved" = "ready", signal?: AbortSignal): Promise<"task-complete" | "exit" | undefined> {
    if (!this.currentTaskId) return undefined;
    if (this.workspaceController && !await this.workspaceController.confirmDiscard()) {
      this.display.print(c.amber("Task not marked complete."));
      throw new CancelledError();
    }
    const { taskInputTokens, taskOutputTokens, taskCostUsd } = this.agentStatus;
    const hasStats = taskInputTokens > 0 || taskOutputTokens > 0 || taskCostUsd != null;
    // The foreman holds us reserved after task_complete; mirror that locally so a
    // reconnect (e.g. while the picker is showing) says "reserved", not "ready".
    this._markReserved();
    this.sendTaskMessage({
      type: "task_complete",
      workerId: this.agentStatus.agentId,
      taskId: this.currentTaskId,
      nextState: "reserved",
      ...(hasStats && { stats: { inputTokens: taskInputTokens, outputTokens: taskOutputTokens, costUsd: taskCostUsd } }),
    });
    const taskNumber = this.currentIssue!.number;
    this.currentTaskId = undefined;
    this.currentIssue = undefined;
    const statsStr = fmtTaskStats(this.agentStatus.taskInputTokens, this.agentStatus.taskOutputTokens, this.agentStatus.taskCostUsd);
    this.display.print(c.sageGreen(`Task #${taskNumber} complete, ${statsStr}`));
    this.agentStatus.resetTaskStats();
    this.agentStatus.update({ taskNumber: undefined, prNumber: undefined });
    await this.clearGithubAuth();
    await this.agentStatus.refreshBranch();
    // When called with "reserved", skip the picker — caller handles next action.
    if (nextState === "reserved") return "task-complete";
    return this.promptAfterTaskComplete(signal);
  }

  /**
   * After completing a task, prompt the user for what to do next.
   *
   * Waiting and claiming first prepare the workspace; if that is declined,
   * cancelled or fails, the worker stays reserved. Stopping and exiting skip it:
   * the next /worker:start prepares the workspace, and exiting destroys it.
   *
   * Option 1 ("Claim a specific task:") uses inline text entry via textEntryIndex: 1.
   */
  private async promptAfterTaskComplete(signal?: AbortSignal): Promise<"task-complete" | "exit"> {
    // task_complete was already sent to the foreman by completeCurrentTask().
    const options = [
      "Wait to be assigned the next task",
      "Claim a specific task:",
      "Stop working for now",
      "Exit",
    ];

    const result = await this.postTaskPick(options);

    if (result.type === "other") {
      const taskId = result.text.trim();
      if (taskId && await this.prepareForNewTask(signal)) this.claimAfterTask(taskId);
      return "task-complete";
    }

    const index = result.type === "selected" ? result.index : -1;
    switch (index) {
      case 2:
        await this.stop();
        return "task-complete";
      case 3:
        await this.stop();
        return "exit";
      default:
        if (await this.prepareForNewTask(signal)) {
          this.sendWorkerReady();
          this._setIdleState();
          this._printWaitingMessage();
        }
        return "task-complete";
    }
  }

  // ── Workspace preparation ─────────────────────────────────────────────────

  /** Whether the workspace must be prepared before the worker takes a new task. */
  private get needsPrepare(): boolean {
    const workspace = this.workspaceController?.workspace;
    // isCreated: the checkout may have been removed since it was prepared (/workspace:remove).
    return !!workspace && (!workspace.isCreated || !this._workspacePrepared);
  }

  /**
   * Make sure the workspace is a clean checkout of main, preparing it if it
   * isn't known to be. Asks before discarding work (unless the user already
   * agreed to discard this same work) and lets ^C cancel. Returns false, having printed why, if
   * preparing was declined, cancelled or failed.
   */
  private async ensureWorkspacePrepared(signal?: AbortSignal): Promise<boolean> {
    if (!this.needsPrepare) return true;
    this._preparing = true;
    try {
      await this.workspaceController!.prepare(signal);
    } catch {
      return false; // prepare() has already said why
    } finally {
      this._preparing = false;
    }
    this._workspacePrepared = true;
    return true;
  }

  /**
   * Prepare the workspace before becoming ready or claiming a task. Returns true
   * if the caller may go ahead. On failure the worker stays reserved. If a task
   * was assigned meanwhile (a race with the foreman), returns false: the task's
   * prompt is already queued, or the task is released if the workspace isn't clean.
   */
  private async prepareForNewTask(signal?: AbortSignal): Promise<boolean> {
    const ok = await this.ensureWorkspacePrepared(signal);
    if (!this._isActive) return false; // worker mode stopped meanwhile (e.g. fatal foreman_error)
    if (this.currentTaskId) {
      if (!ok) this.releaseUnstartedTask();
      return false;
    }
    if (!ok) this.holdReserved();
    return ok;
  }

  /** Keep the worker out of auto-assignment because the workspace isn't prepared. */
  private holdReserved(): void {
    this._markReserved();
    this._sendReserved();
    this._setIdleState();
    this.display.print(c.amber("Not waiting for tasks: the workspace isn't ready. Use /worker:start to prepare it and wait, or /worker:claim to pick a task."));
  }

  /** Give back an assigned task whose prompt can't start because the workspace couldn't be prepared. */
  private releaseUnstartedTask(): void {
    this.display.print(c.amber(`Released task #${this.currentIssue?.number}: it can't start until the workspace is ready.`));
    this.pendingPrompts = [];
    this._markReserved();
    // Same as abandoning for a claim: the goodbye returns the task to the
    // foreman, and the worker reconnects as reserved.
    this.sendGoodbye();
    this.dropTask();
    this.ws?.close();
  }

  /**
   * Registered, but the workspace isn't clean: stay out of auto-assignment and
   * have the routing loop prepare it, then become ready.
   */
  private holdReservedUntilPrepared(): void {
    this.transitionToRegistered();
    this._markReserved();
    this._sendReserved();
    this._setIdleState();
    // A prepare already running (e.g. before a claim) decides what comes next;
    // queueing another could send worker_ready over that decision.
    if (!this._preparing) this.requestPrepare();
  }

  /**
   * Prepare the workspace, then drop the current task (abandoning it). Returns
   * false, keeping the task, if preparing was declined, cancelled or failed.
   */
  private async abandonTaskWithCleanWorkspace(signal?: AbortSignal): Promise<boolean> {
    if (!await this.ensureWorkspacePrepared(signal)) return false;
    this.dropTask();
    return true;
  }

  /** Ask the routing loop to prepare the workspace (runPendingPrepare) before any prompt. */
  private requestPrepare(): void {
    this._prepareRequested = true;
    this.emit("prompts_ready");
  }

  /**
   * Run a workspace preparation requested by a foreman message (a cancelled
   * task, or a task assigned before the workspace was clean). index.ts calls
   * this from the routing loop before taking prompts, where no prompt is
   * reading stdin, so confirmations and ^C reach it. Then becomes ready, or
   * starts the assigned task; if preparing doesn't succeed, stays reserved and
   * releases any assigned task.
   */
  async runPendingPrepare(signal?: AbortSignal): Promise<void> {
    if (!this._prepareRequested) return;
    this._prepareRequested = false;
    if (!this._isActive) return;
    if (!await this.prepareForNewTask(signal)) return;
    this.sendWorkerReady();
    this._setIdleState();
    this._printWaitingMessage();
  }

  private async postTaskPick(options: string[]): Promise<PickResult> {
    return this.picker!.pick(options, { textEntryIndex: 1, textEntryPrefix: "Claim a specific task: " });
  }

  private claimAfterTask(taskId: string): void {
    if (this.connectionState === "registered") {
      this.sendClaimTask(taskId);
    } else {
      this._pendingClaim = { taskId };
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** Connect to the foreman and begin accepting tasks. */
  async start(signal?: AbortSignal): Promise<void> {
    if (this._isActive) {
      this.display.print(c.amber("Worker mode is already active."));
      return;
    }
    // The foreman requires a repo in worker_hello. Fail locally with a clear
    // message instead of connecting and getting an opaque foreman error.
    if (!this.repo) {
      this.display.print(c.boldRed(
        "Could not determine a GitHub repo for this directory: it is not a git repository, " +
        "or it has no GitHub `origin` remote.\n" +
        "Run brunel from a git repo in order to connect to the foreman and receive tasks.",
      ));
      return;
    }
    if (!await this.ensureWorkspacePrepared(signal)) {
      this.display.print(c.amber("Worker mode not started."));
      return;
    }

    const { options } = this;
    this._activeWsFactory = options?.wsFactory ?? this.buildWsFactory();
    this._activePingIntervalMs = getConfig().pingIntervalMs ?? 25_000;
    this._activeMaxReconnectDelayMs = getConfig().maxReconnectDelayMs ?? 300_000;

    this._isActive = true;

    this.agentStatus.update({ model: getConfig().model, effort: getConfig().effort });
    this.agentStatus.setWorkerModeActive(true);
    this.agentStatus.setOnToolResult((toolName) => {
      // Refresh the branch display after each Bash tool completes so the status
      // bar reflects branch changes (e.g. git checkout) without waiting for the
      // full query to finish.
      if (toolName === "Bash") void this.agentStatus.refreshBranch();
    });
    void this.agentStatus.refreshBranch();
    this.connect();
  }

  /** Disconnect from the foreman. Prompts if a task is in progress. */
  async stop(): Promise<void> {
    if (!this._isActive) return;
    const taskInfo = this.getTaskConfirmInfo();
    let goodbyeOpts: { task_complete?: boolean; stats?: { inputTokens: number; outputTokens: number; costUsd?: number } } | undefined;
    if (taskInfo) {
      const choice = await this.confirmTaskQuit(taskInfo);
      if (choice === "cancel") return;
      if (choice === "complete-and-quit") {
        try { goodbyeOpts = await this.buildCompleteGoodbyeOpts(); } catch (err) {
          if (err instanceof CancelledError) return;
          throw err;
        }
      }
    }
    await this.disconnect(goodbyeOpts);
    this.display.print(c.sageGreen("Worker mode stopped."));
    await this.agentStatus.refreshBranch();
  }

  /**
   * Cancel worker mode while it is still starting (before the first hello_ack),
   * e.g. on ^C. The user meant "never mind", so don't reserve: just disconnect
   * and return to the REPL. No-op once the foreman has acknowledged the worker.
   */
  async cancelStart(): Promise<void> {
    if (!this.isStarting) return;
    await this.disconnect();
    this.display.print(c.amber("Worker mode not started."));
    await this.agentStatus.refreshBranch();
  }

  /** Say goodbye, close the socket, and clear all session state. */
  private async disconnect(goodbyeOpts?: { task_complete?: boolean; stats?: { inputTokens: number; outputTokens: number; costUsd?: number } }): Promise<void> {
    this.sendGoodbye(goodbyeOpts);
    this._deactivate();
    this.ws?.close();
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.resetSessionState();
    await this.clearGithubAuth();
  }

  /** Register worker slash commands into the given (already-scoped) registry. */
  registerCommands(registry: CommandRegistry): void {
    registry.register("start", {
      description: "Start accepting tasks from the foreman",
      aliases: ["ready"],
      canRunFromArgs: true,
      handler: async (_args, signal) => {
        if (!this._isActive) {
          await this.start(signal);
          return undefined;
        }
        if (this.hasTask()) {
          const taskInfo = this.getTaskConfirmInfo();
          if (taskInfo) {
            if (taskInfo.issueClosed) {
              this.display.print(c.amber(`\nTask #${taskInfo.taskNumber} is closed but not complete. Complete it before waiting for new tasks?`));
              const idx = await this.picker!.pick(["Yes, complete and wait for new tasks", "No, just wait for new tasks", "Cancel"]);
              if (idx === 2) return undefined;
              if (idx === 0) {
                await this.completeCurrentTask("reserved", signal);
              } else if (!await this.abandonTaskWithCleanWorkspace(signal)) {
                return undefined;
              }
            } else {
              this.display.print(c.amber(`\nCurrently assigned task #${taskInfo.taskNumber}. Abandon this task?`));
              const idx = await this.picker!.pick(["Yes, abandon and wait for new tasks", `No, stay with task #${taskInfo.taskNumber}`]);
              if (idx !== 0) return undefined;
              if (!await this.abandonTaskWithCleanWorkspace(signal)) return undefined;
            }
          }
        }
        if (!await this.prepareForNewTask(signal)) return undefined;
        this.sendWorkerReady();
        if (this.ws?.readyState === WebSocket.OPEN && this.connectionState === "registered") {
          this.transitionToIdle();
        } else {
          // Not connected (e.g. paused on auth, or backing off): the hello sent
          // on reconnect says "ready", and hello_ack enters waiting then.
          this._setIdleState();
        }
        return undefined;
      },
    });
    registry.register("stop", {
      description: "Disconnect from the foreman",
      handler: async () => {
        if (!this._isActive) {
          this.display.print(c.amber("Worker mode is not active."));
          return undefined;
        }
        await this.stop();
      },
    });
    registry.register("claim", {
      description: "Claim a specific task by ID (--force to take it from another active worker)",
      canRunFromArgs: true,
      handler: async (args, signal) => {
        const claim = parseClaimArgs(args);
        if (!claim) {
          this.display.print(c.boldRed("Usage: /worker:claim <taskId> [--force]"));
          return undefined;
        }
        const { taskId } = claim;
        if (this.hasTask()) {
          const taskInfo = this.getTaskConfirmInfo();
          if (taskInfo) {
            const choice = await this.confirmTaskClaim(taskInfo);
            if (choice === "cancel") return undefined;
            if (choice === "complete-and-claim") {
              // Complete with "reserved" so foreman doesn't auto-assign
              // while we're about to claim a specific task.
              await this.completeCurrentTask("reserved", signal);
              // currentTaskId is now cleared; fall through to claim below
            } else {
              // "claim" — abandon current task: signal foreman and reconnect with new claim.
              // Prepare the workspace first; if that doesn't succeed, keep the task.
              if (!await this.ensureWorkspacePrepared(signal)) return undefined;
              this._pendingClaim = claim;
              this.sendGoodbye();
              this.dropTask();
              this.ws?.close();
              return undefined;
            }
          }
        }
        if (!this._isActive) {
          // Include the claim in the hello so it's atomic with registration.
          this._pendingClaim = claim;
          await this.start(signal);
          if (!this._isActive) this._pendingClaim = undefined;
          return undefined;
        }
        if (!await this.prepareForNewTask(signal)) return undefined;
        if (this.connectionState === "registered") {
          this.sendClaimTask(taskId, { force: claim.force });
        } else {
          this._pendingClaim = claim;
        }
        return undefined;
      },
    });
    registry.register("complete", {
      description: "Mark the current task as done",
      aliases: ["done"],
      handler: async (_args, signal) => {
        if (!this._isActive) {
          this.display.print(c.boldRed("Not connected to a foreman."));
          return undefined;
        }
        return this.completeCurrentTask("ready", signal);
      },
    });
    registry.register("resume-events", {
      description: "Resume processing of GitHub events, when paused, and process queued events",
      handler: async () => {
        if (!this._isActive) {
          this.display.print(c.boldRed("Not connected to a foreman."));
          return undefined;
        }
        if (!this._eventsPaused) {
          this.display.print(c.amber("Event processing is not paused."));
          return undefined;
        }
        const events = this.pendingEvents.splice(0);
        this._eventsPaused = false;
        this._syncPendingEventsStatus();
        if (events.length === 0) {
          this.display.print(c.amber("Event processing resumed — no events queued."));
        } else if (this.currentTaskId && this.currentIssue) {
          this.enqueueEventPrompt(events);
        }
        return undefined;
      },
    });
    registry.register("token", {
      description: "Paste a new GitHub token (hidden as you type), e.g. when the foreman rejects yours",
      handler: async (args, signal) => {
        if (args.trim()) {
          // Don't echo args: they may be the token itself.
          this.display.print(c.boldRed("Don't put the token on the command line: run /worker:token and paste it at the prompt."));
          return undefined;
        }
        const source = this.options?.githubToken;
        if (!source || !this.picker) {
          this.display.print(c.boldRed("Can't read a token here."));
          return undefined;
        }
        const token = await this.picker.readSecret("GitHub token (hidden): ", signal);
        if (!token) {
          this.display.print(c.amber("No token entered."));
          return undefined;
        }
        source.set(token);
        this.display.print(c.sageGreen(
          "Using the new GitHub token for this session. It isn't saved: update GITHUB_TOKEN in your " +
          "shell profile too, or the old token returns when you restart brunel.",
        ));
        if (this.isPaused) {
          this.display.print(c.sageGreen("Reconnecting..."));
          this.clearAuthPause();
          this.forceReconnect();
        }
        return undefined;
      },
    });
    registry.register("reconnect", {
      description: "Immediately reconnect to the foreman, cancelling any backoff delay",
      handler: async () => {
        if (!this._isActive) {
          this.display.print(c.amber("Worker mode is not active."));
          return undefined;
        }
        this.display.print(c.sageGreen("Reconnecting..."));
        this.clearAuthPause();
        this.forceReconnect();
        return undefined;
      },
    });
  }

  // ── Private ───────────────────────────────────────────────────────────────

  /**
   * Own the full "worker mode is done" invariant. Sets all three fields
   * atomically so every deactivation path (stop, fatal) stays in sync.
   * Sets connectionStatus immediately — even if the socket is already closed
   * and no close event will fire.
   */
  private _deactivate(): void {
    this._isActive = false;
    this.clearAuthPause();
    this.agentStatus.setWorkerModeActive(false);
    this.agentStatus.update({ connectionStatus: "disconnected", reconnectAt: undefined });
  }

  private buildWsFactory(): WsFactory {
    return () => new WebSocket(`${getConfig().foremanUrl}/worker`);
  }

  private resetSessionState(): void {
    this.currentTaskId = undefined;
    this.currentIssue = undefined;
    this.pendingEvents = [];
    this.pendingPrompts = [];
    this.prIsClosed = false;
    this.issueClosed = false;
    this._prepareRequested = false;
    this._pendingClaim = undefined;
    this._isReserved = false;
    this.lastSeenEventSeqId = undefined;
    this.ws = undefined;
    this.connectionState = "registered";
    this.bufferedMessages = [];
    this.reconnectAttempts = 0;
    this._authRejections = 0;
    this._hasConnected = false;
    this._connectionErrorShown = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this.currentAc = null;
    this._queryRunning = false;
    this._eventsPaused = false;
    this.rejectPendingTokenRequest(new Error("Worker mode stopped"));
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this._syncPendingEventsStatus();
  }

  /**
   * Push a prompt to the queue and emit "prompts_ready" so index.ts's routing
   * loop can cancel any live ask() and drain the queue.
   * fresh=true means the session should reset its conversationId (new task).
   */
  private enqueuePrompt(prompt: string, fresh: boolean): void {
    this.pendingPrompts.push({ prompt, fresh });
    this.emit("prompts_ready");
  }

  /**
   * Send a task-scoped message to the foreman. Always buffers first, then
   * immediately flushes if the handshake is complete. This way the buffer
   * is the single code path regardless of connection state.
   */
  private sendTaskMessage(msg: BufferableMessage): void {
    this.bufferedMessages.push(msg);
    this.flushBuffer();
  }

  private transitionToRegistered(): void {
    this.connectionState = "registered";
    this.agentStatus.update({ connectionStatus: "connected", disconnectCode: undefined });
    this.flushBuffer();
    if (this._pendingClaim) {
      const { taskId, force } = this._pendingClaim;
      this._pendingClaim = undefined;
      this.sendClaimTask(taskId, { force });
    }
  }

  /**
   * Record that the foreman holds this worker out of auto-assignment. Reconnects
   * then say "reserved" in worker_hello, since the foreman doesn't remember it.
   * Cleared by sendWorkerReady() or a task assignment.
   */
  private _markReserved(): void {
    this._isReserved = true;
    this.agentStatus.update({ workerReady: false });
  }

  /**
   * Apply all idle-state invariants. Every code path that enters the waiting state
   * must call this. Safe in any connection state — does not touch the message buffer.
   * transitionToIdle() wraps this for reconnect paths that also need transitionToRegistered().
   * promptAfterTaskComplete() calls this directly since the connection is already registered.
   */
  private _setIdleState(): void {
    // No task, so no reason to act as the bot (e.g. the task was abandoned).
    if (!this.currentTaskId) void this.clearGithubAuth();
    this._eventsPaused = false;
    this._syncPendingEventsStatus();
    this.agentStatus.update({ workerReady: !this._isReserved });
  }

  private transitionToIdle(opts?: { silent?: boolean }): void {
    this.transitionToRegistered();
    this._setIdleState();
    if (!opts?.silent) {
      this._printWaitingMessage();
    }
  }

  private _printWaitingMessage(): void {
    const foremanUrl = getConfig().foremanUrl
      .replace(/^wss:\/\//, "https://")
      .replace(/^ws:\/\//, "http://");
    const url = `${foremanUrl}/repos/${this.repo}`;
    this.display.print(c.sageGreen(`Waiting for tasks. See the task list at ${url}`));
  }

  /**
   * Send all buffered messages if registered and the socket is open.
   * No-ops if the handshake is still pending or the socket is not ready.
   */
  private flushBuffer(): void {
    if (this.connectionState !== "registered") return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const pending = this.bufferedMessages.splice(0);
    for (const m of pending) {
      this.ws.send(JSON.stringify(m));
    }
  }

  private sendClaimTask(taskId: string, { confirmImport, force }: { confirmImport?: boolean; force?: boolean } = {}): void {
    // The foreman holds a claiming worker out of auto-assignment, and leaves it
    // reserved if the claim fails. Mirror that locally.
    this._markReserved();
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        type: "claim_task",
        workerId: this.agentStatus.agentId,
        taskId,
        confirmImport,
        force: force || undefined,
      } satisfies Wire.WorkerMessage));
    }
  }

  private connect(): void {
    if (!this._isActive) return;
    // Clearing reconnectAt stops the countdown timer in the model.
    this.agentStatus.update({ connectionStatus: "reconnecting", reconnectAt: undefined });
    const ws = this._activeWsFactory!(this.agentStatus.agentId, this.currentTaskId);
    this.ws = ws;

    const pingIntervalMs = this._activePingIntervalMs;
    let isAlive = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;

    const clearPingTimer = () => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    };

    ws.on("open", () => {
      // Handshake in progress: hold task messages until hello_ack.
      this.connectionState = "hello_sent";
      this.agentStatus.update({ connectionStatus: "handshaking" });
      // Resolve the token afresh for every hello, so a token the user refreshed
      // (e.g. with `gh auth login`) is picked up on the next connect.
      const source = this.options?.githubToken;
      if (!source) {
        this.sendHello(ws, undefined);
      } else {
        void source.resolve().catch(() => null).then((token) => {
          // The socket may have closed or been replaced while the token resolved.
          if (ws === this.ws && ws.readyState === WebSocket.OPEN) this.sendHello(ws, token ?? undefined);
        });
      }

      // Heartbeat: detect silent connection drops (network loss, laptop sleep, etc.)
      // Each tick sends a ping. If no pong/ping arrives before the next tick, the
      // connection is terminated so the status bar updates and reconnect runs.
      // Receiving any frame (pong from our ping, or ping from the foreman's heartbeat)
      // resets the timer so the next check is a full interval away.
      isAlive = true;

      const startPingTimer = () => {
        clearPingTimer();
        pingTimer = setInterval(() => {
          if (!isAlive) {
            clearPingTimer();
            ws.terminate();
            return;
          }
          isAlive = false;
          ws.ping();
        }, pingIntervalMs);
      };

      const resetLiveness = () => {
        isAlive = true;
        startPingTimer();
      };

      ws.on("pong", resetLiveness);
      ws.on("ping", resetLiveness);
      startPingTimer();
    });

    ws.on("message", (data: Buffer | string) => {
      if (ws !== this.ws) return; // late message on a socket we've closed or replaced
      let msg: Wire.ForemanMessage;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      void this.handleMessage(msg);
    });

    ws.on("close", (code: number, _reason: Buffer) => {
      clearPingTimer(); // always clean up the ping timer when this socket closes
      if (ws !== this.ws) return; // stale close from a previous connection
      this.abandonPendingTokenRequest();
      if (!this._isActive) return; // already deactivated (stop or fatal) — skip reconnect
      // Full Jitter (Brooker 2015): spread = entire [0, cap] window at high attempt counts.
      const delay = Math.random() * Math.min(this._activeMaxReconnectDelayMs, 1000 * Math.pow(2, this.reconnectAttempts));
      this.reconnectAttempts++;
      // Setting reconnectAt starts a 1-second countdown timer in the model.
      this.agentStatus.update({
        connectionStatus: "disconnected",
        disconnectCode: code,
        reconnectAt: Date.now() + delay,
      });
      this._reconnectTimer = setTimeout(() => this.connect(), delay);
    });

    ws.on("error", (err: Error) => {
      if (ws !== this.ws) return; // stale error from a previous connection
      if (this.firstConnectionError()) this.display.print(c.amber(`WebSocket error: ${err.message}`));
      // Ensure close fires even for errors that don't automatically close the socket
      // (e.g. some TLS negotiation failures on older Node.js / ws versions).
      ws.terminate();
    });
  }

  /** Records a connection failure; true if it's the first since the last successful connection. */
  private firstConnectionError(): boolean {
    if (this._connectionErrorShown) return false;
    this._connectionErrorShown = true;
    return true;
  }

  private sendHello(ws: WebSocket, githubToken: string | undefined): void {
    // If reserved, or a claim is pending, connect as "reserved" so the foreman doesn't
    // auto-assign while we're about to claim a specific task. After hello_ack,
    // transitionToRegistered() will send the claim_task message automatically.
    // Do NOT put _pendingClaim in the hello — it will be sent as claim_task.
    const hasPendingClaim = !!this._pendingClaim;
    const isAssigned = !!this.currentTaskId;
    // A pending claim means we're reserved until a task is assigned, so a
    // failed claim leaves us reserved on both sides.
    if (hasPendingClaim && !isAssigned) this._markReserved();
    const status = isAssigned ? "assigned" as const
      : this._isReserved ? "reserved" as const
      : "ready" as const;
    const capabilities: Wire.WorkerCapability[] = this.options?.githubAppAuth
      ? ["github_app_auth", "auth_recovery"]
      : ["auth_recovery"];
    this._helloToken = githubToken;
    ws.send(JSON.stringify({
      type: "worker_hello",
      workerId: this.agentStatus.agentId,
      repo: this.repo,
      ...(this.currentTaskId !== undefined && { taskId: this.currentTaskId }),
      status,
      ...(isAssigned && this.lastSeenEventSeqId !== undefined && { lastSeenEventSeqId: this.lastSeenEventSeqId }),
      ...(githubToken !== undefined && { githubToken }),
      version: PACKAGE_VERSION,
      protocolVersion: Wire.PROTOCOL_VERSION,
      capabilities,
    } satisfies Wire.WorkerMessage));
  }

  /**
   * Recover from a failed hello authentication (a non-fatal foreman_error with
   * a code; see docs/protocol.md). The foreman couldn't check the token →
   * reconnect with the normal backoff. The token was rejected → retry once at
   * once with a freshly resolved token, then pause. No token → pause.
   */
  private handleAuthError(code: Wire.AuthErrorCode): void {
    if (code === "auth_unavailable") {
      this.ws?.close(); // the close handler schedules a reconnect with backoff
      return;
    }
    // Lets a rejected GITHUB_TOKEN give way to gh's login.
    if (code === "auth_rejected" && this._helloToken) this.options?.githubToken?.reject(this._helloToken);
    if (code === "auth_rejected" && ++this._authRejections === 1) {
      this.forceReconnect();
      return;
    }
    this.pauseForAuth(code);
  }

  /**
   * Disconnect and wait for the user to fix their GitHub token, keeping the
   * task, workspace and conversation. Polls for a new token and reconnects
   * (with a normal hello) once one appears; /worker:reconnect retries at once.
   */
  private pauseForAuth(code: "auth_rejected" | "auth_missing"): void {
    this._authPause = { failedToken: code === "auth_rejected" ? this._helloToken : undefined };
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    // Detach first so the close handler treats the socket as stale and doesn't reconnect.
    const oldWs = this.ws;
    this.ws = undefined;
    this.abandonPendingTokenRequest();
    oldWs?.close();
    this.agentStatus.update({ connectionStatus: "paused", reconnectAt: undefined });
    // auth_missing after a rejection: the rejected token was set aside and no other was found.
    const problem = code === "auth_rejected" || this._authRejections > 0
      ? "Your GitHub token was rejected."
      : "No GitHub token found.";
    this.display.print(c.amber(
      `${problem} Worker mode is paused; your task and conversation are kept. To resume, run /worker:token ` +
      "to paste a new token, or run `gh auth login` in another terminal (brunel checks for a new token " +
      "every few seconds; /worker:reconnect checks at once).",
    ));
    this.scheduleAuthPoll();
  }

  private scheduleAuthPoll(): void {
    const pause = this._authPause;
    this._authPollTimer = setTimeout(() => {
      this._authPollTimer = null;
      void this.options?.githubToken?.resolve().catch(() => null).then((token) => {
        // Resumed, stopped, or paused afresh (with its own poll) meanwhile.
        if (this._authPause !== pause || !this._isActive) return;
        if (token && token !== pause!.failedToken) {
          this.clearAuthPause();
          this.connect();
        } else {
          this.scheduleAuthPoll();
        }
      });
    }, AUTH_PAUSE_POLL_MS);
  }

  private clearAuthPause(): void {
    this._authPause = undefined;
    if (this._authPollTimer) {
      clearTimeout(this._authPollTimer);
      this._authPollTimer = null;
    }
  }

  /**
   * Cancel any pending backoff timer, tear down the current socket, and
   * immediately open a fresh connection. Called by /worker:reconnect.
   */
  private forceReconnect(): void {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    // Nullify this.ws before terminating so the close handler's stale-socket
    // guard treats the old socket as stale and skips scheduling another reconnect.
    const oldWs = this.ws;
    this.ws = undefined;
    this.abandonPendingTokenRequest();
    this.reconnectAttempts = 0;
    oldWs?.terminate();
    this.connect();
  }

  private async handleMessage(msg: Wire.ForemanMessage): Promise<void> {
    // auth_unavailable is followed by a reconnect that may fail the same way.
    const isRetriedFailure = msg.type === "foreman_error" && msg.code === "auth_unavailable";
    if (!isRetriedFailure || this.firstConnectionError()) this.display.printForemanMessage(msg);

    if (msg.type === "claim_task_importable") {
      this.display.print(c.amber(`Issue #${msg.taskId} ("${msg.title}") is not marked ready. Work on it anyway?`));
      const idx = await this.picker!.pick(["Yes, claim task", "No, cancel"]);
      if (idx === 0) this.sendClaimTask(msg.taskId, { confirmImport: true });
      return;
    }

    if (msg.type === "foreman_error") {
      if (msg.fatal) {
        this._deactivate();
        this.currentAc?.abort(); // abort any running query immediately
        this.ws?.close();
        void this.clearGithubAuth();
        this.emit("fatal");
      } else if (msg.code) {
        this.handleAuthError(msg.code);
      }
      return;
    }

    if (msg.type === "github_token") {
      this.handleGithubToken(msg);
      return;
    }

    if (msg.type === "repo_activated") {
      this.transitionToIdle();
      // Re-start the main routing loop's stdin listening. The activation picker
      // cancelled the active ask(); without this, the loop stays blocked at
      // nextRoutingEvent() with no stdin listener until a task arrives.
      this.emit("prompts_ready");
      return;
    }

    if (msg.type === "hello_ack") {
      this.reconnectAttempts = 0; // connection succeeded; reset backoff
      this._connectionErrorShown = false;
      this._authRejections = 0;
      const isFirstConnection = !this._hasConnected;
      this._hasConnected = true;
      if (msg.status === "cancelled") {
        // Task was reassigned while worker was disconnected — stop and reset.
        this.currentAc?.abort(); // abort any running query immediately
        this.connectionState = "registered";
        this.bufferedMessages = [];
        this.pendingPrompts = [];
        this.pendingEvents = [];
        this._eventsPaused = false;
        this.currentTaskId = undefined;
        this.currentIssue = undefined;
        this.agentStatus.update({
          connectionStatus: "connected",
          disconnectCode: undefined,
          taskNumber: undefined,
          prNumber: undefined,
          branch: "",
          pendingEventsCount: 0,
          eventsPaused: false,
        });
        this.agentStatus.resetTaskStats();
        void this.clearGithubAuth();
        this.display.print(c.amber("Task cancelled (reassigned to another worker)."));
        if (this.needsPrepare) {
          this.holdReservedUntilPrepared();
        } else {
          this.transitionToIdle();
        }
      } else if (msg.repoStatus === "new") {
        // Show "Connected" in the status bar before waiting for user input — the
        // worker IS connected, it just needs activation. connectionState stays
        // "hello_sent" so buffered messages are not flushed prematurely.
        this.agentStatus.update({ connectionStatus: "connected", disconnectCode: undefined });
        // Repo is new — ask the user whether to activate it before proceeding.
        this.display.print(c.amber(`Repo ${this.repo} is new — activate it?`));
        const idx = await this.picker!.pick(["Yes, activate", "No, skip"]);
        if (idx === 0) {
          // Send activate_repo — foreman will reply with a repo_activated message.
          this.ws?.send(JSON.stringify({ type: "activate_repo", workerId: this.agentId } satisfies Wire.WorkerMessage));
          return; // wait for repo_activated
        }
        // User declined — exit worker mode and wake the routing loop so stdin
        // is re-established. Without this, the routing loop stays stuck at
        // nextRoutingEvent() with no stdin listeners after the picker finishes.
        this.display.print(c.darkGray("Repo not activated."));
        await this.stop();
        this.emit("prompts_ready");
      } else {
        // "ready", "reserved", or "assigned" with active repoStatus.
        // "reserved" and "assigned" both call transitionToRegistered(), which
        // flushes the buffer and sends any pending claim_task message.
        if (msg.status === "ready" && this.needsPrepare) {
          // The workspace isn't known to be clean: prepare it before becoming ready.
          this.holdReservedUntilPrepared();
        } else if (msg.status === "ready") {
          // Announce waiting on startup; stay silent on reconnects (the status
          // bar already shows it, and repeating it floods the terminal).
          this.transitionToIdle({ silent: !isFirstConnection });
        } else {
          // Reconnect resume: the foreman sends fresh bot credentials with the ack.
          // Without it, fall back to the user's credentials rather than keep a token we can't refresh.
          if (msg.status === "assigned") void (msg.githubAuth ? this.applyGithubAuth(msg.githubAuth) : this.clearGithubAuth());
          this.transitionToRegistered();
        }
      }
      return;
    }

    if (msg.type === "task_assigned") {
      // A new task needs a clean workspace. If a prepare is already running, it
      // finishes before the routing loop takes this task's prompt.
      const mustPrepare = this.needsPrepare && !this._preparing;
      this._workspacePrepared = false;
      this._isReserved = false;
      this.currentTaskId = msg.taskId;
      this.currentIssue = msg.issue;
      this.prIsClosed = false;
      this.issueClosed = msg.issue.status === "closed";
      // Reset event state so the new task starts with a clean slate.
      this._eventsPaused = false;
      this.pendingEvents = [];
      this.lastSeenEventSeqId = msg.baseSeqId;
      if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
      this.agentStatus.update({ taskNumber: msg.issue.number, prNumber: msg.issue.prNumber ?? undefined, workerReady: false });
      this.agentStatus.resetTaskStats();
      this._syncPendingEventsStatus();
      void this.agentStatus.refreshBranch();
      // New task: use the full initial prompt and start a fresh session.
      const prompt = buildInitialPrompt(msg.issue, !!this.workspaceController?.workspace);
      this.display.print(c.sageGreen(prompt));
      // Act as the bot for this task when the foreman sent credentials; otherwise
      // fall back to the user's own. Done before queuing so the first query uses them.
      if (this.options?.githubAppAuth) {
        await (msg.githubAuth ? this.applyGithubAuth(msg.githubAuth) : this.clearGithubAuth());
      }
      if (mustPrepare) this._prepareRequested = true; // takeNextPrompt() waits for it
      this.enqueuePrompt(prompt, true);
    } else if (msg.type === "event_notification") {
      if (msg.taskId !== this.currentTaskId) {
        // Ignore stale events forwarded for tasks we're no longer working on.
        this.display.print(c.darkGray(`[worker] ignoring event_notification for task ${msg.taskId} (current: ${this.currentTaskId ?? "none"})`));
        return;
      }

      // Track the highest sequence id seen so far; included in worker_hello on reconnect.
      if (msg.seqId !== undefined) {
        if (this.lastSeenEventSeqId === undefined || msg.seqId > this.lastSeenEventSeqId) {
          this.lastSeenEventSeqId = msg.seqId;
        }
      }

      const { event } = msg;
      const action = event.payload["action"] as string | undefined;

      if (event.name === "pull_request") {
        const pr = event.payload["pull_request"] as { number?: number; merged?: boolean } | undefined;
        if (action === "closed" && !pr?.merged) {
          // PR was closed without merging — clear the PR from the status bar.
          this.agentStatus.update({ prNumber: undefined });
        } else if (pr?.number != null) {
          // Track PR number for the status bar.
          this.agentStatus.update({ prNumber: pr.number });
        }
        // Track prIsClosed flag.
        if (action === "closed") {
          this.prIsClosed = true; // process normally (cleanup prompt still fires)
        } else if (action === "reopened") {
          this.prIsClosed = false; // process normally
        }
      } else if (event.name === "issues") {
        if (action === "closed") {
          this.issueClosed = true;
        } else if (action === "reopened") {
          this.issueClosed = false;
        }
      } else if (this.prIsClosed && event.name === "check_suite") {
        // Post-merge check suite: already logged via printForemanMessage; silently drop.
        return;
      }

      const classification = classifyEvent(event);
      if (classification === "log_only") {
        // Already logged via printForemanMessage above; no further action.
        return;
      }

      // Actionable event: queue it for debounced dispatch.
      this.pendingEvents.push(event);
      if (this._eventsPaused) this._syncPendingEventsStatus();

      if (!this._eventsPaused && !this._queryRunning && this.currentTaskId && this.currentIssue) {
        // No query running and not paused: set up/reset debounce timer to batch rapid events.
        // When the timer fires, events are enqueued and main()'s ask() is signalled.
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          if (!this._eventsPaused && !this._queryRunning && this.currentTaskId && this.currentIssue) {
            const events = this.pendingEvents.splice(0);
            if (events.length > 0) {
              this.enqueueEventPrompt(events);
            }
            // If _queryRunning became true while debounce was pending, events stay in
            // pendingEvents to be drained by notifyQueryEnd().
          }
        }, debounceMs(this.pendingEvents));
      }
      // If _queryRunning or _eventsPaused: events stay in pendingEvents.
    }
  }

  // ── GitHub App credentials ────────────────────────────────────────────────

  /** Queue an operation on the bot credentials, after any already queued. Errors are reported, not thrown. */
  private withGithubAuth(op: (gh: GithubAppAuth) => Promise<void> | void): Promise<void> {
    const gh = this.options?.githubAppAuth;
    if (!gh) return Promise.resolve();
    this._ghChain = this._ghChain.then(() => op(gh)).catch((err: unknown) => {
      this.display.print(c.amber(`GitHub App credentials error: ${fmtError(err)}`));
    });
    return this._ghChain;
  }

  /** Abandon the current task locally (without completing it) and stop acting as the bot. */
  private dropTask(): void {
    this.currentTaskId = undefined;
    this.currentIssue = undefined;
    void this.clearGithubAuth();
  }

  private applyGithubAuth(auth: Wire.GithubAuth): Promise<void> {
    return this.withGithubAuth(gh => gh.apply(auth));
  }

  private clearGithubAuth(): Promise<void> {
    if (!this.options?.githubAppAuth) return Promise.resolve();
    this.rejectPendingTokenRequest(new Error("GitHub App credentials were cleared"));
    return this.withGithubAuth(gh => gh.clear());
  }

  /** Ask the foreman for fresh bot credentials (the GithubAppAuth token source). */
  private requestGithubToken(): Promise<Wire.GithubAuth> {
    if (this.connectionState !== "registered" || this.ws?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new GithubTokenUnavailableError("Not connected to the foreman, so the GitHub token can't be refreshed"));
    }
    this.rejectPendingTokenRequest(new Error("Superseded by a newer token request"));
    return new Promise<Wire.GithubAuth>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingTokenRequest = undefined;
        reject(new Error("The foreman didn't respond to the GitHub token request"));
      }, GITHUB_TOKEN_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this._pendingTokenRequest = { resolve, reject, timer };
      this.ws!.send(JSON.stringify({ type: "request_github_token", workerId: this.agentId } satisfies Wire.WorkerMessage));
    });
  }

  /** The connection is gone, so no reply is coming: that's expected, not a token failure. */
  private abandonPendingTokenRequest(): void {
    this.rejectPendingTokenRequest(new GithubTokenUnavailableError("Disconnected from the foreman before it sent a GitHub token"));
  }

  private rejectPendingTokenRequest(err: Error): void {
    const pending = this._pendingTokenRequest;
    if (!pending) return;
    this._pendingTokenRequest = undefined;
    clearTimeout(pending.timer);
    pending.reject(err);
  }

  private handleGithubToken(msg: Extract<Wire.ForemanMessage, { type: "github_token" }>): void {
    const pending = this._pendingTokenRequest;
    if (pending) {
      // Reply to our request_github_token: GithubAppAuth applies it (or records the failure).
      this._pendingTokenRequest = undefined;
      clearTimeout(pending.timer);
      if (msg.githubAuth) pending.resolve(msg.githubAuth);
      else pending.reject(new Error(msg.error ?? "The foreman didn't send a GitHub token"));
      return;
    }
    // The foreman only sends credentials in reply to a request, so unrequested
    // credentials are a late reply (timed out, or the task ended): ignore them.
    if (msg.githubAuth) return;
    // Unsolicited error, e.g. minting failed when the task was assigned.
    const reason = msg.error ?? "The foreman didn't send a GitHub token";
    void this.withGithubAuth(gh => {
      gh.fail(reason);
      if (!gh.active) this.display.print(c.amber("Using your own GitHub credentials for this task."));
    });
  }

  private _syncPendingEventsStatus(): void {
    this.agentStatus.update({
      eventsPaused: this._eventsPaused,
      pendingEventsCount: this._eventsPaused ? this.pendingEvents.length : 0,
    });
  }

  /** Builds a prompt from events and enqueues it; events that filter down to nothing (e.g. bot noise) are dropped. */
  private enqueueEventPrompt(events: Wire.WebhookEvent[]): void {
    const prompt = buildEventPrompt(events);
    if (!prompt) return; // safeguard: templates may render empty
    this.display.print(c.sageGreen(prompt));
    this.enqueuePrompt(prompt, false);
  }
}
