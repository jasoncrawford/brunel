import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { GithubAppAuth, GithubTokenUnavailableError } from "../src/agent/models/github-app-auth.js";
import type { Workspace } from "../src/agent/models/workspace.js";
import type * as Wire from "../shared/wire.js";

const NOW = new Date("2026-12-20T20:00:00Z").getTime();
const MIN = 60_000;

function makeAuth(token = "ghs_one", expiresInMs = 60 * MIN): Wire.GithubAuth {
  return {
    token,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    bot: { login: "brunel-foreman[bot]", name: "brunel-foreman[bot]", email: "99+brunel-foreman[bot]@users.noreply.github.com" },
    supervisor: { login: "alice", name: "alice", email: "7+alice@users.noreply.github.com" },
  };
}

function fakeWorkspace() {
  return {
    useBotIdentity: vi.fn().mockResolvedValue(undefined),
    useUserIdentity: vi.fn().mockResolvedValue(undefined),
  } as unknown as Workspace & { useBotIdentity: ReturnType<typeof vi.fn>; useUserIdentity: ReturnType<typeof vi.fn> };
}

let ghDir: string;
let workspace: ReturnType<typeof fakeWorkspace>;
let gh: GithubAppAuth;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW);
  ghDir = path.join(os.tmpdir(), `brunel-gh-test-${process.pid}-${Math.random().toString(36).slice(2)}`);
  workspace = fakeWorkspace();
  gh = new GithubAppAuth({ ghConfigDir: ghDir, getWorkspace: () => workspace });
});

afterEach(async () => {
  await gh.clear();
  vi.useRealTimers();
  fs.rmSync(ghDir, { recursive: true, force: true });
});

const hostsYml = () => fs.readFileSync(path.join(ghDir, "hosts.yml"), "utf8");

// ── apply ──────────────────────────────────────────────────────────────────────

describe("apply", () => {
  it("is inactive until credentials are applied", () => {
    expect(gh.active).toBe(false);
    expect(gh.queryEnv()).toBeUndefined();
    expect(gh.systemPromptAppend()).toBeUndefined();
  });

  it("configures the workspace's git auth and commit identity as the bot", async () => {
    await gh.apply(makeAuth());
    expect(gh.active).toBe(true);
    expect(workspace.useBotIdentity).toHaveBeenCalledWith("ghs_one", { name: "brunel-foreman[bot]", email: "99+brunel-foreman[bot]@users.noreply.github.com" });
  });

  it("writes the token to a private gh hosts.yml", async () => {
    await gh.apply(makeAuth());
    const yml = hostsYml();
    expect(yml).toContain("github.com:");
    expect(yml).toContain('oauth_token: "ghs_one"');
    expect(yml).toContain('user: "brunel-foreman[bot]"');
    expect(yml).toContain("git_protocol: https");
    expect(fs.statSync(path.join(ghDir, "hosts.yml")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(ghDir).mode & 0o777).toBe(0o700);
  });

  it("rewrites hosts.yml with a new token", async () => {
    await gh.apply(makeAuth("ghs_one"));
    await gh.apply(makeAuth("ghs_two"));
    expect(hostsYml()).toContain('"ghs_two"');
    expect(hostsYml()).not.toContain("ghs_one");
  });

  it("clears a previous failure", async () => {
    gh.fail("App uninstalled");
    expect(gh.failure).toBe("App uninstalled");
    await gh.apply(makeAuth());
    expect(gh.failure).toBeUndefined();
  });

  it("emits change", async () => {
    const onChange = vi.fn();
    gh.on("change", onChange);
    await gh.apply(makeAuth());
    expect(onChange).toHaveBeenCalled();
  });
});

// ── query integration ──────────────────────────────────────────────────────────

describe("queryEnv", () => {
  it("strips git author/committer overrides so commits are authored as the bot", async () => {
    await gh.apply(makeAuth());
    const env = gh.queryEnv({ GIT_AUTHOR_NAME: "u", GIT_AUTHOR_EMAIL: "u@x", GIT_COMMITTER_NAME: "u", GIT_COMMITTER_EMAIL: "u@x", PATH: "/bin" })!;
    expect(Object.keys(env).filter((k) => k.startsWith("GIT_"))).toEqual([]);
    expect(env.PATH).toBe("/bin");
  });

  it("points gh at the private config dir and strips the user's token vars", async () => {
    await gh.apply(makeAuth());
    const env = gh.queryEnv({ PATH: "/bin", GH_TOKEN: "ghp_user", GITHUB_TOKEN: "ghp_user2", HOME: "/home/a" })!;
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/a", GH_CONFIG_DIR: ghDir });
  });

  it("never carries the bot token in the environment", async () => {
    await gh.apply(makeAuth());
    expect(Object.values(gh.queryEnv({})!)).not.toContain("ghs_one");
  });
});

describe("systemPromptAppend", () => {
  it("asks for a Co-authored-by trailer and a Supervised-by line naming the human", async () => {
    await gh.apply(makeAuth());
    const text = gh.systemPromptAppend()!;
    expect(text).toContain("Co-authored-by: alice <7+alice@users.noreply.github.com>");
    expect(text).toContain("Supervised by @alice");
  });
});

// ── refresh ────────────────────────────────────────────────────────────────────

describe("refresh", () => {
  it("schedules a refresh ahead of expiry and applies the new token", async () => {
    const source = vi.fn(async () => makeAuth("ghs_two"));
    gh.setTokenSource(source);
    await gh.apply(makeAuth("ghs_one", 60 * MIN));

    await vi.advanceTimersByTimeAsync(40 * MIN);
    expect(source).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(source).toHaveBeenCalledTimes(1);
    expect(hostsYml()).toContain('"ghs_two"');
    expect(workspace.useBotIdentity).toHaveBeenLastCalledWith("ghs_two", expect.anything());
  });

  it("does not refresh in a tight loop when a refreshed token is already near expiry", async () => {
    const source = vi.fn(async () => makeAuth("ghs_short", 5 * MIN));
    gh.setTokenSource(source);
    await gh.apply(makeAuth("ghs_one", 5 * MIN));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(source).toHaveBeenCalledTimes(1);
  });

  it("refreshes immediately when the token is already within the refresh window", async () => {
    const source = vi.fn().mockResolvedValue(makeAuth("ghs_two"));
    gh.setTokenSource(source);
    await gh.apply(makeAuth("ghs_one", 2 * MIN));
    await vi.advanceTimersByTimeAsync(0);
    expect(source).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight request between concurrent refreshes", async () => {
    let resolve!: (a: Wire.GithubAuth) => void;
    const source = vi.fn(() => new Promise<Wire.GithubAuth>((r) => { resolve = r; }));
    gh.setTokenSource(source);
    await gh.apply(makeAuth());
    const a = gh.refresh();
    const b = gh.refresh();
    resolve(makeAuth("ghs_two"));
    expect(await a).toBe(true);
    expect(await b).toBe(true);
    expect(source).toHaveBeenCalledTimes(1);
  });

  it("records the failure reason, emits refresh-failed, and retries later", async () => {
    const source = vi.fn()
      .mockRejectedValueOnce(new Error("Not connected to the foreman"))
      .mockResolvedValueOnce(makeAuth("ghs_two"));
    gh.setTokenSource(source);
    const onFail = vi.fn();
    gh.on("refresh-failed", onFail);
    await gh.apply(makeAuth());

    expect(await gh.refresh()).toBe(false);
    expect(gh.failure).toBe("Not connected to the foreman");
    expect(onFail).toHaveBeenCalledWith("Not connected to the foreman");

    await vi.advanceTimersByTimeAsync(MIN);
    expect(source).toHaveBeenCalledTimes(2);
    expect(gh.failure).toBeUndefined();
  });

  it("treats an unavailable token source as expected: no failure, no event, retries later", async () => {
    const source = vi.fn()
      .mockRejectedValueOnce(new GithubTokenUnavailableError("Not connected to the foreman"))
      .mockResolvedValueOnce(makeAuth("ghs_two"));
    gh.setTokenSource(source);
    const onFail = vi.fn();
    const onChange = vi.fn();
    gh.on("refresh-failed", onFail);
    await gh.apply(makeAuth());
    gh.on("change", onChange);

    expect(await gh.refresh()).toBe(false);
    expect(gh.failure).toBeUndefined();
    expect(onFail).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(gh.auth?.token).toBe("ghs_one");

    await vi.advanceTimersByTimeAsync(MIN);
    expect(source).toHaveBeenCalledTimes(2);
    expect(gh.auth?.token).toBe("ghs_two");
  });

  it("fails without a token source", async () => {
    await gh.apply(makeAuth());
    expect(await gh.refresh()).toBe(false);
    expect(gh.failure).toMatch(/foreman/i);
  });

  it("does nothing when inactive", async () => {
    const source = vi.fn();
    gh.setTokenSource(source);
    expect(await gh.refresh()).toBe(false);
    expect(source).not.toHaveBeenCalled();
  });

  it("drops a refresh that resolves after clear()", async () => {
    let resolve!: (a: Wire.GithubAuth) => void;
    gh.setTokenSource(() => new Promise<Wire.GithubAuth>((r) => { resolve = r; }));
    await gh.apply(makeAuth());
    const p = gh.refresh();
    await gh.clear();
    resolve(makeAuth("ghs_late"));
    await p;
    expect(gh.active).toBe(false);
    expect(fs.existsSync(ghDir)).toBe(false);
  });
});

// ── clear ──────────────────────────────────────────────────────────────────────

describe("clear", () => {
  it("removes the gh config dir, restores the user's git identity, and stops refreshing", async () => {
    const source = vi.fn().mockResolvedValue(makeAuth("ghs_two"));
    gh.setTokenSource(source);
    await gh.apply(makeAuth());
    await gh.clear();

    expect(gh.active).toBe(false);
    expect(fs.existsSync(ghDir)).toBe(false);
    expect(workspace.useUserIdentity).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120 * MIN);
    expect(source).not.toHaveBeenCalled();
  });

  it("clears a recorded failure", async () => {
    gh.fail("nope");
    await gh.clear();
    expect(gh.failure).toBeUndefined();
  });

  it("does not touch the workspace when bot auth was never applied", async () => {
    await gh.clear();
    expect(workspace.useUserIdentity).not.toHaveBeenCalled();
  });
});

// ── handleToolOutput ───────────────────────────────────────────────────────────

describe("handleToolOutput", () => {
  const AUTH_FAILURES = [
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
    "HTTP 401: Bad credentials (https://api.github.com/graphql)",
    '{\n  "message": "Bad credentials",\n  "documentation_url": "https://docs.github.com/rest"\n}',
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "error: The requested URL returned error: 401",
  ];

  it.each(AUTH_FAILURES)("refreshes and tells the agent to retry on: %s", async (output) => {
    const source = vi.fn().mockResolvedValue(makeAuth("ghs_two"));
    gh.setTokenSource(source);
    await gh.apply(makeAuth());

    const context = await gh.handleToolOutput(output);

    expect(source).toHaveBeenCalledTimes(1);
    expect(context).toMatch(/refreshed/i);
    expect(context).toMatch(/re-run/i);
  });

  it("ignores output without an auth failure", async () => {
    const source = vi.fn();
    gh.setTokenSource(source);
    await gh.apply(makeAuth());
    expect(await gh.handleToolOutput("To github.com:o/r.git\n * [new branch] x -> x")).toBeUndefined();
    expect(source).not.toHaveBeenCalled();
  });

  it("explains why GitHub writes are failing when the refresh fails", async () => {
    gh.setTokenSource(vi.fn().mockRejectedValue(new Error("The GitHub App was uninstalled")));
    await gh.apply(makeAuth());

    const context = await gh.handleToolOutput("HTTP 401: Bad credentials");

    expect(context).toContain("The GitHub App was uninstalled");
    expect(context).not.toMatch(/re-run/i);
  });

  it("explains why GitHub writes are failing while the token source is unavailable", async () => {
    gh.setTokenSource(vi.fn().mockRejectedValue(new GithubTokenUnavailableError("Not connected to the foreman")));
    await gh.apply(makeAuth());

    const first = await gh.handleToolOutput("HTTP 401: Bad credentials");
    const second = await gh.handleToolOutput("HTTP 401: Bad credentials");

    for (const context of [first, second]) {
      expect(context).toContain("Not connected to the foreman");
      expect(context).not.toMatch(/re-run|just refreshed/i);
    }
  });

  it("ignores auth-failure text from commands that don't talk to GitHub", async () => {
    const source = vi.fn();
    gh.setTokenSource(source);
    await gh.apply(makeAuth());
    expect(await gh.handleToolOutput('src/x.ts: const RE = /Bad credentials/', 'grep -r "Bad credentials" src')).toBeUndefined();
    expect(await gh.handleToolOutput("HTTP 401: Bad credentials", "npm test")).toBeUndefined();
    expect(source).not.toHaveBeenCalled();
  });

  it.each(["git push -u origin x", "gh pr create --fill", "cd /w && curl -s https://api.github.com/user"])(
    "inspects output of GitHub commands: %s", async (command) => {
      gh.setTokenSource(vi.fn().mockResolvedValue(makeAuth("ghs_two")));
      await gh.apply(makeAuth());
      expect(await gh.handleToolOutput("HTTP 401: Bad credentials", command)).toMatch(/re-run/i);
    });

  it("does nothing when bot auth is not active (the user's own credentials are in use)", async () => {
    const source = vi.fn();
    gh.setTokenSource(source);
    expect(await gh.handleToolOutput("HTTP 401: Bad credentials")).toBeUndefined();
    expect(source).not.toHaveBeenCalled();
  });

  it("does not refresh again right after a refresh (avoids loops on persistent failures)", async () => {
    const source = vi.fn().mockResolvedValue(makeAuth("ghs_two"));
    gh.setTokenSource(source);
    await gh.apply(makeAuth());
    await gh.handleToolOutput("HTTP 401: Bad credentials");
    const second = await gh.handleToolOutput("HTTP 401: Bad credentials");
    expect(source).toHaveBeenCalledTimes(1);
    expect(second).toMatch(/just refreshed/i);
  });
});
