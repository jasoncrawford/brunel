/**
 * Unit tests for ForemanWss.handleClaimTask and TaskManager.claimTask.
 *
 * Verifies all claim outcomes: task not found, unassigned, assigned to
 * disconnected worker (allowed), and assigned to connected worker (rejected).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { WorkerController } from "../src/foreman/controllers/worker-controller.js";
import { WorkerMessenger } from "../src/foreman/controllers/worker-messenger.js";
import { Worker } from "../src/foreman/models/worker.js";
import { Task } from "../src/foreman/models/task.js";
import { TaskManager } from "../src/foreman/models/task-manager.js";
import { WebhookEvent } from "../src/foreman/models/webhook-event.js";
import { GithubClient } from "../src/foreman/clients/github.js";
import { fakeRepo, resetDb, seedTask, createTestTaskManager, findTask } from "./helpers/task.js";
import { stubGithubIssues, STUB_WIRE_COMMENT } from "./helpers/github.js";
import type * as Wire from "../shared/wire.js";

// ── Helpers ────────────────────────────────────────────────────────────────────

function fakeWs() {
  return { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
}

function makeWss() {
  const messenger = new WorkerMessenger({});
  const wss = new WorkerController({
    config: { taskLabel: "brunel:ready", workerSecret: undefined, pingIntervalMs: 1e9 },
    messenger,
  });
  const sendMsg = vi.spyOn(messenger, "send").mockImplementation(() => true);
  return { wss, sendMsg };
}

function sentMsgOfType(sendMsg: MockInstance<WorkerMessenger["send"]>, type: string) {
  const call = sendMsg.mock.calls.find(([, msg]) => (msg as { type: string }).type === type);
  return call ? (call[1] as Record<string, unknown>) : undefined;
}

// ── Test setup ─────────────────────────────────────────────────────────────────

let taskManager: TaskManager;
let github: ReturnType<typeof stubGithubIssues>;

beforeEach(async () => {
  github = stubGithubIssues();
  Worker._reset();
  resetDb();
  taskManager = await createTestTaskManager();
  await taskManager.repo.activate();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── handleClaimTask ────────────────────────────────────────────────────────────

describe("handleClaimTask", () => {
  it("sends task_assigned when task is unassigned", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const msg = sentMsgOfType(sendMsg, "task_assigned");
    expect(msg).toBeDefined();
    expect(msg?.taskId).toBe("10");
    expect(github.fetchIssueComments).toHaveBeenCalledWith(10);
    expect((msg?.issue as Wire.TaskIssue).comments).toEqual([STUB_WIRE_COMMENT]);
  });

  it("marks worker as busy with the claimed task", async () => {
    const { wss } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    expect(Worker.fromRegistry("w1")?.currentTaskId).toBe("10");
    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
  });

  it("sends foreman_error (non-fatal) when task does not exist", async () => {
    const { wss, sendMsg } = makeWss();
    Worker.register("w1", fakeWs(), taskManager.repo);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "999" });

    // Not tracked, and not an issue on GitHub either.
    expect(github.fetchIssue).toHaveBeenCalledWith(999);
    const msg = sentMsgOfType(sendMsg, "foreman_error");
    expect(msg).toBeDefined();
    expect(msg?.fatal).toBe(false);
    expect(msg?.message).toContain("999");
  });

  it("sends claim_task_importable when the task doesn't exist but TaskManager reports an importable issue", async () => {
    const { wss, sendMsg } = makeWss();
    Worker.register("w1", fakeWs(), taskManager.repo);
    vi.spyOn(taskManager, "claimTask").mockResolvedValue({
      ok: false,
      error: "Issue #42 is not a tracked task yet",
      importable: { issueNumber: 42, title: "Some untracked issue" },
    });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "42" });

    const msg = sentMsgOfType(sendMsg, "claim_task_importable");
    expect(msg).toEqual({ type: "claim_task_importable", taskId: "42", title: "Some untracked issue" });
    expect(sentMsgOfType(sendMsg, "foreman_error")).toBeUndefined();
  });

  it("passes confirmImport through to TaskManager.claimTask", async () => {
    const { wss } = makeWss();
    Worker.register("w1", fakeWs(), taskManager.repo);
    const claimTaskSpy = vi.spyOn(taskManager, "claimTask").mockResolvedValue({ ok: false, error: "not found" });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "42", confirmImport: true });

    expect(claimTaskSpy).toHaveBeenCalledWith(expect.anything(), "42", expect.objectContaining({ confirmImport: true }));
  });

  it("passes force through to TaskManager.claimTask", async () => {
    const { wss } = makeWss();
    Worker.register("w1", fakeWs(), taskManager.repo);
    const claimTaskSpy = vi.spyOn(taskManager, "claimTask").mockResolvedValue({ ok: false, error: "not found" });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "42", force: true });

    expect(claimTaskSpy).toHaveBeenCalledWith(expect.anything(), "42", expect.objectContaining({ force: true }));
  });

  it("with force, takes the task from an active worker and closes that worker's connection", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    const w2Ws = fakeWs();
    const w2 = Worker.register("w2", w2Ws, repo);
    const task = await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10", force: true });

    expect(sentMsgOfType(sendMsg, "task_assigned")?.taskId).toBe("10");
    expect(Worker.fromRegistry("w1")?.currentTaskId).toBe("10");
    expect(Worker.fromRegistry("w2")?.currentTaskId).toBeUndefined();
    // Closing w2's socket makes it reconnect; its "assigned" hello then gets
    // hello_ack { cancelled } because the task now belongs to w1.
    expect(w2Ws.close).toHaveBeenCalled();
  });

  it("suggests --force when task is assigned to an active worker", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    const w2 = Worker.register("w2", fakeWs(), repo);
    const task = await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    expect(String(sentMsgOfType(sendMsg, "foreman_error")?.message)).toContain("--force");
  });

  it("sends foreman_error when task is assigned to an active (idle) worker", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    const w2 = Worker.register("w2", fakeWs(), repo);
    const task = await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const msg = sentMsgOfType(sendMsg, "foreman_error");
    expect(msg).toBeDefined();
    expect(msg?.fatal).toBe(false);
  });

  it("reassigns task from a disconnected worker", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;

    const w2Ws = fakeWs();
    const w2 = Worker.register("w2", w2Ws, repo);
    const task = await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);
    w2Ws.readyState = 3; // CLOSED
    w2.markGone();

    Worker.register("w1", fakeWs(), repo);
    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const msg = sentMsgOfType(sendMsg, "task_assigned");
    expect(msg).toBeDefined();
    expect(msg?.taskId).toBe("10");
    expect(Worker.fromRegistry("w1")?.currentTaskId).toBe("10");
  });

  it("reassigns task with no worker in registry (orphaned assignment)", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    // Seed task with a worker_id that is not in the registry
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName, worker_id: "ghost-worker" });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const msg = sentMsgOfType(sendMsg, "task_assigned");
    expect(msg).toBeDefined();
  });

  it("does nothing when worker is not in registry", async () => {
    const { wss, sendMsg } = makeWss();
    await seedTask({ task_id: "10", issue_number: 10, repo_id: taskManager.repo.id, repo: taskManager.repo.fullName });

    await wss.handleClaimTask("unknown-worker", fakeWs(), { type: "claim_task", workerId: "unknown-worker", taskId: "10" });

    expect(sendMsg).not.toHaveBeenCalled();
  });

  it("sends foreman_error when task belongs to a different repo", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    // Seed task with a different repo_id
    await seedTask({ task_id: "10", issue_number: 10, repo_id: 9999, repo: "other/repo" });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    // Not tracked in this repo, and not an issue on this repo's GitHub either.
    expect(github.fetchIssue).toHaveBeenCalledWith(10);
    const msg = sentMsgOfType(sendMsg, "foreman_error");
    expect(msg).toBeDefined();
    expect(msg?.fatal).toBe(false);
  });

  it("does not forward any event_notification messages — new worker reads state fresh", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    expect(sentMsgOfType(sendMsg, "event_notification")).toBeUndefined();
  });

  it("includes baseSeqId in task_assigned so the worker knows where to start DB replay", async () => {
    const { wss, sendMsg } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    vi.spyOn(WebhookEvent, "currentMaxId").mockResolvedValue(55);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const msg = sentMsgOfType(sendMsg, "task_assigned");
    expect(msg?.baseSeqId).toBe(55);
  });
});

// ── TaskManager.claimTask ──────────────────────────────────────────────────────

describe("TaskManager.claimTask", () => {
  it("returns ok:true for an unassigned task", async () => {
    const repo = taskManager.repo;
    const worker = Worker.register("w1", fakeWs(), repo);
    await seedTask({ task_id: "20", issue_number: 20, repo_id: repo.id, repo: repo.fullName });

    const result = await taskManager.claimTask(worker, "20");

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.task.taskId).toBe("20");
  });

  it("returns ok:false for a non-existent task", async () => {
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);
    const result = await taskManager.claimTask(worker, "no-such-task");
    expect(result.ok).toBe(false);
  });

  it("returns ok:false when task belongs to a different repo", async () => {
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);
    await seedTask({ task_id: "20", issue_number: 20, repo_id: 9999, repo: "other/repo" });
    const result = await taskManager.claimTask(worker, "20");
    expect(github.fetchIssue).toHaveBeenCalledWith(20);
    expect(result.ok).toBe(false);
  });

  it("returns ok:false when task is assigned to a connected worker", async () => {
    const repo = taskManager.repo;
    const w1 = Worker.register("w1", fakeWs(), repo);
    const w2 = Worker.register("w2", fakeWs(), repo);
    const task = await seedTask({ task_id: "20", issue_number: 20, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);

    const result = await taskManager.claimTask(w1, "20");
    expect(result.ok).toBe(false);
  });

  it("returns ok:true when task is assigned to a disconnected worker", async () => {
    const repo = taskManager.repo;
    const w2Ws = fakeWs();
    const w2 = Worker.register("w2", w2Ws, repo);
    const task = await seedTask({ task_id: "20", issue_number: 20, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);
    w2Ws.readyState = 3; // CLOSED
    w2.markGone();

    const w1 = Worker.register("w1", fakeWs(), repo);
    const result = await taskManager.claimTask(w1, "20");
    expect(result.ok).toBe(true);
  });

  it("with force, claims a task assigned to a connected worker and reports the displaced worker", async () => {
    const repo = taskManager.repo;
    const w1 = Worker.register("w1", fakeWs(), repo);
    const w2 = Worker.register("w2", fakeWs(), repo);
    const task = await seedTask({ task_id: "20", issue_number: 20, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);

    const result = await taskManager.claimTask(w1, "20", { force: true });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.displaced).toBe(w2);
    expect(w1.currentTaskId).toBe("20");
    expect((await findTask("20"))?.workerId).toBe("w1");
    // The displaced worker holds no task and isn't eligible for auto-assignment.
    expect(w2.currentTaskId).toBeUndefined();
    expect(w2.status).toBe("reserved");
  });

  it("with force, does not report a displaced worker when the task was unassigned", async () => {
    const repo = taskManager.repo;
    const w1 = Worker.register("w1", fakeWs(), repo);
    await seedTask({ task_id: "20", issue_number: 20, repo_id: repo.id, repo: repo.fullName });

    const result = await taskManager.claimTask(w1, "20", { force: true });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.displaced).toBeUndefined();
  });

  it("respects the mutex — serial claims don't double-assign", async () => {
    const repo = taskManager.repo;
    const w1 = Worker.register("w1", fakeWs(), repo);
    const w2 = Worker.register("w2", fakeWs(), repo);
    await seedTask({ task_id: "20", issue_number: 20, repo_id: repo.id, repo: repo.fullName });

    const [r1, r2] = await Promise.all([
      taskManager.claimTask(w1, "20"),
      taskManager.claimTask(w2, "20"),
    ]);

    const successes = [r1, r2].filter(r => r.ok);
    expect(successes).toHaveLength(1);
  });
});

// ── TaskManager.claimTask — importing an untracked GitHub issue ───────────────

describe("TaskManager.claimTask — importing an untracked issue", () => {
  beforeEach(() => {
    // Avoid firing real GitHub lookups via the fire-and-forget deps-loading path.
    vi.spyOn(TaskManager.prototype, "startDepsLoad").mockImplementation(() => {});
  });

  it("reports the issue as importable (ok:false) when it exists on GitHub but isn't tracked", async () => {
    vi.spyOn(GithubClient.prototype, "fetchIssue").mockResolvedValue({
      number: 42, title: "Some untracked issue", body: "desc", labels: [], state: "open",
    });
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);

    const result = await taskManager.claimTask(worker, "42");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.importable).toEqual({ issueNumber: 42, title: "Some untracked issue" });
    expect(await findTask("42")).toBeNull();
  });

  it("imports the issue as a task and claims it when confirmImport is true", async () => {
    vi.spyOn(GithubClient.prototype, "fetchIssue").mockResolvedValue({
      number: 42, title: "Some untracked issue", body: "desc", labels: [{ name: "enhancement" }], state: "open",
    });
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);

    const result = await taskManager.claimTask(worker, "42", { confirmImport: true });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.task.taskId).toBe("42");
      expect(result.task.title).toBe("Some untracked issue");
    }
    expect((await findTask("42"))?.workerId).toBe("w1");
  });

  it("treats a closed GitHub issue the same as not found", async () => {
    vi.spyOn(GithubClient.prototype, "fetchIssue").mockResolvedValue({
      number: 42, title: "Closed issue", body: "", labels: [], state: "closed",
    });
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);

    const result = await taskManager.claimTask(worker, "42");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.importable).toBeUndefined();
  });

  it("treats a pull request the same as not found", async () => {
    vi.spyOn(GithubClient.prototype, "fetchIssue").mockResolvedValue({
      number: 42, title: "A PR", body: "", labels: [], state: "open", pull_request: {},
    });
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);

    const result = await taskManager.claimTask(worker, "42");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.importable).toBeUndefined();
  });

  it("falls back to not-found when the issue doesn't exist on GitHub either", async () => {
    vi.spyOn(GithubClient.prototype, "fetchIssue").mockResolvedValue(null);
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);

    const result = await taskManager.claimTask(worker, "999");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("999");
  });

  it("does not attempt a GitHub lookup for non-numeric task ids", async () => {
    const fetchIssueSpy = vi.spyOn(GithubClient.prototype, "fetchIssue");
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);

    const result = await taskManager.claimTask(worker, "no-such-task");

    expect(result.ok).toBe(false);
    expect(fetchIssueSpy).not.toHaveBeenCalled();
  });
});

// ── A displaced worker's goodbye ──────────────────────────────────────────────

describe("worker_goodbye from a worker whose task was claimed by another worker", () => {
  it("does not revert the task (it now belongs to the claimer)", async () => {
    const { wss } = makeWss();
    const repo = taskManager.repo;
    Worker.register("w1", fakeWs(), repo);
    const w2 = Worker.register("w2", fakeWs(), repo);
    const task = await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName, worker_id: "w2" });
    w2.assign(task);
    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10", force: true });

    // w2 hasn't heard yet and quits, naming the task it thinks it holds.
    await wss.handleWorkerGoodbye("w2", fakeWs(), { type: "worker_goodbye", workerId: "w2", taskId: "10" });

    const after = await findTask("10");
    expect(after?.workerId).toBe("w1");
    expect(after?.status).toBe("assigned");
  });
});
