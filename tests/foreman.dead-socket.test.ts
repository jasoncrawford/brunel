/**
 * A worker can end up registered on a socket that isn't OPEN without its close
 * handler having run (see #1352/#1364). The foreman must treat such a worker as
 * disconnected: assignment must not strand a task on it, and other workers must
 * be able to claim tasks it holds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WorkerController } from "../src/foreman/controllers/worker-controller.js";
import { WorkerMessenger } from "../src/foreman/controllers/worker-messenger.js";
import { Worker } from "../src/foreman/models/worker.js";
import { TaskManager } from "../src/foreman/models/task-manager.js";
import { resetDb, seedTask, createTestTaskManager, findTask } from "./helpers/task.js";

const OPEN = 1;
const CLOSED = 3;

function fakeWs(readyState = OPEN) {
  return { send: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState } as any;
}

/** A socket that closed without the foreman's close handler firing. */
function deadWs() {
  return fakeWs(CLOSED);
}

function makeController() {
  const messenger = new WorkerMessenger({});
  const controller = new WorkerController({
    config: { taskLabel: "brunel:ready", workerSecret: undefined, pingIntervalMs: 1e9 },
    messenger,
  });
  return { controller };
}

function sentTypes(ws: { send: ReturnType<typeof vi.fn> }): string[] {
  return ws.send.mock.calls.map(([data]) => JSON.parse(data as string).type);
}

let taskManager: TaskManager;

beforeEach(async () => {
  Worker._reset();
  resetDb();
  taskManager = await createTestTaskManager();
  await taskManager.repo.activate();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Worker.isLive", () => {
  it("is true for a registered worker on an open socket", () => {
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);
    expect(worker.isLive).toBe(true);
  });

  it("is false when the worker's socket isn't open", () => {
    const worker = Worker.register("w1", deadWs(), taskManager.repo);
    expect(worker.isLive).toBe(false);
  });

  it("is false once the worker is marked disconnected", () => {
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);
    worker.markDisconnected();
    expect(worker.isLive).toBe(false);
  });
});

describe("claimTask with a dead-socket worker holding the task", () => {
  it("lets another worker claim the task without --force", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName, worker_id: "dead", assigned_at: new Date().toISOString() });
    const dead = Worker.register("dead", deadWs(), repo);
    dead.assign((await findTask("10"))!);
    const claimer = Worker.register("w2", fakeWs(), repo);

    const outcome = await taskManager.claimTask(claimer, "10");

    expect(outcome.ok).toBe(true);
    expect((await findTask("10"))?.workerId).toBe("w2");
  });
});

describe("task_assigned that can't be sent", () => {
  it("reverts the task and drops the worker on auto-assignment", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    taskManager.markBlockersLoaded(10);
    Worker.register("dead", deadWs(), repo);
    const { controller } = makeController();

    await controller.assignWork();

    expect((await findTask("10"))?.workerId).toBeNull();
    expect(Worker.fromRegistry("dead")).toBeUndefined();
  });

  it("hands the task to a live worker instead", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    taskManager.markBlockersLoaded(10);
    Worker.register("dead", deadWs(), repo);
    const liveWs = fakeWs();
    Worker.register("live", liveWs, repo);
    const { controller } = makeController();

    await controller.assignWork();

    expect((await findTask("10"))?.workerId).toBe("live");
    expect(sentTypes(liveWs)).toContain("task_assigned");
  });

  it("reverts the task and drops the worker on claim", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    Worker.register("dead", deadWs(), repo);
    const { controller } = makeController();

    await controller.handleClaimTask("dead", deadWs(), { type: "claim_task", workerId: "dead", taskId: "10" });

    expect((await findTask("10"))?.workerId).toBeNull();
    expect(Worker.fromRegistry("dead")).toBeUndefined();
  });
});
