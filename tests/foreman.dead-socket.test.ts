/**
 * A worker can end up registered on a socket that isn't OPEN without its close
 * handler having run (see #1352/#1364). The foreman must treat such a worker as
 * disconnected: assignment must not strand a task on it, and other workers must
 * be able to claim tasks it holds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WorkerController } from "../src/foreman/controllers/worker-controller.js";
import http from "http";
import { WorkerMessenger } from "../src/foreman/controllers/worker-messenger.js";
import { ForemanWss } from "../src/foreman/servers/wss.js";
import { ForemanMessage } from "../src/foreman/models/foreman-message.js";
import { Worker } from "../src/foreman/models/worker.js";
import { TaskManager } from "../src/foreman/models/task-manager.js";
import { Task } from "../src/foreman/models/task.js";
import { db } from "../src/foreman/clients/db-client.js";
import { resetDb, seedTask, createTestTaskManager, findTask } from "./helpers/task.js";
import { stubGithubIssues, STUB_WIRE_COMMENT } from "./helpers/github.js";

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
  return { controller, messenger };
}

function sentTypes(ws: { send: ReturnType<typeof vi.fn> }): string[] {
  return ws.send.mock.calls.map(([data]) => JSON.parse(data as string).type);
}

let taskManager: TaskManager;

beforeEach(async () => {
  stubGithubIssues();
  Worker._reset();
  resetDb();
  taskManager = await createTestTaskManager();
  await taskManager.repo.activate();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Worker.isConnected", () => {
  it("is true for a registered worker on an open socket", () => {
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);
    expect(worker.isConnected).toBe(true);
  });

  it("is false when the worker's socket isn't open", () => {
    const worker = Worker.register("w1", deadWs(), taskManager.repo);
    expect(worker.isConnected).toBe(false);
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

describe("auto-assignment with a dead-socket worker", () => {
  it("never picks a ready worker whose socket isn't open", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    taskManager.markBlockersLoaded(10);
    const dead = Worker.register("dead", deadWs(), repo);
    const fetchComments = vi.spyOn(taskManager, "fetchIssueComments");
    const { controller } = makeController();

    expect(Worker.getIdle()).not.toContain(dead);
    await controller.assignWork();

    expect((await findTask("10"))?.workerId).toBeNull();
    expect(dead.currentTaskId).toBeUndefined();
    expect(fetchComments).not.toHaveBeenCalled();
  });

  it("hands the task to a live worker instead", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    taskManager.markBlockersLoaded(10);
    const deadSocket = deadWs();
    Worker.register("dead", deadSocket, repo);
    const liveWs = fakeWs();
    Worker.register("live", liveWs, repo);
    const { controller } = makeController();

    await controller.assignWork();

    expect((await findTask("10"))?.workerId).toBe("live");
    const assigned = liveWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).find((m: { type: string }) => m.type === "task_assigned");
    expect(assigned?.issue.comments).toEqual([STUB_WIRE_COMMENT]);
    expect(deadSocket.send).not.toHaveBeenCalled();
  });
});

describe("task_assigned that can't be sent", () => {
  /** Closes `ws` while the foreman awaits the issue comments, i.e. after the worker was selected. */
  function closeDuringAssignment(ws: { readyState: number }) {
    const original = taskManager.fetchIssueComments.bind(taskManager);
    vi.spyOn(taskManager, "fetchIssueComments").mockImplementationOnce(async (n) => {
      ws.readyState = CLOSED;
      return original(n);
    });
  }

  it("reverts the task and drops the worker on auto-assignment", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    taskManager.markBlockersLoaded(10);
    const ws = fakeWs();
    Worker.register("dying", ws, repo);
    closeDuringAssignment(ws);
    const { controller } = makeController();

    await controller.assignWork();

    expect((await findTask("10"))?.workerId).toBeNull();
    expect(Worker.fromRegistry("dying")).toBeUndefined();
  });

  it("reassigns the reverted task to a live worker", async () => {
    const repo = taskManager.repo;
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, repo: repo.fullName });
    taskManager.markBlockersLoaded(10);
    const dyingWs = fakeWs();
    Worker.register("dying", dyingWs, repo);
    closeDuringAssignment(dyingWs);
    const liveWs = fakeWs();
    Worker.register("live", liveWs, repo);
    const { controller } = makeController();

    await controller.assignWork();

    expect((await findTask("10"))?.workerId).toBe("live");
    expect(sentTypes(liveWs)).toContain("task_assigned");
    expect(Worker.fromRegistry("dying")).toBeUndefined();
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

function disconnectLogs(spy: { mock: { calls: unknown[][] } }, workerId: string) {
  return spy.mock.calls
    .map(([entry]) => entry as { msgType: string; workerId: string | null })
    .filter((e) => e.msgType === "worker_disconnected" && e.workerId === workerId);
}

async function holdTask(worker: Worker, taskId: string) {
  const repo = taskManager.repo;
  await seedTask({ task_id: taskId, issue_number: Number(taskId), repo_id: repo.id, repo: repo.fullName, worker_id: worker.workerId, assigned_at: new Date().toISOString() });
  worker.assign((await findTask(taskId))!);
}

describe("Worker status", () => {
  it("reads as disconnected as soon as the socket isn't open, before any close handler runs", () => {
    const ws = fakeWs();
    const worker = Worker.register("w1", ws, taskManager.repo);
    expect(worker.status).toBe("ready");
    ws.readyState = CLOSED;
    expect(worker.status).toBe("disconnected");
    expect(worker.isConnected).toBe(false);
  });
});

describe("workerGone", () => {
  it("removes a worker that holds no task", () => {
    const { controller } = makeController();
    const worker = Worker.register("w1", deadWs(), taskManager.repo);
    controller.workerGone(worker);
    expect(Worker.fromRegistry("w1")).toBeUndefined();
  });

  it("keeps a worker that holds a task, as disconnected", async () => {
    const { controller } = makeController();
    const worker = Worker.register("w1", deadWs(), taskManager.repo);
    await holdTask(worker, "10");
    controller.workerGone(worker);
    expect(Worker.fromRegistry("w1")).toBe(worker);
    expect(worker.status).toBe("disconnected");
    expect(worker.disconnectedAt).toBeInstanceOf(Date);
  });

  it("is safe to call twice for the same worker", async () => {
    const logSpy = vi.spyOn(ForemanMessage, "log").mockResolvedValue(undefined);
    const { controller } = makeController();
    const idle = Worker.register("idle", deadWs(), taskManager.repo);
    const busy = Worker.register("busy", deadWs(), taskManager.repo);
    await holdTask(busy, "10");
    const changed = vi.fn();
    Worker.events.on("changed", changed);
    try {
      controller.workerGone(idle);
      controller.workerGone(busy);
      changed.mockClear();
      controller.workerGone(idle);
      controller.workerGone(busy);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      Worker.events.off("changed", changed);
    }
    expect(disconnectLogs(logSpy, "idle")).toHaveLength(1);
    expect(disconnectLogs(logSpy, "busy")).toHaveLength(1);
    expect(Worker.fromRegistry("idle")).toBeUndefined();
    expect(Worker.fromRegistry("busy")).toBe(busy);
  });

  it("does nothing for a worker whose socket is open", () => {
    const { controller } = makeController();
    const worker = Worker.register("w1", fakeWs(), taskManager.repo);
    controller.workerGone(worker);
    expect(Worker.fromRegistry("w1")).toBe(worker);
    expect(worker.status).toBe("ready");
  });
});

describe("a failed send of a message other than task_assigned", () => {
  it("removes an idle worker", () => {
    const { messenger } = makeController();
    const worker = Worker.register("w1", deadWs(), taskManager.repo);
    expect(messenger.send(worker, { type: "repo_activated", workerId: "w1" })).toBe(false);
    expect(Worker.fromRegistry("w1")).toBeUndefined();
  });

  it("keeps a task-holding worker as disconnected and logs worker_disconnected", async () => {
    const logSpy = vi.spyOn(ForemanMessage, "log").mockResolvedValue(undefined);
    const { messenger } = makeController();
    const worker = Worker.register("w1", deadWs(), taskManager.repo);
    await holdTask(worker, "10");
    expect(messenger.send(worker, { type: "github_token", error: "x" })).toBe(false);
    expect(Worker.fromRegistry("w1")).toBe(worker);
    expect(worker.status).toBe("disconnected");
    expect(worker.disconnectedAt).toBeInstanceOf(Date);
    expect(disconnectLogs(logSpy, "w1")).toHaveLength(1);
    // The task stays with the worker: it may reconnect and resume it.
    expect((await findTask("10"))?.workerId).toBe("w1");
  });

  it("runs the routine when the socket reports a send error asynchronously", () => {
    const { messenger } = makeController();
    const ws = fakeWs();
    ws.send = vi.fn((_data: string, cb?: (err?: Error) => void) => {
      ws.readyState = CLOSED;
      cb?.(new Error("write EPIPE"));
    });
    Worker.register("w1", ws, taskManager.repo);
    messenger.send(Worker.fromRegistry("w1")!, { type: "repo_activated", workerId: "w1" });
    expect(Worker.fromRegistry("w1")).toBeUndefined();
  });
});

describe("ping-tick sweep", () => {
  const PING_MS = 1000;
  let foremanWss: ForemanWss;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    foremanWss = new ForemanWss({
      server: http.createServer(),
      config: { taskLabel: "brunel:ready", workerSecret: undefined, pingIntervalMs: PING_MS },
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => foremanWss.wss.close(() => resolve()));
    vi.useRealTimers();
  });

  it("removes idle and reserved workers whose socket closed without a close event", () => {
    Worker.register("idle", deadWs(), taskManager.repo);
    Worker.register("reserved", deadWs(), taskManager.repo).markReserved();
    const live = Worker.register("live", fakeWs(), taskManager.repo);

    vi.advanceTimersByTime(PING_MS);

    expect(Worker.fromRegistry("idle")).toBeUndefined();
    expect(Worker.fromRegistry("reserved")).toBeUndefined();
    expect(Worker.fromRegistry("live")).toBe(live);
  });

  it("keeps a task-holding worker as disconnected and logs it once across ticks", async () => {
    const logSpy = vi.spyOn(ForemanMessage, "log").mockResolvedValue(undefined);
    const worker = Worker.register("busy", deadWs(), taskManager.repo);
    await holdTask(worker, "10");

    vi.advanceTimersByTime(PING_MS);
    vi.advanceTimersByTime(PING_MS);

    expect(Worker.fromRegistry("busy")).toBe(worker);
    expect(worker.disconnectedAt).toBeInstanceOf(Date);
    expect(disconnectLogs(logSpy, "busy")).toHaveLength(1);
  });
});

describe("a disconnected worker that loses its task", () => {
  /** A task-holding worker whose connection is gone, kept in the registry as disconnected. */
  async function disconnectedHolder(workerId: string, taskId: string) {
    const ws = fakeWs();
    const worker = Worker.register(workerId, ws, taskManager.repo);
    await holdTask(worker, taskId);
    ws.readyState = CLOSED;
    expect(worker.markGone()).toBe(true);
    return worker;
  }

  describe("when another worker claims the task", () => {
    it("is removed from the registry and the dashboard", async () => {
      await disconnectedHolder("gone", "10");
      const claimer = Worker.register("w2", fakeWs(), taskManager.repo);

      const outcome = await taskManager.claimTask(claimer, "10");

      expect(outcome.ok).toBe(true);
      expect(Worker.fromRegistry("gone")).toBeUndefined();
      expect((await Worker.allForDashboard()).map((w) => w.workerId)).not.toContain("gone");
    });

    it("is removed even if its close was never handled", async () => {
      const dead = Worker.register("dead", deadWs(), taskManager.repo);
      await holdTask(dead, "10");
      const claimer = Worker.register("w2", fakeWs(), taskManager.repo);

      await taskManager.claimTask(claimer, "10");

      expect(Worker.fromRegistry("dead")).toBeUndefined();
    });

    it("gets hello_ack { cancelled } when it reconnects claiming the task", async () => {
      await disconnectedHolder("gone", "10");
      await taskManager.claimTask(Worker.register("w2", fakeWs(), taskManager.repo), "10");
      const { controller } = makeController();
      const ws = fakeWs();

      await controller.handleAssignedHello("gone", "10", ws, taskManager.repo);

      const acks = ws.send.mock.calls.map(([d]: [string]) => JSON.parse(d)).filter((m: { type: string }) => m.type === "hello_ack");
      expect(acks.map((m: { status: string }) => m.status)).toEqual(["cancelled"]);
      expect((await findTask("10"))?.workerId).toBe("w2");
    });
  });

  describe("ping-tick sweep", () => {
    const PING_MS = 1000;
    let foremanWss: ForemanWss;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      foremanWss = new ForemanWss({
        server: http.createServer(),
        config: { taskLabel: "brunel:ready", workerSecret: undefined, pingIntervalMs: PING_MS },
      });
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => foremanWss.wss.close(() => resolve()));
      vi.useRealTimers();
    });

    /** Runs one ping tick and waits for the sweep it starts to finish. */
    async function tick() {
      const sweep = vi.spyOn(foremanWss.workerController, "sweep");
      vi.advanceTimersByTime(PING_MS);
      expect(sweep).toHaveBeenCalledTimes(1);
      await sweep.mock.results[0].value;
      sweep.mockRestore();
    }

    it.each([
      ["completes", (t: Task) => t.complete()],
      ["is closed", (t: Task) => t.close()],
      ["is merged", (t: Task) => t.mergePr()],
    ])("removes it when its task %s", async (_label, end) => {
      await disconnectedHolder("gone", "10");
      await end((await findTask("10"))!);

      await tick();

      expect(Worker.fromRegistry("gone")).toBeUndefined();
    });

    it("removes it when its task now belongs to another worker", async () => {
      await disconnectedHolder("gone", "10");
      await (await findTask("10"))!.assign({ workerId: "other" } as Worker);

      await tick();

      expect(Worker.fromRegistry("gone")).toBeUndefined();
    });

    it("removes it when its task no longer exists", async () => {
      await disconnectedHolder("gone", "10");
      await db.from("tasks").delete().eq("task_id", "10");

      await tick();

      expect(Worker.fromRegistry("gone")).toBeUndefined();
    });

    it("keeps it while it still owns an open task, and lets it resume", async () => {
      const worker = await disconnectedHolder("gone", "10");

      await tick();
      await tick();

      expect(Worker.fromRegistry("gone")).toBe(worker);
      const ws = fakeWs();
      await foremanWss.workerController.handleAssignedHello("gone", "10", ws, taskManager.repo);
      const acks = ws.send.mock.calls.map(([d]: [string]) => JSON.parse(d)).filter((m: { type: string }) => m.type === "hello_ack");
      expect(acks.map((m: { status: string }) => m.status)).toEqual(["assigned"]);
    });

    it("keeps it if it reconnects while the sweep is checking its task", async () => {
      const worker = await disconnectedHolder("gone", "10");
      await (await findTask("10"))!.complete();
      const original = Task.getByRepoTaskId.bind(Task);
      vi.spyOn(Task, "getByRepoTaskId").mockImplementationOnce(async (repoId, taskId) => {
        Worker.register("gone", fakeWs(), taskManager.repo);
        return original(repoId, taskId);
      });

      await tick();

      expect(Worker.fromRegistry("gone")).toBe(worker);
      expect(worker.isConnected).toBe(true);
    });
  });
});
