/**
 * Unit tests for the /worker:claim command.
 *
 * Tests the worker-side of task claiming: error cases, immediate send when
 * already registered, deferred send after hello_ack, and auto-starting
 * worker mode when not yet active.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import { WorkerController } from "../src/agent/controllers/worker-controller.js";
import { WorkspaceController } from "../src/agent/controllers/workspace-controller.js";
import type { Workspace } from "../src/agent/models/workspace.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { CommandRegistry } from "../src/agent/controllers/command-controller.js";
import { CancelledError } from "../src/agent/views/interrupt.js";
import { Picker, type PickConfig } from "../src/agent/views/picker.js";
import * as Wire from "../shared/wire.js";
import { stripAnsi } from "./helpers.js";

function makeMockPicker(fn: (opts: string[]) => Promise<number>): Picker {
  return {
    pick: vi.fn().mockImplementation(async (opts: string[], config?: PickConfig) => {
      const r = await fn(opts);
      if (config == null) return r;
      return { type: "selected", index: r };
    }),
  } as unknown as Picker;
}

const FAKE_ISSUE: Wire.TaskIssue = {
  number: 595,
  title: "Some task",
  body: "Task body",
  labels: [],
  repoUrl: "https://github.com/owner/repo",
  status: "assigned",
};

// ── Fake WebSocket ─────────────────────────────────────────────────────────────

class FakeWs extends EventEmitter {
  readyState = 1; // OPEN
  send = vi.fn();
  ping = vi.fn();
  close = vi.fn().mockImplementation(() => {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from(""));
  });
  terminate = vi.fn().mockImplementation(() => {
    this.readyState = 3;
    this.emit("close", 1006, Buffer.from(""));
  });
}

// ── Helpers ────────────────────────────────────────────────────────────────────

const AGENT_ID = "test-worker-id";

function sendForemanMsg(ws: FakeWs, msg: Wire.ForemanMessage) {
  ws.emit("message", Buffer.from(JSON.stringify(msg)));
}

type SentClaim = { type: string; taskId: string; workerId: string; confirmImport?: boolean; force?: boolean };

function sentClaimTask(ws: FakeWs): SentClaim | undefined {
  return allSentClaimTasks(ws)[0];
}

function allSentClaimTasks(ws: FakeWs): SentClaim[] {
  const msgs = [];
  for (const call of ws.send.mock.calls) {
    try {
      const msg = JSON.parse(call[0] as string);
      if (msg.type === "claim_task") msgs.push(msg);
    } catch { /* ignore */ }
  }
  return msgs;
}

function sentHello(ws: FakeWs): Record<string, unknown> | undefined {
  for (const call of ws.send.mock.calls) {
    try {
      const msg = JSON.parse(call[0] as string);
      if (msg.type === "worker_hello") return msg as Record<string, unknown>;
    } catch { /* ignore */ }
  }
  return undefined;
}

function sentTaskComplete(ws: FakeWs): Record<string, unknown> | undefined {
  for (const call of ws.send.mock.calls) {
    try {
      const msg = JSON.parse(call[0] as string);
      if (msg.type === "task_complete") return msg;
    } catch { /* ignore */ }
  }
  return undefined;
}

function sentGoodbye(ws: FakeWs): Record<string, unknown> | undefined {
  for (const call of ws.send.mock.calls) {
    try {
      const msg = JSON.parse(call[0] as string);
      if (msg.type === "worker_goodbye") return msg;
    } catch { /* ignore */ }
  }
  return undefined;
}

function printedMessages(display: { print: ReturnType<typeof vi.fn> }): string[] {
  return display.print.mock.calls.map((a) => stripAnsi(String(a[0])));
}

// ── Test harness ──────────────────────────────────────────────────────────────

let fakeWs: FakeWs;
let wsFactory: ReturnType<typeof vi.fn>;
let display: { print: ReturnType<typeof vi.fn>; printForemanMessage: ReturnType<typeof vi.fn> };
let session: WorkerController;
let registry: CommandRegistry;

function makeSession(pickFn?: (options: string[]) => Promise<number>): WorkerController {
  return new WorkerController(
    new AgentStatus({ agentId: AGENT_ID }),
    display,
    pickFn ? makeMockPicker(pickFn) : undefined,
    undefined,
    "owner/repo",
    { wsFactory },
  );
}

async function getClaimHandler(s: WorkerController): Promise<(args: string) => Promise<void>> {
  const reg = new CommandRegistry();
  s.registerCommands(reg.scoped("worker"));
  if (!reg.lookup("worker:claim")) throw new Error("worker:claim not registered");
  return async (args: string) => { await reg.execute("worker:claim", args); };
}

beforeEach(() => {
  fakeWs = new FakeWs();
  wsFactory = vi.fn().mockReturnValue(fakeWs);
  display = { print: vi.fn(), printForemanMessage: vi.fn() };
  session = makeSession();
  registry = new CommandRegistry();
  session.registerCommands(registry.scoped("worker"));
});

afterEach(() => { vi.useRealTimers(); });

// ── Command registration ────────────────────────────────────────────────────────

it("registers worker:claim command", () => {
  expect(registry.lookup("worker:claim")).toBeDefined();
});

// ── Error cases ────────────────────────────────────────────────────────────────

describe("error cases", () => {
  beforeEach(async () => { await session.start(); });

  it("prints usage error when no taskId is given", async () => {
    const handler = await getClaimHandler(session);
    await handler("");
    expect(printedMessages(display).some(m => m.includes("Usage"))).toBe(true);
  });

  it("prints usage error when only --force is given", async () => {
    const handler = await getClaimHandler(session);
    await handler("--force");
    expect(printedMessages(display).some(m => m.includes("Usage"))).toBe(true);
  });

  it("prints usage error when only whitespace is given", async () => {
    const handler = await getClaimHandler(session);
    await handler("   ");
    expect(printedMessages(display).some(m => m.includes("Usage"))).toBe(true);
  });

});

// ── Active-task prompt behavior ────────────────────────────────────────────────

describe("when has an active task", () => {
  let sessionWithPick: WorkerController;

  function setupActiveTask(s: WorkerController, issueClosed = true): void {
    (s as any).currentTaskId = "existing-task-id";
    (s as any).currentIssue = FAKE_ISSUE;
    (s as any).issueClosed = issueClosed;
  }

  it("shows confirmTaskClaim prompt instead of an error", async () => {
    const pickFn = vi.fn().mockResolvedValue(2); // "Don't exit" → cancel
    sessionWithPick = makeSession(pickFn);
    await sessionWithPick.start();
    setupActiveTask(sessionWithPick);
    const handler = await getClaimHandler(sessionWithPick);
    await handler("new-task-id");
    expect(pickFn).toHaveBeenCalled();
  });

  it("cancel from prompt does not send claim_task", async () => {
    const pickFn = vi.fn().mockResolvedValue(2); // "Don't exit" → cancel
    sessionWithPick = makeSession(pickFn);
    await sessionWithPick.start();
    setupActiveTask(sessionWithPick);
    fakeWs.send.mockClear();
    const handler = await getClaimHandler(sessionWithPick);
    await handler("new-task-id");
    expect(sentClaimTask(fakeWs)).toBeUndefined();
  });

  it("complete-and-claim sends task_complete then claim_task", async () => {
    const pickFn = vi.fn().mockResolvedValue(0); // "Yes, complete before exiting"
    sessionWithPick = makeSession(pickFn);
    await sessionWithPick.start();
    setupActiveTask(sessionWithPick);
    fakeWs.send.mockClear();
    const handler = await getClaimHandler(sessionWithPick);
    await handler("new-task-id");
    expect(sentTaskComplete(fakeWs)).toBeDefined();
    const claim = sentClaimTask(fakeWs);
    expect(claim).toBeDefined();
    expect(claim?.taskId).toBe("new-task-id");
  });

  it("complete-and-claim: does NOT complete or claim when the user declines to discard unsaved work", async () => {
    const pickFn = vi.fn().mockResolvedValue(0); // "Yes, complete first"
    const workspace = {
      dir: "/tmp/test-workspace",
      isCreated: true,
      on: vi.fn(),
      prepare: vi.fn().mockResolvedValue(undefined),
      confirm: vi.fn().mockResolvedValue(false),
      checkSafety: vi.fn().mockResolvedValue({ uncommittedFiles: ["M foo.ts"], unpushedCommits: [], noUpstream: false }),
      snapshot: vi.fn().mockResolvedValue("snapshot-1"),
    } as unknown as Workspace;
    const chdirSpy = vi.spyOn(process, "chdir").mockImplementation(() => {});
    try {
      sessionWithPick = new WorkerController(
        new AgentStatus({ agentId: "test-worker-id" }),
        display,
        makeMockPicker(pickFn),
        new WorkspaceController(workspace, display, { verbose: false }),
        "owner/repo",
        { wsFactory },
      );
      // The workspace was clean when the worker started.
      (workspace.checkSafety as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ uncommittedFiles: [], unpushedCommits: [], noUpstream: false });
      await sessionWithPick.start();
      setupActiveTask(sessionWithPick);
      fakeWs.send.mockClear();
      const handler = await getClaimHandler(sessionWithPick);
      await expect(handler("new-task-id")).rejects.toBeInstanceOf(CancelledError);
      expect(workspace.confirm).toHaveBeenCalledOnce();
      expect(sentTaskComplete(fakeWs)).toBeUndefined();
      expect(sentClaimTask(fakeWs)).toBeUndefined();
      expect(sessionWithPick.hasTask()).toBe(true);
    } finally {
      chdirSpy.mockRestore();
    }
  });

  it("quit sends goodbye, clears current task, and sets pending claim for reconnect", async () => {
    const pickFn = vi.fn().mockResolvedValue(1); // "No, just exit" → quit (issue closed)
    sessionWithPick = makeSession(pickFn);
    await sessionWithPick.start();
    setupActiveTask(sessionWithPick, true);
    fakeWs.send.mockClear();
    const handler = await getClaimHandler(sessionWithPick);
    await handler("new-task-id");
    expect(sentGoodbye(fakeWs)).toBeDefined();
    expect(fakeWs.close).toHaveBeenCalled();
    // Pending claim is set before WS close so reconnect picks it up;
    // after the open handler fires it gets consumed, but we can verify
    // currentTaskId was cleared:
    expect((sessionWithPick as any).currentTaskId).toBeUndefined();
  });
});

// ── Happy path: already registered ────────────────────────────────────────────

describe("when already registered (connectionState === 'registered')", () => {
  beforeEach(async () => {
    await session.start();
    // start() leaves connectionState as "registered" since FakeWs never fires "open"
    fakeWs.send.mockClear();
  });

  it("sends claim_task immediately", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");
    const msg = sentClaimTask(fakeWs);
    expect(msg).toBeDefined();
    expect(msg?.taskId).toBe("42");
    expect(msg?.workerId).toBe(AGENT_ID);
    expect(msg?.type).toBe("claim_task");
    expect(msg?.force).toBeFalsy();
  });

  it.each(["--force 42", "42 --force", "-f 42", "42 -f"])("sends force:true for %j", async (args) => {
    const handler = await getClaimHandler(session);
    await handler(args);
    const msg = sentClaimTask(fakeWs);
    expect(msg?.taskId).toBe("42");
    expect(msg?.force).toBe(true);
  });

  it("prints usage for an unknown flag", async () => {
    const handler = await getClaimHandler(session);
    await handler("42 --bogus");
    expect(sentClaimTask(fakeWs)).toBeUndefined();
    expect(printedMessages(display).some(m => m.includes("Usage"))).toBe(true);
  });
});

// ── Happy path: hello_sent state ──────────────────────────────────────────────

describe("when in hello_sent state (waiting for hello_ack)", () => {
  beforeEach(async () => {
    await session.start();
    // Simulate hello_sent: open fired, waiting for hello_ack
    (session as any).connectionState = "hello_sent";
    fakeWs.send.mockClear();
  });

  it("does not send claim_task immediately", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");
    expect(sentClaimTask(fakeWs)).toBeUndefined();
  });

  it("keeps force on a deferred claim", async () => {
    const handler = await getClaimHandler(session);
    await handler("42 --force");

    sendForemanMsg(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "ready", repoStatus: "active" });
    await new Promise<void>((r) => setImmediate(r));

    expect(sentClaimTask(fakeWs)?.force).toBe(true);
  });

  it("sends claim_task after hello_ack is received", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");

    sendForemanMsg(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "ready", repoStatus: "active" });
    await new Promise<void>((r) => setImmediate(r));

    const msg = sentClaimTask(fakeWs);
    expect(msg).toBeDefined();
    expect(msg?.taskId).toBe("42");
  });

  it("clears the pending claim after sending (doesn't send again on reconnect)", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");

    sendForemanMsg(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "ready", repoStatus: "active" });
    await new Promise<void>((r) => setImmediate(r));
    fakeWs.send.mockClear();

    // Simulate a second hello_ack (reconnect scenario)
    (session as any).connectionState = "hello_sent";
    sendForemanMsg(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "ready", repoStatus: "active" });
    await new Promise<void>((r) => setImmediate(r));

    expect(sentClaimTask(fakeWs)).toBeUndefined();
  });
});

// ── Auto-start worker mode ──────────────────────────────────────────────────────

describe("when worker mode is not active", () => {
  it("starts worker mode before claiming", async () => {
    expect(session.isActive).toBe(false);
    const handler = await getClaimHandler(session);
    await handler("42");
    expect(session.isActive).toBe(true);
  });

  it("sends worker_hello with status='reserved' (not 'ready') when connecting with a pending claim", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");
    // Fire the open event — this triggers the hello send in connect()'s open handler
    fakeWs.emit("open");
    await new Promise<void>((r) => setImmediate(r));

    const hello = sentHello(fakeWs);
    expect(hello).toBeDefined();
    expect(hello?.status).toBe("reserved");
    // claimTaskId is no longer sent in the hello — claim_task is sent separately
    expect(hello?.claimTaskId).toBeUndefined();
  });

  it("sends claim_task after receiving hello_ack, not on open", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");
    fakeWs.emit("open");
    await new Promise<void>((r) => setImmediate(r));

    // claim_task not sent yet — waiting for hello_ack
    expect(sentClaimTask(fakeWs)).toBeUndefined();

    // Now receive hello_ack
    sendForemanMsg(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "reserved", repoStatus: "active" });
    await new Promise<void>((r) => setImmediate(r));

    const claim = sentClaimTask(fakeWs);
    expect(claim).toBeDefined();
    expect(claim?.taskId).toBe("42");
  });

  it("leaves the worker reserved locally when the claim fails, so a reconnect stays reserved", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");
    fakeWs.emit("open");
    sendForemanMsg(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "reserved", repoStatus: "active" });
    sendForemanMsg(fakeWs, { type: "foreman_error", message: "Task #42 is already assigned to an active worker", fatal: false });
    await new Promise<void>((r) => setImmediate(r));

    expect(session.isReserved).toBe(true);

    fakeWs.send.mockClear();
    fakeWs.emit("open");
    expect(sentHello(fakeWs)?.status).toBe("reserved");
  });

  it("reconnect also connects as 'reserved' (pending claim is not cleared until hello_ack)", async () => {
    const handler = await getClaimHandler(session);
    await handler("42");
    fakeWs.emit("open");
    await new Promise<void>((r) => setImmediate(r));

    // Simulate reconnect without receiving ack: pending claim is still set
    fakeWs.send.mockClear();
    fakeWs.emit("open");
    await new Promise<void>((r) => setImmediate(r));

    const hello2 = sentHello(fakeWs);
    expect(hello2?.status).toBe("reserved");
    expect(hello2?.claimTaskId).toBeUndefined();
  });
});

// ── claim_task_importable response (issue not tracked as a task yet) ─────────────

describe("claim_task_importable response", () => {
  async function setUpRegisteredClaim(pickFn: (options: string[]) => Promise<number>) {
    session = makeSession(pickFn);
    registry = new CommandRegistry();
    session.registerCommands(registry.scoped("worker"));
    await session.start();
    fakeWs.send.mockClear();
    const handler = await getClaimHandler(session);
    await handler("42");
    fakeWs.send.mockClear(); // clear the initial claim_task send
  }

  it("prompts the user and resends claim_task with confirmImport:true when accepted", async () => {
    await setUpRegisteredClaim(async () => 0); // "Yes, import and claim"

    sendForemanMsg(fakeWs, { type: "claim_task_importable", taskId: "42", title: "Some untracked issue" });
    await new Promise<void>((r) => setImmediate(r));

    const claims = allSentClaimTasks(fakeWs);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.taskId).toBe("42");
    expect(claims[0]?.confirmImport).toBe(true);
  });

  it("does not resend claim_task when the user declines", async () => {
    await setUpRegisteredClaim(async () => 1); // "No, cancel"

    sendForemanMsg(fakeWs, { type: "claim_task_importable", taskId: "42", title: "Some untracked issue" });
    await new Promise<void>((r) => setImmediate(r));

    expect(allSentClaimTasks(fakeWs)).toHaveLength(0);
  });
});
