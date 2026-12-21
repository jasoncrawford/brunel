import { EventEmitter } from "node:events";
import * as Wire from "../../../shared/wire.js";
import { GithubClient } from "../clients/github.js";
import { Task } from "./task.js";
import { Worker } from "./worker.js";
import { fmtError, log } from "../../utils.js";
import { shortWorkerId } from "../../../shared/utils.js";
import { getConfig } from "../../config.js";
import type { Repo } from "./repo.js";

const TASK_LABEL_COLOR = "0E8A16";
const TASK_LABEL_DESCRIPTION = "Ready for Brunel to pick up";


// ── TaskManager ────────────────────────────────────────────────────────────────
// One instance per repo. Owns all ephemeral in-memory state (event queues,
// branch mappings, open-issue tracking, blocker state) scoped to a single repo.
// DB reads/writes go through Task statics and instance methods.
//
// Emits "changed" after every Task mutation (by subscribing to Task.events)
// and after every worker registry change so the admin dashboard can refresh.
// Static `events` emitter aggregates all per-instance events for cross-repo
// subscribers (e.g. admin dashboard, work assignment).

export type AssignOutcome =
  | { ok: true; task: Task; worker: Worker }
  | { ok: false; worker: Worker; err: unknown };


export type ClaimOutcome =
  /** displaced: the connected worker a forced claim took the task from (now
   *  released and reserved); the caller should disconnect it so it resets. */
  | { ok: true; task: Task; displaced?: Worker }
  | { ok: false; error: string; importable?: { issueNumber: number; title: string } };

export class TaskManager extends EventEmitter {
  // ── Static registry ──────────────────────────────────────────────────────
  private static registry = new Map<number, TaskManager>();
  static readonly events = new EventEmitter();

  /** Find or create the TaskManager for a given repo. */
  static forRepo(repo: Repo): TaskManager {
    let tm = TaskManager.registry.get(repo.id);
    if (!tm) {
      tm = new TaskManager(repo);
      TaskManager.registry.set(repo.id, tm);
    }
    return tm;
  }

  /** Look up the TaskManager for a repo ID. Throws if not registered — used by Task.manager
   *  where the TaskManager is guaranteed to exist (tasks can only be created via a TaskManager). */
  static forRepoId(repoId: number): TaskManager {
    const tm = TaskManager.registry.get(repoId);
    if (!tm) throw new Error(`No TaskManager registered for repo ID ${repoId}`);
    return tm;
  }

  /** All active TaskManager instances (one per known repo). */
  static all(): TaskManager[] {
    return Array.from(TaskManager.registry.values());
  }

  /** Aggregate active tasks from all repos for admin broadcast. */
  static async getAllTasksForBroadcast(): Promise<Wire.Task[]> {
    return (await Promise.all(TaskManager.all().map(tm => tm.getTasksForBroadcast()))).flat();
  }

  /** Reset the registry — for tests only. */
  static _resetRegistry(): void {
    for (const tm of TaskManager.registry.values()) {
      Task.events.off("changed", tm._onTaskChanged);
    }
    TaskManager.registry.clear();
    TaskManager.events.removeAllListeners();
  }

  // ── Instance state ───────────────────────────────────────────────────────
  readonly repo: Repo;

  private async github(): Promise<GithubClient> {
    const installation = await this.repo.installation;
    return new GithubClient(this.repo.fullName, installation?.githubId);
  }

  /** Fetch all comments on the task's issue, for inclusion in the initial prompt.
   *  Returns [] (logging the error) if the GitHub API call fails, so a transient
   *  fetch failure never blocks task assignment. */
  async fetchIssueComments(issueNumber: number): Promise<Wire.IssueComment[]> {
    try {
      const github = await this.github();
      const comments = await github.fetchIssueComments(issueNumber);
      return comments.map((c) => ({
        author: c.user?.login ?? "unknown",
        body: c.body ?? "",
        createdAt: c.created_at,
      }));
    } catch (err) {
      log(`ERROR fetching comments for issue #${issueNumber}: ${fmtError(err)}`);
      return [];
    }
  }

  // ── Ephemeral in-memory state (no DB backing) ────────────────────────────
  private branchToTaskId = new Map<string, string>();
  private assignLock = Promise.resolve();

  // ── GitHub issue state ────────────────────────────────────────────────────
  /** Open issues that are blockers (non-task issues whose open/closed state
   *  determines whether dependent tasks are blocked). Also includes labeled
   *  task issues so that a task blocking another task is tracked correctly. */
  private _openIssues: Set<number>;

  // ── Per-issue blocker state (replaces DependencyGraph + LabeledIssueState.depsLoaded) ──
  private _blockers: Map<number, number[]>;
  private _blockersLoaded: Set<number>;

  private _onTaskChanged = () => this.emit("changed");

  constructor(repo: Repo) {
    super();
    this.repo = repo;
    this._openIssues = new Set();
    this._blockers = new Map();
    this._blockersLoaded = new Set();
    Task.events.on("changed", this._onTaskChanged);
    // Forward instance events to static aggregator
    this.on("changed", () => TaskManager.events.emit("changed"));
    this.on("deps_loaded", () => TaskManager.events.emit("deps_loaded", this));
  }

  // ── Read operations (async — always reads from Task statics) ──────────────

  async getTaskForBranch(branch: string): Promise<Task | null> {
    const taskId = this.branchToTaskId.get(branch);
    if (taskId) {
      return Task.getByRepoTaskId(this.repo.id, taskId);
    }
    return null;
  }

  async nextPending(isReady?: (t: Task) => boolean): Promise<Task | null> {
    const tasks = await Task.list({ cancelable: true, repoId: this.repo.id });
    for (const task of tasks) {
      this.hydrateBlockers(task);
      if (isReady === undefined || isReady(task)) return task;
    }
    return null;
  }

  /** Assign pending tasks to all idle workers.
   *  Uses a mutex (assignLock) to prevent concurrent calls from double-assigning.
   *  Returns the list of assignment outcomes for the caller to act on. */
  async assignIdleWorkers(): Promise<AssignOutcome[]> {
    return new Promise((resolve) => {
      this.assignLock = this.assignLock.then(async () => {
        const outcomes: AssignOutcome[] = [];
        for (const worker of Worker.getIdle()) {
          const outcome = await this.tryAssignWork(worker);
          if (outcome) outcomes.push(outcome);
        }
        resolve(outcomes);
      });
    });
  }

  /** Claim a specific task for a worker.
   *  Uses the same mutex as assignIdleWorkers() to prevent double-assignment.
   *  Allows claiming unassigned tasks or tasks assigned to workers that aren't
   *  connected (their socket isn't open, whether or not its close was handled).
   *  Rejects if the task is assigned to a live worker, unless
   *  force is set: then the task is taken from that worker, which is released
   *  (reserved, so it isn't auto-assigned) and returned as `displaced`. A previous
   *  owner that isn't connected is removed from the worker registry.
   *  If no task exists for taskId, looks it up as a GitHub issue number: if the issue
   *  exists but isn't tracked as a task, returns `importable` so the caller can ask the
   *  user to confirm; pass confirmImport: true to import it and continue claiming. */
  async claimTask(
    worker: Worker,
    taskId: string,
    { confirmImport = false, force = false }: { confirmImport?: boolean; force?: boolean } = {},
  ): Promise<ClaimOutcome> {
    return new Promise((resolve) => {
      this.assignLock = this.assignLock.then(async () => {
        try {
          let task = await Task.getByRepoTaskId(this.repo.id, taskId);
          if (!task) {
            const imported = await this.importIssueForClaim(taskId, confirmImport);
            if (!imported) {
              resolve({ ok: false, error: `Task ${taskId} not found` });
              return;
            }
            if (!imported.confirmed) {
              resolve({
                ok: false,
                error: `Issue #${imported.issueNumber} is not a tracked task yet`,
                importable: { issueNumber: imported.issueNumber, title: imported.title },
              });
              return;
            }
            task = imported.task;
          }
          let displaced: Worker | undefined;
          let abandoned: Worker | undefined;
          if (task.workerId && task.workerId !== worker.workerId) {
            const assignedWorker = Worker.fromRegistry(task.workerId);
            if (assignedWorker && !assignedWorker.isConnected) abandoned = assignedWorker;
            if (assignedWorker?.isConnected) {
              if (!force) {
                resolve({
                  ok: false,
                  error: `Task ${taskId} is already assigned to an active worker (use /worker:claim --force ${taskId} to take it over)`,
                });
                return;
              }
              displaced = assignedWorker;
            }
          }
          worker.assign(task);
          try {
            await task.assign(worker);
            if (displaced?.currentTaskId === task.taskId) displaced.releaseReserved();
            // The previous owner isn't connected, so there's nothing to release:
            // drop its registry entry. If it reconnects, it gets hello_ack { cancelled }.
            if (abandoned?.currentTaskId === task.taskId && !abandoned.isConnected && Worker.fromRegistry(abandoned.workerId) === abandoned) {
              log(`[worker ${shortWorkerId(abandoned.workerId)}] task #${task.issueNumber} claimed by ${shortWorkerId(worker.workerId)} while disconnected — removing`);
              abandoned.remove();
            }
            resolve({ ok: true, task, displaced });
          } catch (err) {
            worker.release();
            resolve({ ok: false, error: `Failed to persist assignment: ${String(err)}` });
          }
        } catch (err) {
          resolve({ ok: false, error: `Internal error: ${String(err)}` });
        }
      });
    });
  }

  /** Looks up taskId as a GitHub issue number for claimTask's import flow.
   *  Returns null if taskId isn't a plausible issue number, the issue doesn't exist,
   *  it's closed, or the lookup fails (e.g. GitHub not configured) — callers treat
   *  null the same as "no such task". Without confirmImport, reports the issue found
   *  so the caller can prompt for confirmation; with it, imports and returns the task. */
  private async importIssueForClaim(
    taskId: string,
    confirmImport: boolean,
  ): Promise<
    | null
    | { confirmed: false; issueNumber: number; title: string }
    | { confirmed: true; task: Task }
  > {
    const issueNumber = Number(taskId);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0 || String(issueNumber) !== taskId) return null;
    let issue;
    try {
      const github = await this.github();
      issue = await github.fetchIssue(issueNumber);
    } catch (err) {
      log(`[task #${issueNumber}] claim: failed to look up issue on GitHub: ${fmtError(err)}`);
      return null;
    }
    if (!issue || issue.state === "closed" || issue.pull_request) return null;
    if (!confirmImport) return { confirmed: false, issueNumber, title: issue.title };
    const labels = issue.labels.map((l) => l.name);
    const task = await this.handleIssueLabeledEvent(issueNumber, issue.title, issue.body ?? "", labels, issue.state);
    if (!task) return null;
    return { confirmed: true, task };
  }

  private async tryAssignWork(worker: Worker): Promise<AssignOutcome | null> {
    if (worker.repo.status !== "active") return null;
    if (worker.repo.id !== this.repo.id) return null;
    const task = await this.nextPending(
      t => t.blockersLoaded && t.status === "pending",
    );
    if (!task) return null;
    worker.assign(task);
    try {
      await task.assign(worker);
      return { ok: true, task, worker };
    } catch (err) {
      worker.release();
      return { ok: false, worker, err };
    }
  }

  registerBranch(branch: string, task: Task): void {
    this.branchToTaskId.set(branch, task.taskId);
  }

  // ── Issue-lifecycle methods ───────────────────────────────────────────────

  /** Mark issue as open in memory (used for test setup and startup tracking). */
  trackIssue(issueNumber: number): void {
    this._openIssues.add(issueNumber);
  }

  /** Track issue as open and persist it to DB. Called when issues/labeled fires. */
  async enqueueIssue(taskId: string, issueNumber: number, repo: string, title: string, body: string, labels: string[]): Promise<Task> {
    this._openIssues.add(issueNumber);
    return Task.upsert(taskId, issueNumber, repo, title, body, labels);
  }

  /** Stop tracking issue and remove it from DB. Called when brunel:ready label is removed. */
  async dequeueIssue(issueNumber: number): Promise<void> {
    this._openIssues.delete(issueNumber);
    this._blockers.delete(issueNumber);
    this._blockersLoaded.delete(issueNumber);
    const task = await this.repo.getTaskByIssue(issueNumber);
    if (task) await task.deleteIfUnassigned();
  }

  /** Called when issues/closed fires: mark the issue as closed.
   *  Tasks that were ever assigned (assigned_at IS NOT NULL) are kept for historical purposes.
   *  Tasks that were never assigned are deleted — deleteIfUnassigned() is a no-op when assigned_at is set. */
  async closeIssue(issueNumber: number): Promise<void> {
    this._openIssues.delete(issueNumber);
    const task = await this.repo.getTaskByIssue(issueNumber);
    if (!task || task.status === "complete") return;
    await task.close();
    await task.deleteIfUnassigned(); // no-op if ever assigned (assigned_at IS NOT NULL)
  }

  /** Called when issues/reopened fires: mark the issue open again. */
  async reopenIssue(issueNumber: number): Promise<void> {
    this._openIssues.add(issueNumber);
    const task = await this.repo.getTaskByIssue(issueNumber);
    if (task) {
      await task.reopen();
    }
  }

  /** Update the open/closed state of any referenced issue (used by fetchBlockers). */
  setIssueOpenState(issueNumber: number, isOpen: boolean): void {
    if (isOpen) this._openIssues.add(issueNumber);
    else this._openIssues.delete(issueNumber);
  }

  // ── Blocker state management (replaces DependencyGraph + isDepsLoaded) ────

  /** Store the merged set of blockers for an issue (from body + GitHub native). */
  setBlockers(issueNumber: number, blockers: number[]): void {
    this._blockers.set(issueNumber, blockers);
  }

  /** Mark that all blockers have been fetched for this issue. */
  markBlockersLoaded(issueNumber: number): void {
    this._blockersLoaded.add(issueNumber);
  }

  /** Reset blocker state (called when issue body changes — deps must be re-fetched). */
  resetBlockers(issueNumber: number): void {
    this._blockers.delete(issueNumber);
    this._blockersLoaded.delete(issueNumber);
  }

  /** Whether blockers have been fully loaded for this issue. */
  isBlockersLoaded(issueNumber: number): boolean {
    return this._blockersLoaded.has(issueNumber);
  }

  /** Whether any blocker for this issue is currently open. */
  isBlocked(issueNumber: number): boolean {
    const blockers = this._blockers.get(issueNumber);
    if (!blockers || blockers.length === 0) return false;
    return blockers.some(b => this._openIssues.has(b));
  }

  /** Active tasks for this repo with open-issue state baked in — for admin broadcasts.
   *  Complete tasks are excluded: the dashboard only shows active tasks. */
  async getTasksForBroadcast(): Promise<Wire.Task[]> {
    const tasks = await Task.list({ repoId: this.repo.id });
    return tasks.filter((t) => !t.completedAt).map((t) => {
      this.hydrateBlockers(t);
      return t.toWire();
    });
  }

  // ── Startup methods ────────────────────────────────────────────────────────

  /** Register ephemeral branch mappings from DB at startup. */
  async loadActiveTasksFromDb(): Promise<void> {
    const tasks = await Task.list({ repoId: this.repo.id });
    for (const task of tasks) {
      if (task.completedAt) continue;
      if (task.branch) this.registerBranch(task.branch, task);
      log(`[startup] restored task #${task.taskId} (${task.status})`);
    }
  }

  /** Fetch all blockers for an issue from body text and GitHub native relationships. */
  async fetchBlockers(issueNumber: number, body: string): Promise<number[]> {
    const github = await this.github();
    const [bodyBlockers, nativeBlockers] = await Promise.all([
      Task.parseBodyBlockers(body),
      github.fetchNativeBlockers(issueNumber),
    ]);
    return Array.from(new Set([...bodyBlockers, ...nativeBlockers]));
  }

  /** Fetch and store blocker state for an issue. Called when a task is first
   *  enqueued or when its body is edited. Fire-and-forget from the caller. */
  async fetchAndLoadDeps(
    issueNumber: number,
    body: string,
  ): Promise<void> {
    const blockers = await this.fetchBlockers(issueNumber, body);
    this.setBlockers(issueNumber, blockers);
    if (blockers.length > 0) {
      const github = await this.github();
      const states = await github.fetchIssueStates(blockers);
      for (const [num, state] of states) {
        this.setIssueOpenState(num, state === "open");
      }
    }
    this.markBlockersLoaded(issueNumber);
  }

  /** Fire-and-forget wrapper: calls fetchAndLoadDeps then emits "deps_loaded" so the
   *  controller can trigger work assignment without knowing about async deps loading. */
  startDepsLoad(
    issueNumber: number,
    body: string,
  ): void {
    this.fetchAndLoadDeps(issueNumber, body)
      .then(() => this.emit("deps_loaded"))
      .catch((err) => log(`ERROR fetching deps for #${issueNumber}: ${fmtError(err)}`));
  }

  // ── Issue event handlers ───────────────────────────────────────────────────

  /** Handle issues/labeled or issues/opened: enqueue the issue and start dep loading.
   *  Returns the new Task if enqueued, or null if ignored (e.g. issue is already closed). */
  async handleIssueLabeledEvent(
    issueNumber: number,
    title: string,
    body: string,
    labels: string[],
    state: string,
  ): Promise<Task | null> {
    if (state === "closed") {
      log(`[task #${issueNumber}] labeled: ignoring — issue is closed`);
      return null;
    }
    const task = await this.enqueueIssue(String(issueNumber), issueNumber, this.repo.fullName, title, body, labels);
    this.startDepsLoad(issueNumber, body);
    return task;
  }

  /** Handle issues/edited when the body changes: reset blockers and reload them. */
  handleIssueBodyEditedEvent(
    issueNumber: number,
    newBody: string,
  ): void {
    this.resetBlockers(issueNumber);
    this.startDepsLoad(issueNumber, newBody);
  }

  // ── PR event handlers ──────────────────────────────────────────────────────

  /** Handle pull_request/opened: find the linked issue, register the branch and PR.
   *  Returns the linked task, or null if no linked issue is found. */
  async handlePrOpenedEvent(prNumber: number, body: string, branch: string | null): Promise<Task | null> {
    const task = await this.findTaskByClosingKeyword(body);
    if (!task) return null;
    if (branch) this.registerBranch(branch, task);
    await task.registerPr(prNumber, branch).catch((err: unknown) =>
      log(`ERROR Failed to register PR #${prNumber} for task #${task.taskId}: ${fmtError(err)}`)
    );
    log(`[task #${task.issueNumber}] PR #${prNumber} registered`);
    return task;
  }

  /** Handle pull_request/edited when the body changes: (re)register the PR-issue link.
   *  Returns the task if a closing keyword is found in the new body, or null otherwise. */
  async handlePrEditedEvent(prNumber: number, body: string, branch: string | null): Promise<Task | null> {
    const task = await this.findTaskByClosingKeyword(body);
    if (!task) return null;
    if (branch) this.registerBranch(branch, task);
    await task.registerPr(prNumber, branch).catch((err: unknown) =>
      log(`ERROR Failed to register PR #${prNumber} for task #${task.taskId}: ${fmtError(err)}`)
    );
    log(`[task #${task.issueNumber}] PR #${prNumber} registered (body edited)`);
    return task;
  }

  private async findTaskByClosingKeyword(body: string): Promise<Task | null> {
    const re = /(?:closes|fixes|resolves)\s+#(\d+)/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(body)) !== null) {
      const task = await this.repo.getTaskByIssue(parseInt(match[1], 10));
      if (task?.status === "assigned") return task;
    }
    return null;
  }

  /** Handle pull_request/closed: unregister or record the merge on the linked task.
   *  Returns the task, or null if no task owns the PR. */
  async handlePrClosedEvent(prNumber: number, merged: boolean): Promise<Task | null> {
    const task = await this.repo.getTaskByPr(prNumber);
    if (!task) return null;
    if (merged) {
      log(`[task #${task.issueNumber}] PR #${prNumber} merged`);
      await task.mergePr().catch((err: unknown) =>
        log(`ERROR Failed to record PR #${prNumber} merge: ${fmtError(err)}`)
      );
    } else {
      log(`[task #${task.issueNumber}] PR #${prNumber} unregistered (closed without merging)`);
      await task.unregisterPr().catch((err: unknown) =>
        log(`ERROR Failed to unregister PR #${prNumber}: ${fmtError(err)}`)
      );
    }
    return task;
  }

  // ── Check event handler ────────────────────────────────────────────────────

  /** Find the task for a check_run or check_suite event.
   *  Tries by PR number first, then falls back to branch name.
   *  Returns the task and a display ref string, or null if not found. */
  async getTaskForCheckEvent(prNumbers: number[], headBranch: string): Promise<{ task: Task; ref: string } | null> {
    if (prNumbers.length > 0) {
      const task = await this.repo.getTaskByPr(prNumbers[0]);
      if (task) return { task, ref: `PR #${prNumbers[0]}` };
    }
    if (headBranch) {
      const task = await this.getTaskForBranch(headBranch);
      if (task) return { task, ref: `branch ${headBranch}` };
    }
    return null;
  }

  /** Creates the task label on the GitHub repo if missing. Called from Repo.activate().
   *  Never throws — failures are logged. */
  async ensureTaskLabel(): Promise<void> {
    const { taskLabel } = getConfig();
    try {
      const github = await this.github();
      const created = await github.ensureLabel(taskLabel, TASK_LABEL_COLOR, TASK_LABEL_DESCRIPTION);
      if (created) log(`[${this.repo.fullName}] created label "${taskLabel}"`);
    } catch (err) {
      console.error(`[${this.repo.fullName}] ERROR creating label "${taskLabel}": ${fmtError(err)}`);
    }
  }

  /** Fetch brunel:ready issues from GitHub and load deps.
   *  Called at startup after loadActiveTasksFromDb, and on installation/activation events. */
  async loadIssuesFromGithub(): Promise<void> {
    const repo = this.repo.fullName;
    const github = await this.github();
    const issues = await github.fetchIssues();

    const allBlockerNumbers = new Set<number>();
    const loadedIssueNumbers: number[] = [];

    for (const issue of issues) {
      const body = issue.body ?? "";
      const labels = issue.labels.map((l) => l.name);

      const existingTask = await this.repo.getTaskByIssue(issue.number).catch(() => null);
      if (existingTask?.workerId) {
        console.log(`[startup] task #${issue.number} already assigned to worker ${existingTask.workerId} — preserving assignment`);
      }

      await this.enqueueIssue(String(issue.number), issue.number, repo, issue.title, body, labels)
        .catch((err: unknown) => console.error(`[startup] ERROR upserting task #${issue.number}: ${fmtError(err)}`));

      const blockers = await this.fetchBlockers(issue.number, body);
      this.setBlockers(issue.number, blockers);
      for (const b of blockers) allBlockerNumbers.add(b);
      loadedIssueNumbers.push(issue.number);
    }

    if (allBlockerNumbers.size > 0) {
      const github = await this.github();
      const states = await github.fetchIssueStates(Array.from(allBlockerNumbers));
      for (const [num, state] of states) {
        this.setIssueOpenState(num, state === "open");
      }
    }

    for (const num of loadedIssueNumbers) {
      this.markBlockersLoaded(num);
    }

    // Cleanup: delete pending tasks for issues that no longer have the task label.
    const labeledNums = new Set(loadedIssueNumbers);
    const repoTasks = await Task.list({ cancelable: true, repoId: this.repo.id });
    for (const t of repoTasks) {
      if (!labeledNums.has(t.issueNumber)) {
        await t.deleteIfUnassigned().catch((err: unknown) =>
          console.error(`[startup] ERROR deleting stale task #${t.taskId}: ${fmtError(err)}`)
        );
      }
    }
  }

  // ── Private helpers ───────────────────────────────────────────────────────


  /** Annotate a task with in-memory blocker state (including open/closed per blocker) before returning it. */
  private hydrateBlockers(task: Task): void {
    const nums = this._blockers.get(task.issueNumber) ?? [];
    task.blockers = nums.map(n => ({ issueNumber: n, isOpen: this._openIssues.has(n) }));
    task.blockersLoaded = this._blockersLoaded.has(task.issueNumber);
  }
}
