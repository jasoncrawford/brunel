/**
 * Unit tests for forwardEvent — the function that decides whether to
 * send or queue a GitHub event to a worker.
 *
 * Covers the bug reported in issue #601: comments on a completed task were
 * forwarded to the worker that had moved on to a new task. The fix checks the
 * registry's currentTaskId rather than task status — mirroring the worker-side
 * guard — so any case where the worker has moved on is caught.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Webhooks } from "@octokit/webhooks";
import { WebhookController } from "../src/foreman/controllers/webhook-controller.js";
import { WorkerMessenger } from "../src/foreman/controllers/worker-messenger.js";
import { TaskManager } from "../src/foreman/models/task-manager.js";
import { Task } from "../src/foreman/models/task.js";
import { Worker } from "../src/foreman/models/worker.js";
import { WebhookEvent } from "../src/foreman/models/webhook-event.js";
import { resetDb, createTestRepo } from "./helpers/task.js";
import * as utils from "../src/utils.js";
import { fakeRepo } from "./helpers/task.js";

// ── Helpers ────────────────────────────────────────────────────────────────────

function fakeWs() {
  return { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
}

function makeEvent(name = "issue_comment"): WebhookEvent {
  return WebhookEvent.fromIncoming("evt-1", name, {});
}

function makeWss(_taskManager?: any): { wss: WebhookController; sendMsg: ReturnType<typeof vi.fn> } {
  const messenger = new WorkerMessenger({});
  const wss = new WebhookController({
    webhooks: new Webhooks({ secret: "test-secret" }),
    config: { taskLabel: "brunel:ready" },
    messenger,
    assignWork: async () => {},
  });
  const sendMsg = vi.spyOn(messenger, "send").mockImplementation(() => true);
  return { wss, sendMsg };
}

let logSpy: ReturnType<typeof vi.spyOn>;
let testRepoId: number;

beforeEach(async () => {
  Worker._reset();
  resetDb();
  const repo = await createTestRepo("owner/repo");
  testRepoId = repo.id;
  // Ensure TaskManager is registered for this repo
  repo.taskManager;
  logSpy = vi.spyOn(utils, "log").mockImplementation(() => {});
});

afterEach(() => { vi.restoreAllMocks(); });

// ── Core bug fix: worker that has moved on ─────────────────────────────────────

describe("forwardEvent — worker has moved on to a different task", () => {
  it("drops the event when the registry shows the worker is now on a different task", () => {
    // Simulates the bug: task T1 completes, worker is assigned T2,
    // but task.workerId for T1 still points to that worker.
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      worker_id: "worker-1",
      completed_at: new Date().toISOString(),
    });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(Task.fromTest({ task_id: "other-task-id", issue_number: 999 })); // worker has moved on to a different task
    const taskManager = { queueEvent: vi.fn(), assignIdleWorkers: vi.fn().mockResolvedValue([]), on: vi.fn() };
    const { wss, sendMsg } = makeWss(taskManager);

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).not.toHaveBeenCalled();
    expect(taskManager.queueEvent).not.toHaveBeenCalled();
  });

  it("drops the event when the registry shows the worker is now idle (task completed, no new task yet)", () => {
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      worker_id: "worker-1",
      completed_at: new Date().toISOString(),
    });
    Worker.register("worker-1", fakeWs(), fakeRepo()); // idle with no currentTaskId
    const taskManager = { queueEvent: vi.fn(), assignIdleWorkers: vi.fn().mockResolvedValue([]), on: vi.fn() };
    const { wss, sendMsg } = makeWss(taskManager);

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).not.toHaveBeenCalled();
    expect(taskManager.queueEvent).not.toHaveBeenCalled();
  });

  it("logs a drop message when the worker has moved on", () => {
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      worker_id: "worker-1",
      completed_at: new Date().toISOString(),
    });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(Task.fromTest({ task_id: "other-task-id", issue_number: 999 })); // worker has moved on to a different task
    const taskManager = { queueEvent: vi.fn(), assignIdleWorkers: vi.fn().mockResolvedValue([]), on: vi.fn() };
    const { wss } = makeWss(taskManager);

    wss.forwardEvent(task, makeEvent("issue_comment"), "#42");

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("dropped"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("different task"));
  });
});

// ── Active tasks still receive events (regression guard) ───────────────────────

describe("forwardEvent — active tasks still receive events", () => {
  it("forwards the event when the registry confirms the worker is still on this task", () => {
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      worker_id: "worker-1",
    });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(task);
    const taskManager = { assignIdleWorkers: vi.fn().mockResolvedValue([]), on: vi.fn() };
    const { wss, sendMsg } = makeWss(taskManager);

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).toHaveBeenCalledOnce();
    expect(sendMsg).toHaveBeenCalledWith(
      expect.objectContaining({ workerId: "worker-1" }),
      expect.objectContaining({ type: "event_notification" }),
    );
  });

  it("still forwards events to the worker when the task's PR is merged", () => {
    // PR merged ≠ task complete; the worker may still be doing cleanup work.
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      worker_id: "worker-1",
      pr_merged_at: new Date().toISOString(),
    });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(task);
    const taskManager = { queueEvent: vi.fn(), assignIdleWorkers: vi.fn().mockResolvedValue([]), on: vi.fn() };
    const { wss, sendMsg } = makeWss(taskManager);

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).toHaveBeenCalledOnce();
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("dropped"));
  });

  it("still forwards events when the task's issue is closed but worker is still on it", () => {
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      worker_id: "worker-1",
      issue_closed_at: new Date().toISOString(),
    });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(task);
    const taskManager = { queueEvent: vi.fn(), assignIdleWorkers: vi.fn().mockResolvedValue([]), on: vi.fn() };
    const { wss, sendMsg } = makeWss(taskManager);

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).toHaveBeenCalledOnce();
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("dropped"));
  });

  it("drops events for a pending task with no worker — worker reads state fresh on assignment", () => {
    const task = Task.fromTest({ task_id: "42", issue_number: 42, repo_id: testRepoId });
    task.blockersLoaded = true; // no open blockers → status is "pending"
    const { wss, sendMsg } = makeWss();

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).not.toHaveBeenCalled();
  });
});

// ── Events to unavailable workers ─────────────────────────────────────────────
// Events are already logged to DB before forwardEvent is called, so missed
// events are recovered via DB replay on reconnect — no in-memory queue needed.

describe("forwardEvent — worker unavailable", () => {
  it("drops event (no queue) when sendMsg returns false — DB replay covers it on reconnect", () => {
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      repo_id: testRepoId,
      worker_id: "worker-1",
    });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(task);
    const { wss, sendMsg } = makeWss();
    sendMsg.mockImplementation(() => false); // simulate closed socket

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).toHaveBeenCalledOnce();
  });

  it("drops event (no queue) when worker is not in registry — DB replay covers it on reconnect", () => {
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      repo_id: testRepoId,
      worker_id: "worker-1",
    });
    // worker-1 not registered — simulates post-remove race or stale workerId
    const { wss, sendMsg } = makeWss();

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).not.toHaveBeenCalled();
  });

  it("drops event (no queue) when worker is disconnected — DB replay covers it on reconnect", () => {
    const task = Task.fromTest({
      task_id: "42",
      issue_number: 42,
      repo_id: testRepoId,
      worker_id: "worker-1",
      assigned_at: new Date().toISOString(),
    });
    const wWs = fakeWs();
    const w = Worker.register("worker-1", wWs, fakeRepo());
    w.assign(task);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    const { wss, sendMsg } = makeWss();

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).not.toHaveBeenCalled();
  });
});

// ── seqId propagation ─────────────────────────────────────────────────────────

describe("forwardEvent — seqId in event_notification", () => {
  it("includes seqId in the event_notification message when provided", () => {
    const task = Task.fromTest({ task_id: "42", issue_number: 42, worker_id: "worker-1" });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(task);
    const { wss, sendMsg } = makeWss();

    wss.forwardEvent(task, makeEvent(), "#42", 99);

    expect(sendMsg).toHaveBeenCalledOnce();
    const [, msg] = sendMsg.mock.calls[0];
    expect((msg as any).seqId).toBe(99);
  });

  it("omits seqId from the event_notification message when not provided", () => {
    const task = Task.fromTest({ task_id: "42", issue_number: 42, worker_id: "worker-1" });
    const w = Worker.register("worker-1", fakeWs(), fakeRepo());
    w.assign(task);
    const { wss, sendMsg } = makeWss();

    wss.forwardEvent(task, makeEvent(), "#42");

    expect(sendMsg).toHaveBeenCalledOnce();
    const [, msg] = sendMsg.mock.calls[0];
    expect((msg as any).seqId).toBeUndefined();
  });
});
