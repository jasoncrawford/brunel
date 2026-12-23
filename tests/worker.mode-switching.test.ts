import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Module mocks ─────────────────────────────────────────────────────────────

// Every socket the worker opens, so tests can play the foreman (e.g. send hello_ack).
const createdSockets = vi.hoisted(() => ({
  list: [] as Array<import("node:events").EventEmitter & { sent: string[] }>,
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    WebSocket: class FakeWebSocket extends EventEmitter {
      static OPEN = 1;
      readyState = 1;
      sent: string[] = [];
      send = (data: string) => { this.sent.push(data); };
      close = () => {};
      terminate = () => {};
      constructor() {
        super();
        createdSockets.list.push(this);
      }
    },
  };
});

/** Play the foreman: open the latest socket and acknowledge the worker's hello. */
function ackHello(): void {
  const ws = createdSockets.list.at(-1)!;
  ws.emit("open");
  ws.emit("message", Buffer.from(JSON.stringify({ type: "hello_ack", status: "ready", repoStatus: "active" })));
}

/** Message types the worker has sent on any socket. */
function sentTypes(): string[] {
  return createdSockets.list.flatMap(ws => ws.sent.map(d => JSON.parse(d).type as string));
}

// Captures WorkerController instances created by BrunelAgent.start() so tests
// can inspect state directly (e.g. inject task IDs for ^C tests).
const capturedControllers = vi.hoisted(() => ({
  list: [] as import("../src/agent/controllers/worker-controller.js").WorkerController[],
}));

vi.mock("../src/agent/controllers/worker-controller.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/controllers/worker-controller.js")>();
  class CapturingController extends actual.WorkerController {
    override async start(signal?: AbortSignal): Promise<void> {
      const wasActive = this.isActive;
      await super.start(signal);
      if (!wasActive && this.isActive) capturedControllers.list.push(this);
    }
  }
  return { ...actual, WorkerController: CapturingController };
});

vi.mock("../src/agent/models/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/models/workspace.js")>();
  const MockWorkspace = vi.fn().mockImplementation(function() {
    const ws = {
      dir: "/fake/workers/test",
      workspaceDir: "/fake/workers",
      sessionId: "test",
      originalCwd: "/fake/original",
      isCreated: false,
      on: vi.fn(),
      create: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn().mockResolvedValue(undefined),
      prepare: vi.fn().mockImplementation(async () => { ws.isCreated = true; }),
      checkSafety: vi.fn().mockResolvedValue({ uncommittedFiles: [], unpushedCommits: [], noUpstream: false }),
      snapshot: vi.fn().mockResolvedValue("snapshot-1"),
      confirm: vi.fn().mockResolvedValue(true),
    };
    return ws;
  });
  (MockWorkspace as any).prune = vi.fn().mockResolvedValue([]);
  return { ...actual, Workspace: MockWorkspace, confirmIfUnsafe: vi.fn().mockResolvedValue(true) };
});

vi.mock("../src/agent/views/input.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/views/input.js")>();
  return { ...actual, Input: vi.fn() };
});
vi.mock("../src/agent/views/picker.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/views/picker.js")>();
  return { ...actual, Picker: vi.fn() };
});
vi.mock("../src/agent/controllers/agent-controller.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/controllers/agent-controller.js")>();
  return { ...actual, AgentController: vi.fn() };
});

import { BrunelAgent } from "../src/agent/index.js";
import type { AgentStatus } from "../src/agent/models/agent-status.js";
import { Input } from "../src/agent/views/input.js";
import { Picker } from "../src/agent/views/picker.js";
import { AgentController } from "../src/agent/controllers/agent-controller.js";
import { getConfig } from "../src/config.js";
import { Workspace } from "../src/agent/models/workspace.js";
import { stripAnsi } from "./helpers/output.js";

// ── Test helpers ─────────────────────────────────────────────────────────────

let mockInput: { ask: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
let mockPicker: { pick: ReturnType<typeof vi.fn> };

function makeMocks() {
  mockInput = { ask: vi.fn().mockResolvedValue("__eof__"), cancel: vi.fn(), on: vi.fn() };
  mockPicker = { pick: vi.fn().mockResolvedValue(0) };

  vi.mocked(Input).mockImplementation(function() { return mockInput as unknown as Input; });
  vi.mocked(Picker).mockImplementation(function() { return mockPicker as unknown as Picker; });
  vi.mocked(AgentController).mockImplementation(function() {
    return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
  });
}

// Dispose every agent after each test so process signal handlers don't accumulate.
const createdAgents: BrunelAgent[] = [];
function newAgent(): BrunelAgent {
  const agent = new BrunelAgent(getConfig());
  createdAgents.push(agent);
  return agent;
}
afterEach(() => {
  for (const a of createdAgents.splice(0)) a.dispose();
});

/**
 * Run BrunelAgent.start() and return the agent.
 * Pass workerMode=true to start in worker mode (equivalent to `brunel worker:start`).
 * Mocks process.exit so it throws instead of exiting.
 * Cleans up the persistent bar to avoid resize-listener accumulation.
 */
async function runAgent(workerMode: boolean, agentOverride?: BrunelAgent): Promise<BrunelAgent> {
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
    throw new Error("__process_exit__");
  }) as unknown as ReturnType<typeof vi.spyOn>;
  const chdirSpy = vi.spyOn(process, "chdir").mockImplementation(() => {});
  const agent = agentOverride ?? newAgent();
  const cliCommand = workerMode ? { command: "worker:start", args: "" } : null;
  try {
    await agent.start(cliCommand);
  } catch (err) {
    if (!(err instanceof Error && err.message === "__process_exit__")) throw err;
  } finally {
    agent.display.stopPersistentBar(); // prevent resize-listener accumulation
    exitSpy.mockRestore();
    chdirSpy.mockRestore();
  }
  return agent;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("worker mode switching", () => {
  beforeEach(() => {
    capturedControllers.list = [];
    createdSockets.list = [];
    makeMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("workerModeActive is false by default in REPL mode", async () => {
    let capturedStatus: AgentStatus | undefined;
    vi.mocked(AgentController).mockImplementation(function(this: unknown, display: unknown) {
      capturedStatus = (display as { agentStatus: AgentStatus }).agentStatus;
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    await runAgent(false);
    expect(capturedStatus?.workerModeActive).toBe(false);
  });

  it("workerModeActive is true when started via `brunel worker:start`", async () => {
    // Verify that worker mode was started (controller captured in list).
    // After ^D exits, stop() is called first, so workerModeActive is false at that point.
    await runAgent(true);
    expect(capturedControllers.list).toHaveLength(1);
  });

  it("/worker:start activates worker mode", async () => {
    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      return Promise.resolve("__eof__");
    });

    await runAgent(false);

    // Worker mode was started (controller in list). After ^D, stop() is called so
    // workerModeActive is false at exit — that's correct; it was active during execution.
    expect(capturedControllers.list).toHaveLength(1);
  });

  it("/worker:stop deactivates worker mode", async () => {
    let capturedStatus: AgentStatus | undefined;
    vi.mocked(AgentController).mockImplementation(function(this: unknown, display: unknown) {
      capturedStatus = (display as { agentStatus: AgentStatus }).agentStatus;
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      if (askCallCount === 2) return Promise.resolve("/worker:stop");
      return Promise.resolve("__eof__");
    });

    await runAgent(false);
    expect(capturedStatus?.workerModeActive).toBe(false);
  });

  it("/worker:start when already active transitions to ready without creating a second session", async () => {
    const agent = newAgent();
    const printedMessages: string[] = [];
    vi.spyOn(agent.display, "print").mockImplementation((line) => {
      if (line) printedMessages.push(String(line));
    });

    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      if (askCallCount === 2) return Promise.resolve("/worker:start"); // second start while already connected
      return Promise.resolve("__eof__");
    });

    await runAgent(false, agent);

    expect(capturedControllers.list).toHaveLength(1); // only one controller activated
  });

  it("dispose() removes the SIGINT/SIGTERM handlers added by start()", async () => {
    const sigint = process.listenerCount("SIGINT");
    const sigterm = process.listenerCount("SIGTERM");
    const agent = newAgent();
    mockInput.ask.mockResolvedValue("__eof__");
    await runAgent(false, agent);
    expect(process.listenerCount("SIGINT")).toBe(sigint + 1);
    agent.dispose();
    expect(process.listenerCount("SIGINT")).toBe(sigint);
    expect(process.listenerCount("SIGTERM")).toBe(sigterm);
  });

  it("/worker:stop when not active prints a message", async () => {
    const agent = newAgent();
    const printedMessages: string[] = [];
    vi.spyOn(agent.display, "print").mockImplementation((line) => {
      if (line) printedMessages.push(String(line));
    });

    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:stop");
      return Promise.resolve("__eof__");
    });

    await runAgent(false, agent);
    expect(printedMessages.some(m => m.includes("not active"))).toBe(true);
  });

  it("__ctrl_c__ when worker is waiting (no task, not reserved) reserves the worker instead of stopping", async () => {
    let capturedStatus: AgentStatus | undefined;
    vi.mocked(AgentController).mockImplementation(function(this: unknown, display: unknown) {
      capturedStatus = (display as { agentStatus: AgentStatus }).agentStatus;
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      if (askCallCount === 2) {
        ackHello();
        return Promise.resolve("__ctrl_c__"); // ^C while waiting (no task)
      }
      return Promise.resolve("__eof__");
    });

    await runAgent(false);
    // ^C reserved the worker (the later ^D is what stops it).
    expect(capturedControllers.list).toHaveLength(1);
    expect(sentTypes()).toContain("worker_reserved");
  });

  it("__ctrl_c__ after worker_hello but before hello_ack cancels the start without reserving", async () => {
    let capturedStatus: AgentStatus | undefined;
    vi.mocked(AgentController).mockImplementation(function(this: unknown, display: unknown) {
      capturedStatus = (display as { agentStatus: AgentStatus }).agentStatus;
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    const promptsUsed: string[] = [];
    let activeAfterCtrlC: boolean | undefined;
    mockInput.ask.mockImplementation((promptStr: string) => {
      promptsUsed.push(promptStr);
      if (promptsUsed.length === 1) return Promise.resolve("/worker:start");
      if (promptsUsed.length === 2) {
        createdSockets.list.at(-1)!.emit("open"); // worker_hello sent; no hello_ack yet
        return Promise.resolve("__ctrl_c__");
      }
      activeAfterCtrlC ??= capturedStatus?.workerModeActive;
      return Promise.resolve("__eof__");
    });
    const agent = newAgent();
    const printSpy = vi.spyOn(agent.display, "print");

    await runAgent(false, agent);

    expect(sentTypes()).toContain("worker_hello");
    expect(sentTypes()).not.toContain("worker_reserved");
    expect(activeAfterCtrlC).toBe(false);
    // Back at the REPL prompt, not the reserved [agent] prompt.
    expect(promptsUsed[2]).toBe("\n> ");
    const output = printSpy.mock.calls.map(c => String(c[0])).join("\n");
    expect(output).toContain("Worker mode not started.");
    expect(output).not.toContain("Reserved");
  });

  it("__ctrl_c__ while waiting shows agent prompt afterwards (isReserved=true)", async () => {
    const promptsUsed: string[] = [];
    const pendingResolvers: Array<(val: string | null) => void> = [];

    mockInput.ask.mockImplementation((promptStr: string) => {
      promptsUsed.push(promptStr);
      return new Promise<string | null>((resolve) => pendingResolvers.push(resolve));
    });
    mockInput.cancel.mockImplementation(() => {
      if (pendingResolvers.length > 0) pendingResolvers.pop()!(null);
    });

    vi.mocked(AgentController).mockImplementation(function() {
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("__process_exit__");
    }) as unknown as ReturnType<typeof vi.spyOn>;
    const chdirSpy = vi.spyOn(process, "chdir").mockImplementation(() => {});

    let agentError: unknown;
    const agent = newAgent();
    const agentDone = agent.start({ command: "worker:start", args: "" }).then(
      () => {},
      (err: unknown) => { if (!(err instanceof Error && err.message === "__process_exit__")) agentError = err; },
    );

    // Wait for the first ask() — should be empty prompt (waiting state)
    await vi.waitFor(() => expect(promptsUsed.length).toBeGreaterThanOrEqual(1));
    expect(promptsUsed[0]).toBe("");

    // Press ^C after the foreman acknowledges — should reserve (not stop)
    ackHello();
    pendingResolvers.pop()!("__ctrl_c__");

    // After reserve(), the next ask() should show the agent prompt (reserved state = visible prompt)
    await vi.waitFor(() => expect(promptsUsed.length).toBeGreaterThanOrEqual(2));
    expect(promptsUsed[1]).toBe("\n[agent] > ");

    // Exit cleanly
    pendingResolvers.pop()!("__eof__");
    await agentDone;
    agent.display.stopPersistentBar();
    exitSpy.mockRestore();
    chdirSpy.mockRestore();
    if (agentError) throw agentError;
  });

  it("__ctrl_c__ while reserved (after first ^C) stops worker mode", async () => {
    let capturedStatus: AgentStatus | undefined;
    vi.mocked(AgentController).mockImplementation(function(this: unknown, display: unknown) {
      capturedStatus = (display as { agentStatus: AgentStatus }).agentStatus;
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      if (askCallCount === 2) {
        ackHello();
        return Promise.resolve("__ctrl_c__"); // first ^C → reserves
      }
      if (askCallCount === 3) return Promise.resolve("__ctrl_c__"); // second ^C → stops
      return Promise.resolve("__eof__");
    });

    await runAgent(false);
    expect(capturedStatus?.workerModeActive).toBe(false);
  });

  it("__ctrl_c__ while worker has an active task shows quit confirmation and stops on confirm", async () => {
    let capturedStatus: AgentStatus | undefined;
    vi.mocked(AgentController).mockImplementation(function(this: unknown, display: unknown) {
      capturedStatus = (display as { agentStatus: AgentStatus }).agentStatus;
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      if (askCallCount === 2) {
        ackHello();
        // Inject a task into the captured controller before returning ^C
        const ctrl = capturedControllers.list[0];
        if (ctrl) {
          (ctrl as any).currentTaskId = "task-99";
          (ctrl as any).currentIssue = { number: 99, title: "Test", body: "", labels: [], repoUrl: "" };
        }
        return Promise.resolve("__ctrl_c__"); // ^C with task in progress
      }
      return Promise.resolve("__eof__");
    });
    // "Yes, quit anyway" — confirms the quit, so stop() proceeds and worker stops
    mockPicker.pick.mockResolvedValue(1);

    await runAgent(false);

    // Worker mode stopped because the user confirmed the quit dialog
    expect(capturedStatus?.workerModeActive).toBe(false);
  });

  it("/worker:stop refreshes agentStatus.branch to current git branch", async () => {
    let capturedStatus: AgentStatus | undefined;
    vi.mocked(AgentController).mockImplementation(function(this: unknown, display: unknown) {
      capturedStatus = (display as { agentStatus: AgentStatus }).agentStatus;
      return { runQuery: vi.fn().mockResolvedValue(undefined) } as unknown as AgentController;
    });

    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      if (askCallCount === 2) {
        // Simulate the branch being cleared after a task completes
        if (capturedStatus) capturedStatus.update({ branch: "" });
        return Promise.resolve("/worker:stop");
      }
      return Promise.resolve("__eof__");
    });

    await runAgent(false);

    expect(capturedStatus?.branch).not.toBe("");
  });

  it("after /worker:stop, exiting does not call process.exit(0)", async () => {
    // When worker mode is stopped before exit, workerCleanup is cleared.
    // The exit path should go through doExit() which does NOT call process.exit.
    let askCallCount = 0;
    mockInput.ask.mockImplementation(() => {
      askCallCount++;
      if (askCallCount === 1) return Promise.resolve("/worker:start");
      if (askCallCount === 2) return Promise.resolve("/worker:stop");
      return Promise.resolve("__eof__");
    });

    let exitCalled = false;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      exitCalled = true;
      throw new Error("__process_exit__");
    }) as unknown as ReturnType<typeof vi.spyOn>;
    const chdirSpy = vi.spyOn(process, "chdir").mockImplementation(() => {});
    const agent = newAgent();
    try {
      await agent.start(null);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__process_exit__")) throw err;
    } finally {
      agent.display.stopPersistentBar();
      exitSpy.mockRestore();
      chdirSpy.mockRestore();
    }

    expect(exitCalled).toBe(false);
  });
});

// ── ^C while a foreground operation runs ─────────────────────────────────────

describe("^C while a command or query runs (the routing loop owns ^C)", () => {
  beforeEach(() => {
    capturedControllers.list = [];
    createdSockets.list = [];
    makeMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("aborts a slow command that honours its signal, returns to the prompt, and leaves no stdin listener behind", async () => {
    const promptsUsed: string[] = [];
    let listenersAtFirstPrompt = 0;
    let listenersAfterCommand = -1;
    let prepareSignal: AbortSignal | undefined;
    mockInput.ask.mockImplementation((promptStr: string) => {
      promptsUsed.push(promptStr);
      if (promptsUsed.length === 1) {
        listenersAtFirstPrompt = process.stdin.listenerCount("data");
        // The workspace's clone blocks until its signal aborts.
        const ws = vi.mocked(Workspace).mock.results.at(-1)!.value as { prepare: ReturnType<typeof vi.fn> };
        ws.prepare.mockImplementation((signal: AbortSignal) => new Promise((_resolve, reject) => {
          prepareSignal = signal;
          signal.addEventListener("abort", () => reject(signal.reason));
        }));
        void vi.waitFor(() => expect(prepareSignal).toBeDefined()).then(() => process.stdin.emit("data", "\x03"));
        return Promise.resolve("/worker:start");
      }
      if (promptsUsed.length === 2) listenersAfterCommand = process.stdin.listenerCount("data");
      return Promise.resolve("__eof__");
    });
    const agent = newAgent();
    const printSpy = vi.spyOn(agent.display, "print");

    await runAgent(false, agent);

    expect(prepareSignal!.aborted).toBe(true);
    expect(createdSockets.list).toHaveLength(0); // never connected
    expect(promptsUsed[1]).toBe("\n> "); // back at the REPL prompt
    expect(listenersAfterCommand).toBe(listenersAtFirstPrompt);
    const output = printSpy.mock.calls.map(c => String(c[0])).join("\n");
    expect(output).toContain("Workspace creation cancelled");
    expect(output).toContain("Worker mode not started.");
  });

  it("interrupts a running query exactly once, without also reserving or stopping the worker", async () => {
    let queryAborts = 0;
    const runQuery = vi.fn().mockImplementation((_prompt: string, _sid: unknown, ac: AbortController) =>
      new Promise((resolve) => {
        ac.signal.addEventListener("abort", () => {
          queryAborts++;
          resolve({ sessionId: undefined, stats: { inputTokens: 0, outputTokens: 0 }, stallRetry: false });
        });
      }));
    vi.mocked(AgentController).mockImplementation(function() {
      return { runQuery } as unknown as AgentController;
    });

    const promptsUsed: string[] = [];
    mockInput.ask.mockImplementation((promptStr: string) => {
      promptsUsed.push(promptStr);
      if (promptsUsed.length === 1) return Promise.resolve("/worker:start");
      if (promptsUsed.length === 2) {
        ackHello();
        void vi.waitFor(() => expect(runQuery).toHaveBeenCalled()).then(() => process.stdin.emit("data", "\x03"));
        return Promise.resolve("do some work"); // typed while waiting
      }
      return Promise.resolve("__eof__");
    });

    await runAgent(false);

    expect(runQuery).toHaveBeenCalledOnce();
    expect(queryAborts).toBe(1);
    expect(sentTypes()).not.toContain("worker_reserved");
    expect(promptsUsed[2]).toBe(""); // still waiting for a task, not reserved or stopped
  });
});

describe("routing loop", () => {
  beforeEach(() => {
    capturedControllers.list = [];
    createdSockets.list = [];
    makeMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** Spy on what the agent prints; returns a getter for the plain text so far. */
  function printedBy(agent: BrunelAgent): () => string {
    const lines: string[] = [];
    vi.spyOn(agent.display, "print").mockImplementation((line) => { if (line) lines.push(stripAnsi(String(line))); });
    return () => lines.join("\n");
  }

  /** Answer each prompt with the next input; ^D once they run out. */
  function typeInputs(...inputs: Array<string | (() => string | Promise<string>)>): string[] {
    const prompts: string[] = [];
    mockInput.ask.mockImplementation(async (promptStr: string) => {
      prompts.push(promptStr);
      const next = inputs.shift();
      return next === undefined ? "__eof__" : typeof next === "string" ? next : await next();
    });
    return prompts;
  }

  const queryResult = (sessionId: string) => ({ sessionId, stats: { inputTokens: 1, outputTokens: 1 }, stallRetry: false });

  it("reports an unknown command and returns to the prompt", async () => {
    const agent = newAgent();
    const printed = printedBy(agent);
    const prompts = typeInputs("/no-such-command");
    await runAgent(false, agent);
    expect(printed()).toContain("Unknown command: /no-such-command");
    expect(prompts).toEqual(["\n> ", "\n> "]);
  });

  it("/clear starts a fresh conversation for the next query", async () => {
    const runQuery = vi.fn()
      .mockResolvedValueOnce(queryResult("s1"))
      .mockResolvedValueOnce(queryResult("s1"))
      .mockResolvedValueOnce(queryResult("s2"));
    vi.mocked(AgentController).mockImplementation(function() { return { runQuery } as unknown as AgentController; });
    const agent = newAgent();
    const printed = printedBy(agent);
    typeInputs("first", "second", "/clear", "third");

    await runAgent(false, agent);

    // The second query continues the first's session; the third, after /clear, doesn't.
    expect(runQuery.mock.calls.map(([prompt, sessionId]) => [prompt, sessionId])).toEqual([
      ["first", undefined],
      ["second", "s1"],
      ["third", undefined],
    ]);
    expect(printed()).toContain(stripAnsi(agent.display.renderer.clearBreak()).trim());
  });

  it("asks before a workspace operation loses data, and honours the answer", async () => {
    const agent = newAgent();
    const printed = printedBy(agent);
    await runAgent(false, agent);
    const confirm = vi.mocked(Workspace).mock.calls.at(-1)![4] as (msg: string) => Promise<boolean>;

    mockPicker.pick.mockResolvedValueOnce(1); // "No, cancel"
    expect(await confirm("2 uncommitted files")).toBe(false);
    expect(printed()).toContain("Potential data loss:\n2 uncommitted files");
    expect(mockPicker.pick).toHaveBeenLastCalledWith(["Yes, proceed", "No, cancel"]);

    mockPicker.pick.mockResolvedValueOnce(0); // "Yes, proceed"
    expect(await confirm("2 uncommitted files")).toBe(true);
  });

  it("SIGTERM says goodbye to the foreman, removes the workspace and exits 0", async () => {
    // What had happened by the time the agent exited.
    let atExit: { goodbye: boolean; destroyed: boolean } | undefined;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      const workspace = vi.mocked(Workspace).mock.results.at(-1)!.value as { destroy: ReturnType<typeof vi.fn> };
      atExit = { goodbye: sentTypes().includes("worker_goodbye"), destroyed: workspace.destroy.mock.calls.length > 0 };
    }) as never);
    vi.spyOn(process, "chdir").mockImplementation(() => {});
    const agent = newAgent();
    typeInputs(
      "/worker:start",
      async () => {
        ackHello();
        process.emit("SIGTERM");
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled());
        return "__eof__";
      },
    );

    await agent.start(null);

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(atExit).toEqual({ goodbye: true, destroyed: true });
  });

  it("a SIGINT with nothing running neither exits nor interrupts the session", async () => {
    const agent = newAgent();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const prompts = typeInputs(async () => { process.emit("SIGINT"); return ""; });
    vi.spyOn(process, "chdir").mockImplementation(() => {});
    await agent.start(null);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(prompts).toEqual(["\n> ", "\n> "]);
  });

  it("holds GitHub events that arrive once the user starts typing, and says so at the next prompt", async () => {
    const agent = newAgent();
    const printed = printedBy(agent);
    mockPicker.pick.mockResolvedValue(1); // confirm quitting the task on the final ^D
    typeInputs(
      "/worker:start",
      async () => {
        ackHello();
        const ctrl = capturedControllers.list[0];
        (ctrl as any).currentTaskId = "task-99";
        (ctrl as any).currentIssue = { number: 99, title: "Test", body: "", labels: [], repoUrl: "" };
        // The user's first keystroke at the prompt pauses event processing.
        const onFirstKeystroke = mockInput.on.mock.calls.find(([name]) => name === "firstKeystroke")![1] as () => void;
        onFirstKeystroke();
        createdSockets.list.at(-1)!.emit("message", Buffer.from(JSON.stringify({
          type: "event_notification",
          taskId: "task-99",
          event: { id: "d1", name: "issue_comment", payload: { action: "created", issue: { number: 99 }, comment: { body: "please fix", user: { login: "someone" } } } },
        })));
        await vi.waitFor(() => expect(ctrl.pendingEventDetails).toHaveLength(1));
        return "";
      },
    );

    await runAgent(false, agent);

    expect(printed()).toContain("1 event received (issue_comment/created) — /worker:resume-events to process them");
  });
});
