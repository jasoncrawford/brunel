import { WebSocket } from "ws";
import * as Wire from "../../../shared/wire.js";
import { WorkerMessenger } from "./worker-messenger.js";
import { ForemanMessage } from "../models/foreman-message.js";
import { Task } from "../models/task.js";
import { Worker, type ConnectionInfo } from "../models/worker.js";
import { Repo } from "../models/repo.js";
import { WebhookEvent } from "../models/webhook-event.js";
import { TaskManager } from "../models/task-manager.js";
import { Installation } from "../models/installation.js";
import { GithubApiError, GithubClient, type GithubIdentity } from "../clients/github.js";
import { fmtError, log } from "../../utils.js";
import { shortWorkerId } from "../../../shared/utils.js";
import { getConfig } from "../../config.js";
import type { BrunelConfig } from "../../config.js";

type WorkerControllerOptions = {
  config: Pick<BrunelConfig, "taskLabel" | "githubToken" | "workerSecret" | "pingIntervalMs">;
  messenger: WorkerMessenger;
};

export class WorkerController {
  private readonly config: Pick<BrunelConfig, "taskLabel" | "githubToken" | "workerSecret" | "pingIntervalMs">;
  readonly messenger: WorkerMessenger;

  constructor({ config, messenger }: WorkerControllerOptions) {
    this.config = config;
    this.messenger = messenger;
    TaskManager.events.on("deps_loaded", this._onDepsLoaded);
    messenger.onUndeliverable((worker, reason) => this.workerGone(worker, { reason }));
  }

  /**
   * The one "worker is gone" routine: called on the socket's close event, on any
   * failed send, and by the ping timer's sweep for any registered worker whose
   * socket isn't open. Keeps the worker (as disconnected) if it holds a task,
   * removes it otherwise, and logs worker_disconnected. Idempotent, and a no-op
   * while the worker's socket is open.
   */
  workerGone(worker: Worker, { code, reason }: { code?: number; reason?: string } = {}): void {
    const taskId = worker.currentTaskId ?? null;
    if (!worker.markGone()) return;
    const detail = [code !== undefined && `code ${code}`, reason].filter(Boolean).join(": ");
    this._workerLog(worker.workerId, `disconnected${detail ? ` (${detail})` : ""}`);
    const payload = { code: code ?? null, reason: reason ?? null };
    void ForemanMessage.log({
      direction: "received",
      workerId: worker.workerId,
      taskId,
      repoId: worker.repo.id,
      msgType: "worker_disconnected",
      payload,
    });
    this.messenger.broadcastLogEvent({
      kind: "message",
      timestamp: new Date().toISOString(),
      taskId,
      workerId: worker.workerId,
      repo: worker.repo.fullName,
      summary: ForemanMessage.buildSummary("received", "worker_disconnected", taskId, payload),
    });
  }

  /**
   * Run on each ping tick. Treats every registered worker whose socket isn't
   * open as gone (catching sockets that closed without the close event being
   * handled, see #1352), then removes disconnected workers whose task is no
   * longer their own (complete, closed, merged, or taken by another worker).
   */
  async sweep(): Promise<void> {
    for (const worker of Worker.all()) {
      if (!worker.isConnected) this.workerGone(worker, { reason: "socket not open" });
    }
    await Promise.all(Worker.all().map(async (worker) => {
      const taskId = worker.currentTaskId;
      try {
        if (await worker.removeIfTaskLost()) {
          this._workerLog(worker.workerId, `removed — disconnected, and task #${taskId} is no longer its own`);
        }
      } catch (err) {
        log(`ERROR checking disconnected worker ${shortWorkerId(worker.workerId)}: ${fmtError(err)}`);
      }
    }));
  }

  private readonly _onDepsLoaded = (taskManager: TaskManager): void => {
    this.assignWorkForRepo(taskManager).catch((err) => log(`ERROR assignWork after deps_loaded: ${fmtError(err)}`));
  };

  /** Detach from the static TaskManager emitter. Called when the owning server closes. */
  dispose(): void {
    TaskManager.events.off("deps_loaded", this._onDepsLoaded);
  }

  async dispatch(workerId: string, ws: WebSocket, msg: Wire.WorkerMessage): Promise<void> {
    // Convention: foo_bar message type → handleFooBar method.
    const handlerName = "handle" + msg.type.split("_").map((s: string) => s.charAt(0).toUpperCase() + s.slice(1)).join("");
    const handler = (this as Record<string, unknown>)[handlerName];
    if (typeof handler === "function") {
      await (handler as (workerId: string, ws: WebSocket, msg: Wire.WorkerMessage) => Promise<void>).call(this, workerId, ws, msg);
    } else {
      log(`[worker ${workerId}] unknown message type: ${(msg as Record<string, unknown>).type}`);
    }
  }

  async reconcile(): Promise<void> {
    await this.assignWork();
  }

  async assignWork(): Promise<void> {
    for (const taskManager of TaskManager.all()) {
      await this.assignWorkForRepo(taskManager);
    }
  }

  private async assignWorkForRepo(taskManager: TaskManager): Promise<void> {
    let undelivered = false;
    for (const outcome of await taskManager.assignIdleWorkers()) {
      if (!outcome.ok) {
        log(`ERROR Failed to persist assignment: ${fmtError(outcome.err)}`);
        log(`[worker ${shortWorkerId(outcome.worker.workerId)}] → idle (DB write failed)`);
        continue;
      }
      const { task, worker } = outcome;
      if (!(await this.sendTaskAssigned(worker, task, taskManager))) {
        undelivered = true;
        continue;
      }
      log(`[worker ${shortWorkerId(worker.workerId)}] → task_assigned #${task.issueNumber} "${task.title}"`);
    }
    // Undelivered tasks were reverted and their dead workers dropped, so another
    // pass can hand them to live workers. Terminates: each failure removes a worker.
    if (undelivered) await this.assignWorkForRepo(taskManager);
  }

  /**
   * Sends task_assigned for `task`, including bot GitHub credentials when they
   * apply. If minting fails, the assignment still goes out (the worker falls
   * back to the user's credentials) followed by a github_token error so the
   * worker can warn the human.
   *
   * If task_assigned can't be sent (the worker's socket isn't open), the worker
   * never learns of the task. The failed send has already run the generic
   * workerGone routine, which keeps a task-holding worker as disconnected; as a
   * deliberate exception, revert the task so it can be reassigned, and drop the
   * worker. Returns whether the assignment was delivered.
   */
  private async sendTaskAssigned(worker: Worker, task: Task, taskManager: TaskManager = worker.repo.taskManager): Promise<boolean> {
    const baseSeqId = await WebhookEvent.currentMaxId();
    const comments = await taskManager.fetchIssueComments(task.issueNumber);
    const { githubAuth, error } = await this.mintGithubAuth(worker);
    const sent = this.messenger.send(worker, {
      type: "task_assigned",
      taskId: task.taskId,
      issue: task.toAssignmentPayload(comments),
      baseSeqId,
      ...(githubAuth && { githubAuth }),
    });
    if (!sent) {
      this._workerLog(worker.workerId, `ERROR task_assigned #${task.issueNumber} not sent (socket not open) — reverting task and dropping worker`);
      if (task.workerId === worker.workerId) await task.revert();
      worker.remove();
      return false;
    }
    if (error) this.messenger.send(worker, { type: "github_token", error }, { logTaskId: task.taskId });
    return true;
  }

  /** Mints bot credentials for `worker`, converting failures into an error message. */
  private async mintGithubAuth(worker: Worker, opts?: { recheckAccess?: boolean }): Promise<{ githubAuth?: Wire.GithubAuth; error?: string }> {
    try {
      return { githubAuth: await worker.mintGithubAuth(opts) };
    } catch (err) {
      this._workerLog(worker.workerId, `ERROR minting GitHub token: ${fmtError(err)}`);
      return { error: `Could not mint a GitHub App token: ${fmtError(err)}` };
    }
  }

  // ── Hello handlers ───────────────────────────────────────────────────────────

  private cancelWorker(worker: Worker, task: Task | null): void {
    this.messenger.send(worker, { type: "hello_ack", workerId: worker.workerId, status: "cancelled", repoStatus: worker.repo.status }, { logTaskId: task?.taskId });
  }

  private async replayMissedEvents(worker: Worker, task: Task, lastSeenEventSeqId: number): Promise<void> {
    let missed: import("../models/webhook-event.js").WebhookEvent[];
    try {
      missed = await WebhookEvent.queryMissedFor(task, lastSeenEventSeqId);
    } catch (err) {
      this._workerLog(worker.workerId, `ERROR querying missed events for #${task.issueNumber}: ${fmtError(err)}`);
      return;
    }
    for (const evt of missed) {
      if (await evt.isFromAppBot()) continue;
      const seqId = evt.id ?? undefined;
      this.messenger.send(
        worker,
        { type: "event_notification", taskId: task.taskId, event: evt.toWorkerPayload(), ...(seqId !== undefined && { seqId }) },
      );
      this._workerLog(worker.workerId, `→ event_notification #${task.issueNumber} ${evt.eventName} (replay seqId=${seqId})`);
    }
  }

  private async reclaimWorker(worker: Worker, task: Task, lastSeenEventSeqId?: number): Promise<void> {
    worker.assign(task);
    // Only call assign if task is not already complete (to preserve task status)
    if (task.status !== "complete") {
      await task.assign(worker);
    }
    // For complete tasks, the task stays complete while worker finishes cleanup/finalization work
    // A fresh token on every reconnect covers refreshes that came due while disconnected.
    const { githubAuth, error } = await this.mintGithubAuth(worker);
    this.messenger.send(worker, { type: "hello_ack", workerId: worker.workerId, status: "assigned", repoStatus: worker.repo.status, ...(githubAuth && { githubAuth }) }, { logTaskId: task.taskId });
    if (error) this.messenger.send(worker, { type: "github_token", error }, { logTaskId: task.taskId });
    if (lastSeenEventSeqId !== undefined) {
      await this.replayMissedEvents(worker, task, lastSeenEventSeqId);
    }
  }

  async handleWorkerHello(workerId: string, ws: WebSocket, msg: Extract<Wire.WorkerMessage, { type: "worker_hello" }>): Promise<void> {
    if (!msg.repo) {
      log(`[worker ${shortWorkerId(workerId)}] worker_hello missing required repo field — rejecting`);
      this.messenger.sendError(ws, "worker_hello must include a repo field", true, workerId, null);
      return;
    }

    let repo: Repo;
    try {
      repo = await Repo.findOrCreate(msg.repo);
    } catch (err) {
      log(`[worker ${shortWorkerId(workerId)}] failed to resolve repo ${msg.repo}: ${fmtError(err)}`);
      this.messenger.sendError(ws, `Failed to resolve repo ${msg.repo}: ${fmtError(err)}`, true, workerId, null);
      return;
    }

    // Workers before /worker:revive was removed may still send it. Reject rather
    // than fall through to a ready hello, which would register a fresh worker
    // under the dead worker's ID.
    if ((msg.status as string) === "revive") {
      log(`[worker ${shortWorkerId(workerId)}] worker_hello status=revive is no longer supported — rejecting`);
      this.messenger.sendError(ws, "/worker:revive is no longer supported. To take over a crashed worker's task, run /worker:claim <taskId> from a new worker.", true, workerId, repo.id);
      return;
    }

    const { appId, appPrivateKey } = getConfig();
    let githubUser: GithubIdentity | undefined;

    if (msg.githubToken && appId && appPrivateKey) {
      if (repo.installationId === null) {
        const owner = msg.repo.split("/")[0];
        const orgInstallation = await Installation.findByAccountLogin(owner);
        if (!orgInstallation) {
          log(`[worker ${shortWorkerId(workerId)}] App not installed on ${msg.repo} — rejecting`);
          this.messenger.sendError(ws, `Brunel is not installed on ${msg.repo}. Install it at: https://github.com/apps/brunel-foreman`, true, workerId, repo.id);
          return;
        }
        log(`[worker ${shortWorkerId(workerId)}] Lazily activating ${msg.repo} via org installation ${orgInstallation.id}`);
        await repo.linkInstallation(orgInstallation.id);
        await repo.activate();
        try {
          await repo.taskManager.loadIssuesFromGithub();
        } catch (err) {
          log(`[worker ${shortWorkerId(workerId)}] ERROR loading issues for ${msg.repo}: ${fmtError(err)}`);
        }
      }
      let installation: Installation | null;
      try {
        installation = await repo.installation;
      } catch (err) {
        log(`[worker ${shortWorkerId(workerId)}] installation lookup error: ${fmtError(err)}`);
        this.sendAuthError(ws, msg, "auth_unavailable", `The foreman could not look up its GitHub App installation: ${fmtError(err)}`, undefined, workerId, repo.id);
        return;
      }
      if (!installation) {
        // Retrying can't fix a link to an installation we have no record of.
        this.messenger.sendError(ws, "GitHub token auth failed: installation record not found", true, workerId, repo.id);
        return;
      }
      const client = new GithubClient(msg.repo, installation.githubId);
      try {
        githubUser = await client.fetchUser(msg.githubToken);
      } catch (err) {
        log(`[worker ${shortWorkerId(workerId)}] GitHub token auth error (GET /user): ${fmtError(err)}`);
        // A 401 from GET /user means the user's token itself is bad.
        if (err instanceof GithubApiError && err.status === 401) {
          this.sendAuthError(ws, msg, "auth_rejected", "GitHub rejected your token.", "Run `gh auth login` (or update GITHUB_TOKEN and restart) to fix it.", workerId, repo.id);
        } else if (isRetryableGithubError(err)) {
          this.sendAuthError(ws, msg, "auth_unavailable", `Could not check your GitHub token: ${fmtError(err)}`, undefined, workerId, repo.id);
        } else {
          this.messenger.sendError(ws, `GitHub token auth failed: ${fmtError(err)}`, true, workerId, repo.id);
        }
        return;
      }
      let authorized: boolean;
      try {
        authorized = await client.verifyPushAccess(githubUser.login);
      } catch (err) {
        // This call uses the foreman's own installation token, so a failure is
        // never the user's token's fault: don't tell them to log in again.
        log(`[worker ${shortWorkerId(workerId)}] GitHub repo access check error: ${fmtError(err)}`);
        if (isRetryableGithubError(err)) {
          this.sendAuthError(ws, msg, "auth_unavailable", `The foreman could not check your repo access: ${fmtError(err)}`, undefined, workerId, repo.id);
        } else {
          this.messenger.sendError(ws, `The foreman could not check your repo access (a problem with the foreman's GitHub App setup, not your token): ${fmtError(err)}`, true, workerId, repo.id);
        }
        return;
      }
      if (!authorized) {
        log(`[worker ${shortWorkerId(workerId)}] GitHub token auth rejected — insufficient repo access`);
        this.messenger.sendError(ws, "Insufficient repository access — push or admin permission required", true, workerId, repo.id);
        return;
      }
    } else {
      if (this.config.workerSecret && msg.workerSecret !== this.config.workerSecret) {
        if (!msg.githubToken && appId && appPrivateKey) {
          // The worker is meant to sign in with GitHub, but has no token.
          log(`[worker ${shortWorkerId(workerId)}] no GitHub token and no valid worker secret — rejecting`);
          this.sendAuthError(ws, msg, "auth_missing", "No GitHub token found.", "Run `gh auth login` (or set GITHUB_TOKEN) to connect.", workerId, repo.id);
          return;
        }
        log(`[worker ${shortWorkerId(workerId)}] worker secret mismatch — rejecting`);
        this.messenger.sendError(ws, "Unauthorized: invalid worker secret", true, workerId, repo.id);
        return;
      }
    }

    if (msg.protocolVersion !== undefined && msg.protocolVersion !== Wire.PROTOCOL_VERSION) {
      log(`[worker ${shortWorkerId(workerId)}] incompatible protocolVersion ${msg.protocolVersion} (expected ${Wire.PROTOCOL_VERSION}) — rejecting`);
      this.messenger.sendError(ws, `Your worker is too old, please update (protocolVersion ${msg.protocolVersion} is not supported, expected ${Wire.PROTOCOL_VERSION})`, true, workerId, repo.id);
      return;
    }

    const connectionInfo: ConnectionInfo = { version: msg.version, protocolVersion: msg.protocolVersion, githubUser, capabilities: msg.capabilities };

    if (msg.status === "assigned" && msg.taskId) {
      await this.handleAssignedHello(workerId, msg.taskId, ws, repo, msg.lastSeenEventSeqId, connectionInfo);
    } else if (msg.status === "reserved") {
      await this.handleReservedHello(workerId, ws, repo, connectionInfo);
    } else {
      await this.handleReadyHello(workerId, ws, repo, connectionInfo);
    }
  }

  /**
   * Report a failed hello authentication. A worker advertising auth_recovery
   * gets it as a non-fatal error with a code, and recovers (reconnects, or
   * pauses until the user fixes their token); older workers get a fatal one.
   * Only those older workers get `fix`: a recovering worker explains its own
   * ways to fix the token, which don't involve restarting.
   */
  private sendAuthError(ws: WebSocket, msg: Extract<Wire.WorkerMessage, { type: "worker_hello" }>, code: Wire.AuthErrorCode, problem: string, fix: string | undefined, workerId: string, repoId: number): void {
    const recoverable = msg.capabilities?.includes("auth_recovery") ?? false;
    const message = recoverable || !fix ? problem : `${problem} ${fix}`;
    this.messenger.sendError(ws, message, !recoverable, workerId, repoId, null, recoverable ? code : undefined);
  }

  async handleTaskComplete(workerId: string, _ws: WebSocket, msg: Extract<Wire.WorkerMessage, { type: "task_complete" }>): Promise<void> {
    this._workerLog(workerId, `task_complete #${msg.taskId} (nextState=${msg.nextState ?? "ready"})`);
    const worker = Worker.fromRegistry(workerId);
    const task = worker ? await Task.getByRepoTaskId(worker.repo.id, msg.taskId) : null;
    if (task && task.workerId !== workerId) {
      this._workerLog(workerId, `task_complete #${msg.taskId} ignored — owned by ${task.workerId ?? "nobody"}`);
      return;
    }
    if (task) {
      try {
        await task.complete(msg.stats);
      } catch (err) {
        log(`ERROR Failed to mark task #${msg.taskId} complete: ${fmtError(err)}`);
        return; // don't release — keeps task assigned so the failure is visible
      }
    }
    if (msg.nextState === "reserved") {
      worker?.releaseReserved();
    } else {
      worker?.release();
    }
  }

  async handleWorkerGoodbye(workerId: string, _ws: WebSocket, msg: Extract<Wire.WorkerMessage, { type: "worker_goodbye" }>): Promise<void> {
    this._workerLog(workerId, `worker_goodbye (task=${msg.taskId ?? "none"}, complete=${msg.task_complete ?? false})`);
    const worker = Worker.fromRegistry(workerId);
    // A goodbye without a taskId can still leave a task behind: the foreman may
    // have assigned one that the worker hadn't received yet when it said goodbye.
    const taskId = msg.taskId ?? worker?.currentTaskId;
    if (taskId && worker) {
      const task = await Task.getByRepoTaskId(worker.repo.id, taskId);
      if (task && task.workerId && task.workerId !== workerId) {
        // Another worker claimed the task meanwhile (e.g. /worker:claim --force).
        this._workerLog(workerId, `worker_goodbye task #${task.issueNumber} ignored — owned by ${task.workerId}`);
      } else if (task) {
        if (msg.task_complete && msg.taskId) {
          this._workerLog(workerId, `completing task #${task.issueNumber} via worker_goodbye`);
          await task.complete(msg.stats).catch((err: unknown) =>
            log(`ERROR Failed to complete task #${taskId}: ${fmtError(err)}`)
          );
        } else {
          this._workerLog(workerId, `reverting task #${task.issueNumber} to pending (worker_goodbye)`);
          await task.revert().catch((err: unknown) =>
            log(`ERROR Failed to revert task #${taskId} to pending: ${fmtError(err)}`)
          );
        }
      }
    }
    worker?.remove();
  }

  /**
   * Handles the "assigned" branch of a worker_hello — the worker is reconnecting
   * and claims to be mid-task. The taskId is looked up in the worker's own repo
   * (task IDs are only unique within a repo). Decides among six cases:
   *
   * 1. Unknown task (numeric taskId) → create placeholder in the worker's repo, reclaim
   * 2. Unknown task (non-numeric taskId) → cancel
   * 3. Complete task, same worker → reclaim for finalization
   * 4. Complete task, different worker → cancel
   * 5. Live task, different worker → cancel
   * 6. Otherwise (live task, same or no worker) → reclaim
   */
  async handleAssignedHello(workerId: string, claimedTaskId: string, ws: WebSocket, repo: Repo, lastSeenEventSeqId?: number, connectionInfo?: ConnectionInfo): Promise<void> {
    try {
      const existing = await Task.getByRepoTaskId(repo.id, claimedTaskId);
      const worker = this._register(workerId, ws, repo, connectionInfo);
      if (!worker) return;

      if (!existing) {
        this._workerLog(workerId, `hello busy task=#${claimedTaskId} — unknown task, respecting busy status`);
        const issueNumber = parseInt(claimedTaskId, 10);
        let placeholderTask: Task | null = null;
        if (!isNaN(issueNumber)) {
          placeholderTask = await Task.upsert(claimedTaskId, issueNumber, repo.fullName, "", "", []);
        }
        if (placeholderTask) {
          await this.reclaimWorker(worker, placeholderTask, lastSeenEventSeqId);
        } else {
          this.cancelWorker(worker, null);
        }
      } else if (existing.status === "complete") {
        if (existing.workerId && existing.workerId !== workerId) {
          this._workerLog(workerId, `hello busy task=#${claimedTaskId} — task complete but owned by another worker, cancelling`);
          this.cancelWorker(worker, existing);
        } else {
          this._workerLog(workerId, `hello busy task=#${claimedTaskId} — task already complete, reclaiming for finalization`);
          await this.reclaimWorker(worker, existing, lastSeenEventSeqId);
        }
      } else if (existing.workerId && existing.workerId !== workerId) {
        this._workerLog(workerId, `hello busy task=#${claimedTaskId} — task taken by another worker`);
        this.cancelWorker(worker, existing);
      } else {
        this._workerLog(workerId, `hello busy task=#${claimedTaskId} — reclaimed`);
        await this.reclaimWorker(worker, existing, lastSeenEventSeqId);
      }
    } catch (err) {
      log(`ERROR handleAssignedHello ${workerId}: ${fmtError(err)}`);
      // DB error during task lookup or reclaim — recoverable: DB may be temporarily down.
      // Worker retries on reconnect and the operation succeeds once the DB recovers.
      this.messenger.sendError(ws, `Internal error during reconnection: ${fmtError(err)}`, false, workerId, repo.id);
    }
  }

  /**
   * Shared registration logic for workers connecting fresh (no task).
   * Reverts any stale prior assignment, registers the worker.
   * Returns the registered Worker, or null if an error was sent to ws or the socket has closed.
   */
  private async _registerFresh(workerId: string, ws: WebSocket, repo: Repo, connectionInfo?: ConnectionInfo): Promise<Worker | null> {
    // DB error here is transient — recoverable: worker retries on reconnect.
    const priorTask = await Task.getByWorker(workerId);
    if (priorTask) {
      try {
        await priorTask.revert();
        this._workerLog(workerId, `reverted stale task #${priorTask.taskId} to pending`);
      } catch (err) {
        log(`ERROR Failed to revert task #${priorTask.taskId} to pending: ${fmtError(err)}`);
        // DB error reverting prior task — recoverable: task stays assigned so the
        // failure is visible; a new idle assignment would create a double assignment.
        // Worker retries on reconnect and the revert succeeds once the DB recovers.
        this.messenger.sendError(ws, `Failed to revert prior task to pending: ${fmtError(err)}`, false, workerId, repo.id, priorTask.taskId);
        return null; // don't register — task stays assigned, worker retries on reconnect
      }
    }
    return this._register(workerId, ws, repo, connectionInfo);
  }

  /**
   * Registers the worker on `ws`, unless the socket closed while the hello was
   * being processed. The hello path awaits network calls before registering;
   * if the connection dropped meanwhile, its close event has already fired and
   * nothing would ever unregister the worker, leaving a dead worker in the
   * registry that can be assigned tasks. Returns null in that case.
   */
  private _register(workerId: string, ws: WebSocket, repo: Repo, connectionInfo?: ConnectionInfo): Worker | null {
    if (ws.readyState !== WebSocket.OPEN) {
      this._workerLog(workerId, "socket closed during hello — not registering");
      return null;
    }
    return Worker.register(workerId, ws, repo, connectionInfo);
  }

  /**
   * Handles the "ready" branch of a worker_hello — the worker is connecting
   * fresh, available for auto-assignment. Reverts any stale prior assignment,
   * registers the worker, and sends a ready hello_ack.
   */
  async handleReadyHello(workerId: string, ws: WebSocket, repo: Repo, connectionInfo?: ConnectionInfo): Promise<void> {
    try {
      const worker = await this._registerFresh(workerId, ws, repo, connectionInfo);
      if (!worker) return; // error already sent
      this._workerLog(workerId, "hello ready");
      this.messenger.send(worker, { type: "hello_ack", workerId: worker.workerId, status: "ready", repoStatus: repo.status });
    } catch (err) {
      log(`ERROR handleReadyHello ${workerId}: ${fmtError(err)}`);
      // DB error during worker lookup — recoverable: DB may be temporarily down.
      this.messenger.sendError(ws, `Internal error during ready hello: ${fmtError(err)}`, false, workerId, repo.id);
    }
  }

  /**
   * Handles the "reserved" branch of a worker_hello — the worker is connecting
   * but NOT available for auto-assignment. Registers, marks as reserved, and
   * sends hello_ack { status: "reserved" }. The worker will send claim_task
   * separately after receiving the ack.
   */
  async handleReservedHello(workerId: string, ws: WebSocket, repo: Repo, connectionInfo?: ConnectionInfo): Promise<void> {
    try {
      const worker = await this._registerFresh(workerId, ws, repo, connectionInfo);
      if (!worker) return; // error already sent
      this._workerLog(workerId, "hello reserved");
      worker.markReserved();
      this.messenger.send(worker, { type: "hello_ack", workerId: worker.workerId, status: "reserved", repoStatus: repo.status });
    } catch (err) {
      log(`ERROR handleReservedHello ${workerId}: ${fmtError(err)}`);
      this.messenger.sendError(ws, `Internal error during reserved hello: ${fmtError(err)}`, false, workerId, repo.id);
    }
  }

  async handleWorkerReady(workerId: string): Promise<void> {
    const worker = Worker.fromRegistry(workerId);
    if (!worker) {
      log(`[worker ${shortWorkerId(workerId)}] worker_ready received but worker not in registry — ignoring`);
      return;
    }
    this._workerLog(workerId, "worker_ready");
    await worker.becomeReady();
  }

  async handleWorkerReserved(workerId: string): Promise<void> {
    const worker = Worker.fromRegistry(workerId);
    if (!worker) {
      log(`[worker ${shortWorkerId(workerId)}] worker_reserved received but worker not in registry — ignoring`);
      return;
    }
    this._workerLog(workerId, "worker_reserved");
    // A worker can send this just as it is assigned a task (e.g. while it
    // prepares its workspace); the task's assignment wins.
    if (worker.currentTaskId) {
      this._workerLog(workerId, `worker_reserved ignored — worker holds task #${worker.currentTaskId}`);
      return;
    }
    worker.markReserved();
  }

  async handleActivateRepo(workerId: string, ws: WebSocket): Promise<void> {
    this._workerLog(workerId, "activate_repo");
    const worker = Worker.fromRegistry(workerId);
    if (!worker) {
      log(`[worker ${shortWorkerId(workerId)}] activate_repo received but worker not registered — ignoring`);
      return;
    }
    const repo = worker.repo;
    try {
      await repo.activate();
      this._workerLog(workerId, `repo ${repo.fullName} activated`);
    } catch (err) {
      log(`ERROR Failed to activate repo ${repo.fullName}: ${fmtError(err)}`);
      this.messenger.sendError(ws, `Failed to activate repo: ${fmtError(err)}`, false, workerId, repo.id);
      return;
    }
    try {
      await repo.taskManager.loadIssuesFromGithub();
      this._workerLog(workerId, `loaded issues for ${repo.fullName}`);
    } catch (err) {
      log(`ERROR Failed to load issues for ${repo.fullName}: ${fmtError(err)}`);
      // Non-fatal: repo is active, tasks can still be created via webhooks.
    }
    this.messenger.send(worker, { type: "repo_activated", workerId: worker.workerId });
  }

  async handleClaimTask(workerId: string, _ws: WebSocket, msg: Extract<Wire.WorkerMessage, { type: "claim_task" }>): Promise<void> {
    const worker = Worker.fromRegistry(workerId);
    if (!worker) {
      log(`[worker ${shortWorkerId(workerId)}] claim_task received but worker not in registry`);
      return;
    }
    this._workerLog(workerId, `claim_task #${msg.taskId}${msg.force ? " (force)" : ""}`);
    const outcome = await worker.repo.taskManager.claimTask(worker, msg.taskId, {
      confirmImport: msg.confirmImport,
      force: msg.force,
    });
    if (!outcome.ok) {
      if (outcome.importable) {
        this.messenger.send(
          worker,
          { type: "claim_task_importable", taskId: msg.taskId, title: outcome.importable.title },
          { logTaskId: msg.taskId },
        );
        this._workerLog(workerId, `→ claim_task_importable #${msg.taskId} "${outcome.importable.title}"`);
        return;
      }
      this.messenger.send(worker, { type: "foreman_error", message: outcome.error, fatal: false }, { logTaskId: msg.taskId });
      return;
    }
    const { task, displaced } = outcome;
    if (displaced) {
      // Drop the displaced worker's connection. It reconnects claiming the task,
      // and handleAssignedHello replies hello_ack { cancelled } since the task is
      // now ours, which stops its query and resets it to idle.
      this._workerLog(displaced.workerId, `task #${task.issueNumber} force-claimed by ${shortWorkerId(workerId)} — disconnecting`);
      displaced.disconnect(`Task #${task.issueNumber} was claimed by another worker`);
    }
    if (await this.sendTaskAssigned(worker, task)) {
      this._workerLog(workerId, `→ claim task_assigned #${task.issueNumber} "${task.title}"`);
    }
  }

  /**
   * Mints fresh bot GitHub credentials for the worker's current task (token
   * refresh). Always replies with github_token: credentials, or the reason
   * none could be minted.
   */
  async handleRequestGithubToken(workerId: string): Promise<void> {
    const worker = Worker.fromRegistry(workerId);
    if (!worker) {
      log(`[worker ${shortWorkerId(workerId)}] request_github_token received but worker not in registry`);
      return;
    }
    const taskId = worker.currentTaskId;
    if (!taskId) {
      this.messenger.send(worker, { type: "github_token", error: "No task is assigned to this worker" });
      return;
    }
    const { githubAuth, error } = await this.mintGithubAuth(worker, { recheckAccess: true });
    if (githubAuth) {
      this._workerLog(workerId, "→ github_token (refreshed)");
      this.messenger.send(worker, { type: "github_token", githubAuth }, { logTaskId: taskId });
    } else {
      this.messenger.send(worker, {
        type: "github_token",
        error: error ?? "GitHub App auth is not available: the repo has no App installation, or the worker didn't authenticate with a GitHub token",
      }, { logTaskId: taskId });
    }
  }

  private _workerLog(wid: string, line: string): void {
    log(`[worker ${shortWorkerId(wid)}] ${line}`);
  }
}

/**
 * A network error, GitHub server error or rate limit may clear up on its own,
 * so it's worth retrying. Any other GitHub error (e.g. the App was
 * uninstalled) won't fix itself.
 */
function isRetryableGithubError(err: unknown): boolean {
  return !(err instanceof GithubApiError) || err.status >= 500 || err.rateLimited;
}
