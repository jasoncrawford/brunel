/**
 * Self-event filtering: the agent acts as the GitHub App's bot, so comments and
 * reviews the bot posts must not be forwarded back to the worker as if a human
 * had written them — neither live (WebhookController.handleEvent) nor on
 * reconnect replay (WorkerController.replayMissedEvents).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { WebhookController } from "../src/foreman/controllers/webhook-controller.js";
import { WorkerController } from "../src/foreman/controllers/worker-controller.js";
import { WorkerMessenger } from "../src/foreman/controllers/worker-messenger.js";
import { Worker } from "../src/foreman/models/worker.js";
import { WebhookEvent } from "../src/foreman/models/webhook-event.js";
import { GithubClient } from "../src/foreman/clients/github.js";
import { resetDb, seedTask, seedWebhookEvent, createTestRepo, fakeRepo } from "./helpers/task.js";
import * as utils from "../src/utils.js";
import type { Repo } from "../src/foreman/models/repo.js";

const BOT = { login: "brunel-foreman[bot]", id: 99 };

function fakeWs() {
  return { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
}

function notifications(sendMsg: MockInstance<WorkerMessenger["send"]>) {
  return sendMsg.mock.calls
    .map(([, msg]) => msg as { type: string; event?: { name: string }; seqId?: number })
    .filter((m) => m.type === "event_notification");
}

let repo: Repo;

beforeEach(async () => {
  Worker._reset();
  resetDb();
  repo = await createTestRepo("owner/repo");
  vi.spyOn(utils, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── WebhookEvent.isFromAppBot ──────────────────────────────────────────────────

describe("WebhookEvent.isFromAppBot", () => {
  const evt = (name: string, sender: string) => WebhookEvent.fromIncoming("d", name, { sender: { login: sender } });

  it("is true for comments and reviews sent by the App's bot", async () => {
    vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue(BOT);
    for (const name of ["issue_comment", "pull_request_review", "pull_request_review_comment"]) {
      expect(await evt(name, BOT.login).isFromAppBot()).toBe(true);
    }
  });

  it("is false for other event types sent by the bot (e.g. the PR it opened, CI results)", async () => {
    vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue(BOT);
    expect(await evt("pull_request", BOT.login).isFromAppBot()).toBe(false);
    expect(await evt("check_suite", BOT.login).isFromAppBot()).toBe(false);
  });

  it("is false for other bots", async () => {
    vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue(BOT);
    expect(await evt("issue_comment", "dependabot[bot]").isFromAppBot()).toBe(false);
  });

  it("is false for humans without looking up the bot", async () => {
    const fetchBot = vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue(BOT);
    expect(await evt("issue_comment", "alice").isFromAppBot()).toBe(false);
    expect(fetchBot).not.toHaveBeenCalled();
  });

  it("is false when the bot can't be looked up (App not configured)", async () => {
    vi.spyOn(GithubClient, "fetchAppBot").mockRejectedValue(new Error("GitHub App credentials not configured"));
    expect(await evt("issue_comment", BOT.login).isFromAppBot()).toBe(false);
  });
});

// ── Live forwarding ────────────────────────────────────────────────────────────

describe("WebhookController.handleEvent — bot comments", () => {
  async function setup() {
    const task = await seedTask({ task_id: "42", issue_number: 42, repo_id: repo.id, worker_id: "w1", assigned_at: new Date().toISOString() });
    const worker = Worker.register("w1", fakeWs(), repo);
    worker.assign(task);
    const messenger = new WorkerMessenger({});
    const sendMsg = vi.spyOn(messenger, "send").mockImplementation(() => true);
    const controller = new WebhookController({ config: { taskLabel: "brunel:ready" }, messenger, assignWork: async () => {} });
    vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue(BOT);
    return { controller, sendMsg };
  }

  const comment = (sender: string) => ({
    action: "created",
    issue: { number: 42, labels: [] },
    comment: { body: "hello" },
    sender: { login: sender },
    repository: { full_name: "owner/repo" },
  });

  it("does not forward a comment the bot posted", async () => {
    const { controller, sendMsg } = await setup();
    await controller.handleEvent("d1", "issue_comment", comment(BOT.login));
    expect(notifications(sendMsg)).toHaveLength(0);
  });

  it("still logs the bot's comment to the DB", async () => {
    const { controller } = await setup();
    const logSpy = vi.spyOn(WebhookEvent, "log");
    await controller.handleEvent("d1", "issue_comment", comment(BOT.login));
    expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({ deliveryId: "d1", sender: BOT.login, taskId: "42" }));
  });

  it("forwards a human's comment", async () => {
    const { controller, sendMsg } = await setup();
    await controller.handleEvent("d2", "issue_comment", comment("alice"));
    expect(notifications(sendMsg)).toHaveLength(1);
  });
});

// ── Replay on reconnect ────────────────────────────────────────────────────────

describe("WorkerController replay — bot comments", () => {
  it("skips the bot's comments when replaying missed events", async () => {
    vi.spyOn(GithubClient, "fetchAppBot").mockResolvedValue(BOT);
    await seedTask({ task_id: "10", issue_number: 10, repo_id: repo.id, worker_id: "w1", assigned_at: new Date().toISOString() });
    await seedWebhookEvent({ id: 11, task_id: "10", repo_id: repo.id, event_name: "issue_comment", sender: BOT.login });
    await seedWebhookEvent({ id: 12, task_id: "10", repo_id: repo.id, event_name: "issue_comment", sender: "alice" });

    const messenger = new WorkerMessenger({});
    const sendMsg = vi.spyOn(messenger, "send").mockImplementation(() => false);
    const wss = new WorkerController({ config: { taskLabel: "brunel:ready", workerSecret: undefined, pingIntervalMs: 1e9 }, messenger });

    await wss.handleAssignedHello("w1", "10", fakeWs(), fakeRepo("owner/repo", repo.id), 10);

    expect(notifications(sendMsg).map((m) => m.seqId)).toEqual([12]);
  });
});
