import { EventEmitter } from "node:events";
import type { TaskStatus } from "../../../shared/wire.js";
import type { Worker } from "./worker.js";
import type { Database } from "../../database.types.js";
import * as Wire from "../../../shared/wire.js";
import { db } from "../clients/db-client.js";
import { ActiveRecord } from "./active-record.js";
import { Repo } from "./repo.js";
import { TaskManager } from "./task-manager.js";

type DbRow = Database["public"]["Tables"]["tasks"]["Row"];

export class Task extends ActiveRecord {
  static readonly events = new EventEmitter();

  protected static readonly tableName = "tasks";
  protected static readonly primaryKey = "task_id";

  readonly taskId: string;
  issueNumber: number;
  repoId: number;
  repo: string;
  title: string;
  body: string;
  labels: string[];
  workerId: string | null;
  prNumber: number | null;
  branch: string | null;
  readonly createdAt: string;
  assignedAt: string | null;
  completedAt: string | null;
  issueClosedAt: string | null;
  prMergedAt: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;

  // ── In-memory blocker state (not persisted to DB) ─────────────────────────
  /** Merged set of blockers with their current open/closed state — set by TaskManager.hydrateBlockers(). */
  blockers: Wire.BlockerInfo[] = [];
  /** Whether native blockers have been fetched from the GitHub API. */
  blockersLoaded: boolean = false;

  /** Tasks are keyed by (repo_id, task_id): task IDs are only unique within a repo. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected matchSelf(query: any): any {
    return query.eq("repo_id", this.repoId).eq("task_id", this.taskId);
  }

  private constructor(row: DbRow) {
    super();
    this.taskId = row.task_id;
    this.issueNumber = row.issue_number;
    this.repoId = row.repo_id;
    this.repo = row.repo;
    this.title = row.title;
    this.body = row.body;
    this.labels = row.labels;
    this.workerId = row.worker_id;
    this.prNumber = row.pr_number;
    this.branch = row.branch;
    this.createdAt = row.created_at;
    this.assignedAt = row.assigned_at;
    this.completedAt = row.completed_at;
    this.issueClosedAt = row.issue_closed_at;
    this.prMergedAt = row.pr_merged_at;
    this.inputTokens = row.input_tokens;
    this.outputTokens = row.output_tokens;
    this.costUsd = row.cost_usd;
  }

  get status(): TaskStatus {
    if (this.completedAt) return "complete";
    if (this.issueClosedAt) return "closed";
    if (this.prMergedAt) return "merged";
    if (this.prNumber !== null) return "pushed";
    if (this.workerId) return "assigned";
    if (this.blockersLoaded && this.blockers.some(b => b.isOpen)) return "blocked";
    return "pending";
  }

  get repoUrl(): string {
    return `https://github.com/${this.repo}`;
  }

  toWire(): Wire.Task {
    return {
      taskId: this.taskId,
      issueNumber: this.issueNumber,
      title: this.title,
      status: this.status,
      assignedWorkerId: this.workerId ?? undefined,
      prNumber: this.prNumber ?? undefined,
      prUrl: this.prNumber != null ? `https://github.com/${this.repo}/pull/${this.prNumber}` : undefined,
      blockers: this.blockers,
      repo: this.repo,
      branch: this.branch ?? undefined,
      createdAt: this.createdAt,
      assignedAt: this.assignedAt ?? undefined,
      completedAt: this.completedAt ?? undefined,
      inputTokens: this.inputTokens ?? undefined,
      outputTokens: this.outputTokens ?? undefined,
      costUsd: this.costUsd ?? undefined,
    };
  }

  toAssignmentPayload(comments?: Wire.IssueComment[]): Wire.TaskIssue {
    return {
      number: this.issueNumber,
      title: this.title,
      body: this.body,
      labels: this.labels,
      repoUrl: this.repoUrl,
      status: this.status,
      prNumber: this.prNumber,
      branch: this.branch,
      comments,
    };
  }

  /** The per-repo TaskManager that owns this task's ephemeral state. */
  get manager(): TaskManager {
    return TaskManager.forRepoId(this.repoId);
  }

  static fromTest(fields: Partial<DbRow> & { task_id: string; issue_number: number }): Task {
    const row: DbRow = {
      repo: "",
      repo_id: 0,
      title: "",
      body: "",
      labels: [],
      worker_id: null,
      pr_number: null,
      branch: null,
      created_at: new Date().toISOString(),
      assigned_at: null,
      completed_at: null,
      issue_closed_at: null,
      pr_merged_at: null,
      input_tokens: null,
      output_tokens: null,
      cost_usd: null,
      ...fields,
    };
    return new Task(row);
  }

  // ── Blocker parsing (moved from dependencies.ts) ─────────────────────────

  /**
   * Parse "Depends on #N" / "Blocked by #N" lines from an issue body.
   * Returns a deduplicated list of blocker issue numbers.
   */
  static parseBodyBlockers(body: string): number[] {
    const clausePattern = /(?:^|\s)\*{0,2}(?:depends\s+on|blocked\s+by)[\s:*]+(#\d+(?:\s*,\s*#\d+)*)/gi;
    const numbers = new Set<number>();
    let m: RegExpExecArray | null;
    while ((m = clausePattern.exec(body)) !== null) {
      const refPattern = /#(\d+)/g;
      let r: RegExpExecArray | null;
      while ((r = refPattern.exec(m[1])) !== null) {
        numbers.add(parseInt(r[1], 10));
      }
    }
    return Array.from(numbers);
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  private async save(changes: Partial<DbRow>): Promise<void> {
    // Field sync happens before the DB call so that in-memory state is current
    // when the base update() emits "changed" and listeners re-render.
    if ("worker_id" in changes) this.workerId = changes.worker_id ?? null;
    if ("assigned_at" in changes) this.assignedAt = changes.assigned_at ?? null;
    if ("completed_at" in changes) this.completedAt = changes.completed_at ?? null;
    if ("issue_closed_at" in changes) this.issueClosedAt = changes.issue_closed_at ?? null;
    if ("pr_merged_at" in changes) this.prMergedAt = changes.pr_merged_at ?? null;
    if ("pr_number" in changes) this.prNumber = changes.pr_number ?? null;
    if ("branch" in changes) this.branch = changes.branch ?? null;
    if ("title" in changes) this.title = changes.title!;
    if ("body" in changes) this.body = changes.body!;
    if ("labels" in changes) this.labels = changes.labels!;
    if ("input_tokens" in changes) this.inputTokens = changes.input_tokens ?? null;
    if ("output_tokens" in changes) this.outputTokens = changes.output_tokens ?? null;
    if ("cost_usd" in changes) this.costUsd = changes.cost_usd ?? null;
    await this.update(changes as Record<string, unknown>);
    // "changed" event is emitted by the base update() above.
  }

  // ── Static finders ──────────────────────────────────────────────────────────
  /**
   * Disabled: task IDs are only unique within a repo, so an unscoped lookup can return
   * another repo's task. Use getByRepoTaskId() / getByRepoIssue() instead.
   */
  static override async get(_id: string | number): Promise<never> {
    throw new Error("Task.get() is not repo-scoped; use Task.getByRepoTaskId(repoId, taskId)");
  }

  static async getByRepoIssue(repoId: number, issueNumber: number): Promise<Task | null> {
    const { data, error } = await Task.select().eq("repo_id", repoId).eq("issue_number", issueNumber).maybeSingle();
    if (error) throw error;
    return data ? new Task(data) : null;
  }

  /** Find a task by its repo-relative taskId. Task IDs are only unique within a repo. */
  static async getByRepoTaskId(repoId: number, taskId: string): Promise<Task | null> {
    const { data, error } = await Task.select().eq("repo_id", repoId).eq("task_id", taskId).maybeSingle();
    if (error) throw error;
    return data ? new Task(data) : null;
  }

  static async getByRepoPr(repoId: number, prNumber: number): Promise<Task | null> {
    const { data, error } = await Task.select().eq("repo_id", repoId).eq("pr_number", prNumber).maybeSingle();
    if (error) throw error;
    return data ? new Task(data) : null;
  }

  static async getByWorker(workerId: string): Promise<Task | null> {
    const { data, error } = await Task.select().eq("worker_id", workerId).is("completed_at", null).maybeSingle();
    if (error) throw error;
    return data ? new Task(data) : null;
  }

  // Overrides base list() to add created_at ordering and the cancelable/repoId filters.
  static async list(opts?: { cancelable?: boolean; repoId?: number; limit?: number }): Promise<Task[]> {
    const limit = opts?.limit ?? 200;
    let q = Task.select();
    if (opts?.cancelable) {
      q = q.is("worker_id", null).is("completed_at", null).is("issue_closed_at", null).is("pr_merged_at", null);
    }
    if (opts?.repoId !== undefined) {
      q = q.eq("repo_id", opts.repoId);
    }
    const { data, error } = await q.order("created_at", { ascending: false }).limit(limit);
    if (error) throw error;
    return ((data ?? []) as DbRow[]).map((row) => new Task(row));
  }

  static async upsert(taskId: string, issueNumber: number, repo: string, title: string, body: string, labels: string[]): Promise<Task> {
    // Ensure the repo exists and get its id.
    const repoRecord = await Repo.findOrCreate(repo);
    // On conflict (task already exists), only update content fields (title, body, labels, repo, repo_id, issue_number).
    // Status fields (worker_id, assigned_at, completed_at, issue_closed_at, pr_merged_at) are intentionally
    // omitted so that existing assignments and status are preserved — e.g. during startup sync.
    // For new tasks, those columns default to null in the DB schema.
    const { data, error } = await db.from("tasks").upsert(
      { task_id: taskId, issue_number: issueNumber, repo_id: repoRecord.id, repo, title, body, labels },
      { onConflict: "repo_id,task_id" },
    ).select().maybeSingle();
    if (error) throw error;
    Task.events.emit("changed");
    return new Task(data!);
  }

  // ── Instance mutations ──────────────────────────────────────────────────────

  async assign(worker: Worker): Promise<void> {
    await this.save({ worker_id: worker.workerId, assigned_at: new Date().toISOString() });
  }

  async complete(stats?: { inputTokens: number; outputTokens: number; costUsd?: number }): Promise<void> {
    await this.save({
      completed_at: new Date().toISOString(),
      ...(stats && {
        input_tokens: stats.inputTokens,
        output_tokens: stats.outputTokens,
        cost_usd: stats.costUsd ?? null,
      }),
    });
  }

  async revert(): Promise<void> {
    await this.save({ worker_id: null });
  }

  async close(): Promise<void> {
    await this.save({ issue_closed_at: new Date().toISOString() });
  }

  async reopen(): Promise<void> {
    await this.save({ issue_closed_at: null });
  }

  async registerPr(prNumber: number, branch: string | null): Promise<void> {
    await this.save({ pr_number: prNumber, branch });
  }

  async unregisterPr(): Promise<void> {
    await this.save({ pr_number: null, branch: null });
  }

  async mergePr(): Promise<void> {
    await this.save({ pr_merged_at: new Date().toISOString() });
  }

  async updateContent(title: string, body: string, labels: string[]): Promise<void> {
    await this.save({ title, body, labels });
  }

  /** Delete this task only if it has never been assigned. No-op if assigned_at is set. */
  async deleteIfUnassigned(): Promise<void> {
    const { error } = await db.from("tasks").delete().eq("repo_id", this.repoId).eq("task_id", this.taskId).is("assigned_at", null);
    if (error) throw error;
    Task.events.emit("changed");
  }
}
