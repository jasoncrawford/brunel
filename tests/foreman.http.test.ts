/**
 * Tests for the HTTP routes in new HttpServer.
 *
 * Verifies that Hono routing correctly handles:
 * - POST /webhook: GitHub webhook ingestion
 * - GET /: health check
 * - GET /api/log: log query
 * - GET /api/repos/:owner/:repo/tasks/:id[/events]: repo-scoped task + events query
 * - GET /api/workers/:id[/messages]: worker detail and messages query
 * - GET /api/repos, GET /api/repos/:owner/:repo/log: repo list and repo activity log
 * - JSON 500 when any API route's query fails
 * - 404 for unknown routes with no static build, and the SPA fallback with one
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Webhooks } from "@octokit/webhooks";
import { HttpServer } from "../src/foreman/servers/http-server.js";
import { Task } from "../src/foreman/models/task.js";
import { Repo } from "../src/foreman/models/repo.js";
import { Worker } from "../src/foreman/models/worker.js";
import { resetDb, createTestTaskManager, createTestRepo, seedRepoWithInstallation, seedWorker } from "./helpers/task.js";

vi.mock("../src/foreman/models/activity-log.js", () => ({
  queryActivityLog: vi.fn().mockResolvedValue([]),
}));

import { queryActivityLog } from "../src/foreman/models/activity-log.js";

// ── Helpers ────────────────────────────────────────────────────────────────────

function startServer(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function request(
  port: number,
  method: string,
  path: string,
  options: { body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; contentType: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "localhost", port, method, path, headers: options.headers ?? {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
            contentType: res.headers["content-type"],
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * A static root that never exists, so tests don't depend on whether this
 * checkout has a built dist/ (issue #1428).
 */
const NO_STATIC_ROOT = join(tmpdir(), "brunel-http-test-no-static-root");

/** Create a test HttpServer with a Webhooks instance and an onAny spy. */
function makeTestServer(): { webhooks: InstanceType<typeof Webhooks>; handler: ReturnType<typeof vi.fn>; server: http.Server } {
  const httpServer = new HttpServer({ staticRoot: NO_STATIC_ROOT });
  const handler = vi.fn();
  httpServer.webhooks.onAny(({ id, name, payload }) => {
    handler(id, name as string, payload);
  });
  return { webhooks: httpServer.webhooks, handler, server: httpServer.server };
}

// ── Test harness ───────────────────────────────────────────────────────────────

let server: http.Server;
let port: number;
let handler: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.mocked(queryActivityLog).mockResolvedValue([]);
  ({ server, handler } = makeTestServer());
  port = await startServer(server);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await stopServer(server);
});

// ── Tests ──────────────────────────────────────────────────────────────────────

describe("POST /webhook", () => {
  it("returns 400 when x-github-event header is missing", async () => {
    const res = await request(port, "POST", "/webhook", {
      body: JSON.stringify({ action: "labeled" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(400);
  });

  it("returns 200 and dispatches to webhook registry when x-github-event is present (no signature required)", async () => {
    const payload = { action: "labeled", issue: { number: 1 } };
    const res = await request(port, "POST", "/webhook", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "abc123",
      },
    });
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith("abc123", "issues", payload);
  });

  it("uses 'unknown' as delivery id when header is absent", async () => {
    const payload = { action: "opened" };
    await request(port, "POST", "/webhook", {
      body: JSON.stringify(payload),
      headers: { "x-github-event": "issues" },
    });
    expect(handler).toHaveBeenCalledWith("unknown", "issues", payload);
  });

  it("requires signature when webhookSecret is provided and returns 401 if missing", async () => {
    const s = new HttpServer({ webhookSecret: "mysecret" }).server;
    const p = await startServer(s);
    try {
      const res = await request(p, "POST", "/webhook", {
        body: JSON.stringify({ action: "labeled" }),
        headers: { "x-github-event": "issues" },
      });
      expect(res.status).toBe(401);
    } finally {
      await stopServer(s);
    }
  });

  it("accepts a valid signature when webhookSecret is provided and dispatches the event", async () => {
    const secret = "mysecret";
    const body = JSON.stringify({ action: "labeled", issue: { number: 1 } });
    const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
    const httpServer = new HttpServer({ webhookSecret: secret });
    const dispatched = vi.fn();
    httpServer.webhooks.onAny(({ name, payload }) => dispatched(name, payload));
    const p = await startServer(httpServer.server);
    try {
      const res = await request(p, "POST", "/webhook", {
        body,
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-github-delivery": "sig-test-1",
          "x-hub-signature-256": sig,
        },
      });
      expect(res.status).toBe(200);
      expect(dispatched).toHaveBeenCalledOnce();
    } finally {
      await stopServer(httpServer.server);
    }
  });
});

describe("GET /health", () => {
  it("returns 200 with a text/plain response", async () => {
    const res = await request(port, "GET", "/health");
    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/text\/plain/);
  });
});

describe("GET /api/log", () => {
  it("returns 200 with an empty JSON array when queryActivityLog returns empty", async () => {
    const res = await request(port, "GET", "/api/log");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it("returns log entries from queryActivityLog with default limit", async () => {
    const entries = [{ id: 1, summary: "test" }];
    vi.mocked(queryActivityLog).mockResolvedValue(entries as never);
    const res = await request(port, "GET", "/api/log");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(entries);
    expect(queryActivityLog).toHaveBeenCalledWith({ limit: 50 });
  });

  it("passes before cursor to queryActivityLog when provided", async () => {
    const before = "2024-06-01T12:00:00.000Z";
    vi.mocked(queryActivityLog).mockResolvedValue([]);
    const res = await request(port, "GET", `/api/log?before=${encodeURIComponent(before)}`);
    expect(res.status).toBe(200);
    expect(queryActivityLog).toHaveBeenCalledWith({ limit: 50, before });
  });
});

describe("GET /api/repos/:owner/:repo/tasks/:id", () => {
  afterEach(() => resetDb());

  it("returns 404 when task does not exist", async () => {
    resetDb();
    await createTestTaskManager();
    const res = await request(port, "GET", "/api/repos/test/repo/tasks/nonexistent");
    expect(res.status).toBe(404);
  });

  it("returns 404 when repo does not exist", async () => {
    resetDb();
    const res = await request(port, "GET", "/api/repos/no/such-repo/tasks/1");
    expect(res.status).toBe(404);
  });

  it("returns 200 with task data including stats for a completed task", async () => {
    resetDb();
    await createTestTaskManager();

    const t = await Task.upsert("http-t1", 9901, "test/repo", "Fix bug", "body", []);
    await t.complete({ inputTokens: 1000, outputTokens: 500, costUsd: 0.05 });

    const res = await request(port, "GET", "/api/repos/test/repo/tasks/http-t1");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      taskId: "http-t1",
      repo: "test/repo",
      status: "complete",
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0.05,
    });
  });

  it("returns the task from the requested repo when two repos share a task id (issue #1320)", async () => {
    resetDb();
    await createTestTaskManager("owner/repo-a");
    await createTestTaskManager("owner/repo-b");
    await Task.upsert("38", 38, "owner/repo-a", "Task A", "body", []);
    await Task.upsert("38", 38, "owner/repo-b", "Task B", "body", []);

    const resA = await request(port, "GET", "/api/repos/owner/repo-a/tasks/38");
    const resB = await request(port, "GET", "/api/repos/owner/repo-b/tasks/38");
    expect(JSON.parse(resA.body)).toMatchObject({ title: "Task A", repo: "owner/repo-a" });
    expect(JSON.parse(resB.body)).toMatchObject({ title: "Task B", repo: "owner/repo-b" });
  });

  it("no longer serves the unscoped /api/tasks/:id route", async () => {
    resetDb();
    const res = await request(port, "GET", "/api/tasks/42");
    expect(res.status).toBe(404);
  });

  it("no longer serves the unscoped /api/tasks/:id route when a static build exists", async () => {
    resetDb();
    await withStaticServer(async (staticPort) => {
      const res = await request(staticPort, "GET", "/api/tasks/42");
      expect(res.status).toBe(404);
      expect(res.body).not.toContain(SPA_MARKER);
    });
  });
});

describe("GET /api/repos/:owner/:repo/tasks/:id/events", () => {
  let task: Task;
  afterEach(() => resetDb());
  beforeEach(async () => {
    resetDb();
    await createTestTaskManager();
    task = await Task.upsert("42", 42, "test/repo", "Task", "body", []);
  });

  it("returns 404 when the task does not exist in that repo", async () => {
    await createTestTaskManager("other/repo");
    const res = await request(port, "GET", "/api/repos/other/repo/tasks/42/events");
    expect(res.status).toBe(404);
  });

  it("returns 200 with an empty JSON array when queryActivityLog returns empty", async () => {
    const res = await request(port, "GET", "/api/repos/test/repo/tasks/42/events");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it("returns task events from queryActivityLog with limit 50, scoped to the task's repo", async () => {
    const entries = [{ id: 1, taskId: "42" }];
    vi.mocked(queryActivityLog).mockResolvedValue(entries as never);
    const res = await request(port, "GET", "/api/repos/test/repo/tasks/42/events");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(entries);
    expect(queryActivityLog).toHaveBeenCalledWith({ task: expect.objectContaining({ taskId: "42", repoId: task.repoId }), limit: 50 });
  });

  it("passes before cursor to queryActivityLog for task events when provided", async () => {
    const before = "2024-06-01T12:00:00.000Z";
    vi.mocked(queryActivityLog).mockResolvedValue([]);
    const res = await request(port, "GET", `/api/repos/test/repo/tasks/42/events?before=${encodeURIComponent(before)}`);
    expect(res.status).toBe(200);
    expect(queryActivityLog).toHaveBeenCalledWith({ task: expect.objectContaining({ taskId: "42" }), limit: 50, before });
  });
});

describe("GET /api/workers/:id/messages", () => {
  it("returns 200 with an empty JSON array when queryActivityLog returns empty", async () => {
    const res = await request(port, "GET", "/api/workers/w1/messages");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it("returns worker messages from queryActivityLog with limit 50", async () => {
    const entries = [{ id: 1, workerId: "w1" }];
    vi.mocked(queryActivityLog).mockResolvedValue(entries as never);
    const res = await request(port, "GET", "/api/workers/w1/messages");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(entries);
    expect(queryActivityLog).toHaveBeenCalledWith({ workerId: "w1", limit: 50 });
  });

  it("passes before cursor to queryActivityLog for worker messages when provided", async () => {
    const before = "2024-06-01T12:00:00.000Z";
    vi.mocked(queryActivityLog).mockResolvedValue([]);
    const res = await request(port, "GET", `/api/workers/w1/messages?before=${encodeURIComponent(before)}`);
    expect(res.status).toBe(200);
    expect(queryActivityLog).toHaveBeenCalledWith({ workerId: "w1", limit: 50, before });
  });
});

describe("GET /api/tasks", () => {
  it("returns 200 with an empty JSON array when no taskManager is provided", async () => {
    const res = await request(port, "GET", "/api/tasks");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it("returns active tasks with derived status and date fields, excluding complete", async () => {
    resetDb();
    const tm = await createTestTaskManager();

    await Task.upsert("1", 1, "test/repo", "Pending bug", "Description", []);
    const t2 = await Task.upsert("2", 2, "test/repo", "Done bug", "Description", []);
    await t2.complete();

    const { server: s } = makeTestServer();
    const p = await startServer(s);
    try {
      const res = await request(p, "GET", "/api/tasks");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      // complete task is excluded by default
      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({
        taskId: "1",
        repo: "test/repo",
        status: "pending",
      });
      expect(body[0].assignedWorkerId).toBeUndefined();
      expect(body[0].completedAt).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      await stopServer(s);
    }
  });

  it("returns complete tasks when ?status=complete is requested", async () => {
    resetDb();
    const tm = await createTestTaskManager();

    const t = await Task.upsert("42", 42, "test/repo", "Fix bug", "Description", []);
    await t.complete();

    const { server: s } = makeTestServer();
    const p = await startServer(s);
    try {
      const res = await request(p, "GET", "/api/tasks?status=complete");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({ taskId: "42", status: "complete" });
    } finally {
      vi.restoreAllMocks();
      await stopServer(s);
    }
  });

  it("filters tasks by status in memory", async () => {
    resetDb();
    const tm = await createTestTaskManager();

    const t1 = await Task.upsert("1", 1, "test/repo", "T1", "b", []);
    await t1.complete();
    await Task.upsert("2", 2, "test/repo", "T2", "b", []);

    const { server: s } = makeTestServer();
    const p = await startServer(s);
    try {
      const res = await request(p, "GET", "/api/tasks?status=complete");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveLength(1);
      expect(body[0].taskId).toBe("1");
      expect(body[0].status).toBe("complete");
    } finally {
      vi.restoreAllMocks();
      await stopServer(s);
    }
  });
});

describe("GET /api/repos/:owner/:repo", () => {
  it("returns 404 when repo does not exist", async () => {
    resetDb();
    const { server: s } = makeTestServer();
    const p = await startServer(s);
    try {
      const res = await request(p, "GET", "/api/repos/owner/nonexistent");
      expect(res.status).toBe(404);
    } finally {
      await stopServer(s);
    }
  });

  it("returns repo with installation: null when no installation is linked", async () => {
    resetDb();
    await createTestRepo("owner/http-repo-1");
    const { server: s } = makeTestServer();
    const p = await startServer(s);
    try {
      const res = await request(p, "GET", "/api/repos/owner/http-repo-1");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toMatchObject({ fullName: "owner/http-repo-1", installation: null });
    } finally {
      await stopServer(s);
    }
  });

  it("returns repo with installation details when App is linked", async () => {
    resetDb();
    await seedRepoWithInstallation("owner/http-repo-2", 77001);
    const { server: s } = makeTestServer();
    const p = await startServer(s);
    try {
      const res = await request(p, "GET", "/api/repos/owner/http-repo-2");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toMatchObject({
        fullName: "owner/http-repo-2",
        installation: {
          accountLogin: "test-account",
          accountType: "Organization",
          githubId: 77001,
        },
      });
    } finally {
      await stopServer(s);
    }
  });
});

describe("GET /api/workers/:id", () => {
  it("returns 404 for a worker that has never connected", async () => {
    resetDb();
    const res = await request(port, "GET", "/api/workers/http-no-such-worker");
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not found" });
  });

  it("returns a disconnected worker from the DB", async () => {
    resetDb();
    const repo = await createTestRepo("owner/http-worker-repo");
    await seedWorker({ worker_id: "http-w1", repo_id: repo.id });
    const res = await request(port, "GET", "/api/workers/http-w1");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ workerId: "http-w1", status: "disconnected" });
  });
});

describe("GET /api/repos", () => {
  it("lists every known repo", async () => {
    resetDb();
    await createTestRepo("owner/http-list-a");
    await createTestRepo("owner/http-list-b");
    const res = await request(port, "GET", "/api/repos");
    expect(res.status).toBe(200);
    const names = (JSON.parse(res.body) as { fullName: string }[]).map((r) => r.fullName);
    expect(names).toEqual(expect.arrayContaining(["owner/http-list-a", "owner/http-list-b"]));
  });
});

describe("GET /api/repos/:owner/:repo/log", () => {
  it("queries the activity log for that repo with limit 50", async () => {
    resetDb();
    const repo = await createTestRepo("owner/http-log-repo");
    const entries = [{ kind: "event", id: 1 }];
    vi.mocked(queryActivityLog).mockResolvedValue(entries as never);
    const res = await request(port, "GET", "/api/repos/owner/http-log-repo/log");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(entries);
    expect(queryActivityLog).toHaveBeenLastCalledWith({ repoId: repo.id, limit: 50 });
  });

  it("passes the before cursor through", async () => {
    resetDb();
    const repo = await createTestRepo("owner/http-log-repo");
    const before = "2026-01-01T00:00:00.000Z";
    const res = await request(port, "GET", `/api/repos/owner/http-log-repo/log?before=${encodeURIComponent(before)}`);
    expect(res.status).toBe(200);
    expect(queryActivityLog).toHaveBeenLastCalledWith({ repoId: repo.id, limit: 50, before });
  });

  it("returns 404 when the repo does not exist", async () => {
    resetDb();
    const res = await request(port, "GET", "/api/repos/owner/no-such-repo/log");
    expect(res.status).toBe(404);
    expect(queryActivityLog).not.toHaveBeenCalled();
  });
});

describe("API errors", () => {
  // Every API route turns an unexpected failure into a JSON 500 rather than
  // dropping the connection or leaking the error.
  const failingModel = (): void => {
    vi.mocked(queryActivityLog).mockRejectedValue(new Error("db down"));
    vi.spyOn(Repo, "findByFullName").mockRejectedValue(new Error("db down"));
    vi.spyOn(Repo, "list").mockRejectedValue(new Error("db down"));
    vi.spyOn(Worker, "get").mockRejectedValue(new Error("db down"));
    vi.spyOn(Task, "list").mockRejectedValue(new Error("db down"));
  };

  it.each([
    "/api/log",
    "/api/repos/owner/repo/tasks/1",
    "/api/repos/owner/repo/tasks/1/events",
    "/api/workers/w1",
    "/api/workers/w1/messages",
    "/api/tasks",
    "/api/repos",
    "/api/repos/owner/repo",
    "/api/repos/owner/repo/log",
  ])("GET %s returns a JSON 500 and logs the error", async (path) => {
    failingModel();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await request(port, "GET", path);
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: "internal error" });
    expect(logSpy.mock.calls.flat().join("\n")).toMatch(/ERROR API query failed: .*db down/);
  });
});

describe("404 fallback", () => {
  it("returns 404 for unknown routes when no static build exists", async () => {
    const res = await request(port, "GET", "/nonexistent-route");
    expect(res.status).toBe(404);
  });
});

describe("static files (SPA)", () => {
  it("serves index.html for unknown non-API routes", async () => {
    await withStaticServer(async (staticPort) => {
      const res = await request(staticPort, "GET", "/repos/owner/repo/tasks/1");
      expect(res.status).toBe(200);
      expect(res.contentType).toContain("text/html");
      expect(res.body).toContain(SPA_MARKER);
    });
  });

  it("serves files that exist in the static root", async () => {
    await withStaticServer(async (staticPort) => {
      const res = await request(staticPort, "GET", "/app.js");
      expect(res.status).toBe(200);
      expect(res.contentType).toContain("application/javascript");
      expect(res.body).toBe("console.log('app');");
    });
  });

  it("returns 404 for unknown API routes instead of the SPA", async () => {
    await withStaticServer(async (staticPort) => {
      const res = await request(staticPort, "GET", "/api/no-such-endpoint");
      expect(res.status).toBe(404);
      expect(res.body).not.toContain(SPA_MARKER);
    });
  });
});

const SPA_MARKER = "brunel-test-spa";

/** Run `fn` against a server whose static root is a temporary SPA build. */
async function withStaticServer(fn: (port: number) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "brunel-http-test-dist-"));
  writeFileSync(join(root, "index.html"), `<html><body>${SPA_MARKER}<!-- __BRUNEL_CONFIG__ --></body></html>`);
  writeFileSync(join(root, "app.js"), "console.log('app');");
  const s = new HttpServer({ staticRoot: root }).server;
  try {
    await fn(await startServer(s));
  } finally {
    await stopServer(s);
    rmSync(root, { recursive: true, force: true });
  }
}
