import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert";
import http from "http";
import { WebSocket, WebSocketServer } from "ws";
import type { AddressInfo } from "net";
import { generateKeyPairSync } from "node:crypto";
import { Worker } from "../src/foreman/models/worker.js";
import { ForemanWss } from "../src/foreman/servers/wss.js";
import { TaskManager } from "../src/foreman/models/task-manager.js";
import { Task } from "../src/foreman/models/task.js";
import { WebhookEvent } from "../src/foreman/models/webhook-event.js";
import { Installation } from "../src/foreman/models/installation.js";
import { Repo } from "../src/foreman/models/repo.js";
import { fakeRepo, resetDb, createTestTaskManager, seedRepoWithInstallation, findTask } from "./helpers/task.js";
import { loadDefaultConfig, getConfig } from "../src/config.js";
const defaultCfg = await loadDefaultConfig();
import * as Wire from "../shared/wire.js";
import { ForemanMessage } from "../src/foreman/models/foreman-message.js";
import { waitUntil } from "./helpers/wait.js";
import { connectWorker, nextMsg, makeQueue, collectMessages, roundTrip, spyOnNextAssignPass, send, closeClient } from "./helpers/ws.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Send a `ready` worker_hello and consume both the hello_ack and the task_assigned
 * that follows it. Returns the queue so callers can keep reading later messages.
 */
async function helloAndAwaitAssignment(
  ws: WebSocket,
  workerId = "w1",
): Promise<{ next: () => Promise<Wire.ForemanMessage> }> {
  const q = makeQueue(ws);
  send(ws, { type: "worker_hello", repo: "owner/repo", workerId, status: "ready" });
  expect((await q.next()).type).toBe("hello_ack");
  expect((await q.next()).type).toBe("task_assigned");
  return q;
}

async function makeTask(tm: TaskManager, n: number) {
  const taskId = String(n);
  const title = `Issue ${n}`;
  const body = `Body of issue ${n}`;
  const labels: string[] = [];
  const repoSlug = "owner/repo";
  await Task.upsert(taskId, n, repoSlug, title, body, labels);
  tm.trackIssue(n);
  tm.markBlockersLoaded(n);
}

// ── Test harness ──────────────────────────────────────────────────────────────

let taskManager: TaskManager;
let httpServer: http.Server;
let wss: WebSocketServer;
let foremanWss: ForemanWss;
let port: number;
const openClients: WebSocket[] = [];

function connect(): Promise<WebSocket> {
  return connectWorker(port).then((ws) => { openClients.push(ws); return ws; });
}

beforeEach(async () => {
  Worker._reset();
  resetDb();
  // task_assigned now fetches issue comments via GithubClient; stub fetch so
  // auto-assignment never makes a real network call in unrelated tests.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => [] }));
  taskManager = await createTestTaskManager("owner/repo");
  await taskManager.repo.activate();
  httpServer = http.createServer();
  foremanWss = new ForemanWss({ server: httpServer, config: defaultCfg });
  ({ wss } = foremanWss);

  return new Promise<void>((resolve) => {
    httpServer.listen(0, () => {
      port = (httpServer.address() as AddressInfo).port;
      resolve();
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  return new Promise<void>((resolve) => {
    const clients = openClients.splice(0);
    const alive = clients.filter((c) => c.readyState !== WebSocket.CLOSED);
    if (alive.length === 0) {
      wss.close(() => httpServer.close(() => resolve()));
      return;
    }
    let pending = alive.length;
    for (const c of alive) {
      c.once("close", () => {
        if (--pending === 0) wss.close(() => httpServer.close(() => resolve()));
      });
      c.close();
    }
  });
});

// ── Scenarios ─────────────────────────────────────────────────────────────────

describe("foreman WebSocket protocol", () => {
  it("idle worker with no tasks receives no message", async () => {
    const ws = await connect();
    const received = collectMessages(ws);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await assignPass();
    await roundTrip(ws);
    expect(received).toEqual([expect.objectContaining({ type: "hello_ack", status: "ready" })]);
    expect(Worker.fromRegistry("w1")?.status).toBe("ready");
  });

  it("idle worker with pending task receives task_assigned", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q.next(); // hello_ack
    const msg = await q.next();
    assert(msg.type === "task_assigned");
    expect(msg.issue.number).toBe(1);
    expect(msg.taskId).toBe("1");
    expect((await findTask("1"))?.status).toBe("assigned");
    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
  });

  it("second idle worker gets no message when only task is already assigned", async () => {
    await makeTask(taskManager, 1);
    const ws1 = await connect();
    const ws2 = await connect();
    const q1 = makeQueue(ws1);
    send(ws1, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q1.next(); // hello_ack
    await q1.next(); // task_assigned
    const received2 = collectMessages(ws2);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w2", status: "ready" });
    await assignPass();
    await roundTrip(ws2);
    expect(received2).toEqual([expect.objectContaining({ type: "hello_ack", status: "ready" })]);
  });

  it("two idle workers: only one gets task_assigned when reconcile runs (no double-assignment)", async () => {
    const ws1 = await connect();
    const ws2 = await connect();
    const q1 = makeQueue(ws1);
    const q2 = makeQueue(ws2);
    send(ws1, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q1.next(); // hello_ack (no task yet)
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w2", status: "ready" });
    await q2.next(); // hello_ack (no task yet)

    await makeTask(taskManager, 42);
    await foremanWss.reconcile();

    const w1Status = Worker.fromRegistry("w1")?.status;
    const w2Status = Worker.fromRegistry("w2")?.status;
    const busyCount = [w1Status, w2Status].filter((s) => s === "assigned").length;
    expect(busyCount).toBe(1);

    const task = await findTask("42");
    expect(task?.status).toBe("assigned");
    expect(task?.workerId).toBeTruthy();
  });

  it("two concurrent reconcile() calls don't double-assign the same task (issue #577)", async () => {
    const ws1 = await connect();
    const ws2 = await connect();
    const q1 = makeQueue(ws1);
    const q2 = makeQueue(ws2);
    send(ws1, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q1.next(); // hello_ack (no task yet)
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w2", status: "ready" });
    await q2.next(); // hello_ack (no task yet)

    await makeTask(taskManager, 99);
    await Promise.all([foremanWss.reconcile(), foremanWss.reconcile()]);

    const w1Status = Worker.fromRegistry("w1")?.status;
    const w2Status = Worker.fromRegistry("w2")?.status;
    const busyCount = [w1Status, w2Status].filter((s) => s === "assigned").length;
    expect(busyCount).toBe(1);

    const task = await findTask("99");
    expect(task?.status).toBe("assigned");
    expect(task?.workerId).toBeTruthy();
  });

  it("task_complete completes task and assigns next task", async () => {
    await makeTask(taskManager, 1001);
    // eslint-disable-next-line brunel/no-fixed-sleeps -- spacing created_at timestamps so 1002 is newer
    await new Promise(r => setTimeout(r, 10));
    await makeTask(taskManager, 1002);
    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q.next(); // hello_ack
    const first = await q.next();
    assert(first.type === "task_assigned");
    expect(first.issue.number).toBe(1002);

    const second = q.next();
    send(ws, { type: "task_complete", workerId: "w1", taskId: "1002" });
    const msg = await second;
    assert(msg.type === "task_assigned");
    expect(msg.issue.number).toBe(1001);

    expect((await findTask("1002"))?.status).toBe("complete");
  });

  it("task_complete with no further tasks sends no message", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);
    const received = collectMessages(ws);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws, { type: "task_complete", workerId: "w1", taskId: "1" });
    await assignPass();
    await roundTrip(ws);
    expect(Worker.fromRegistry("w1")?.status).toBe("ready");
    expect((await findTask("1"))?.status).toBe("complete");
    expect(received).toEqual([]);
  });

  it("task_complete with stats persists token counts and cost on the task", async () => {
    await makeTask(taskManager, 3001);
    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q.next(); // hello_ack
    await q.next(); // task_assigned

    send(ws, { type: "task_complete", workerId: "w1", taskId: "3001", stats: { inputTokens: 1000, outputTokens: 500, costUsd: 0.05 } });
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "ready");

    const task = await findTask("3001");
    expect(task?.inputTokens).toBe(1000);
    expect(task?.outputTokens).toBe(500);
    expect(task?.costUsd).toBe(0.05);
  });

  it("worker reconnects as busy and reclaims its own task (no task_assigned sent)", async () => {
    await makeTask(taskManager, 1);
    const ws1 = await connect();
    const q1 = makeQueue(ws1);
    send(ws1, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q1.next(); // hello_ack
    await q1.next(); // task_assigned
    await closeClient(ws1);

    const ws2 = await connect();
    const received = collectMessages(ws2);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned" });
    await assignPass();
    await roundTrip(ws2);

    // Only the hello_ack: a task_assigned would reset the in-progress session.
    expect(received).toEqual([expect.objectContaining({ type: "hello_ack", status: "assigned" })]);
    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
    expect(Worker.fromRegistry("w1")?.currentTaskId).toBe("1");
    expect((await findTask("1"))?.status).toBe("assigned");
  });

  it("routeEvent sends event_notification to assigned worker", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    const q = await helloAndAwaitAssignment(ws);

    const reply = q.next();
    await foremanWss.webhookController.handleEvent("evt-1", "issue_comment", { issue: { number: 1 }, comment: { body: "hi" }, repository: { full_name: "owner/repo" } });
    const msg = await reply;
    assert(msg.type === "event_notification");
    expect(msg.taskId).toBe("1");
    expect(msg.event.name).toBe("issue_comment");
  });

  it("drops event silently when no worker is assigned — worker reads state fresh on assignment", async () => {
    await makeTask(taskManager, 1);
    await foremanWss.webhookController.handleEvent("evt-1", "issue_comment", { issue: { number: 1 }, repository: { full_name: "owner/repo" } });
    const t = await findTask("1");
    expect(t?.workerId).toBeNull();
    expect(t?.status).toBe("pending");
  });

  it("invalid JSON from worker does not crash the server", async () => {
    const ws = await connect();
    // Messages on a connection are handled in order, so the hello below is only
    // processed after the bad JSON has been.
    ws.send("not valid json {{{");
    const received = collectMessages(ws);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await assignPass();
    await roundTrip(ws);
    expect(received).toEqual([expect.objectContaining({ type: "hello_ack", status: "ready" })]);
  });

  it("only the task's original owner can reclaim it on reconnect", async () => {
    await makeTask(taskManager, 1);
    const wsA = await connect();
    const qA = makeQueue(wsA);
    send(wsA, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await qA.next(); // hello_ack
    await qA.next(); // task_assigned
    await closeClient(wsA);

    const wsB = await connect();
    const receivedB = collectMessages(wsB);
    const assignPassB = spyOnNextAssignPass(foremanWss.workerController);
    send(wsB, { type: "worker_hello", repo: "owner/repo", workerId: "worker-b", taskId: "1", status: "assigned" });
    await assignPassB();
    await roundTrip(wsB);
    // Task belongs to A, so B is told its task was cancelled and gets nothing else.
    expect(receivedB).toEqual([expect.objectContaining({ type: "hello_ack", status: "cancelled" })]);

    const wsA2 = await connect();
    const receivedA2 = collectMessages(wsA2);
    const assignPassA2 = spyOnNextAssignPass(foremanWss.workerController);
    send(wsA2, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", taskId: "1", status: "assigned" });
    await assignPassA2();
    await roundTrip(wsA2);
    expect(receivedA2).toEqual([expect.objectContaining({ type: "hello_ack", status: "assigned" })]);
    expect(Worker.fromRegistry("worker-a")?.status).toBe("assigned");
  });

  it("task_complete releases worker to idle", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);
    send(ws, { type: "task_complete", workerId: "w1", taskId: "1" });
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "ready");
    expect((await findTask("1"))?.status).toBe("complete");
  });

  it("worker reconnects as busy with its own completed taskId is allowed to reclaim (finalization)", async () => {
    await makeTask(taskManager, 1);
    const t = await findTask("1");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    const w1 = Worker.register("w1", fakeWs, fakeRepo());
    await t!.assign(w1);
    w1.remove(); // deregister so waitUntil below detects the real reconnect
    await t!.complete();

    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned" });
    await waitUntil(() => Worker.fromRegistry("w1") !== undefined);
    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
    expect(Worker.fromRegistry("w1")?.currentTaskId).toBe("1");
  });

  it("events are routed to the correct worker when multiple workers have different tasks", async () => {
    await makeTask(taskManager, 53);
    await makeTask(taskManager, 55);

    const wsA = await connect();
    const qA = makeQueue(wsA);
    send(wsA, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await qA.next(); // hello_ack
    const msgA = await qA.next();
    assert(msgA.type === "task_assigned");
    const taskA = msgA.issue.number;
    expect([53, 55]).toContain(taskA);

    const wsB = await connect();
    const qB = makeQueue(wsB);
    send(wsB, { type: "worker_hello", repo: "owner/repo", workerId: "worker-b", status: "ready" });
    await qB.next(); // hello_ack
    const msgB = await qB.next();
    assert(msgB.type === "task_assigned");
    const taskB = msgB.issue.number;
    expect([53, 55]).toContain(taskB);
    expect(taskA).not.toBe(taskB);

    const receivedA = collectMessages(wsA);
    const receivedB = collectMessages(wsB);

    // handleEvent resolves once the event has been forwarded, so a round trip
    // afterwards flushes everything it sent to either socket.
    await foremanWss.webhookController.handleEvent("evt-1", "issue_comment", { issue: { number: taskA }, comment: { body: "update" }, repository: { full_name: "owner/repo" } });
    await Promise.all([roundTrip(wsA), roundTrip(wsB)]);
    expect(receivedA).toEqual([expect.objectContaining({ type: "event_notification", taskId: String(taskA) })]);
    expect(receivedB).toEqual([]);

    await foremanWss.webhookController.handleEvent("evt-2", "issue_comment", { issue: { number: taskB }, comment: { body: "update" }, repository: { full_name: "owner/repo" } });
    await Promise.all([roundTrip(wsA), roundTrip(wsB)]);
    expect(receivedA).toHaveLength(1);
    expect(receivedB).toEqual([expect.objectContaining({ type: "event_notification", taskId: String(taskB) })]);
  });
});

describe("hello_ack handshake", () => {
  it("sends hello_ack with status idle when worker has no task", async () => {
    const ws = await connect();
    const ackPromise = nextMsg(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    const ack = await ackPromise;
    expect(ack).toMatchObject({ type: "hello_ack", workerId: "w1", status: "ready" });
  });

  it("sends hello_ack with status busy when worker reclaims its own task", async () => {
    await makeTask(taskManager, 1);
    const ws1 = await connect();
    const q1 = makeQueue(ws1);
    send(ws1, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    const first = await q1.next(); // hello_ack
    expect(first.type).toBe("hello_ack");
    await q1.next(); // task_assigned
    await closeClient(ws1);

    const ws2 = await connect();
    const ackPromise = nextMsg(ws2);
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned" });
    const ack = await ackPromise;
    expect(ack).toMatchObject({ type: "hello_ack", workerId: "w1", status: "assigned" });
  });

  it("sends hello_ack with status cancelled when task was taken by another worker", async () => {
    await makeTask(taskManager, 1);
    const wsA = await connect();
    const qA = makeQueue(wsA);
    send(wsA, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await qA.next(); // hello_ack
    await qA.next(); // task_assigned
    await closeClient(wsA);

    const wsB = await connect();
    const ackPromise = nextMsg(wsB);
    send(wsB, { type: "worker_hello", repo: "owner/repo", workerId: "worker-b", taskId: "1", status: "assigned" });
    const ack = await ackPromise;
    expect(ack).toMatchObject({ type: "hello_ack", workerId: "worker-b", status: "cancelled" });
    expect(Worker.fromRegistry("worker-b")?.status).toBe("ready");
  });

  it("worker reconnecting busy with nonexistent taskId receives cancelled status", async () => {
    const ws = await connect();
    const ackPromise = nextMsg(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "nonexistent", status: "assigned" });
    const ack = await ackPromise;
    expect(ack).toMatchObject({ type: "hello_ack", workerId: "w1", status: "cancelled" });
    expect(Worker.fromRegistry("w1")?.status).toBe("ready");
  });

  it("allows worker to reclaim task even if complete (issue closed, same worker)", async () => {
    await makeTask(taskManager, 1);
    const t = await findTask("1");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    await t!.assign(Worker.register("w1", fakeWs, fakeRepo()));
    await t!.complete();

    const ws = await connect();
    const ackPromise = nextMsg(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned" });
    const ack = await ackPromise;
    expect(ack).toMatchObject({ type: "hello_ack", workerId: "w1", status: "assigned" });
    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
    expect(Worker.fromRegistry("w1")?.currentTaskId).toBe("1");
  });

  it("cancels worker when task is assigned to a different worker", async () => {
    await makeTask(taskManager, 1);
    const t = await findTask("1");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    await t!.assign(Worker.register("w1", fakeWs, fakeRepo()));
    await t!.assign(Worker.register("w2", fakeWs, fakeRepo()));

    const ws = await connect();
    const ackPromise = nextMsg(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned" });
    const ack = await ackPromise;
    expect(ack).toMatchObject({ type: "hello_ack", workerId: "w1", status: "cancelled" });
    expect(Worker.fromRegistry("w1")?.status).toBe("ready");
  });

  it("replays missed events from DB after hello_ack on reclaim (when lastSeenEventSeqId provided)", async () => {
    await makeTask(taskManager, 1);
    const t = await findTask("1");
    const fakeWs2 = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    { const w = Worker.register("w1", fakeWs2, fakeRepo()); await t!.assign(w); w.assign(t!); fakeWs2.readyState = 3; w.markGone(); }
    vi.spyOn(WebhookEvent, "queryMissedFor").mockResolvedValue([
      WebhookEvent.fromIncoming("evt-1", "issue_comment", {}),
    ]);

    const ws = await connect();
    const messages: Wire.ForemanMessage[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned", lastSeenEventSeqId: 5 });
    await waitUntil(() => messages.length >= 2);
    expect(messages[0]).toMatchObject({ type: "hello_ack", status: "assigned" });
    expect(messages[1]).toMatchObject({ type: "event_notification" });
  });

  it("ignores task_complete from a worker that does not own the task", async () => {
    await makeTask(taskManager, 1);
    const wsA = await connect();
    const qA = makeQueue(wsA);
    send(wsA, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await qA.next(); // hello_ack
    await qA.next(); // task_assigned

    const wsB = await connect();
    send(wsB, { type: "worker_hello", repo: "owner/repo", workerId: "worker-b", status: "ready" });
    await nextMsg(wsB); // hello_ack (no task to assign)

    // The assign pass runs after the foreman has handled the task_complete.
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(wsB, { type: "task_complete", workerId: "worker-b", taskId: "1" });
    await assignPass();

    expect((await findTask("1"))?.status).toBe("assigned");
    expect((await findTask("1"))?.workerId).toBe("worker-a");
  });
});

describe("dependency-aware task assignment", () => {
  it("idle worker gets no message when the only pending task is blocked", async () => {
    await makeTask(taskManager, 42);
    taskManager.setIssueOpenState(10, true); // blocker is open
    taskManager.setBlockers(42, [10]);

    const ws = await connect();
    const received = collectMessages(ws);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await assignPass();
    await roundTrip(ws);

    // Assert on the whole list so a failure shows which message arrived.
    expect(received).toEqual([expect.objectContaining({ type: "hello_ack" })]);
    expect((await findTask("42"))?.workerId).toBeFalsy();
  });

  it("idle worker gets task_assigned when task has no open blockers", async () => {
    await makeTask(taskManager, 42);
    taskManager.setBlockers(42, [10]);
    // openIssues does NOT contain 10 — blocker is closed

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q.next(); // hello_ack
    const msg = await q.next();
    expect(msg.type).toBe("task_assigned");
  });

  it("issues/closed event unblocks a waiting task and sends task_assigned to idle worker", async () => {
    await makeTask(taskManager, 42);
    taskManager.setIssueOpenState(10, true);
    taskManager.setBlockers(42, [10]);

    const ws = await connect();
    const ackP = nextMsg(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await ackP; // hello_ack (no task yet — task is blocked)

    const reply = nextMsg(ws);
    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "closed",
      issue: { number: 10, title: "Blocker", body: "", labels: [] },
      repository: { full_name: "owner/repo" },
    });
    expect(await reply).toMatchObject({ type: "task_assigned", taskId: "42" });
  });

  it("issues/reopened re-blocks subsequent task assignments", async () => {
    await makeTask(taskManager, 43);
    taskManager.setBlockers(43, [10]);

    await foremanWss.webhookController.handleEvent("evt-1", "issues", {
      action: "reopened",
      issue: { number: 10, title: "Blocker", body: "", labels: [] },
      repository: { full_name: "owner/repo" },
    });

    const ws = await connect();
    const received = collectMessages(ws);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await assignPass();
    await roundTrip(ws);
    expect(received).toEqual([expect.objectContaining({ type: "hello_ack", status: "ready" })]);
  });

  it("worker gets first unblocked task when queue has mixed blocked/unblocked tasks", async () => {
    await makeTask(taskManager, 1); // blocked
    await makeTask(taskManager, 2); // unblocked
    taskManager.setIssueOpenState(99, true);
    taskManager.setBlockers(1, [99]);

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q.next(); // hello_ack
    const msg = await q.next();
    expect(msg.type).toBe("task_assigned");
    if (msg.type === "task_assigned") expect(msg.issue.number).toBe(2);
  });
});

describe("worker secret enforcement", () => {
  async function makeSecretServer(secret: string): Promise<{ server: http.Server; secretWss: WebSocketServer; port: number }> {
    const server = http.createServer();
    const tm = await createTestTaskManager();
    const { wss: secretWss } = new ForemanWss({ server, config: { ...defaultCfg, workerSecret: secret } });
    const p = await new Promise<number>((r) => server.listen(0, () => r((server.address() as AddressInfo).port)));
    return { server, secretWss, port: p };
  }

  it("rejects worker_hello with wrong secret when workerSecret is configured", async () => {
    const { server, secretWss, port } = await makeSecretServer("correct-secret");
    const ws = await connectWorker(port);
    try {
      send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready", workerSecret: "wrong" });
      const msg = await nextMsg(ws);
      expect(msg.type).toBe("foreman_error");
      if (msg.type === "foreman_error") expect(msg.fatal).toBe(true);
      expect(Worker.fromRegistry("w1")).toBeUndefined();
    } finally {
      await closeClient(ws);
      await new Promise<void>((r) => secretWss.close(() => server.close(() => r())));
    }
  });

  it("accepts worker_hello with correct secret", async () => {
    const { server, secretWss, port } = await makeSecretServer("correct-secret");
    try {
      const ws = await connectWorker(port);
      try {
        send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready", workerSecret: "correct-secret" });
        const msg = await nextMsg(ws);
        expect(msg).toMatchObject({ type: "hello_ack", status: "ready" });
        expect(Worker.fromRegistry("w1")?.status).toBe("ready");
      } finally {
        await closeClient(ws);
      }
    } finally {
      await new Promise<void>((r) => secretWss.close(() => server.close(() => r())));
    }
  });

  it("accepts any worker when workerSecret is not configured", async () => {
    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "ready");
    expect(Worker.fromRegistry("w1")?.status).toBe("ready");
  });
});

describe("worker_hello — repo validation", () => {
  it("sends fatal foreman_error and does not register worker when repo field is missing", async () => {
    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", workerId: "w1", status: "ready" } as any);
    const msg = await q.next();
    expect(msg.type).toBe("foreman_error");
    assert(msg.type === "foreman_error");
    expect(msg.fatal).toBe(true);
    // Worker must not be registered — no repo means the foreman rejected the hello.
    expect(Worker.fromRegistry("w1")).toBeUndefined();
  });
});

describe("worker WebSocket connection", () => {
  it("detaches its deps_loaded listener from TaskManager.events when the wss closes", async () => {
    const server = http.createServer();
    const before = TaskManager.events.listenerCount("deps_loaded");
    const { wss } = new ForemanWss({ server, config: defaultCfg });
    expect(TaskManager.events.listenerCount("deps_loaded")).toBe(before + 1);
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    expect(TaskManager.events.listenerCount("deps_loaded")).toBe(before);
  });

  it("worker client connects to foreman successfully", async () => {
    const server = http.createServer();
    const tm = await createTestTaskManager();
    const { wss, workerController } = new ForemanWss({ server, config: defaultCfg });
    const testPort = await new Promise<number>((resolve) => {
      server.listen(0, () => resolve((server.address() as AddressInfo).port));
    });

    const ws = new WebSocket(`ws://localhost:${testPort}/worker`);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });

    const received = collectMessages(ws);
    const assignPass = spyOnNextAssignPass(workerController);
    ws.send(JSON.stringify({ type: "worker_hello", repo: "owner/repo", workerId: "test-worker-id", status: "ready" }));
    await assignPass();
    await roundTrip(ws);
    expect(received).toEqual([expect.objectContaining({ type: "hello_ack", status: "ready" })]);

    ws.close();
    await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
  });

  it("foreman rejects connections not at /worker path (regression guard)", async () => {
    const server = http.createServer();
    const tm = await createTestTaskManager();
    const { wss } = new ForemanWss({ server, config: defaultCfg });
    const testPort = await new Promise<number>((resolve) => {
      server.listen(0, () => resolve((server.address() as AddressInfo).port));
    });

    const ws = new WebSocket(`ws://localhost:${testPort}`);
    await expect(
      new Promise<void>((resolve, reject) => {
        ws.on("open", resolve);
        ws.on("error", reject);
      })
    ).rejects.toThrow();

    await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
  });
});

describe("worker disconnect DB logging", () => {
  it("calls ForemanMessage.log with worker_disconnected when a registered worker disconnects", async () => {
    const logSpy = vi.spyOn(ForemanMessage, "log").mockResolvedValue(undefined);

    const server = http.createServer();
    const localTm = await createTestTaskManager();
    const { wss: testWss } = new ForemanWss({ server, config: defaultCfg });
    const testPort = await new Promise<number>((r) => server.listen(0, () => r((server.address() as AddressInfo).port)));

    const ws = new WebSocket(`ws://localhost:${testPort}/worker`);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "worker_hello", repo: "owner/repo", workerId: "w-disc-1", status: "ready" }));
    await waitUntil(() => !!Worker.fromRegistry("w-disc-1"));

    await new Promise<void>((resolve) => {
      ws.once("close", resolve);
      ws.close();
    });
    await waitUntil(() => logSpy.mock.calls.some((c) => c[0].msgType === "worker_disconnected"));

    const calls = logSpy.mock.calls;
    const disconnectCall = calls.find((c) => c[0].msgType === "worker_disconnected");
    expect(disconnectCall).toBeDefined();
    expect(disconnectCall![0]).toMatchObject({
      direction: "received",
      workerId: "w-disc-1",
      taskId: null,
      msgType: "worker_disconnected",
    });
    expect(typeof disconnectCall![0].payload.code).toBe("number");

    await new Promise<void>((r) => testWss.close(() => server.close(() => r())));
  });

  it("includes the current taskId in the disconnect event when worker had an active task", async () => {
    const logSpy = vi.spyOn(ForemanMessage, "log").mockResolvedValue(undefined);

    await Task.upsert("42", 42, "owner/repo", "Some task", "Body", []);
    taskManager.trackIssue(42);
    taskManager.markBlockersLoaded(42);

    const server = http.createServer();
    const { wss: testWss } = new ForemanWss({ server, config: defaultCfg });
    const testPort = await new Promise<number>((r) => server.listen(0, () => r((server.address() as AddressInfo).port)));

    const ws = new WebSocket(`ws://localhost:${testPort}/worker`);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "worker_hello", repo: "owner/repo", workerId: "w-disc-2", status: "ready" }));
    // Wait for task_assigned reply (after hello_ack)
    await new Promise<void>((resolve) => {
      let count = 0;
      ws.on("message", () => { count++; if (count >= 2) resolve(); });
    });

    await new Promise<void>((resolve) => {
      ws.once("close", resolve);
      ws.close();
    });
    await waitUntil(() => logSpy.mock.calls.some((c) => c[0].msgType === "worker_disconnected"));

    const calls = logSpy.mock.calls;
    const disconnectCall = calls.find((c) => c[0].msgType === "worker_disconnected");
    expect(disconnectCall).toBeDefined();
    expect(disconnectCall![0].taskId).toBe("42");

    await new Promise<void>((r) => testWss.close(() => server.close(() => r())));
  });
});

describe("disconnected worker state", () => {
  it("worker with active task is marked disconnected (not removed) on close", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);

    await closeClient(ws);
    // Wait for the close handler, not just the status (which reads "disconnected" as soon as the socket closes).
    await waitUntil(() => !!Worker.fromRegistry("w1")?.disconnectedAt);

    const entry = Worker.fromRegistry("w1");
    expect(entry).toBeDefined();
    expect(entry!.status).toBe("disconnected");
    expect(entry!.currentTaskId).toBe("1");
    expect((await findTask("1"))?.status).toBe("assigned");
  });

  it("idle worker is removed from registry on close", async () => {
    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await waitUntil(() => !!Worker.fromRegistry("w1"));

    await closeClient(ws);
    await waitUntil(() => !Worker.fromRegistry("w1"));

    expect(Worker.fromRegistry("w1")).toBeUndefined();
  });

  it("drops event (no queue) when assigned worker is disconnected — DB replay covers it on reconnect", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);

    await closeClient(ws);
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "disconnected");

    await foremanWss.webhookController.handleEvent("evt-1", "issue_comment", { issue: { number: 1 }, comment: { body: "hi" }, repository: { full_name: "owner/repo" } });

    const t = await findTask("1");
    expect(t?.status).toBe("assigned");
  });

  it("reconnecting worker (busy) from disconnected state reclaims the task", async () => {
    await makeTask(taskManager, 1);
    const ws1 = await connect();
    await helloAndAwaitAssignment(ws1);

    await closeClient(ws1);
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "disconnected");

    const ws2 = await connect();
    const q2 = makeQueue(ws2);
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned" });
    const ack = await q2.next(); // hello_ack
    expect(ack.type).toBe("hello_ack");
    if (ack.type === "hello_ack") expect(ack.status).toBe("assigned");

    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
    expect((await findTask("1"))?.status).toBe("assigned");
    // missed events are replayed from DB via queryMissedFor on reconnect;
    // that path is covered by DB integration tests
  });

  it("reconnecting worker (idle) from disconnected state reverts task to pending", async () => {
    await makeTask(taskManager, 1);
    const ws1 = await connect();
    send(ws1, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await nextMsg(ws1); // hello_ack (task is assigned server-side regardless)

    await closeClient(ws1);
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "disconnected");

    const ws2 = await connect();
    const q2 = makeQueue(ws2);
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q2.next(); // hello_ack
    const msg = await q2.next();
    expect(msg.type).toBe("task_assigned");
    if (msg.type === "task_assigned") expect(msg.taskId).toBe("1");

    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
    expect((await findTask("1"))?.status).toBe("assigned");
    expect((await findTask("1"))?.workerId).toBe("w1");
  });

  it("a different idle worker can pick up the reverted task when disconnected worker reconnects as idle", async () => {
    await makeTask(taskManager, 1);

    const wsA = await connect();
    send(wsA, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await nextMsg(wsA); // hello_ack (task is assigned server-side regardless)

    await closeClient(wsA);
    await waitUntil(() => Worker.fromRegistry("worker-a")?.status === "disconnected");

    const wsB = await connect();
    const ackPB = nextMsg(wsB);
    send(wsB, { type: "worker_hello", repo: "owner/repo", workerId: "worker-b", status: "ready" });
    await ackPB; // hello_ack (no task available yet — assigned to disconnected worker-a)

    const wsA2 = await connect();
    const qA2 = makeQueue(wsA2);
    send(wsA2, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await qA2.next(); // hello_ack
    const msg = await qA2.next();
    expect(msg.type).toBe("task_assigned");
    expect((await findTask("1"))?.status).toBe("assigned");
  });
});

describe("worker_goodbye", () => {
  it("removes worker from registry and reverts task to pending", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);

    send(ws, { type: "worker_goodbye", workerId: "w1", taskId: "1" });
    await waitUntil(() => !Worker.fromRegistry("w1"));

    expect(Worker.fromRegistry("w1")).toBeUndefined();
    expect((await findTask("1"))?.status).toBe("pending");
  });

  it("removes idle worker from registry when goodbye has no taskId", async () => {
    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await waitUntil(() => !!Worker.fromRegistry("w1"));

    send(ws, { type: "worker_goodbye", workerId: "w1" });
    await waitUntil(() => !Worker.fromRegistry("w1"));

    expect(Worker.fromRegistry("w1")).toBeUndefined();
  });

  it("reverts the worker's current task when goodbye has no taskId", async () => {
    // The worker may say goodbye before it receives a task_assigned the foreman already sent.
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);

    send(ws, { type: "worker_goodbye", workerId: "w1" });
    await waitUntil(() => !Worker.fromRegistry("w1"));

    expect((await findTask("1"))?.status).toBe("pending");
  });

  it("does not complete the worker's current task when goodbye has task_complete but no taskId", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);

    send(ws, { type: "worker_goodbye", workerId: "w1", task_complete: true });
    await waitUntil(() => !Worker.fromRegistry("w1"));

    expect((await findTask("1"))?.status).toBe("pending");
  });

  it("reverted task is immediately assigned to a waiting idle worker", async () => {
    await makeTask(taskManager, 1);

    const wsA = await connect();
    const qA = makeQueue(wsA);
    send(wsA, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await qA.next(); // hello_ack
    await qA.next(); // task_assigned

    const wsB = await connect();
    const ackPB = nextMsg(wsB);
    send(wsB, { type: "worker_hello", repo: "owner/repo", workerId: "worker-b", status: "ready" });
    await ackPB; // hello_ack (no task — still assigned to worker-a)

    const replyB = nextMsg(wsB);
    send(wsA, { type: "worker_goodbye", workerId: "worker-a", taskId: "1" });
    const msg = await replyB;
    expect(msg.type).toBe("task_assigned");
    if (msg.type === "task_assigned") expect(msg.taskId).toBe("1");

    expect(Worker.fromRegistry("worker-a")).toBeUndefined();
    expect((await findTask("1"))?.status).toBe("assigned");
    expect((await findTask("1"))?.workerId).toBe("worker-b");
  });
});

describe("worker disconnects during hello handshake", () => {
  /** Delay Repo.findOrCreate until the returned release() is called. */
  function delayRepoLookup(): { release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const original = Repo.findOrCreate.bind(Repo);
    vi.spyOn(Repo, "findOrCreate").mockImplementation(async (fullName: string) => {
      await gate;
      return original(fullName);
    });
    return { release };
  }

  it("goodbye sent right after hello removes the worker and no task is assigned", async () => {
    await makeTask(taskManager, 1);
    const { release } = delayRepoLookup();
    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    send(ws, { type: "worker_goodbye", workerId: "w1" });
    // The foreman receives the ping after both messages, so once the pong is
    // back, both are queued behind the delayed repo lookup.
    await roundTrip(ws);
    const assignWork = vi.spyOn(foremanWss.workerController, "assignWork");
    release();

    expect((await q.next()).type).toBe("hello_ack");
    // Each message is followed by an assign pass; wait for both to finish.
    await vi.waitFor(() => expect(assignWork).toHaveBeenCalledTimes(2));
    await Promise.all(assignWork.mock.results.map((r) => r.value));
    expect(Worker.fromRegistry("w1")).toBeUndefined();
    expect((await findTask("1"))?.status).toBe("pending");
  });

  it("socket closed during hello leaves no worker registered and no task assigned", async () => {
    await makeTask(taskManager, 1);
    const { release } = delayRepoLookup();
    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    send(ws, { type: "worker_goodbye", workerId: "w1" });
    await closeClient(ws);
    // Wait for the server side to see the close before letting the hello finish.
    await waitUntil(() => wss.clients.size === 0);
    const assignWork = vi.spyOn(foremanWss.workerController, "assignWork");
    release();

    // Each message is followed by an assign pass; wait for both to finish.
    await vi.waitFor(() => expect(assignWork).toHaveBeenCalledTimes(2));
    await Promise.all(assignWork.mock.results.map((r) => r.value));
    expect(Worker.fromRegistry("w1")).toBeUndefined();
    expect((await findTask("1"))?.status).toBe("pending");
  });
});

describe("worker_goodbye — revert persistence", () => {
  it("calls task.revert when goodbye carries a taskId", async () => {
    await makeTask(taskManager, 1);
    // Wait for the task to be created and get the spy-equipped task
    const t = await findTask("1");
    const spyRevert = vi.spyOn(t!, "revert");

    // Also spy on Task.getByRepoTaskId to return our spy-equipped task
    vi.spyOn(Task, "getByRepoTaskId").mockImplementation(async (_repoId, id) => {
      if (id === "1") return t!;
      return null;
    });

    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "assigned");

    send(ws, { type: "worker_goodbye", workerId: "w1", taskId: "1" });
    await waitUntil(() => Worker.fromRegistry("w1") === undefined);

    expect(spyRevert).toHaveBeenCalled();
  });

  it("does not call task.revert when goodbye has no taskId", async () => {
    const spyGet = vi.spyOn(Task, "getByRepoTaskId");

    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await waitUntil(() => Worker.fromRegistry("w1") !== undefined);

    send(ws, { type: "worker_goodbye", workerId: "w1" });
    await waitUntil(() => Worker.fromRegistry("w1") === undefined);

    // Task.getByRepoTaskId should not be called for goodbye without taskId
    expect(spyGet).not.toHaveBeenCalled();
  });
});

describe("worker_goodbye with task_complete: true", () => {
  it("marks the task complete instead of reverting it to pending", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);

    send(ws, { type: "worker_goodbye", workerId: "w1", taskId: "1", task_complete: true });
    await waitUntil(() => !Worker.fromRegistry("w1"));

    expect(Worker.fromRegistry("w1")).toBeUndefined();
    expect((await findTask("1"))?.status).toBe("complete");
  });

  it("persists stats when task_complete: true with stats provided", async () => {
    await makeTask(taskManager, 1);
    const ws = await connect();
    await helloAndAwaitAssignment(ws);

    send(ws, { type: "worker_goodbye", workerId: "w1", taskId: "1", task_complete: true, stats: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 } });
    await waitUntil(() => !Worker.fromRegistry("w1"));

    const task = await findTask("1");
    expect(task?.status).toBe("complete");
    expect(task?.inputTokens).toBe(100);
    expect(task?.outputTokens).toBe(50);
    expect(task?.costUsd).toBe(0.01);
  });

  it("does not assign a new task to the completing worker (never enters idle pool)", async () => {
    await makeTask(taskManager, 1001);
    // eslint-disable-next-line brunel/no-fixed-sleeps -- spacing created_at timestamps so 1002 is newer
    await new Promise(r => setTimeout(r, 10));
    await makeTask(taskManager, 1002);

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await q.next(); // hello_ack
    await q.next(); // task_assigned (task 1002, most recent)

    const received = collectMessages(ws);
    const assignPass = spyOnNextAssignPass(foremanWss.workerController);
    send(ws, { type: "worker_goodbye", workerId: "w1", taskId: "1002", task_complete: true });
    await assignPass();
    await roundTrip(ws);
    // No second task_assigned: the completing worker never enters the idle pool.
    expect(received).toEqual([]);
    expect(Worker.fromRegistry("w1")).toBeUndefined();
  });

  it("calls task.complete when goodbye carries task_complete: true", async () => {
    await makeTask(taskManager, 1);
    const t = await findTask("1");
    const spyComplete = vi.spyOn(t!, "complete");
    vi.spyOn(Task, "getByRepoTaskId").mockImplementation(async (_repoId, id) => {
      if (id === "1") return t!;
      return null;
    });

    const ws = await connect();
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    await waitUntil(() => Worker.fromRegistry("w1")?.status === "assigned");

    send(ws, { type: "worker_goodbye", workerId: "w1", taskId: "1", task_complete: true });
    await waitUntil(() => Worker.fromRegistry("w1") === undefined);

    expect(spyComplete).toHaveBeenCalled();
  });
});

describe("issues/closed — close persistence", () => {
  it("calls task.close when an issue is closed while a worker is active", async () => {
    await Task.upsert("1", 1, "test/repo", "T", "b", []);
    const t = await findTask("1");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    await t!.assign(Worker.register("w1", fakeWs, fakeRepo()));
    const spyClose = vi.spyOn(t!, "close");
    vi.spyOn(Task, "getByRepoIssue").mockResolvedValue(t!);

    taskManager.trackIssue(1);
    taskManager.markBlockersLoaded(1);

    await foremanWss.webhookController.handleEvent("evt-1", "issues", { action: "closed", issue: { number: 1, title: "T", body: "", labels: [] }, repository: { full_name: "owner/repo" } });

    await waitUntil(() => spyClose.mock.calls.length > 0);
    expect(spyClose).toHaveBeenCalled();
  });
});

describe("worker_hello — reclaim complete task for finalization work", () => {
  it("allows worker to reclaim complete task", async () => {
    await Task.upsert("1", 1, "owner/repo", "T", "b", []);
    const t = await findTask("1");
    const fakeWs = { send: vi.fn(), close: vi.fn(), readyState: 1 } as any;
    await t!.assign(Worker.register("w1", fakeWs, fakeRepo()));
    await t!.complete();

    const ws = await connect();
    const ackPromise = nextMsg(ws);
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", taskId: "1", status: "assigned" });
    const ack = await ackPromise;
    expect(ack).toMatchObject({ type: "hello_ack", workerId: "w1", status: "assigned" });
    expect(Worker.fromRegistry("w1")?.status).toBe("assigned");
    expect(Worker.fromRegistry("w1")?.currentTaskId).toBe("1");
  });
});

describe("keepalive ping", () => {
  it("sends WebSocket ping to connected clients on interval", async () => {
    const tm = await createTestTaskManager();
    const srv = http.createServer();
    const { wss: testWss } = new ForemanWss({ server: srv, config: { ...defaultCfg, pingIntervalMs: 50 } });
    await new Promise<void>((resolve) => srv.listen(0, resolve));
    const testPort = (srv.address() as AddressInfo).port;

    const ws = new WebSocket(`ws://localhost:${testPort}/worker`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });

    await new Promise<void>((resolve) => ws.once("ping", () => resolve()));

    ws.close();
    await new Promise<void>((resolve) => ws.once("close", resolve));
    await new Promise<void>((resolve) => testWss.close(() => srv.close(() => resolve())));
  });
});

describe("stale close from old connection", () => {
  it("does not corrupt registry when worker has already reconnected", async () => {
    const wsA = await connect();
    await makeTask(taskManager, 1);
    const qA = makeQueue(wsA);
    send(wsA, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", status: "ready" });
    await qA.next(); // hello_ack
    await qA.next(); // task_assigned
    await waitUntil(() => Worker.fromRegistry("worker-a")?.status === "assigned");

    const wsA2 = await connect();
    const qA2 = makeQueue(wsA2);
    send(wsA2, { type: "worker_hello", repo: "owner/repo", workerId: "worker-a", taskId: "1", status: "assigned" });
    const busyAck = await qA2.next(); // hello_ack busy
    expect(busyAck).toMatchObject({ type: "hello_ack", status: "assigned" });

    wsA.close();
    await new Promise<void>((r) => wsA.once("close", r));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

    expect(Worker.fromRegistry("worker-a")?.status).toBe("assigned");
    expect(Worker.fromRegistry("worker-a")?.currentTaskId).toBe("1");

    wsA2.close();
    await new Promise<void>((r) => wsA2.once("close", r));
  });
});

describe("graceful shutdown", () => {
  it("resolves immediately when no workers are connected", async () => {
    await expect(foremanWss.shutdown()).resolves.toBeUndefined();
  });

  it("closes all connected workers with close code 1001", async () => {
    const ws1 = await connect();
    const ws2 = await connect();
    send(ws1, { type: "worker_hello", repo: "owner/repo", workerId: "w1", status: "ready" });
    send(ws2, { type: "worker_hello", repo: "owner/repo", workerId: "w2", status: "ready" });
    await waitUntil(() => !!Worker.fromRegistry("w1") && !!Worker.fromRegistry("w2"));

    const close1 = new Promise<number>((resolve) => { ws1.once("close", (code) => resolve(code)); });
    const close2 = new Promise<number>((resolve) => { ws2.once("close", (code) => resolve(code)); });

    void foremanWss.shutdown();
    const [code1, code2] = await Promise.all([close1, close2]);
    expect(code1).toBe(1001);
    expect(code2).toBe(1001);
  });

  it("logs worker_disconnected with code 1001 when shutdown closes a registered worker", async () => {
    const logSpy = vi.spyOn(ForemanMessage, "log").mockResolvedValue(undefined);
    const srv = http.createServer();
    const localTm = await createTestTaskManager();
    const localForemanWss = new ForemanWss({ server: srv, config: defaultCfg });
    const { wss: testWss } = localForemanWss;
    const testPort = await new Promise<number>((r) => srv.listen(0, () => r((srv.address() as AddressInfo).port)));

    const ws = new WebSocket(`ws://localhost:${testPort}/worker`);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "worker_hello", repo: "owner/repo", workerId: "w-shutdown", status: "ready" }));
    await waitUntil(() => !!Worker.fromRegistry("w-shutdown"));

    await localForemanWss.shutdown();

    const calls = logSpy.mock.calls;
    const disconnectCall = calls.find((c) => c[0].msgType === "worker_disconnected");
    expect(disconnectCall).toBeDefined();
    expect(disconnectCall![0]).toMatchObject({
      direction: "received",
      workerId: "w-shutdown",
      msgType: "worker_disconnected",
    });
    expect(disconnectCall![0].payload.code).toBe(1001);

    await new Promise<void>((r) => testWss.close(() => srv.close(() => r())));
  });

  it("terminates zombie connections that stop responding to pings", async () => {
    // Use a very short ping interval so the test runs quickly.
    const srv = http.createServer();
    const localForemanWss = new ForemanWss({
      server: srv,
      config: { ...defaultCfg, pingIntervalMs: 50 },
    });
    const testPort = await new Promise<number>((r) => srv.listen(0, () => r((srv.address() as AddressInfo).port)));

    // The ws library always auto-pongs when it receives a PING frame, so we can't
    // use a ws.WebSocket client here — it would keep the connection alive. Instead,
    // open a raw TCP socket that completes the WebSocket handshake but never sends
    // pong frames, simulating a zombie (silently-dead) connection.
    const { createConnection } = await import("net");
    const { randomBytes } = await import("crypto");
    const rawSocket = createConnection(testPort, "127.0.0.1");
    rawSocket.on("error", () => {}); // suppress ECONNRESET on terminate()

    await new Promise<void>((r) => rawSocket.once("connect", r));
    const wsKey = randomBytes(16).toString("base64");
    rawSocket.write(
      `GET /worker HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    // Wait for the 101 Switching Protocols response so the server-side ws is live.
    await new Promise<void>((r) => rawSocket.once("data", () => r()));

    // The foreman should terminate the zombie after two ping intervals:
    // first tick → marks isAlive=false and sends ping; second tick → no pong → terminate().
    const closed = new Promise<void>((r) => rawSocket.once("close", r));
    await closed;

    await new Promise<void>((r) => localForemanWss.wss.close(() => srv.close(() => r())));
  }, 2000);

  it("keeps connections alive when pongs are received", async () => {
    // The ws library auto-pongs each ping, which should keep the connection alive.
    // The interval must be longer than any plausible event-loop stall under a
    // loaded test run: the server terminates a socket if no pong has arrived
    // since its previous ping, so a too-short interval terminates healthy sockets.
    const srv = http.createServer();
    const localForemanWss = new ForemanWss({
      server: srv,
      config: { ...defaultCfg, pingIntervalMs: 150 },
    });
    const testPort = await new Promise<number>((r) => srv.listen(0, () => r((srv.address() as AddressInfo).port)));

    const liveWs = new WebSocket(`ws://localhost:${testPort}/worker`);
    await new Promise<void>((resolve, reject) => { liveWs.once("open", resolve); liveWs.once("error", reject); });

    // Wait for three pings. The server checks for a pong before every ping after
    // the first, and terminates instead of pinging if none arrived, so the third
    // ping proves two liveness checks passed. Fail fast if the socket closes.
    await new Promise<void>((resolve, reject) => {
      let pings = 0;
      const onClose = () => reject(new Error(`connection closed after ${pings} ping(s)`));
      liveWs.once("close", onClose);
      liveWs.on("ping", () => {
        if (++pings < 3) return;
        liveWs.off("close", onClose);
        resolve();
      });
    });

    expect(liveWs.readyState).toBe(WebSocket.OPEN);

    liveWs.close();
    await new Promise<void>((r) => liveWs.once("close", r));
    await new Promise<void>((r) => localForemanWss.wss.close(() => srv.close(() => r())));
  });
});

// ── GitHub token auth ─────────────────────────────────────────────────────────

describe("GitHub token auth in worker_hello", () => {
  function makeTestPrivateKey(): string {
    return generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).privateKey;
  }

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    getConfig().appId = undefined as unknown as string;
    getConfig().appPrivateKey = undefined as unknown as string;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts a worker with valid githubToken when push access is confirmed", async () => {
    const privateKey = makeTestPrivateKey();
    getConfig().appId = "app-1";
    getConfig().appPrivateKey = privateKey;

    const { repo } = await seedRepoWithInstallation("auth-owner/auth-repo", 789);
    await repo.activate();

    // GET /user → login; POST installation token; GET permission
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "push" }) } as any);

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "auth-owner/auth-repo", workerId: "w-auth-1", status: "ready", githubToken: "ghp_personal" });
    const ack = await q.next();
    expect(ack.type).toBe("hello_ack");
    if (ack.type === "hello_ack") expect(ack.status).toBe("ready");
    expect(Worker.fromRegistry("w-auth-1")).toBeDefined();
  });

  it("accepts a worker with admin permission", async () => {
    const privateKey = makeTestPrivateKey();
    getConfig().appId = "app-1";
    getConfig().appPrivateKey = privateKey;

    const { repo } = await seedRepoWithInstallation("auth-owner/admin-repo", 790);
    await repo.activate();

    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "admin" }) } as any);

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "auth-owner/admin-repo", workerId: "w-auth-2", status: "ready", githubToken: "ghp_personal" });
    const ack = await q.next();
    expect(ack.type).toBe("hello_ack");
    expect(Worker.fromRegistry("w-auth-2")).toBeDefined();
  });

  it("sends fatal foreman_error when worker lacks push access", async () => {
    const privateKey = makeTestPrivateKey();
    getConfig().appId = "app-1";
    getConfig().appPrivateKey = privateKey;

    const { repo } = await seedRepoWithInstallation("auth-owner/read-only-repo", 791);
    await repo.activate();

    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "read" }) } as any);

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "auth-owner/read-only-repo", workerId: "w-auth-3", status: "ready", githubToken: "ghp_personal" });
    const msg = await q.next();
    expect(msg.type).toBe("foreman_error");
    if (msg.type === "foreman_error") {
      expect(msg.fatal).toBe(true);
    }
    await waitUntil(() => Worker.fromRegistry("w-auth-3") === undefined);
    expect(Worker.fromRegistry("w-auth-3")).toBeUndefined();
  });

  it("falls back to workerSecret auth when App is not configured", async () => {
    // App not configured — githubToken should be ignored, workerSecret path taken
    const srv = http.createServer();
    const { wss: secretWss } = new ForemanWss({ server: srv, config: { ...defaultCfg, workerSecret: "s3cr3t" } });
    const p = await new Promise<number>((r) => srv.listen(0, () => r((srv.address() as AddressInfo).port)));
    const ws = await connectWorker(p);
    try {
      send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w-auth-4", status: "ready", githubToken: "ghp_personal", workerSecret: "s3cr3t" });
      const ack = await nextMsg(ws);
      expect(ack.type).toBe("hello_ack");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await closeClient(ws);
      await new Promise<void>((r) => secretWss.close(() => srv.close(() => r())));
    }
  });

  it("sends fatal foreman_error when App is configured but repo has no installation", async () => {
    getConfig().appId = "app-1";
    getConfig().appPrivateKey = makeTestPrivateKey();

    const srv = http.createServer();
    const { wss: appWss } = new ForemanWss({ server: srv, config: { ...defaultCfg } });
    const p = await new Promise<number>((r) => srv.listen(0, () => r((srv.address() as AddressInfo).port)));
    const ws = await connectWorker(p);
    try {
      // "owner/repo" is the default test repo with no installation_id
      send(ws, { type: "worker_hello", repo: "owner/repo", workerId: "w-auth-5", status: "ready", githubToken: "ghp_personal" });
      const msg = await nextMsg(ws);
      expect(msg.type).toBe("foreman_error");
      if (msg.type === "foreman_error") {
        expect(msg.fatal).toBe(true);
        expect(msg.message).toContain("owner/repo");
        expect(msg.message).toContain("https://github.com/apps/brunel");
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await closeClient(ws);
      await new Promise<void>((r) => appWss.close(() => srv.close(() => r())));
    }
  });

  it("lazily activates a repo via org-level installation when worker connects to an unlinked repo", async () => {
    const privateKey = makeTestPrivateKey();
    getConfig().appId = "app-1";
    getConfig().appPrivateKey = privateKey;

    // Org-level installation exists but no repos are linked to it yet
    await Installation.insert({ github_id: 855, account_login: "lazy-org", account_type: "Organization" });

    // loadIssuesFromGithub is non-fatal; mock it to avoid extra fetch calls
    vi.spyOn(TaskManager.prototype, "loadIssuesFromGithub").mockResolvedValue(undefined);

    // Auth fetch calls: GET /user, POST installation token, GET permission
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "push" }) } as any);

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "lazy-org/lazy-repo", workerId: "w-lazy-1", status: "ready", githubToken: "ghp_personal" });
    const ack = await q.next();
    expect(ack.type).toBe("hello_ack");
    if (ack.type === "hello_ack") expect(ack.status).toBe("ready");
    expect(Worker.fromRegistry("w-lazy-1")).toBeDefined();

    // Verify the repo was lazily linked and activated
    const repo = await Repo.findByFullName("lazy-org/lazy-repo");
    expect(repo).not.toBeNull();
    expect(repo!.installationId).not.toBeNull();
    expect(repo!.status).toBe("active");
  });

  it("falls back to workerSecret auth when githubToken is absent", async () => {
    getConfig().appId = "app-1";
    getConfig().appPrivateKey = makeTestPrivateKey();

    const { repo } = await seedRepoWithInstallation("auth-owner/no-token-repo", 792);
    await repo.activate();

    const srv = http.createServer();
    const { wss: secretWss } = new ForemanWss({ server: srv, config: { ...defaultCfg, workerSecret: "s3cr3t" } });
    const p = await new Promise<number>((r) => srv.listen(0, () => r((srv.address() as AddressInfo).port)));
    const ws = await connectWorker(p);
    try {
      // No githubToken field — should fall back to workerSecret
      send(ws, { type: "worker_hello", repo: "auth-owner/no-token-repo", workerId: "w-auth-6", status: "ready", workerSecret: "s3cr3t" });
      const ack = await nextMsg(ws);
      expect(ack.type).toBe("hello_ack");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await closeClient(ws);
      await new Promise<void>((r) => secretWss.close(() => srv.close(() => r())));
    }
  });

  it("sends fatal foreman_error when GET /user fails", async () => {
    const privateKey = makeTestPrivateKey();
    getConfig().appId = "app-1";
    getConfig().appPrivateKey = privateKey;

    const { repo } = await seedRepoWithInstallation("auth-owner/error-repo", 793);
    await repo.activate();

    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 401 } as any);

    const ws = await connect();
    const q = makeQueue(ws);
    send(ws, { type: "worker_hello", repo: "auth-owner/error-repo", workerId: "w-auth-7", status: "ready", githubToken: "ghp_bad" });
    const msg = await q.next();
    expect(msg.type).toBe("foreman_error");
    if (msg.type === "foreman_error") expect(msg.fatal).toBe(true);
  });
  describe("auth failure kinds (auth_recovery workers)", () => {
    async function setupAppRepo(name: string, installId: number): Promise<void> {
      getConfig().appId = "app-1";
      getConfig().appPrivateKey = makeTestPrivateKey();
      const { repo } = await seedRepoWithInstallation(name, installId);
      await repo.activate();
    }

    async function helloError(repo: string, workerId: string, extra: Record<string, unknown> = {}) {
      const ws = await connect();
      const q = makeQueue(ws);
      send(ws, { type: "worker_hello", repo, workerId, status: "ready", githubToken: "ghp_personal", ...extra });
      const msg = await q.next();
      expect(msg.type).toBe("foreman_error");
      return msg as Extract<Wire.ForemanMessage, { type: "foreman_error" }>;
    }

    it("reports a token GitHub rejects (401) as a recoverable auth_rejected", async () => {
      await setupAppRepo("auth-owner/rejected-repo", 801);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 401 } as any);
      const msg = await helloError("auth-owner/rejected-repo", "w-kind-1", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(false);
      expect(msg.code).toBe("auth_rejected");
      // The worker explains how to recover (without restarting), so the foreman doesn't.
      expect(msg.message).toBe("GitHub rejected your token.");
      expect(Worker.fromRegistry("w-kind-1")).toBeUndefined();
    });

    it("tells a worker without auth_recovery how to fix a rejected token", async () => {
      await setupAppRepo("auth-owner/rejected-old-repo", 812);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 401 } as any);
      const msg = await helloError("auth-owner/rejected-old-repo", "w-kind-812");
      expect(msg.fatal).toBe(true);
      expect(msg.message).toContain("gh auth login");
    });

    it("reports a GitHub server error while checking the token as auth_unavailable", async () => {
      await setupAppRepo("auth-owner/outage-repo", 802);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 503 } as any);
      const msg = await helloError("auth-owner/outage-repo", "w-kind-2", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(false);
      expect(msg.code).toBe("auth_unavailable");
    });

    it("reports a network error while checking the token as auth_unavailable", async () => {
      await setupAppRepo("auth-owner/network-repo", 803);
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError("fetch failed"));
      const msg = await helloError("auth-owner/network-repo", "w-kind-3", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(false);
      expect(msg.code).toBe("auth_unavailable");
    });

    it("reports a failure to mint the foreman's installation token as auth_unavailable", async () => {
      await setupAppRepo("auth-owner/mint-repo", 804);
      vi.mocked(fetch)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice", id: 1 }) } as any)
        .mockResolvedValueOnce({ ok: false, status: 500 } as any);
      const msg = await helloError("auth-owner/mint-repo", "w-kind-4", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(false);
      expect(msg.code).toBe("auth_unavailable");
    });

    it.each([
      ["minting the installation token (App uninstalled)", [{ ok: false, status: 404 }], 809],
      ["the permission check", [{ ok: true, json: async () => ({ token: "ghs_inst" }) }, { ok: false, status: 404 }], 810],
    ])("keeps a 404 from %s fatal, since retrying can't fix it", async (_label, responses, installId) => {
      const repoName = `auth-owner/gone-${installId}`;
      await setupAppRepo(repoName, installId);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice", id: 1 }) } as any);
      for (const r of responses) vi.mocked(fetch).mockResolvedValueOnce(r as any);
      const msg = await helloError(repoName, `w-kind-${installId}`, { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(true);
      expect(msg.code).toBeUndefined();
    });

    it("treats GitHub rate limiting (429) as auth_unavailable", async () => {
      await setupAppRepo("auth-owner/rate-repo", 811);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 429 } as any);
      const msg = await helloError("auth-owner/rate-repo", "w-kind-811", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(false);
      expect(msg.code).toBe("auth_unavailable");
    });

    it.each([
      ["primary (x-ratelimit-remaining: 0)", { "x-ratelimit-remaining": "0" }, 812],
      ["secondary (retry-after)", { "retry-after": "60" }, 813],
    ])("treats a 403 %s rate limit as auth_unavailable", async (_label, headers, installId) => {
      const repoName = `auth-owner/rate-403-${installId}`;
      await setupAppRepo(repoName, installId);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403, headers: new Headers(headers) } as any);
      const msg = await helloError(repoName, `w-kind-${installId}`, { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(false);
      expect(msg.code).toBe("auth_unavailable");
    });

    it("keeps a 403 that is not a rate limit fatal", async () => {
      await setupAppRepo("auth-owner/forbidden-repo", 814);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403, headers: new Headers({ "x-ratelimit-remaining": "4999" }) } as any);
      const msg = await helloError("auth-owner/forbidden-repo", "w-kind-814", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(true);
      expect(msg.code).toBeUndefined();
    });

    it.each([
      ["minting the installation token", [{ ok: false, status: 401 }], 815],
      ["the permission check", [{ ok: true, json: async () => ({ token: "ghs_inst" }) }, { ok: false, status: 401 }], 816],
    ])("does not blame the user's token for a 401 from %s", async (_label, responses, installId) => {
      const repoName = `auth-owner/foreman-401-${installId}`;
      await setupAppRepo(repoName, installId);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice", id: 1 }) } as any);
      for (const r of responses) vi.mocked(fetch).mockResolvedValueOnce(r as any);
      const msg = await helloError(repoName, `w-kind-${installId}`, { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(true);
      expect(msg.code).toBeUndefined();
      expect(msg.message).not.toContain("gh auth login");
      expect(msg.message).toMatch(/foreman/i);
    });

    it("reports a rate limit on the foreman's own check as auth_unavailable", async () => {
      await setupAppRepo("auth-owner/foreman-rate-repo", 817);
      vi.mocked(fetch)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice", id: 1 }) } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
        .mockResolvedValueOnce({ ok: false, status: 403, headers: new Headers({ "x-ratelimit-remaining": "0" }) } as any);
      const msg = await helloError("auth-owner/foreman-rate-repo", "w-kind-817", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(false);
      expect(msg.code).toBe("auth_unavailable");
      expect(msg.message).not.toContain("your GitHub token");
    });

    it("keeps a real lack of push access fatal", async () => {
      await setupAppRepo("auth-owner/no-push-repo", 805);
      vi.mocked(fetch)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "alice", id: 1 }) } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "read" }) } as any);
      const msg = await helloError("auth-owner/no-push-repo", "w-kind-5", { capabilities: ["auth_recovery"] });
      expect(msg.fatal).toBe(true);
      expect(msg.code).toBeUndefined();
    });

    it("keeps transient failures fatal for workers without auth_recovery", async () => {
      await setupAppRepo("auth-owner/old-worker-repo", 806);
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 503 } as any);
      const msg = await helloError("auth-owner/old-worker-repo", "w-kind-6");
      expect(msg.fatal).toBe(true);
      expect(msg.code).toBeUndefined();
    });

    it.each([
      ["with auth_recovery", ["auth_recovery"], false, "auth_missing", 807, false],
      ["without auth_recovery", undefined, true, undefined, 808, true],
    ])("reports a missing token (%s)", async (_label, capabilities, fatal, code, installId, saysHowToFix) => {
      const repoName = `auth-owner/missing-token-repo-${installId}`;
      await setupAppRepo(repoName, installId);
      const srv = http.createServer();
      const { wss: secretWss } = new ForemanWss({ server: srv, config: { ...defaultCfg, workerSecret: "s3cr3t" } });
      const p = await new Promise<number>((r) => srv.listen(0, () => r((srv.address() as AddressInfo).port)));
      const ws = await connectWorker(p);
      try {
        send(ws, { type: "worker_hello", repo: repoName, workerId: `w-kind-${installId}`, status: "ready", ...(capabilities && { capabilities }) });
        const msg = await nextMsg(ws);
        expect(msg.type).toBe("foreman_error");
        if (msg.type === "foreman_error") {
          expect(msg.fatal).toBe(fatal);
          expect(msg.code).toBe(code);
          expect(msg.message).toContain("No GitHub token found.");
          // A worker with auth_recovery explains how to fix it itself.
          expect(msg.message.includes("gh auth login")).toBe(saysHowToFix);
        }
      } finally {
        await closeClient(ws);
        await new Promise<void>((r) => secretWss.close(() => srv.close(() => r())));
      }
    });
  });
});
