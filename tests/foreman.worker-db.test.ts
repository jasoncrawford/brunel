/**
 * Tests for Worker DB persistence behavior.
 * Verifies fire-and-forget writes to the workers table and the getDbRow() API.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Worker } from "../src/foreman/models/worker.js";
import { db } from "../src/foreman/clients/db-client.js";
import { fakeRepo, resetDb, createTestRepo, seedTask } from "./helpers/task.js";

function fakeWs() {
  return { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
}

beforeEach(async () => {
  Worker._reset();
  resetDb();
  await createTestRepo("owner/repo");
});

describe("Worker DB persistence", () => {
  it("register writes worker to DB with status ready", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    Worker.register("w1", fakeWs(), repo);
    await new Promise((r) => setTimeout(r, 20));
    const { data } = await (db.from as any)("workers")
      .select("*").eq("worker_id", "w1").maybeSingle();
    expect(data).toMatchObject({ worker_id: "w1", status: "ready", num_connections: 1 });
  });

  it("reconnect increments num_connections", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    Worker.register("w1", fakeWs(), repo);
    await new Promise((r) => setTimeout(r, 20));
    // Simulate server restart: clear runtime registry but keep DB
    Worker._reset();
    Worker.register("w1", fakeWs(), repo);
    await new Promise((r) => setTimeout(r, 20));
    const { data } = await (db.from as any)("workers")
      .select("*").eq("worker_id", "w1").maybeSingle();
    expect(data?.num_connections).toBe(2);
  });

  it("assign updates status to assigned and sets current_task_id", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    const w = Worker.register("w1", fakeWs(), repo);
    const task = { taskId: "42" } as any;
    w.assign(task);
    await new Promise((r) => setTimeout(r, 20));
    const { data } = await (db.from as any)("workers")
      .select("*").eq("worker_id", "w1").maybeSingle();
    expect(data?.status).toBe("assigned");
    expect(data?.current_task_id).toBe("42");
  });

  it("release updates status to ready and clears current_task_id", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    const w = Worker.register("w1", fakeWs(), repo);
    const task = { taskId: "42" } as any;
    w.assign(task);
    w.release();
    await new Promise((r) => setTimeout(r, 20));
    const { data } = await (db.from as any)("workers")
      .select("*").eq("worker_id", "w1").maybeSingle();
    expect(data?.status).toBe("ready");
    expect(data?.current_task_id).toBeNull();
  });

  it("markGone sets status disconnected and disconnected_at", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    const wWs = fakeWs();
    const w = Worker.register("w1", wWs, repo);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    await new Promise((r) => setTimeout(r, 20));
    const { data } = await (db.from as any)("workers")
      .select("*").eq("worker_id", "w1").maybeSingle();
    expect(data?.status).toBe("disconnected");
    expect(data?.disconnected_at).toBeTruthy();
  });

  it("remove sets goodbye_at and status disconnected", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    const w = Worker.register("w1", fakeWs(), repo);
    w.remove();
    await new Promise((r) => setTimeout(r, 20));
    const { data } = await (db.from as any)("workers")
      .select("*").eq("worker_id", "w1").maybeSingle();
    expect(data?.status).toBe("disconnected");
    expect(data?.goodbye_at).toBeTruthy();
  });

  it("Worker.get returns worker including repoFullName", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    Worker.register("w1", fakeWs(), repo);
    await new Promise((r) => setTimeout(r, 20));
    const worker = await Worker.get("w1");
    expect(worker).not.toBeNull();
    expect(worker?.workerId).toBe("w1");
    expect(worker?.repoFullName).toBe("owner/repo");
  });

  it("Worker.get returns null for unknown worker", async () => {
    const worker = await Worker.get("no-such-worker");
    expect(worker).toBeNull();
  });

  it("register persists version and protocol_version when provided", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    Worker.register("w-ver", fakeWs(), repo, { version: "0.1.0", protocolVersion: 1 });
    await vi.waitFor(async () => {
      const { data } = await (db.from as any)("workers")
        .select("*").eq("worker_id", "w-ver").maybeSingle();
      expect(data?.version).toBe("0.1.0");
      expect(data?.protocol_version).toBe(1);
    });
  });

  it("register persists null version and protocol_version when not provided", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    Worker.register("w-nover", fakeWs(), repo);
    await vi.waitFor(async () => {
      const { data } = await (db.from as any)("workers")
        .select("*").eq("worker_id", "w-nover").maybeSingle();
      expect(data?.version).toBeNull();
      expect(data?.protocol_version).toBeNull();
    });
  });

  it("reconnect updates version and protocol_version to latest values", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    Worker.register("w-recon-ver", fakeWs(), repo, { version: "0.0.9", protocolVersion: 1 });
    await vi.waitFor(async () => {
      const { data } = await (db.from as any)("workers")
        .select("*").eq("worker_id", "w-recon-ver").maybeSingle();
      expect(data?.version).toBe("0.0.9");
    });
    Worker._reset();
    Worker.register("w-recon-ver", fakeWs(), repo, { version: "0.1.0", protocolVersion: 1 });
    await vi.waitFor(async () => {
      const { data } = await (db.from as any)("workers")
        .select("*").eq("worker_id", "w-recon-ver").maybeSingle();
      expect(data?.version).toBe("0.1.0");
    });
  });

  it("allForDashboard includes in-memory connected workers", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    Worker.register("w1", fakeWs(), repo);
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).toContain("w1");
  });

  it("allForDashboard includes disconnected workers with assigned tasks from DB", async () => {
    await seedTask({ task_id: "db-w1-active", issue_number: 1001, repo_id: 1, worker_id: "w1" });
    const repo = fakeRepo("owner/repo", 1, "new");
    const wWs = fakeWs();
    const w = Worker.register("w1", wWs, repo);
    const task = { taskId: "db-w1-active" } as any;
    w.assign(task);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    Worker._reset(); // clear in-memory (simulate reconnect context)
    await new Promise((r) => setTimeout(r, 20));
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).toContain("w1");
    expect(result.find((w) => w.workerId === "w1")?.currentTaskId).toBe("db-w1-active");
  });

  it("allForDashboard only matches the task in the worker's own repo (issue #1320)", async () => {
    // Same taskId exists in another repo, assigned to w1 — but w1's own repo has no such task.
    await seedTask({ task_id: "38", issue_number: 38, repo_id: 2, worker_id: "w1" });
    const repo = fakeRepo("owner/repo", 1, "new");
    const wWs = fakeWs();
    const w = Worker.register("w1", wWs, repo);
    w.assign({ taskId: "38" } as any);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    Worker._reset();
    await new Promise((r) => setTimeout(r, 20));
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).not.toContain("w1");
  });

  it("allForDashboard does not include disconnected workers without tasks", async () => {
    const repo = fakeRepo("owner/repo", 1, "new");
    const w = Worker.register("w1", fakeWs(), repo);
    w.remove(); // clean disconnect, no task
    Worker._reset();
    await new Promise((r) => setTimeout(r, 20));
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).not.toContain("w1");
  });

  it("allForDashboard excludes disconnected workers whose task is complete", async () => {
    await seedTask({ task_id: "db-w1-done", issue_number: 1002, worker_id: "w1", completed_at: new Date().toISOString() });
    const repo = fakeRepo("owner/repo", 1, "new");
    const wWs = fakeWs();
    const w = Worker.register("w1", wWs, repo);
    w.assign({ taskId: "db-w1-done" } as any);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    Worker._reset();
    await new Promise((r) => setTimeout(r, 20));
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).not.toContain("w1");
  });

  it("allForDashboard excludes disconnected workers whose task is closed", async () => {
    await seedTask({ task_id: "db-w1-closed", issue_number: 1003, worker_id: "w1", issue_closed_at: new Date().toISOString() });
    const repo = fakeRepo("owner/repo", 1, "new");
    const wWs = fakeWs();
    const w = Worker.register("w1", wWs, repo);
    w.assign({ taskId: "db-w1-closed" } as any);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    Worker._reset();
    await new Promise((r) => setTimeout(r, 20));
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).not.toContain("w1");
  });

  it("allForDashboard excludes disconnected workers whose task is merged", async () => {
    await seedTask({ task_id: "db-w1-merged", issue_number: 1004, worker_id: "w1", pr_merged_at: new Date().toISOString() });
    const repo = fakeRepo("owner/repo", 1, "new");
    const wWs = fakeWs();
    const w = Worker.register("w1", wWs, repo);
    w.assign({ taskId: "db-w1-merged" } as any);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    Worker._reset();
    await new Promise((r) => setTimeout(r, 20));
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).not.toContain("w1");
  });

  it("allForDashboard excludes disconnected workers no longer the current worker for their task", async () => {
    await seedTask({ task_id: "db-w1-reassigned", issue_number: 1005, worker_id: "w2" });
    const repo = fakeRepo("owner/repo", 1, "new");
    const wWs = fakeWs();
    const w = Worker.register("w1", wWs, repo);
    w.assign({ taskId: "db-w1-reassigned" } as any);
    wWs.readyState = 3; // CLOSED
    w.markGone();
    Worker._reset();
    await new Promise((r) => setTimeout(r, 20));
    const result = await Worker.allForDashboard();
    expect(result.map((w) => w.workerId)).not.toContain("w1");
  });
});
