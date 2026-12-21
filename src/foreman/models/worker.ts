import { EventEmitter } from "node:events";
import * as Wire from "../../../shared/wire.js";
import { WebSocket } from "ws";
import type { WebSocket as WsSocket } from "ws";
import { Task } from "./task.js";
import type { Repo } from "./repo.js";
import type { Database } from "../../database.types.js";
import { log } from "../../utils.js";
import { ActiveRecord } from "./active-record.js";
import { db } from "../clients/db-client.js";
import { GithubClient, type GithubIdentity } from "../clients/github.js";

/** Per-connection info from worker_hello, recorded on the registered Worker. */
export interface ConnectionInfo {
  version?: string;
  protocolVersion?: number;
  /** The human user, resolved from the worker's GitHub token during hello auth (App auth only). */
  githubUser?: GithubIdentity;
  /** Optional features the worker advertised in worker_hello. */
  capabilities?: Wire.WorkerCapability[];
}

/** GitHub's no-reply commit email for an account, which links commits to it. */
function noreplyEmail({ login, id }: GithubIdentity): string {
  return `${id}+${login}@users.noreply.github.com`;
}

type WorkerDbRow = Database["public"]["Tables"]["workers"]["Row"];

// ── In-memory state ──────────────────────────────────────────────────────────
//
// Workers are persisted in the `workers` DB table. The registry below is a
// runtime cache of Worker instances (state, socket, currentTask, repo) for
// connected workers, plus disconnected workers that still hold a task.
//
// Connectivity is never stored in memory: it is read from the worker's socket
// (see `isConnected`), so it can't disagree with the socket. When a worker is
// gone (see `markGone`), it is removed from the registry unless it holds a
// task; its DB record is retained for diagnostics and the admin dashboard.

const registry = new Map<string, Worker>();

/** WebSocket close code for a foreman-initiated disconnect (4000–4999 is application-defined). */
const WORKER_DISCONNECT_CODE = 4000;

export class Worker extends ActiveRecord {
  static readonly events: EventEmitter = new EventEmitter();

  protected static readonly tableName = "workers";
  protected static readonly primaryKey = "worker_id";

  /** Join repos so that repoFullName is available on DB-fetched instances. */
  protected static select() {
    return (db.from as any)(this.tableName).select("*, repos(full_name)");
  }

  readonly workerId: string;
  /**
   * The worker's task state. For registry instances this is never "disconnected":
   * that's derived from the socket (see `status`). DB-fetched instances carry the
   * persisted status, which may be "disconnected".
   */
  private state: "ready" | "reserved" | "assigned" | "disconnected";
  disconnectedAt?: Date;
  /** The worker's current connection; set for registry instances only. */
  private socket?: WsSocket;

  /** True when the worker's socket is open, i.e. it can receive messages. */
  get isConnected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** "disconnected" whenever the socket isn't open, otherwise the worker's task state. */
  get status(): "ready" | "reserved" | "assigned" | "disconnected" {
    if (this.socket && !this.isConnected) return "disconnected";
    return this.state;
  }

  /** True when the worker's task state is ready. Ignores the socket; see `getIdle()`. */
  get isReady(): boolean { return this.state === "ready"; }

  // Fields populated from DB row (undefined for synthetic registry instances)
  readonly repoId: number;
  readonly repoFullName?: string;
  readonly numConnections?: number;
  readonly firstConnectedAt?: string;
  readonly lastConnectedAt?: string;
  readonly dbCurrentTaskId?: string;
  version?: string;
  protocolVersion?: number;

  // In-memory only — not persisted to DB
  /** The supervising human's GitHub account; set only when the worker authenticated via the GitHub App path. */
  githubUser?: GithubIdentity;
  /** Optional features the worker advertised in worker_hello (see Wire.WorkerCapability). */
  capabilities: Wire.WorkerCapability[] = [];
  currentTask?: Task;
  repo!: Repo;

  /** Serialized DB write chain — ensures mutations are persisted in order. */
  private _pendingWrite: Promise<unknown> = Promise.resolve();

  protected getPrimaryKeyValue(): string {
    return this.workerId;
  }

  private constructor(row: WorkerDbRow) {
    super();
    this.workerId = row.worker_id;
    this.state = row.status as "ready" | "reserved" | "assigned" | "disconnected";
    this.repoId = row.repo_id;
    this.repoFullName = (row as any).repos?.full_name ?? undefined;
    this.numConnections = row.num_connections ?? undefined;
    this.firstConnectedAt = row.first_connected_at ?? undefined;
    this.lastConnectedAt = row.last_connected_at ?? undefined;
    this.dbCurrentTaskId = row.current_task_id ?? undefined;
    this.disconnectedAt = row.disconnected_at ? new Date(row.disconnected_at) : undefined;
    this.version = row.version ?? undefined;
    this.protocolVersion = row.protocol_version ?? undefined;
  }

  /** Chain a DB write onto this worker's serialized write queue (fire-and-forget). */
  private _chain(fn: () => Promise<unknown>): void {
    this._pendingWrite = this._pendingWrite.then(fn).catch((err) =>
      log(`ERROR persisting worker ${this.workerId} to DB: ${String(err)}`),
    );
  }

  // ── Static registry operations ───────────────────────────────────────────

  static register(workerId: string, ws: WsSocket, repo: Repo, connectionInfo?: ConnectionInfo): Worker {
    let worker = registry.get(workerId);
    if (!worker) {
      // Synthetic row for the in-memory registry instance — diagnostic fields
      // (first_connected_at, last_connected_at, num_connections) are not yet
      // known and will be written by _persistRegister. They resolve to undefined
      // in toWire(), so the dashboard omits them for connected workers.
      worker = new Worker({
        worker_id: workerId,
        status: "idle",
        current_task_id: null,
        repo_id: repo.id,
        first_connected_at: null,
        last_connected_at: null,
        num_connections: null,
        disconnected_at: null,
        goodbye_at: null,
        version: null,
        protocol_version: null,
      } as unknown as WorkerDbRow);
    }
    worker.repo = repo;
    worker.state = "ready";
    worker.socket = ws;
    worker.currentTask = undefined;
    worker.disconnectedAt = undefined;
    worker.version = connectionInfo?.version ?? undefined;
    worker.protocolVersion = connectionInfo?.protocolVersion ?? undefined;
    worker.githubUser = connectionInfo?.githubUser;
    worker.capabilities = connectionInfo?.capabilities ?? [];
    registry.set(workerId, worker);
    Worker.events.emit("changed");
    worker._chain(() => Worker._persistRegister(workerId, repo, connectionInfo));
    return worker;
  }

  /** Look up a connected worker in the runtime registry (sync). Use Worker.get() for a DB lookup. */
  static fromRegistry(workerId: string): Worker | undefined {
    return registry.get(workerId);
  }

  // Worker.get(id) is inherited from ActiveRecord — async DB lookup by worker_id.
  static get(id: string): Promise<Worker | null> {
    return super.get(id) as Promise<Worker | null>;
  }

  /**
   * Workers eligible for auto-assignment: ready and on an open socket. The socket
   * can still close before task_assigned is sent; that case is caught when the
   * send fails, and the task is reverted and reassigned.
   */
  static getIdle(): Worker[] {
    return [...registry.values()].filter((w) => w.isReady && w.isConnected);
  }

  static getByTask(taskId: string): Worker | undefined {
    for (const w of registry.values()) {
      if (w.currentTaskId === taskId) return w;
    }
    return undefined;
  }

  static all(): Worker[] {
    return [...registry.values()];
  }

  /**
   * For the admin dashboard: connected workers from memory plus disconnected
   * workers from DB that are still the current worker on a non-complete task.
   */
  static async allForDashboard(): Promise<Wire.Worker[]> {
    const connected = [...registry.values()].map((w) => w.toWire());
    const connectedIds = new Set(connected.map((w) => w.workerId));

    let fromDb: Wire.Worker[] = [];
    try {
      const { data, error } = await Worker.select().not("current_task_id", "is", null);
      if (!error && data) {
        const rows = (data as WorkerDbRow[]).filter((row) => !connectedIds.has(row.worker_id));

        if (rows.length > 0) {
          const taskResults = await Promise.all(
            rows.map((row) =>
              (db.from as any)("tasks")
                .select("task_id, worker_id, completed_at, issue_closed_at, pr_merged_at")
                .eq("repo_id", row.repo_id)
                .eq("task_id", row.current_task_id)
                .maybeSingle(),
            ),
          );

          fromDb = rows
            .map((row, i) => ({ row, task: taskResults[i].data as { worker_id: string | null; completed_at: string | null; issue_closed_at: string | null; pr_merged_at: string | null } | null }))
            .filter(({ row, task }) =>
              task !== null &&
              !task.completed_at &&
              !task.issue_closed_at &&
              !task.pr_merged_at &&
              task.worker_id === row.worker_id,
            )
            .map(({ row }) => new Worker(row).toWire());
        }
      }
    } catch {
      // Non-critical: dashboard degrades to just connected workers on DB error
    }

    return [...connected, ...fromDb];
  }

  /** Clear the registry — use in tests for isolation. */
  static _reset(): void {
    registry.clear();
  }

  // ── DB persistence helpers ───────────────────────────────────────────────

  private static async _persistRegister(workerId: string, repo: Repo, connectionInfo?: ConnectionInfo): Promise<void> {
    const now = new Date().toISOString();
    const existing = await Worker.get(workerId);
    if (existing) {
      await existing.update({
        repo_id: repo.id,
        status: "ready",
        current_task_id: null,
        last_connected_at: now,
        num_connections: (existing.numConnections ?? 0) + 1,
        disconnected_at: null,
        goodbye_at: null,
        version: connectionInfo?.version ?? null,
        protocol_version: connectionInfo?.protocolVersion ?? null,
      });
    } else {
      await Worker.insert({
        worker_id: workerId,
        repo_id: repo.id,
        status: "ready",
        current_task_id: null,
        first_connected_at: now,
        last_connected_at: now,
        num_connections: 1,
        disconnected_at: null,
        goodbye_at: null,
        version: connectionInfo?.version ?? null,
        protocol_version: connectionInfo?.protocolVersion ?? null,
      });
    }
  }

  // ── Instance operations ──────────────────────────────────────────────────

  /**
   * Mint GitHub credentials for this worker's task work, so the agent acts as
   * the App's bot. Returns undefined when bot auth doesn't apply: the worker
   * doesn't advertise the github_app_auth capability (an older worker), didn't
   * authenticate with a GitHub token, or the repo has no App installation (all
   * keep using the user's own credentials). Throws if minting fails.
   */
  async mintGithubAuth({ recheckAccess = false } = {}): Promise<Wire.GithubAuth | undefined> {
    if (!this.capabilities.includes("github_app_auth")) return undefined;
    if (!this.githubUser) return undefined;
    const installation = await this.repo.installation;
    if (!installation) return undefined;
    const client = new GithubClient(this.repo.fullName, installation.githubId);
    // Refreshes can go on for hours after the hello-time check; don't keep handing
    // bot tokens to someone whose access has since been revoked.
    if (recheckAccess && !(await client.verifyPushAccess(this.githubUser.login))) {
      throw new Error(`${this.githubUser.login} no longer has push access to ${this.repo.fullName}`);
    }
    const [{ token, expiresAt }, bot] = await Promise.all([client.mintWorkerToken(), GithubClient.fetchAppBot()]);
    return {
      token,
      expiresAt,
      bot: { login: bot.login, name: bot.login, email: noreplyEmail(bot) },
      supervisor: { login: this.githubUser.login, name: this.githubUser.login, email: noreplyEmail(this.githubUser) },
    };
  }

  get currentTaskId(): string | undefined {
    return this.currentTask?.taskId ?? this.dbCurrentTaskId;
  }

  assign(task: Task): void {
    this.state = "assigned";
    this.currentTask = task;
    Worker.events.emit("changed");
    this._chain(() => this.update({ status: "assigned", current_task_id: task.taskId }));
  }

  release(): void {
    this.state = "ready";
    this.currentTask = undefined;
    Worker.events.emit("changed");
    this._chain(() => this.update({ status: "ready", current_task_id: null }));
  }

  /** Release the task but stay reserved — not eligible for auto-assignment. */
  releaseReserved(): void {
    this.state = "reserved";
    this.currentTask = undefined;
    Worker.events.emit("changed");
    this._chain(() => this.update({ status: "reserved", current_task_id: null }));
  }

  /** Mark as unavailable for auto-assignment (reserved state). */
  markReserved(): void {
    this.state = "reserved";
    Worker.events.emit("changed");
  }

  /**
   * Transition to ready: reverts any active task back to pending, then releases
   * the worker. Safe to call from reserved or assigned states.
   */
  async becomeReady(): Promise<void> {
    const taskId = this.currentTaskId;
    if (taskId) {
      const task = await Task.getByRepoTaskId(this.repoId, taskId);
      if (task) await task.revert();
    }
    this.release();
  }

  /**
   * Record that this worker's connection is gone: keep it in the registry (as
   * disconnected) if it holds a task, so it can reconnect and resume; remove it
   * otherwise. Idempotent: returns false, doing nothing, if the socket is
   * still open, or this worker was already marked gone, removed, or replaced in
   * the registry.
   */
  markGone(): boolean {
    if (this.isConnected || registry.get(this.workerId) !== this || this.disconnectedAt) return false;
    if (!this.currentTaskId) {
      this.remove();
      return true;
    }
    this.disconnectedAt = new Date();
    const disconnectedAt = this.disconnectedAt.toISOString();
    Worker.events.emit("changed");
    this._chain(() => this.update({ status: "disconnected", disconnected_at: disconnectedAt }));
    return true;
  }

  /**
   * Remove a disconnected worker (see `markGone`) whose task is no longer its
   * own: the task is gone, complete, closed, merged, or assigned to another
   * worker. Keeps it otherwise, so it can reconnect and resume. Returns whether
   * it was removed; does nothing for a worker that isn't disconnected, or that
   * reconnects while its task is looked up.
   */
  async removeIfTaskLost(): Promise<boolean> {
    if (!this._isDisconnectedEntry()) return false;
    const taskId = this.currentTaskId;
    const task = taskId ? await Task.getByRepoTaskId(this.repo.id, taskId) : null;
    if (task && task.workerId === this.workerId && !["complete", "closed", "merged"].includes(task.status)) return false;
    if (!this._isDisconnectedEntry() || this.currentTaskId !== taskId) return false;
    this.remove();
    return true;
  }

  private _isDisconnectedEntry(): boolean {
    return !this.isConnected && registry.get(this.workerId) === this && this.disconnectedAt !== undefined;
  }

  remove(): void {
    const now = new Date().toISOString();
    registry.delete(this.workerId);
    Worker.events.emit("changed");
    this._chain(() => this.update({
      status: "disconnected",
      disconnected_at: now,
      goodbye_at: now,
      current_task_id: null,
    }));
  }

  /** Close this worker's connection (the worker will reconnect on its own). */
  disconnect(reason: string): void {
    this.socket?.close(WORKER_DISCONNECT_CODE, reason);
  }

  isCurrentSocket(ws: WsSocket): boolean {
    return this.socket === ws;
  }

  send(msg: Wire.ForemanMessage, onError?: (err: Error) => void): boolean {
    const ws = this.socket;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg), (err) => { if (err && onError) onError(err); });
      return true;
    }
    return false;
  }

  toWire(): Wire.Worker {
    return {
      workerId: this.workerId,
      status: this.status,
      currentTaskId: this.currentTaskId,
      repo: this.repo?.fullName ?? this.repoFullName,
      version: this.version,
      protocolVersion: this.protocolVersion,
      numConnections: this.numConnections,
      firstConnectedAt: this.firstConnectedAt,
      lastConnectedAt: this.lastConnectedAt,
      disconnectedAt: this.disconnectedAt?.toISOString(),
    };
  }
}

// Disable max-listeners warning — tests call createForemanWss many times,
// each adding a listener to this static emitter.
Worker.events.setMaxListeners(0);
