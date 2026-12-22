import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "http";
import { Worker } from "../src/foreman/models/worker.js";
import { ForemanWss } from "../src/foreman/servers/wss.js";
import { TaskManager } from "../src/foreman/models/task-manager.js";
import { Task } from "../src/foreman/models/task.js";
import { fakeRepo, resetDb, createTestTaskManager, findTask } from "./helpers/task.js";
import { loadDefaultConfig } from "../src/config.js";
import { stubGithubIssues, STUB_WIRE_COMMENT } from "./helpers/github.js";
const defaultCfg = await loadDefaultConfig();
import * as Wire from "../shared/wire.js";

const TASK_LABEL = "brunel:ready";

function makeIssue(n: number): Wire.TaskIssue {
  return { number: n, title: `Issue ${n}`, body: "body", labels: [TASK_LABEL], repoUrl: "https://github.com/o/r", status: "pending" };
}

let taskManager: TaskManager;
let foremanWss: ForemanWss;

beforeEach(async () => {
  stubGithubIssues();
  Worker._reset();
  resetDb();
  taskManager = await createTestTaskManager("owner/repo");
  await taskManager.repo.activate();
  const server = http.createServer();
  foremanWss = new ForemanWss({ server, config: { ...defaultCfg, taskLabel: TASK_LABEL } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reconcile()", () => {
  it("is exposed on the ForemanWss instance", () => {
    expect(typeof foremanWss.reconcile).toBe("function");
  });

  it("does not assign a pending task when its blockersLoaded is false", async () => {
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    Worker.register("w1", fakeWs, fakeRepo());

    await Task.upsert("42", 42, "owner/repo", "T", "b", []);
    taskManager.trackIssue(42); // blockersLoaded defaults to false — NOT calling markBlockersLoaded
    await foremanWss.reconcile();

    expect(taskManager.isBlockersLoaded(42)).toBe(false);
    expect((await findTask("42"))?.status).toBe("pending");
    expect(fakeWs.send).not.toHaveBeenCalledWith(expect.stringContaining('"task_assigned"'));
  });

  it("assigns a pending task to an idle worker when blockersLoaded is true", async () => {
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    Worker.register("w1", fakeWs, fakeRepo("owner/repo", taskManager.repo.id, "active"));

    await Task.upsert("42", 42, "owner/repo", "T", "b", []);
    taskManager.trackIssue(42);
    taskManager.markBlockersLoaded(42);
    await foremanWss.reconcile();

    await new Promise((r) => setImmediate(r));

    const assigned = fakeWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).find((m: { type: string }) => m.type === "task_assigned");
    expect(assigned?.issue.comments).toEqual([STUB_WIRE_COMMENT]);
    expect((await findTask("42"))?.status).toBe("assigned");
    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
  });

  it("does NOT remove an assigned task (reconcile never deletes)", async () => {
    await Task.upsert("9", 9, "owner/repo", "T", "b", []);
    const t = await findTask("9");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    await t!.assign(Worker.register("worker-1", fakeWs, fakeRepo()));
    await foremanWss.reconcile();
    expect(await findTask("9")).toBeDefined();
    expect((await findTask("9"))?.status).toBe("assigned");
  });

  it("does NOT remove a complete task (reconcile never deletes)", async () => {
    await Task.upsert("9", 9, "owner/repo", "T", "b", []);
    const t = await findTask("9");
    await t!.complete();
    await foremanWss.reconcile();
    expect(await findTask("9")).toBeDefined();
    expect((await findTask("9"))?.status).toBe("complete");
  });
});

describe("issues/closed — task lifecycle", () => {
  it("marks an assigned task closed when its issue is closed", async () => {
    taskManager.trackIssue(142);
    taskManager.markBlockersLoaded(142);
    await Task.upsert("142", 142, "owner/repo", "T", "b", []);
    const t = await findTask("142");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    await t!.assign(Worker.register("worker-1", fakeWs, fakeRepo()));

    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "closed",
      issue: { number: 142, title: "T", body: "", labels: [] },
      repository: { full_name: "owner/repo" },
    });

    expect((await findTask("142"))?.status).toBe("closed");
  });

  it("leaves a complete task complete when its issue is closed again", async () => {
    taskManager.trackIssue(143);
    taskManager.markBlockersLoaded(143);
    await Task.upsert("143", 143, "owner/repo", "T", "b", []);
    const t = await findTask("143");
    await t!.complete();

    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "closed",
      issue: { number: 143, title: "T", body: "", labels: [] },
      repository: { full_name: "owner/repo" },
    });

    expect((await findTask("143"))?.status).toBe("complete");
  });

  it("deletes a pending task when its issue is closed and no worker is assigned", async () => {
    taskManager.trackIssue(144);
    taskManager.markBlockersLoaded(144);
    await Task.upsert("144", 144, "owner/repo", "T", "b", []);

    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "closed",
      issue: { number: 144, title: "T", body: "", labels: [] },
      repository: { full_name: "owner/repo" },
    });

    expect(await findTask("144")).toBeNull();
  });

  it("marks an assigned task closed when its issue is closed (preserved for worker)", async () => {
    taskManager.trackIssue(145);
    taskManager.markBlockersLoaded(145);
    await Task.upsert("145", 145, "owner/repo", "T", "b", []);
    const t = await findTask("145");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    await t!.assign(Worker.register("worker-1", fakeWs, fakeRepo()));

    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "closed",
      issue: { number: 145, title: "T", body: "", labels: [] },
      repository: { full_name: "owner/repo" },
    });

    expect((await findTask("145"))?.status).toBe("closed");
  });

  it("calls task.close for a pending task when its issue is closed", async () => {
    await Task.upsert("42", 42, "owner/repo", "T", "b", []);
    const spyClose = vi.spyOn(Task.prototype, "close");

    taskManager.trackIssue(42);
    taskManager.markBlockersLoaded(42);

    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "closed",
      issue: { number: 42, title: "T", body: "", labels: [] },
      repository: { full_name: "owner/repo" },
    });

    await new Promise((r) => setImmediate(r));
    expect(spyClose).toHaveBeenCalled();
  });
});

describe("startDepsLoad() error handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("task remains pending with blockersLoaded: false when dep fetch fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network error")));
    const depsLoad = vi.spyOn(taskManager, "fetchAndLoadDeps");

    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "labeled",
      label: { name: TASK_LABEL },
      issue: {
        number: 42,
        title: "Issue 42",
        body: "body",
        labels: [{ name: TASK_LABEL }],
      },
      repository: { full_name: "owner/repo", html_url: "https://github.com/o/r" },
    });

    expect(taskManager.isBlockersLoaded(42)).toBe(false);

    // deps_loaded isn't emitted on failure, so wait for the load itself to fail.
    await vi.waitFor(() => expect(depsLoad).toHaveBeenCalledWith(42, "body"));
    await expect(depsLoad.mock.results[0].value).rejects.toThrow();

    expect(taskManager.isBlockersLoaded(42)).toBe(false);
    expect((await findTask("42"))?.status).toBe("pending");
  });
});
