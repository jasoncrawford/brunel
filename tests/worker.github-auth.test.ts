/**
 * Worker-side handling of bot GitHub credentials: applying them from
 * task_assigned / hello_ack, refreshing via request_github_token → github_token,
 * surfacing failures, and clearing them when the task ends.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "events";
import { WorkerController } from "../src/agent/controllers/worker-controller.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { GithubAppAuth } from "../src/agent/models/github-app-auth.js";
import { Picker, type PickConfig } from "../src/agent/views/picker.js";
import * as Wire from "../shared/wire.js";
import { stripAnsi } from "./helpers/output.js";
import { spyOnNextMessageHandled, makeMockDisplay, type MockDisplay } from "./helpers/worker.js";
import { CommandRegistry } from "../src/agent/controllers/command-controller.js";

const AGENT_ID = "test-worker-id";

const ISSUE: Wire.TaskIssue = {
  number: 595,
  title: "Some task",
  body: "Task body",
  labels: [],
  repoUrl: "https://github.com/owner/repo",
  status: "assigned",
};

function makeAuth(token = "ghs_one"): Wire.GithubAuth {
  return {
    token,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    bot: { login: "brunel-foreman[bot]", name: "brunel-foreman[bot]", email: "99+brunel-foreman[bot]@users.noreply.github.com" },
    supervisor: { login: "alice", name: "alice", email: "7+alice@users.noreply.github.com" },
  };
}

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

function sent(ws: FakeWs): Array<Record<string, unknown>> {
  return ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
}

function foreman(ws: FakeWs, msg: Wire.ForemanMessage) {
  ws.emit("message", Buffer.from(JSON.stringify(msg)));
}

let fakeWs: FakeWs;
let display: MockDisplay;
let status: AgentStatus;
let gh: GithubAppAuth;
let ghDir: string;
let worker: WorkerController;

function printed(): string[] {
  return display.print.mock.calls.map((a) => stripAnsi(String(a[0])));
}

/** Start worker mode and complete a ready handshake. */
async function startRegistered(): Promise<void> {
  await worker.start();
  fakeWs.emit("open");
  foreman(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "ready", repoStatus: "active" });
  await vi.waitFor(() => expect(status.connectionStatus).toBe("connected"));
}

async function assignTask(githubAuth?: Wire.GithubAuth): Promise<void> {
  const prompts = new Promise<void>((r) => worker.once("prompts_ready", () => r()));
  foreman(fakeWs, { type: "task_assigned", taskId: "595", issue: ISSUE, baseSeqId: 1, ...(githubAuth && { githubAuth }) });
  await prompts;
}

beforeEach(() => {
  fakeWs = new FakeWs();
  display = makeMockDisplay();
  status = new AgentStatus({ agentId: AGENT_ID });
  ghDir = path.join(os.tmpdir(), `brunel-gh-worker-test-${process.pid}-${Math.random().toString(36).slice(2)}`);
  gh = new GithubAppAuth({ ghConfigDir: ghDir });
  const picker = {
    pick: vi.fn().mockImplementation(async (_opts: string[], config?: PickConfig) => config == null ? 0 : { type: "selected", index: 0 }),
  } as unknown as Picker;
  worker = new WorkerController(status, display, picker, undefined, "owner/repo", {
    wsFactory: vi.fn().mockReturnValue(fakeWs),
    githubAppAuth: gh,
  });
});

afterEach(async () => {
  await gh.clear();
  fs.rmSync(ghDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("worker_hello", () => {
  it("advertises the github_app_auth capability", async () => {
    await startRegistered();
    const hello = sent(fakeWs).find((m) => m.type === "worker_hello");
    expect(hello?.capabilities).toEqual(["github_app_auth", "auth_recovery"]);
  });

  it("doesn't advertise github_app_auth without GithubAppAuth", async () => {
    worker = new WorkerController(status, display, { pick: vi.fn() } as unknown as Picker, undefined, "owner/repo", {
      wsFactory: vi.fn().mockReturnValue(fakeWs),
    });
    await startRegistered();
    const hello = sent(fakeWs).find((m) => m.type === "worker_hello");
    expect(hello?.capabilities).toEqual(["auth_recovery"]);
  });
});

describe("applying credentials", () => {
  it("applies githubAuth from task_assigned before the task prompt is queued", async () => {
    await startRegistered();
    let activeWhenQueued: boolean | undefined;
    worker.once("prompts_ready", () => { activeWhenQueued = gh.active; });
    await assignTask(makeAuth());
    expect(activeWhenQueued).toBe(true);
    expect(gh.auth?.token).toBe("ghs_one");
  });

  it("uses the user's credentials when task_assigned has no githubAuth", async () => {
    await startRegistered();
    await gh.apply(makeAuth("ghs_stale"));
    await assignTask();
    expect(gh.active).toBe(false);
  });

  it("applies githubAuth from an assigned hello_ack (reconnect)", async () => {
    await startRegistered();
    await assignTask(makeAuth("ghs_one"));
    foreman(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "assigned", repoStatus: "active", githubAuth: makeAuth("ghs_two") });
    await vi.waitFor(() => expect(gh.auth?.token).toBe("ghs_two"));
  });
});

describe("refreshing", () => {
  it("requests a token from the foreman and applies the reply", async () => {
    await startRegistered();
    await assignTask(makeAuth("ghs_one"));

    const refreshed = gh.refresh();
    await vi.waitFor(() => expect(sent(fakeWs).some((m) => m.type === "request_github_token")).toBe(true));
    expect(sent(fakeWs).find((m) => m.type === "request_github_token")).toEqual({ type: "request_github_token", workerId: AGENT_ID });
    foreman(fakeWs, { type: "github_token", githubAuth: makeAuth("ghs_two") });

    expect(await refreshed).toBe(true);
    expect(gh.auth?.token).toBe("ghs_two");
  });

  it("surfaces the foreman's reason when it can't mint a token", async () => {
    await startRegistered();
    await assignTask(makeAuth());

    const refreshed = gh.refresh();
    await vi.waitFor(() => expect(sent(fakeWs).some((m) => m.type === "request_github_token")).toBe(true));
    foreman(fakeWs, { type: "github_token", error: "The GitHub App was uninstalled" });

    expect(await refreshed).toBe(false);
    expect(gh.failure).toBe("The GitHub App was uninstalled");
    expect(status.githubAuthWarning).toBe(true);
    expect(printed().some((l) => l.includes("The GitHub App was uninstalled"))).toBe(true);
  });

  it("fails fast, quietly, when not connected to the foreman", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    fakeWs.readyState = 3;

    expect(await gh.refresh()).toBe(false);
    expect(await gh.refresh()).toBe(false);
    // Being offline is expected (e.g. the laptop slept): no warning, no status-bar flag.
    expect(gh.failure).toBeUndefined();
    expect(status.githubAuthWarning).toBe(false);
    expect(printed().some((l) => /credentials unavailable|not connected/i.test(l))).toBe(false);
  });

  it("quietly abandons a pending token request when the connection drops", async () => {
    await startRegistered();
    await assignTask(makeAuth());

    const refreshed = gh.refresh();
    await vi.waitFor(() => expect(sent(fakeWs).some((m) => m.type === "request_github_token")).toBe(true));
    fakeWs.terminate();

    expect(await refreshed).toBe(false);
    expect(gh.failure).toBeUndefined();
    expect(status.githubAuthWarning).toBe(false);
    expect(printed().some((l) => /credentials unavailable/i.test(l))).toBe(false);
  });

  it("quietly abandons a pending token request when the worker pauses for auth", async () => {
    await startRegistered();
    await assignTask(makeAuth());

    const refreshed = gh.refresh();
    await vi.waitFor(() => expect(sent(fakeWs).some((m) => m.type === "request_github_token")).toBe(true));
    foreman(fakeWs, { type: "foreman_error", message: "No GitHub token found.", fatal: false, code: "auth_missing" });

    expect(await refreshed).toBe(false);
    expect(gh.failure).toBeUndefined();
    expect(status.githubAuthWarning).toBe(false);
  });

  it("still tells the agent why GitHub writes fail while disconnected", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    fakeWs.readyState = 3;

    const context = await gh.handleToolOutput("remote: Bad credentials", "git push");
    expect(context).toMatch(/could not refresh/i);
    expect(context).toMatch(/not connected to the foreman/i);
  });
});

describe("unsolicited github_token", () => {
  it("prints a repeated refresh failure only once", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    gh.fail("Not connected to the foreman");
    gh.fail("Not connected to the foreman");
    expect(printed().filter((l) => l.includes("Not connected to the foreman"))).toHaveLength(1);
  });

  it("records a minting error sent alongside the assignment", async () => {
    await startRegistered();
    await assignTask();
    foreman(fakeWs, { type: "github_token", error: "Could not mint a GitHub App token: 403" });
    await vi.waitFor(() => expect(status.githubAuthWarning).toBe(true));
    expect(printed().some((l) => l.includes("403"))).toBe(true);
    expect(printed().some((l) => /your own GitHub credentials/i.test(l))).toBe(true);
  });
});

describe("clearing", () => {
  it("clears credentials when the task is abandoned via /worker:start", async () => {
    const registry = new CommandRegistry();
    worker.registerCommands(registry.scoped("worker"));
    await startRegistered();
    await assignTask(makeAuth());
    await registry.execute("worker:start", ""); // picker → "Yes, abandon and wait for new tasks"
    await vi.waitFor(() => expect(gh.active).toBe(false));
    expect(worker.hasTask()).toBe(false);
  });

  it("falls back to the user's credentials when a reconnect ack carries no githubAuth", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    foreman(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "assigned", repoStatus: "active" });
    await vi.waitFor(() => expect(gh.active).toBe(false));
  });

  it("ignores a late github_token reply once bot auth has been cleared", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    await worker.completeCurrentTask("reserved");
    const handled = spyOnNextMessageHandled(worker);
    foreman(fakeWs, { type: "github_token", githubAuth: makeAuth("ghs_late") });
    await handled();
    expect(gh.active).toBe(false);
  });

  it("rejects a pending token request when credentials are cleared", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    const refreshed = gh.refresh();
    await vi.waitFor(() => expect(sent(fakeWs).some((m) => m.type === "request_github_token")).toBe(true));
    await worker.completeCurrentTask("reserved");
    expect(await refreshed).toBe(false);
    // The stale reply must not be mistaken for a reply to a later request.
    const handled = spyOnNextMessageHandled(worker);
    foreman(fakeWs, { type: "github_token", githubAuth: makeAuth("ghs_late") });
    await handled();
    expect(gh.active).toBe(false);
  });

  it("clears credentials and the warning when the task completes", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    gh.fail("x");
    await worker.completeCurrentTask("reserved");
    expect(gh.active).toBe(false);
    expect(status.githubAuthWarning).toBe(false);
  });

  it("clears credentials when worker mode stops", async () => {
    await startRegistered();
    foreman(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "ready", repoStatus: "active" });
    await gh.apply(makeAuth()); // no task, so stop() doesn't prompt
    await worker.stop();
    await vi.waitFor(() => expect(gh.active).toBe(false));
  });

  it("clears credentials when the task is cancelled", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    foreman(fakeWs, { type: "hello_ack", workerId: AGENT_ID, status: "cancelled", repoStatus: "active" });
    await vi.waitFor(() => expect(gh.active).toBe(false));
  });

  it("clears credentials on a fatal foreman error", async () => {
    await startRegistered();
    await assignTask(makeAuth());
    foreman(fakeWs, { type: "foreman_error", message: "boom", fatal: true });
    await vi.waitFor(() => expect(gh.active).toBe(false));
  });
});
