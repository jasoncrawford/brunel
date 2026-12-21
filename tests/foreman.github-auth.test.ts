/**
 * Tests for delivering bot GitHub credentials (installation tokens) to workers:
 * Worker.mintGithubAuth, task_assigned / hello_ack delivery, and the
 * request_github_token → github_token refresh exchange.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WorkerController } from "../src/foreman/controllers/worker-controller.js";
import { WorkerMessenger } from "../src/foreman/controllers/worker-messenger.js";
import { Worker } from "../src/foreman/models/worker.js";
import { GithubClient } from "../src/foreman/clients/github.js";
import { fakeRepo, resetDb, seedTask, seedWorker, createTestTaskManager, seedRepoWithInstallation } from "./helpers/task.js";
import * as utils from "../src/utils.js";
import type * as Wire from "../shared/wire.js";
import type { TaskManager } from "../src/foreman/models/task-manager.js";

const AUTH: Wire.GithubAuth = {
  token: "ghs_bot",
  expiresAt: "2026-12-20T21:00:00Z",
  bot: { login: "brunel-foreman[bot]", name: "brunel-foreman[bot]", email: "99+brunel-foreman[bot]@users.noreply.github.com" },
  supervisor: { login: "alice", name: "alice", email: "7+alice@users.noreply.github.com" },
};

function fakeWs() {
  return { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
}

function makeDeps() {
  const messenger = new WorkerMessenger({});
  const wss = new WorkerController({
    config: { taskLabel: "brunel:ready", workerSecret: undefined, pingIntervalMs: 1e9 },
    messenger,
  });
  const sendMsg = vi.spyOn(messenger, "send").mockImplementation(() => false);
  const sent = () => sendMsg.mock.calls.map(([, msg]) => msg as Wire.ForemanMessage);
  const ofType = <T extends Wire.ForemanMessage["type"]>(type: T) =>
    sent().filter((m): m is Extract<Wire.ForemanMessage, { type: T }> => m.type === type);
  return { wss, sendMsg, sent, ofType };
}

let taskManager: TaskManager;

beforeEach(async () => {
  Worker._reset();
  resetDb();
  taskManager = await createTestTaskManager();
  vi.spyOn(utils, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Worker.mintGithubAuth ──────────────────────────────────────────────────────

describe("Worker.mintGithubAuth", () => {
  it("returns undefined when the worker has no GitHub user (worker-secret auth)", async () => {
    const { repo } = await seedRepoWithInstallation("acme/one", 111);
    const worker = Worker.register("w1", fakeWs(), repo);
    expect(await worker.mintGithubAuth()).toBeUndefined();
  });

  it("returns undefined when the repo has no App installation", async () => {
    const worker = Worker.register("w1", fakeWs(), taskManager.repo, { githubUser: { login: "alice", id: 7 }, capabilities: ["github_app_auth"] });
    expect(await worker.mintGithubAuth()).toBeUndefined();
  });

  it("returns undefined without minting when the worker doesn't advertise github_app_auth (older worker)", async () => {
    const { repo } = await seedRepoWithInstallation("acme/four", 444);
    const mint = vi.spyOn(GithubClient.prototype, "mintWorkerToken").mockResolvedValue({ token: "ghs_bot", expiresAt: "2026-12-20T21:00:00Z" });
    const worker = Worker.register("w1", fakeWs(), repo, { githubUser: { login: "alice", id: 7 } });
    expect(await worker.mintGithubAuth()).toBeUndefined();
    expect(mint).not.toHaveBeenCalled();
  });

  it("mints a repo-scoped token and builds bot + supervisor identities", async () => {
    const { repo } = await seedRepoWithInstallation("acme/two", 222);
    const mint = vi.spyOn(GithubClient.prototype, "mintWorkerToken").mockResolvedValue({ token: "ghs_bot", expiresAt: "2026-12-20T21:00:00Z" });
    vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue({ login: "brunel-foreman[bot]", id: 99 });
    const worker = Worker.register("w1", fakeWs(), repo, { githubUser: { login: "alice", id: 7 }, capabilities: ["github_app_auth"] });

    expect(await worker.mintGithubAuth()).toEqual(AUTH);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("with recheckAccess, refuses once the supervising user has lost push access", async () => {
    const { repo } = await seedRepoWithInstallation("acme/three", 333);
    const mint = vi.spyOn(GithubClient.prototype, "mintWorkerToken").mockResolvedValue({ token: "ghs_bot", expiresAt: "2026-12-20T21:00:00Z" });
    vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue({ login: "brunel-foreman[bot]", id: 99 });
    const verify = vi.spyOn(GithubClient.prototype, "verifyPushAccess").mockResolvedValue(false);
    const worker = Worker.register("w1", fakeWs(), repo, { githubUser: { login: "alice", id: 7 }, capabilities: ["github_app_auth"] });

    await expect(worker.mintGithubAuth({ recheckAccess: true })).rejects.toThrow(/alice no longer has push access/);
    expect(verify).toHaveBeenCalledWith("alice");
    expect(mint).not.toHaveBeenCalled();
  });
});

// ── Delivery with task assignment ──────────────────────────────────────────────

describe("task_assigned carries githubAuth", () => {
  it("includes githubAuth when bot auth is available (claim)", async () => {
    await seedTask({ task_id: "10", issue_number: 10, repo_id: taskManager.repo.id });
    await taskManager.repo.activate();
    vi.spyOn(Worker.prototype, "mintGithubAuth").mockResolvedValue(AUTH);
    const { wss, ofType } = makeDeps();
    await wss.handleReservedHello("w1", fakeWs(), taskManager.repo);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const [assigned] = ofType("task_assigned");
    expect(assigned.githubAuth).toEqual(AUTH);
    expect(ofType("github_token")).toHaveLength(0);
  });

  it("omits githubAuth when bot auth does not apply", async () => {
    await seedTask({ task_id: "10", issue_number: 10, repo_id: taskManager.repo.id });
    await taskManager.repo.activate();
    const { wss, ofType } = makeDeps();
    await wss.handleReservedHello("w1", fakeWs(), taskManager.repo);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const [assigned] = ofType("task_assigned");
    expect(assigned).toBeDefined();
    expect(assigned.githubAuth).toBeUndefined();
    expect(ofType("github_token")).toHaveLength(0);
  });

  it("still assigns the task when minting fails, then sends a github_token error", async () => {
    await seedTask({ task_id: "10", issue_number: 10, repo_id: taskManager.repo.id });
    await taskManager.repo.activate();
    vi.spyOn(Worker.prototype, "mintGithubAuth").mockRejectedValue(new Error("App mint failed: 403"));
    const { wss, sent } = makeDeps();
    await wss.handleReservedHello("w1", fakeWs(), taskManager.repo);

    await wss.handleClaimTask("w1", fakeWs(), { type: "claim_task", workerId: "w1", taskId: "10" });

    const types = sent().map((m) => m.type);
    expect(types.indexOf("task_assigned")).toBeLessThan(types.indexOf("github_token"));
    const err = sent().find((m) => m.type === "github_token") as Extract<Wire.ForemanMessage, { type: "github_token" }>;
    expect(err.githubAuth).toBeUndefined();
    expect(err.error).toContain("403");
  });

  it("includes githubAuth on auto-assignment", async () => {
    const task = await seedTask({ task_id: "11", issue_number: 11, repo_id: taskManager.repo.id });
    vi.spyOn(Worker.prototype, "mintGithubAuth").mockResolvedValue(AUTH);
    const { wss, ofType } = makeDeps();
    await wss.handleReadyHello("w1", fakeWs(), taskManager.repo);
    const worker = Worker.fromRegistry("w1")!;
    vi.spyOn(taskManager, "assignIdleWorkers").mockResolvedValue([{ ok: true, task, worker }]);

    await wss.assignWork();

    expect(ofType("task_assigned")).toHaveLength(1);
    expect(ofType("task_assigned")[0].githubAuth).toEqual(AUTH);
  });

  it("includes githubAuth on revive with an active task", async () => {
    await seedWorker({ worker_id: "w1", repo_id: taskManager.repo.id });
    await seedTask({ task_id: "20", issue_number: 20, repo_id: taskManager.repo.id, worker_id: "w1", assigned_at: new Date().toISOString() });
    vi.spyOn(Worker.prototype, "mintGithubAuth").mockResolvedValue(AUTH);
    const { wss, ofType } = makeDeps();

    await wss.handleReviveHello("w1", fakeWs(), taskManager.repo);

    expect(ofType("task_assigned")[0].githubAuth).toEqual(AUTH);
  });
});

// ── Delivery on reconnect ──────────────────────────────────────────────────────

describe("hello_ack assigned carries githubAuth", () => {
  it("includes a fresh token when a worker reconnects to its task", async () => {
    await seedTask({ task_id: "10", issue_number: 10, repo_id: taskManager.repo.id, worker_id: "w1", assigned_at: new Date().toISOString() });
    vi.spyOn(Worker.prototype, "mintGithubAuth").mockResolvedValue(AUTH);
    const { wss, ofType } = makeDeps();

    await wss.handleAssignedHello("w1", "10", fakeWs(), fakeRepo("test/repo", taskManager.repo.id, "active"));

    const [ack] = ofType("hello_ack");
    expect(ack.status).toBe("assigned");
    expect(ack.githubAuth).toEqual(AUTH);
  });

  it("does not mint for ready hellos", async () => {
    const mint = vi.spyOn(Worker.prototype, "mintGithubAuth").mockResolvedValue(AUTH);
    const { wss, ofType } = makeDeps();
    await wss.handleReadyHello("w1", fakeWs(), taskManager.repo);
    expect(ofType("hello_ack")[0].githubAuth).toBeUndefined();
    expect(mint).not.toHaveBeenCalled();
  });
});

// ── request_github_token ───────────────────────────────────────────────────────

describe("handleRequestGithubToken", () => {
  async function assignedWorker(wss: WorkerController) {
    await seedTask({ task_id: "10", issue_number: 10, repo_id: taskManager.repo.id, worker_id: "w1", assigned_at: new Date().toISOString() });
    await wss.handleAssignedHello("w1", "10", fakeWs(), fakeRepo("test/repo", taskManager.repo.id, "active"));
  }

  it("replies with fresh credentials", async () => {
    const { wss, ofType } = makeDeps();
    await assignedWorker(wss);
    vi.spyOn(Worker.prototype, "mintGithubAuth").mockResolvedValue(AUTH);

    await wss.dispatch("w1", fakeWs(), { type: "request_github_token", workerId: "w1" });

    expect(ofType("github_token")).toEqual([{ type: "github_token", githubAuth: AUTH }]);
    expect(Worker.prototype.mintGithubAuth).toHaveBeenCalledWith({ recheckAccess: true });
  });

  it("replies with the failure reason when minting throws", async () => {
    const { wss, ofType } = makeDeps();
    await assignedWorker(wss);
    vi.spyOn(Worker.prototype, "mintGithubAuth").mockRejectedValue(new Error("installation suspended"));

    await wss.handleRequestGithubToken("w1");

    const [reply] = ofType("github_token");
    expect(reply.githubAuth).toBeUndefined();
    expect(reply.error).toContain("installation suspended");
  });

  it("replies with an explanation when bot auth is not available", async () => {
    const { wss, ofType } = makeDeps();
    await assignedWorker(wss);

    await wss.handleRequestGithubToken("w1");

    const [reply] = ofType("github_token");
    expect(reply.githubAuth).toBeUndefined();
    expect(reply.error).toMatch(/not available/i);
  });

  it("refuses when the worker has no task", async () => {
    const mint = vi.spyOn(Worker.prototype, "mintGithubAuth").mockResolvedValue(AUTH);
    const { wss, ofType } = makeDeps();
    await wss.handleReadyHello("w1", fakeWs(), taskManager.repo);

    await wss.handleRequestGithubToken("w1");

    expect(ofType("github_token")[0].error).toMatch(/no task/i);
    expect(mint).not.toHaveBeenCalled();
  });

  it("ignores requests from unregistered workers", async () => {
    const { wss, sent } = makeDeps();
    await wss.handleRequestGithubToken("ghost");
    expect(sent()).toHaveLength(0);
  });
});
