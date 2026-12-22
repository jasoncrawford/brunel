import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { fmtError } from "../../utils.js";

const execFileAsync = promisify(execFileCb);

/**
 * Run a child process. Aborting `signal` kills it and rejects with the
 * signal's reason, so callers can tell a cancellation from a failure by the
 * error alone (see isCancellation). Any other failure rejects unchanged, even
 * if the signal has aborted meanwhile.
 */
async function exec(cmd: string, args: string[], opts: { cwd?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<string> {
  const { cwd, signal, env } = opts;
  try {
    const { stdout } = await execFileAsync(cmd, args, { ...(cwd ? { cwd } : {}), ...(signal ? { signal } : {}), ...(env ? { env } : {}) });
    return stdout.trimEnd();
  } catch (err) {
    // Node's rejection when the signal kills the child.
    if (signal?.aborted && err instanceof Error && err.name === "AbortError") throw signal.reason;
    throw err;
  }
}

/** Whether `err` is the cancellation of `signal` (its reason), rather than a failure. */
function isCancellation(err: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted && err === signal.reason;
}

/** Aborting `signal` kills the child process and rejects with its reason. */
const gitExec = (args: string[], cwd?: string, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string> =>
  exec("git", args, { cwd, signal, env });

/** Aborting `signal` kills the child process and rejects with its reason. */
const npmExec = (args: string[], cwd: string, signal?: AbortSignal): Promise<string> =>
  exec("npm", args, { cwd, signal });

/**
 * Env for git commands that talk to GitHub. With no credentials, git would
 * otherwise prompt for a username on the terminal, which the TUI owns.
 */
const networkEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_TERMINAL_PROMPT: "0" });

/** The git config key holding the bot token's auth header. */
const EXTRAHEADER = "http.https://github.com/.extraheader";

/** git's messages when it has no (valid) credentials for the remote. */
const AUTH_FAILURE = /Authentication failed|could not read (Username|Password)|terminal prompts disabled|Invalid username or password|Repository not found|returned error: 40[13]/i;

/** If `err` is git failing for lack of credentials, add a hint on how to set them up. */
function withAuthHint(err: unknown): unknown {
  if (!(err instanceof Error) || !AUTH_FAILURE.test(err.message)) return err;
  return new Error(
    `${err.message}\nGit may lack GitHub credentials: run \`gh auth setup-git\` (or \`gh auth login\`) to let git use your gh login.`,
    { cause: err },
  );
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class Workspace extends EventEmitter {
  readonly dir: string;
  readonly workspaceDir: string;
  isCreated = false;
  /**
   * Installation token for the GitHub App's bot, while a task runs as the bot.
   * It's the only credential the workspace's git config ever holds: otherwise
   * git uses the user's own credentials (gh's credential helper, keychain, …).
   */
  private botToken: string | undefined;
  /** The bot's commit identity, set alongside botToken. */
  private botIdentity: { name: string; email: string } | undefined;

  private get lockPath(): string {
    return path.join(this.dir, ".brunel.lock");
  }

  constructor(
    workspaceDir: string,
    readonly sessionId: string,
    readonly repoUrl: string,
    readonly originalCwd: string,
    readonly confirm: (msg: string) => Promise<boolean>,
  ) {
    super();
    this.workspaceDir = workspaceDir;
    this.dir = path.join(workspaceDir, sessionId);
  }

  /**
   * Clone the repo into workspaceDir/sessionId if not already present.
   * Runs npm install after a fresh clone.
   * Writes a PID lockfile on every call.
   *
   * Aborting `signal` kills the running git/npm process, removes the partially
   * created checkout, and rejects with the signal's reason. If that removal
   * fails, rejects with the removal error instead (the checkout is left behind).
   */
  async create(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    fs.mkdirSync(path.dirname(this.dir), { recursive: true });
    if (!fs.existsSync(path.join(this.dir, ".git"))) {
      if (fs.existsSync(this.dir)) fs.rmSync(this.dir, { recursive: true, force: true });
      this.emit("create-start", { dir: this.dir });
      this.emit("clone-start", { repoUrl: this.repoUrl, dir: this.dir });
      try {
        try {
          await gitExec(["clone", this.repoUrl, this.dir], undefined, signal, networkEnv());
        } catch (err) {
          throw isCancellation(err, signal) ? err : withAuthHint(err);
        }
        signal?.throwIfAborted();
        await this._configureAuth();
        signal?.throwIfAborted();
        await this._npmInstall(signal);
        signal?.throwIfAborted();
      } catch (err) {
        if (isCancellation(err, signal)) {
          this.isCreated = false;
          try {
            fs.rmSync(this.dir, { recursive: true, force: true });
          } catch (rmErr) {
            throw new Error(`Couldn't remove the partial checkout at ${this.dir}: ${fmtError(rmErr)}`, { cause: rmErr });
          }
        }
        throw err;
      }
    }
    fs.writeFileSync(this.lockPath, String(process.pid));
    this._ensureLocallyIgnored(".brunel.lock");
    this.isCreated = true;
  }

  /**
   * Bring the workspace to a clean, up-to-date checkout of main, ready for a
   * task. With no checkout, clones it (via create()). Otherwise fetches, checks
   * out main, hard resets, cleans, and installs; retries once on failure, then
   * falls back to a fresh clone. Writes the PID lockfile.
   *
   * Repeatable: running it again after a cancel or failure converges on a
   * clean workspace. Aborting `signal` kills the running git/npm process and
   * rejects with the signal's reason, without retrying or re-cloning (a real
   * failure that coincides with the abort rejects with that failure instead).
   */
  async prepare(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!fs.existsSync(path.join(this.dir, ".git"))) {
      await this.create(signal);
      return;
    }
    this.emit("reset-start", { dir: this.dir });
    // Converge the auth config too: drop a credential header that no longer
    // applies (e.g. the user's token, written by older versions).
    await this._configureAuth({ unsetIfNone: true });
    for (let attempt = 1; ; attempt++) {
      try {
        await this._doReset(signal);
        break;
      } catch (err) {
        if (signal?.aborted) throw err; // don't retry what the user cancelled
        if (attempt === 1) {
          this.emit("reset-retry", { dir: this.dir, error: fmtError(err) });
          continue;
        }
        this.emit("reset-reclone", { dir: this.dir, error: fmtError(err), repoUrl: this.repoUrl });
        this.isCreated = false;
        fs.rmSync(this.dir, { recursive: true, force: true });
        await this.create(signal);
        return;
      }
    }
    fs.writeFileSync(this.lockPath, String(process.pid));
    this._ensureLocallyIgnored(".brunel.lock");
    this.isCreated = true;
  }

  private async _doReset(signal?: AbortSignal): Promise<void> {
    const git = async (args: string[]) => {
      signal?.throwIfAborted();
      await gitExec(args, this.dir, signal);
    };
    signal?.throwIfAborted();
    try {
      await gitExec(["fetch", "origin"], this.dir, signal, networkEnv());
    } catch (err) {
      throw isCancellation(err, signal) ? err : withAuthHint(err);
    }
    await git(["checkout", "main"]);
    await git(["reset", "--hard", "origin/main"]);
    await git(["clean", "-fdx", "-e", "node_modules", "-e", ".env", "-e", ".brunel.lock"]);
    signal?.throwIfAborted();
    await this._npmInstall(signal);
  }

  /**
   * Make git act as the GitHub App's bot: push with its installation token and
   * author commits as it. git re-reads local config on every invocation, so
   * calling this again with a refreshed token takes effect immediately, even
   * mid-query. No-op until the workspace is created.
   */
  async useBotIdentity(token: string, identity: { name: string; email: string }): Promise<void> {
    this.botToken = token;
    this.botIdentity = identity;
    if (!this.isCreated) return;
    await this._configureAuth();
  }

  /** Undo useBotIdentity: back to the user's own git credentials and global commit identity. */
  async useUserIdentity(): Promise<void> {
    this.botToken = undefined;
    this.botIdentity = undefined;
    if (!this.isCreated) return;
    await this._configureAuth({ unsetIfNone: true });
  }

  /**
   * While acting as the bot, set http.extraHeader to its token (Basic auth, so
   * it overrides the user's own credentials and stays out of the remote URL)
   * and set its commit identity. With `unsetIfNone`, otherwise remove them.
   */
  private async _configureAuth({ unsetIfNone = false } = {}): Promise<void> {
    if (this.botToken) {
      const encoded = Buffer.from(`x-access-token:${this.botToken}`).toString("base64");
      await gitExec(["config", "--local", EXTRAHEADER, `Authorization: Basic ${encoded}`], this.dir);
    } else if (unsetIfNone) {
      await this._unsetConfig(EXTRAHEADER);
    }
    if (this.botIdentity) {
      await gitExec(["config", "--local", "user.name", this.botIdentity.name], this.dir);
      await gitExec(["config", "--local", "user.email", this.botIdentity.email], this.dir);
    } else if (unsetIfNone) {
      await this._unsetConfig("user.name");
      await this._unsetConfig("user.email");
    }
  }

  /** `git config --unset`, ignoring the error git raises when the key isn't set. */
  private async _unsetConfig(key: string): Promise<void> {
    try {
      await gitExec(["config", "--local", "--unset", key], this.dir);
    } catch {
      // exit 5: key not set — nothing to undo
    }
  }

  private _ensureLocallyIgnored(pattern: string): void {
    const infoDir = path.join(this.dir, ".git", "info");
    fs.mkdirSync(infoDir, { recursive: true });
    const excludesPath = path.join(infoDir, "exclude");
    const existing = fs.existsSync(excludesPath) ? fs.readFileSync(excludesPath, "utf8") : "";
    const lines = existing.split("\n").map(l => l.trim());
    if (lines.includes(pattern)) return;
    const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludesPath, sep + pattern + "\n");
  }

  /** Run npm install if a package.json is present. */
  private async _npmInstall(signal?: AbortSignal): Promise<void> {
    if (!fs.existsSync(path.join(this.dir, "package.json"))) return;
    this.emit("npm-install", { dir: this.dir });
    await npmExec(["install"], this.dir, signal);
  }

  /** Return safety info about the current checkout state. */
  async checkSafety(): Promise<{
    uncommittedFiles: string[];
    unpushedCommits: string[];
    noUpstream: boolean;
  }> {
    const statusOut = await gitExec(["status", "--porcelain"], this.dir);
    const uncommittedFiles = statusOut
      .split("\n")
      .map(l => l.trim())
      .filter(Boolean);

    let unpushedCommits: string[] = [];
    let noUpstream = false;
    try {
      const logOut = await gitExec(["log", "@{u}..HEAD", "--oneline"], this.dir);
      unpushedCommits = logOut
        .split("\n")
        .map(l => l.trim())
        .filter(Boolean);
    } catch (err) {
      const msg = String(err);
      if (msg.includes("no upstream") || msg.includes("no tracking information")) {
        noUpstream = true;
      } else {
        throw err;
      }
    }

    return { uncommittedFiles, unpushedCommits, noUpstream };
  }

  /**
   * A fingerprint of everything checkSafety() looks at: HEAD, its upstream,
   * and the content of staged, modified and untracked (not ignored) files.
   * Equal snapshots mean the same unsaved work. Leaves the index untouched:
   * untracked files are hashed via a throwaway copy of it.
   */
  async snapshot(): Promise<string> {
    const tryGit = (args: string[]) => gitExec(args, this.dir).catch(() => "-");
    const head = await tryGit(["rev-parse", "--verify", "HEAD"]);
    const branch = await tryGit(["symbolic-ref", "-q", "HEAD"]);
    const upstream = await tryGit(["rev-parse", "--verify", "@{u}"]);
    const staged = await tryGit(["write-tree"]);
    const indexPath = path.resolve(this.dir, await gitExec(["rev-parse", "--git-path", "index"], this.dir));
    const tmpIndex = path.join(os.tmpdir(), `brunel-index-${randomUUID()}`);
    try {
      if (fs.existsSync(indexPath)) {
        fs.copyFileSync(indexPath, tmpIndex);
        // Git re-hashes an entry whose mtime isn't older than the index file
        // ("racily clean": the file may have changed in the same timestamp
        // tick it was indexed). A fresh copy would skip that check and miss
        // such an edit, so give it the original's mtime. Rounding down to the
        // second (utimes can't take nanoseconds) only makes more entries racy.
        const mtime = new Date(Math.floor(fs.statSync(indexPath).mtimeMs / 1000) * 1000);
        fs.utimesSync(tmpIndex, mtime, mtime);
      }
      const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
      await gitExec(["add", "-A"], this.dir, undefined, env);
      const worktree = await gitExec(["write-tree"], this.dir, undefined, env);
      return [head, branch, upstream, staged, worktree].join(" ");
    } finally {
      fs.rmSync(tmpIndex, { force: true });
    }
  }

  /**
   * Remove orphaned workspace directories under workspaceDir.
   * A directory is orphaned if it has no .brunel.lock, or its lock PID is dead.
   * Active workers (live PID) are skipped.
   * Returns the list of directories removed.
   */
  async prune(): Promise<string[]> {
    this.emit("prune-start", { workspaceDir: this.workspaceDir });
    if (!fs.existsSync(this.workspaceDir)) return [];
    const entries = fs.readdirSync(this.workspaceDir, { withFileTypes: true });
    const removed: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.workspaceDir, entry.name);
      const lockPath = path.join(dir, ".brunel.lock");
      if (fs.existsSync(lockPath)) {
        const pid = parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
        if (isProcessAlive(pid)) {
          this.emit("prune-skip", { dir, pid });
          continue;
        }
      }
      this.emit("prune-remove", { dir });
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    }
    return removed;
  }

  /** Remove the entire checkout directory. */
  async destroy(): Promise<void> {
    this.emit("destroy", { dir: this.dir });
    fs.rmSync(this.dir, { recursive: true, force: true });
    this.isCreated = false;
  }
}

/**
 * Check whether it is safe to reset or destroy the workspace.
 * If there are uncommitted or unpushed changes, calls confirm(warningMessage).
 * Returns true if safe to proceed, false if the user declined.
 */
export async function confirmIfUnsafe(
  workspace: Workspace,
  confirm: (message: string) => Promise<boolean>,
): Promise<boolean> {
  const safety = await workspace.checkSafety();
  const issues: string[] = [];

  if (safety.uncommittedFiles.length > 0) {
    issues.push(
      `Uncommitted changes:\n${safety.uncommittedFiles.map(f => `  ${f}`).join("\n")}`,
    );
  }
  if (safety.noUpstream) {
    issues.push("Current branch has no upstream — any commits may be lost.");
  } else if (safety.unpushedCommits.length > 0) {
    issues.push(
      `Unpushed commits:\n${safety.unpushedCommits.map(c => `  ${c}`).join("\n")}`,
    );
  }

  if (issues.length === 0) return true;
  return confirm(issues.join("\n\n"));
}
