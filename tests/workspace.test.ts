import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { Workspace, confirmIfUnsafe } from "../src/agent/models/workspace.js";
import { WorkspaceController } from "../src/agent/controllers/workspace-controller.js";
import { CommandRegistry } from "../src/agent/controllers/command-controller.js";
import { stripAnsi } from "./helpers/output.js";
import { CancelledError } from "../src/agent/views/interrupt.js";
import { makeMockDisplay, type MockDisplay } from "./helpers/worker.js";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

// execFile is heavily overloaded; the tests mock one call shape, so type the mock loosely.
const mockExecFile = vi.mocked(execFileCb) as unknown as Mock<(...args: any[]) => any>;

// ── Helpers ────────────────────────────────────────────────────────────────

const BASE_DIR = path.join(os.tmpdir(), `brunel-test-${process.pid}`);
const WORKER_ID = "test-worker-abc";
const REPO_URL = "https://token@github.com/owner/repo.git";

/**
 * Set up the execFile mock with default git/npm behavior.
 * On `git clone`, creates the target .git dir and package.json.
 * Other commands return the matching entry from `responses` (or "").
 */
function setupExecMock(responses: Record<string, string> = {}) {
  mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
    if (cmd === "git" && args[0] === "clone") {
      fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
      fs.writeFileSync(path.join(args[2], "package.json"), "{}");
    }
    const key = args.join(" ");
    cb(null, { stdout: responses[key] ?? "", stderr: "" });
  });
}

async function makeWorkspace(): Promise<Workspace> {
  const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
  await ws.create();
  return ws;
}

beforeEach(() => {
  fs.mkdirSync(BASE_DIR, { recursive: true });
  setupExecMock();
});

afterEach(() => {
  fs.rmSync(BASE_DIR, { recursive: true, force: true });
  mockExecFile.mockReset();
});

// ── create ─────────────────────────────────────────────────────────────────

describe("Workspace.create", () => {
  it("runs git clone when directory does not exist", async () => {
    const ws = await makeWorkspace();
    expect(mockExecFile).toHaveBeenCalledWith(
      "git",
      ["clone", REPO_URL, path.join(BASE_DIR, WORKER_ID)],
      expect.anything(),
      expect.any(Function),
    );
    expect(ws.dir).toBe(path.join(BASE_DIR, WORKER_ID));
  });

  it("skips git clone if .git already exists", async () => {
    const workerDir = path.join(BASE_DIR, WORKER_ID);
    fs.mkdirSync(path.join(workerDir, ".git"), { recursive: true });
    await makeWorkspace();
    expect(mockExecFile).not.toHaveBeenCalledWith(
      "git",
      expect.arrayContaining(["clone"]),
      expect.anything(),
      expect.any(Function),
    );
  });

  it("writes a PID lockfile containing the current PID", async () => {
    const ws = await makeWorkspace();
    const lockPath = path.join(ws.dir, ".brunel.lock");
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe(String(process.pid));
  });

  it("runs npm install after cloning", async () => {
    await makeWorkspace();
    expect(mockExecFile).toHaveBeenCalledWith(
      "npm",
      ["install"],
      { cwd: path.join(BASE_DIR, WORKER_ID) },
      expect.any(Function),
    );
  });

  it("does not run npm install when directory already exists", async () => {
    const workerDir = path.join(BASE_DIR, WORKER_ID);
    fs.mkdirSync(path.join(workerDir, ".git"), { recursive: true });
    await makeWorkspace();
    expect(mockExecFile).not.toHaveBeenCalledWith(
      "npm",
      expect.anything(),
      expect.anything(),
      expect.any(Function),
    );
  });

  it("does not run npm install when cloned repo has no package.json", async () => {
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true }); // no package.json
      }
      cb(null, { stdout: "", stderr: "" });
    });
    await makeWorkspace();
    expect(mockExecFile).not.toHaveBeenCalledWith(
      "npm",
      expect.anything(),
      expect.anything(),
      expect.any(Function),
    );
  });

  describe("cancellation via signal", () => {
    /** Mock where `slowCmd` (e.g. "clone" or "install") blocks until its signal aborts. */
    function setupSlowExec(slowCmd: string) {
      mockExecFile.mockImplementation((cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
        if (cmd === "git" && args[0] === "clone") {
          fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
          fs.writeFileSync(path.join(args[2], "package.json"), "{}");
        }
        if (args[0] === slowCmd) {
          opts.signal?.addEventListener("abort", () => {
            cb(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
          });
          return;
        }
        cb(null, { stdout: "", stderr: "" });
      });
    }

    it.each(["clone", "install"])("aborting during %s kills it, removes the partial checkout, and rejects", async (slowCmd) => {
      setupSlowExec(slowCmd);
      const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
      const ac = new AbortController();
      const p = ws.create(ac.signal);
      await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalledWith(
        expect.anything(), expect.arrayContaining([slowCmd]), expect.objectContaining({ signal: ac.signal }), expect.any(Function),
      ));
      ac.abort();
      await expect(p).rejects.toBe(ac.signal.reason);
      expect(fs.existsSync(ws.dir)).toBe(false);
      expect(ws.isCreated).toBe(false);
    });

    it("if removing the partial checkout fails after aborting, rejects with that failure, not the cancellation", async () => {
      setupSlowExec("clone");
      const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
      const ac = new AbortController();
      const p = ws.create(ac.signal);
      await vi.waitFor(() => expect(fs.existsSync(path.join(ws.dir, ".git"))).toBe(true));
      const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation(() => { throw new Error("EBUSY: resource busy"); });
      try {
        ac.abort();
        await expect(p).rejects.toThrow(/couldn't remove the partial checkout.*EBUSY: resource busy/i);
      } finally {
        rmSpy.mockRestore();
      }
      expect(ws.isCreated).toBe(false);
    });

    it("a real failure of git/npm after aborting is reported as that failure", async () => {
      mockExecFile.mockImplementation((cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
        if (args[0] === "clone") {
          opts.signal?.addEventListener("abort", () => cb(new Error("No space left on device")));
          return;
        }
        cb(null, { stdout: "", stderr: "" });
      });
      const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
      const ac = new AbortController();
      const p = ws.create(ac.signal);
      await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalled());
      ac.abort();
      await expect(p).rejects.toThrow("No space left on device");
    });

    it("rejects without cloning if the signal is already aborted", async () => {
      const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
      const ac = new AbortController();
      ac.abort();
      await expect(ws.create(ac.signal)).rejects.toBe(ac.signal.reason);
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });
});

// ── create: git excludes ──────────────────────────────────────────────────────

describe("Workspace.create — git excludes", () => {
  it("adds .brunel.lock to .git/info/exclude after create", async () => {
    const ws = await makeWorkspace();
    const excludePath = path.join(ws.dir, ".git", "info", "exclude");
    expect(fs.existsSync(excludePath)).toBe(true);
    const lines = fs.readFileSync(excludePath, "utf8").split("\n").map(l => l.trim());
    expect(lines).toContain(".brunel.lock");
  });

  it("does not duplicate .brunel.lock in .git/info/exclude on repeated create", async () => {
    const ws = await makeWorkspace();
    await ws.create(); // second call — workspace dir already has .git
    const excludePath = path.join(ws.dir, ".git", "info", "exclude");
    const lines = fs.readFileSync(excludePath, "utf8").split("\n").map(l => l.trim()).filter(Boolean);
    expect(lines.filter(l => l === ".brunel.lock")).toHaveLength(1);
  });
});

// ── prepare: re-clone path git excludes ────────────────────────────────────────

describe("Workspace.prepare — re-clone path", () => {
  it("adds .brunel.lock to .git/info/exclude after a forced re-clone", async () => {
    let fetchCalls = 0;
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "fetch") {
        if (fetchCalls++ < 2) { cb(new Error("simulated network failure")); return; }
      }
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git", "info"), { recursive: true });
        fs.writeFileSync(path.join(args[2], "package.json"), "{}");
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const ws = await makeWorkspace();
    await ws.prepare(); // fails twice, then re-clones
    const excludePath = path.join(ws.dir, ".git", "info", "exclude");
    expect(fs.existsSync(excludePath)).toBe(true);
    const lines = fs.readFileSync(excludePath, "utf8").split("\n").map(l => l.trim());
    expect(lines).toContain(".brunel.lock");
  });
});

// ── destroy ────────────────────────────────────────────────────────────────

describe("Workspace.destroy", () => {
  it("removes the workspace directory", async () => {
    const ws = await makeWorkspace();
    expect(fs.existsSync(ws.dir)).toBe(true);
    await ws.destroy();
    expect(fs.existsSync(ws.dir)).toBe(false);
  });
});

// ── prepare ──────────────────────────────────────────────────────────────────

describe("Workspace.prepare", () => {
  it("runs fetch, checkout main, reset --hard, clean -fdx", async () => {
    const ws = await makeWorkspace();
    mockExecFile.mockClear();
    await ws.prepare();
    expect(mockExecFile).toHaveBeenCalledWith("git", ["fetch", "origin"], expect.objectContaining({ cwd: ws.dir }), expect.any(Function));
    expect(mockExecFile).toHaveBeenCalledWith("git", ["checkout", "main"], { cwd: ws.dir }, expect.any(Function));
    expect(mockExecFile).toHaveBeenCalledWith("git", ["reset", "--hard", "origin/main"], { cwd: ws.dir }, expect.any(Function));
    expect(mockExecFile).toHaveBeenCalledWith("git", ["clean", "-fdx", "-e", "node_modules", "-e", ".env", "-e", ".brunel.lock"], { cwd: ws.dir }, expect.any(Function));
  });

  it("runs npm install after git operations", async () => {
    const ws = await makeWorkspace();
    // makeWorkspace clone creates package.json; it persists through the mocked clean
    mockExecFile.mockClear();
    await ws.prepare();
    expect(mockExecFile).toHaveBeenCalledWith("npm", ["install"], { cwd: ws.dir }, expect.any(Function));
  });

  it("does not run npm install on prepare when repo has no package.json", async () => {
    const workerDir = path.join(BASE_DIR, WORKER_ID);
    fs.mkdirSync(path.join(workerDir, ".git"), { recursive: true });
    // No package.json in this workspace
    const ws = await makeWorkspace();
    mockExecFile.mockClear();
    await ws.prepare();
    expect(mockExecFile).not.toHaveBeenCalledWith("npm", expect.anything(), expect.anything(), expect.any(Function));
  });

  it("retries once on failure before succeeding", async () => {
    fs.mkdirSync(path.join(BASE_DIR, WORKER_ID, ".git"), { recursive: true });
    const ws = await makeWorkspace();

    let fetchCount = 0;
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: object, cb: Function) => {
      if (args[0] === "fetch" && ++fetchCount === 1) { cb(new Error("network error")); } else { cb(null, { stdout: "", stderr: "" }); }
    });
    await ws.prepare();
    expect(fetchCount).toBe(2);
    expect(mockExecFile).not.toHaveBeenCalledWith("git", expect.arrayContaining(["clone"]), expect.anything(), expect.any(Function));
  });

  it("destroys and re-clones if both retries fail, then succeeds", async () => {
    const dir = path.join(BASE_DIR, WORKER_ID);
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    const ws = await makeWorkspace();
    mockExecFile.mockClear();

    let nonCloneCount = 0;
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
        cb(null, { stdout: "", stderr: "" });
        return;
      }
      if (cmd === "git" && args[0] === "config") { cb(null, { stdout: "", stderr: "" }); return; }
      nonCloneCount++;
      if (nonCloneCount <= 2) { cb(new Error("reset fail")); } else { cb(null, { stdout: "", stderr: "" }); }
    });
    nonCloneCount = 0;
    await ws.prepare();
    expect(mockExecFile).toHaveBeenCalledWith("git", expect.arrayContaining(["clone"]), expect.anything(), expect.any(Function));
  });

  it("throws if the fallback re-clone also fails", async () => {
    const dir = path.join(BASE_DIR, WORKER_ID);
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    const ws = await makeWorkspace();

    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: object, cb: Function) => {
      cb(new Error("always fails"));
    });
    await expect(ws.prepare()).rejects.toThrow("always fails");
  });

  it("clones when there is no checkout yet, writing the lock file", async () => {
    const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
    await ws.prepare();
    expect(mockExecFile).toHaveBeenCalledWith("git", ["clone", REPO_URL, ws.dir], expect.anything(), expect.any(Function));
    expect(mockExecFile).not.toHaveBeenCalledWith("git", ["fetch", "origin"], expect.anything(), expect.any(Function));
    expect(ws.isCreated).toBe(true);
    expect(fs.existsSync(path.join(ws.dir, ".brunel.lock"))).toBe(true);
  });

  it("writes the lock file when resetting an existing checkout", async () => {
    const ws = await makeWorkspace();
    fs.rmSync(path.join(ws.dir, ".brunel.lock"));
    await ws.prepare();
    expect(fs.readFileSync(path.join(ws.dir, ".brunel.lock"), "utf8")).toBe(String(process.pid));
  });
});

// ── checkSafety ────────────────────────────────────────────────────────────

describe("Workspace.checkSafety", () => {
  it("returns empty arrays when working tree is clean and branch is pushed", async () => {
    setupExecMock({
      "status --porcelain": "",
      "log @{u}..HEAD --oneline": "",
    });
    const ws = await makeWorkspace();
    const result = await ws.checkSafety();
    expect(result.uncommittedFiles).toEqual([]);
    expect(result.unpushedCommits).toEqual([]);
    expect(result.noUpstream).toBe(false);
  });

  it("returns uncommitted files when working tree is dirty", async () => {
    setupExecMock({
      "status --porcelain": " M src/foo.ts\n?? newfile.ts",
      "log @{u}..HEAD --oneline": "",
    });
    const ws = await makeWorkspace();
    const result = await ws.checkSafety();
    expect(result.uncommittedFiles).toEqual(["M src/foo.ts", "?? newfile.ts"]);
  });

  it("returns unpushed commits when ahead of upstream", async () => {
    setupExecMock({
      "status --porcelain": "",
      "log @{u}..HEAD --oneline": "abc1234 feat: my commit",
    });
    const ws = await makeWorkspace();
    const result = await ws.checkSafety();
    expect(result.unpushedCommits).toEqual(["abc1234 feat: my commit"]);
    expect(result.noUpstream).toBe(false);
  });

  it("sets noUpstream when branch has no tracking remote", async () => {
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
        cb(null, { stdout: "", stderr: "" });
        return;
      }
      if (cmd === "git" && args[0] === "status") { cb(null, { stdout: "", stderr: "" }); return; }
      if (cmd === "git" && args[0] === "log") {
        cb(new Error("fatal: no upstream configured for branch 'my-branch'"));
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const ws = await makeWorkspace();
    const result = await ws.checkSafety();
    expect(result.noUpstream).toBe(true);
  });

  it("re-throws unexpected git errors (not 'no upstream')", async () => {
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
        cb(null, { stdout: "", stderr: "" });
        return;
      }
      if (cmd === "git" && args[0] === "status") { cb(null, { stdout: "", stderr: "" }); return; }
      if (cmd === "git" && args[0] === "log") { cb(new Error("fatal: corrupt object store")); return; }
      cb(null, { stdout: "", stderr: "" });
    });
    const ws = await makeWorkspace();
    await expect(ws.checkSafety()).rejects.toThrow("corrupt object store");
  });
});

// ── confirmIfUnsafe ─────────────────────────────────────────────────────────

describe("confirmIfUnsafe", () => {
  it("returns true without calling confirm when workspace is clean", async () => {
    setupExecMock({
      "status --porcelain": "",
      "log @{u}..HEAD --oneline": "",
    });
    const ws = await makeWorkspace();
    const confirm = vi.fn().mockResolvedValue(true);
    const result = await confirmIfUnsafe(ws, confirm);
    expect(result).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("calls confirm with warning when there are uncommitted files", async () => {
    setupExecMock({
      "status --porcelain": " M src/foo.ts",
      "log @{u}..HEAD --oneline": "",
    });
    const ws = await makeWorkspace();
    const confirm = vi.fn().mockResolvedValue(true);
    const result = await confirmIfUnsafe(ws, confirm);
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0][0]).toContain("src/foo.ts");
    expect(result).toBe(true);
  });

  it("returns false when user declines", async () => {
    setupExecMock({
      "status --porcelain": " M src/foo.ts",
      "log @{u}..HEAD --oneline": "",
    });
    const ws = await makeWorkspace();
    const confirm = vi.fn().mockResolvedValue(false);
    const result = await confirmIfUnsafe(ws, confirm);
    expect(result).toBe(false);
  });
});

// ── prune ──────────────────────────────────────────────────────────────────

function makeWorkspaceForPrune(workspaceDir: string): Workspace {
  return new Workspace(workspaceDir, WORKER_ID, REPO_URL, "/cwd", async () => true);
}

describe("Workspace.prune", () => {
  it("returns empty array when baseDir does not exist", async () => {
    const ws = makeWorkspaceForPrune(path.join(BASE_DIR, "nonexistent"));
    const result = await ws.prune();
    expect(result).toEqual([]);
  });

  it("removes directories with no lockfile", async () => {
    const ws = makeWorkspaceForPrune(BASE_DIR);
    const orphanDir = path.join(BASE_DIR, "orphan-no-lock");
    fs.mkdirSync(orphanDir);
    const removed = await ws.prune();
    expect(removed).toContain(orphanDir);
    expect(fs.existsSync(orphanDir)).toBe(false);
  });

  it("removes directories whose lockfile has a dead PID", async () => {
    const ws = makeWorkspaceForPrune(BASE_DIR);
    const orphanDir = path.join(BASE_DIR, "orphan-dead-pid");
    fs.mkdirSync(orphanDir);
    // PID 2147483647 is the max int32 — almost certainly not running
    fs.writeFileSync(path.join(orphanDir, ".brunel.lock"), "2147483647");
    const removed = await ws.prune();
    expect(removed).toContain(orphanDir);
    expect(fs.existsSync(orphanDir)).toBe(false);
  });

  it("keeps directories whose lockfile has a live PID", async () => {
    const ws = makeWorkspaceForPrune(BASE_DIR);
    const activeDir = path.join(BASE_DIR, "active-worker");
    fs.mkdirSync(activeDir);
    // Current process PID is definitely alive
    fs.writeFileSync(path.join(activeDir, ".brunel.lock"), String(process.pid));
    const removed = await ws.prune();
    expect(removed).not.toContain(activeDir);
    expect(fs.existsSync(activeDir)).toBe(true);
  });

  it("ignores non-directory entries", async () => {
    const ws = makeWorkspaceForPrune(BASE_DIR);
    fs.writeFileSync(path.join(BASE_DIR, "somefile.txt"), "content");
    const removed = await ws.prune();
    expect(fs.existsSync(path.join(BASE_DIR, "somefile.txt"))).toBe(true);
    expect(removed).toHaveLength(0);
  });
});

// ── git auth ──────────────────────────────────────────────────────────────────

const CLEAN_REPO_URL = "https://github.com/owner/repo.git";
const EXTRAHEADER = "http.https://github.com/.extraheader";

describe("Workspace git auth", () => {
  const configCalls = () => mockExecFile.mock.calls
    .filter(([cmd, args]) => cmd === "git" && (args as string[])[0] === "config")
    .map(([, args]) => (args as string[]).join(" "));

  it("writes no credentials into git config after a clone (the user's own git credentials apply)", async () => {
    await makeWorkspace();
    expect(configCalls()).toEqual([]);
  });

  it("clones the plain repo URL", async () => {
    const ws = new Workspace(BASE_DIR, WORKER_ID, CLEAN_REPO_URL, "/original-cwd", async () => true);
    await ws.create();
    expect(mockExecFile).toHaveBeenCalledWith("git", ["clone", CLEAN_REPO_URL, ws.dir], expect.anything(), expect.any(Function));
  });

  it.each([["clone"], ["fetch"]])("runs git %s with terminal prompts disabled", async (sub) => {
    const ws = await makeWorkspace();
    if (sub === "fetch") await ws.prepare();
    const call = mockExecFile.mock.calls.find(([cmd, args]) => cmd === "git" && (args as string[])[0] === sub);
    expect(call?.[2]).toMatchObject({ env: expect.objectContaining({ GIT_TERMINAL_PROMPT: "0" }) });
  });

  it("prepare removes a credential header left in an existing workspace before fetching", async () => {
    const ws = await makeWorkspace();
    mockExecFile.mockClear();
    await ws.prepare();
    const calls = mockExecFile.mock.calls.map(([, args]) => (args as string[]).join(" "));
    const unset = calls.indexOf(`config --local --unset ${EXTRAHEADER}`);
    expect(unset).toBeGreaterThanOrEqual(0);
    expect(unset).toBeLessThan(calls.indexOf("fetch origin"));
  });

  it("adds a gh auth hint when a clone fails for lack of credentials", async () => {
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") {
        return cb(new Error("Command failed: git clone\nfatal: could not read Username for 'https://github.com': terminal prompts disabled"));
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const ws = new Workspace(BASE_DIR, WORKER_ID, CLEAN_REPO_URL, "/original-cwd", async () => true);
    await expect(ws.create()).rejects.toThrow(/gh auth setup-git/);
  });

  it("adds a gh auth hint when a fetch fails for lack of credentials", async () => {
    const ws = await makeWorkspace();
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "fetch") {
        return cb(new Error("Command failed: git fetch origin\nfatal: could not read Username for 'https://github.com': terminal prompts disabled"));
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const retries: string[] = [];
    ws.on("reset-retry", ({ error }: { error: string }) => retries.push(error));
    await ws.prepare().catch(() => {});
    expect(retries[0]).toMatch(/gh auth setup-git/);
  });

  it("does not add the hint to other clone failures", async () => {
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") return cb(new Error("fatal: unable to access: Could not resolve host"));
      cb(null, { stdout: "", stderr: "" });
    });
    const ws = new Workspace(BASE_DIR, WORKER_ID, CLEAN_REPO_URL, "/original-cwd", async () => true);
    const err = await ws.create().then(() => { throw new Error("expected create to fail"); }, (e: Error) => e);
    expect(err.message).toContain("Could not resolve host");
    expect(err.message).not.toContain("gh auth");
  });
});

// ── bot identity ────────────────────────────────────────────────────────────

describe("Workspace bot identity", () => {
  const BOT = { name: "brunel-foreman[bot]", email: "99+brunel-foreman[bot]@users.noreply.github.com" };
  const header = (token: string) => "Authorization: Basic " + Buffer.from(`x-access-token:${token}`).toString("base64");
  const gitCalls = () => mockExecFile.mock.calls
    .filter(([cmd]) => cmd === "git")
    .map(([, args]) => (args as string[]).join(" "));

  async function created(): Promise<Workspace> {
    const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
    await ws.create();
    mockExecFile.mockClear();
    return ws;
  }

  it("useBotIdentity writes the bot token header and commit identity to local git config", async () => {
    const ws = await created();
    await ws.useBotIdentity("ghs_bot", BOT);
    expect(gitCalls()).toEqual([
      `config --local http.https://github.com/.extraheader ${header("ghs_bot")}`,
      `config --local user.name ${BOT.name}`,
      `config --local user.email ${BOT.email}`,
    ]);
  });

  it("re-clones keep the bot token while bot identity is in use", async () => {
    const ws = await created();
    await ws.useBotIdentity("ghs_bot", BOT);
    mockExecFile.mockClear();
    let calls = 0;
    // Fail both resets so prepare() falls through to a re-clone.
    mockExecFile.mockImplementation((cmd: string, args: string[], _opts: object, cb: Function) => {
      if (cmd === "git" && args[0] === "fetch" && calls++ < 2) return cb(new Error("boom"));
      if (cmd === "git" && args[0] === "clone") fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
      cb(null, { stdout: "", stderr: "" });
    });
    await ws.prepare();
    expect(gitCalls()).toContain(`config --local http.https://github.com/.extraheader ${header("ghs_bot")}`);
    expect(gitCalls()).toContain(`config --local user.name ${BOT.name}`);
    expect(gitCalls()).toContain(`config --local user.email ${BOT.email}`);
  });

  it("useUserIdentity removes the bot token header and commit identity, leaving the user's own git credentials", async () => {
    const ws = await created();
    await ws.useBotIdentity("ghs_bot", BOT);
    mockExecFile.mockClear();
    await ws.useUserIdentity();
    expect(gitCalls()).toEqual([
      "config --local --unset http.https://github.com/.extraheader",
      "config --local --unset user.name",
      "config --local --unset user.email",
    ]);
  });

  it("prepare keeps the bot token header while bot identity is in use", async () => {
    const ws = await created();
    await ws.useBotIdentity("ghs_bot", BOT);
    mockExecFile.mockClear();
    await ws.prepare();
    expect(gitCalls()).toContain(`config --local http.https://github.com/.extraheader ${header("ghs_bot")}`);
    expect(gitCalls()).not.toContain("config --local --unset http.https://github.com/.extraheader");
  });

  it("useUserIdentity tolerates already-unset keys", async () => {
    const ws = await created();
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: object, cb: Function) => {
      if (args.includes("--unset")) return cb(Object.assign(new Error("exit 5"), { code: 5 }));
      cb(null, { stdout: "", stderr: "" });
    });
    await expect(ws.useUserIdentity()).resolves.toBeUndefined();
  });

  it("are no-ops when the workspace hasn't been created", async () => {
    const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
    await ws.useBotIdentity("ghs_bot", BOT);
    await ws.useUserIdentity();
    expect(gitCalls()).toEqual([]);
  });
});

// ── prepare: cancellation via signal ───────────────────────────────────────────

describe("Workspace.prepare — cancellation via signal", () => {
  /** Mock where commands matching `isSlow` block until their signal aborts. */
  function setupSlowExec(isSlow: (args: string[]) => boolean) {
    mockExecFile.mockImplementation((cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
      if (isSlow(args)) {
        opts.signal?.addEventListener("abort", () => {
          cb(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        });
        return;
      }
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
        fs.writeFileSync(path.join(args[2], "package.json"), "{}");
      }
      cb(null, { stdout: "", stderr: "" });
    });
  }

  it.each(["fetch", "install"])("aborting during %s kills it and rejects without retrying or re-cloning", async (slowCmd) => {
    const ws = await makeWorkspace();
    setupSlowExec(args => args[0] === slowCmd);
    mockExecFile.mockClear();
    const ac = new AbortController();
    const p = ws.prepare(ac.signal);
    await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalledWith(
      expect.anything(), expect.arrayContaining([slowCmd]), expect.objectContaining({ signal: ac.signal }), expect.any(Function),
    ));
    ac.abort();
    await expect(p).rejects.toBe(ac.signal.reason);
    const calls = mockExecFile.mock.calls.map(([, args]) => (args as string[])[0]);
    expect(calls.filter(c => c === slowCmd)).toHaveLength(1);
    expect(calls).not.toContain("clone");
  });

  it("aborting during the fallback re-clone kills it and rejects", async () => {
    const ws = await makeWorkspace();
    mockExecFile.mockImplementation((cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
      if (args[0] === "fetch") { cb(new Error("simulated network failure")); return; }
      if (args[0] === "clone") {
        opts.signal?.addEventListener("abort", () => cb(Object.assign(new Error("aborted"), { name: "AbortError" })));
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const ac = new AbortController();
    const p = ws.prepare(ac.signal);
    await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalledWith(
      "git", expect.arrayContaining(["clone"]), expect.objectContaining({ signal: ac.signal }), expect.any(Function),
    ));
    ac.abort();
    await expect(p).rejects.toBe(ac.signal.reason);
  });

  it.each(["fetch", "install"])("after aborting during %s, running it again ends in a clean, created workspace", async (slowCmd) => {
    const ws = await makeWorkspace();
    setupSlowExec(args => args[0] === slowCmd);
    const ac = new AbortController();
    const p = ws.prepare(ac.signal);
    await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalledWith(
      expect.anything(), expect.arrayContaining([slowCmd]), expect.objectContaining({ signal: ac.signal }), expect.any(Function),
    ));
    ac.abort();
    await expect(p).rejects.toBe(ac.signal.reason);

    setupExecMock();
    mockExecFile.mockClear();
    await ws.prepare();
    expect(mockExecFile).toHaveBeenCalledWith("git", ["reset", "--hard", "origin/main"], { cwd: ws.dir }, expect.any(Function));
    expect(mockExecFile).toHaveBeenCalledWith("npm", ["install"], { cwd: ws.dir }, expect.any(Function));
    expect(ws.isCreated).toBe(true);
    expect(fs.existsSync(path.join(ws.dir, ".brunel.lock"))).toBe(true);
  });

  it("after aborting the fallback re-clone, leaves no half-clone, and running it again clones afresh", async () => {
    const ws = await makeWorkspace();
    mockExecFile.mockImplementation((cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
      if (args[0] === "fetch") { cb(new Error("simulated network failure")); return; }
      if (args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true }); // partial clone
        opts.signal?.addEventListener("abort", () => cb(Object.assign(new Error("aborted"), { name: "AbortError" })));
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const ac = new AbortController();
    const p = ws.prepare(ac.signal);
    await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalledWith(
      "git", expect.arrayContaining(["clone"]), expect.objectContaining({ signal: ac.signal }), expect.any(Function),
    ));
    ac.abort();
    await expect(p).rejects.toBe(ac.signal.reason);
    expect(fs.existsSync(ws.dir)).toBe(false);
    expect(ws.isCreated).toBe(false);

    setupExecMock();
    mockExecFile.mockClear();
    await ws.prepare();
    expect(mockExecFile).toHaveBeenCalledWith("git", ["clone", REPO_URL, ws.dir], expect.anything(), expect.any(Function));
    expect(ws.isCreated).toBe(true);
    expect(fs.existsSync(path.join(ws.dir, ".brunel.lock"))).toBe(true);
  });

  it("after aborting the first clone, running it again clones afresh", async () => {
    const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
    setupSlowExec(args => args[0] === "clone");
    const ac = new AbortController();
    const p = ws.prepare(ac.signal);
    await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalled());
    ac.abort();
    await expect(p).rejects.toBe(ac.signal.reason);
    expect(ws.isCreated).toBe(false);

    setupExecMock();
    await ws.prepare();
    expect(ws.isCreated).toBe(true);
    expect(fs.existsSync(path.join(ws.dir, ".brunel.lock"))).toBe(true);
  });

  it("a real failure after aborting is reported as that failure, without retrying", async () => {
    const ws = await makeWorkspace();
    mockExecFile.mockImplementation((_cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
      if (args[0] === "fetch") {
        opts.signal?.addEventListener("abort", () => cb(new Error("registry down")));
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });
    mockExecFile.mockClear();
    const ac = new AbortController();
    const p = ws.prepare(ac.signal);
    const fetches = () => mockExecFile.mock.calls.filter(([, args]) => (args as string[])[0] === "fetch");
    await vi.waitFor(() => expect(fetches()).toHaveLength(1));
    ac.abort();
    await expect(p).rejects.toThrow("registry down");
    expect(fetches()).toHaveLength(1);
  });

  it("rejects without running anything if the signal is already aborted", async () => {
    const ws = await makeWorkspace();
    mockExecFile.mockClear();
    const ac = new AbortController();
    ac.abort();
    await expect(ws.prepare(ac.signal)).rejects.toBe(ac.signal.reason);
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});

// ── ^C during /workspace:create ──────────────────────────────────────────────

describe("/workspace:create — ^C", () => {
  it("aborts creation, removes the partial checkout, and does not chdir", async () => {
    mockExecFile.mockImplementation((cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
        opts.signal?.addEventListener("abort", () => cb(Object.assign(new Error("aborted"), { name: "AbortError" })));
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const chdirSpy = vi.spyOn(process, "chdir").mockImplementation(() => {});
    try {
      const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
      const display = makeMockDisplay();
      const reg = new CommandRegistry();
      new WorkspaceController(ws, display, { verbose: false }).registerCommands(reg.scoped("workspace"));
      const ac = new AbortController();
      const p = reg.execute("workspace:create", "", ac.signal);
      await vi.waitFor(() => expect(fs.existsSync(path.join(ws.dir, ".git"))).toBe(true));
      ac.abort(new CancelledError()); // ^C (see Foreground)
      await expect(p).rejects.toBeInstanceOf(CancelledError);

      expect(fs.existsSync(ws.dir)).toBe(false);
      expect(ws.isCreated).toBe(false);
      expect(chdirSpy).not.toHaveBeenCalled();
      const printed = display.print.mock.calls.map(([s]) => stripAnsi(String(s))).join("\n");
      expect(printed).toContain("Workspace creation cancelled");
      expect(printed).not.toContain("Workspace created");
    } finally {
      chdirSpy.mockRestore();
    }
  });

  it("if removing the partial checkout fails, rejects with that error rather than reporting a cancellation", async () => {
    mockExecFile.mockImplementation((cmd: string, args: string[], opts: { signal?: AbortSignal }, cb: Function) => {
      if (cmd === "git" && args[0] === "clone") {
        fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
        opts.signal?.addEventListener("abort", () => cb(Object.assign(new Error("aborted"), { name: "AbortError" })));
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });
    const chdirSpy = vi.spyOn(process, "chdir").mockImplementation(() => {});
    let rmSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const ws = new Workspace(BASE_DIR, WORKER_ID, REPO_URL, "/original-cwd", async () => true);
      const display = makeMockDisplay();
      const reg = new CommandRegistry();
      new WorkspaceController(ws, display, { verbose: false }).registerCommands(reg.scoped("workspace"));
      const ac = new AbortController();
      const p = reg.execute("workspace:create", "", ac.signal);
      await vi.waitFor(() => expect(fs.existsSync(path.join(ws.dir, ".git"))).toBe(true));
      rmSpy = vi.spyOn(fs, "rmSync").mockImplementation(() => { throw new Error("EACCES: permission denied"); });
      ac.abort(new CancelledError()); // ^C (see Foreground)
      const err = await p.then(() => undefined, (e: unknown) => e);
      expect(err).not.toBeInstanceOf(CancelledError);
      expect(String(err)).toContain("EACCES: permission denied");
      expect(chdirSpy).not.toHaveBeenCalled();
      const printed = display.print.mock.calls.map(([s]) => stripAnsi(String(s))).join("\n");
      expect(printed).not.toContain("cancelled");
    } finally {
      rmSpy?.mockRestore();
      chdirSpy.mockRestore();
    }
  });
});
