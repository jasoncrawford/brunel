import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type * as Wire from "../../../shared/wire.js";
import type { Workspace } from "./workspace.js";
import { fmtError } from "../../utils.js";

/** Refresh this long before the token expires. */
const REFRESH_LEAD_MS = 12 * 60_000;
/** After a failed refresh, try again this often (while the token is still in use). */
const RETRY_MS = 60_000;
/** Don't force another refresh for an auth error this soon after the last one. */
const ERROR_REFRESH_COOLDOWN_MS = 60_000;

/** Tool output that indicates GitHub rejected our credentials (git, gh, curl). */
const AUTH_FAILURE_RE = /Bad credentials|Authentication failed|Invalid username or (?:password|token)|could not read Username|HTTP 401\b|401 Unauthorized|returned error: 401\b/i;

/** Commands whose output is worth inspecting for GitHub auth failures. */
const GITHUB_COMMAND_RE = /(?:^|[\s;&|(`])(?:git|gh|curl|wget)(?:\s|$)|github\.com/;

/**
 * Thrown by a token source that can't be reached right now (e.g. the worker is
 * disconnected from the foreman). That's expected and temporary, so it isn't
 * recorded as a failure: the refresh is just retried later.
 */
export class GithubTokenUnavailableError extends Error {
  override name = "GithubTokenUnavailableError";
}

export interface GithubAppAuthOptions {
  /** Private directory used as the agent's GH_CONFIG_DIR while bot auth is active. */
  ghConfigDir: string;
  /** The task workspace, whose local git config carries the bot's token and commit identity. */
  getWorkspace?: () => Workspace | undefined;
}

/**
 * Bot GitHub credentials for the current task, so the agent's commits, PRs and
 * comments come from the GitHub App's bot rather than from the human user.
 *
 * The token never goes in the agent's environment (that would be frozen for the
 * life of a query, which can outlive the ~1h token). Instead it lives in files
 * that git and gh re-read on every invocation — the workspace's local git config
 * and a private gh hosts.yml — so a refresh takes effect immediately, mid-query.
 *
 * Refreshes happen on a timer ahead of expiry and when a tool's output shows an
 * auth failure (handleToolOutput). Emits "change" whenever active/failure state
 * changes, and "refresh-failed" (with the reason) when a refresh fails. A token
 * source that is merely unavailable (GithubTokenUnavailableError) is not a
 * failure: nothing is emitted, and the refresh is retried.
 */
export class GithubAppAuth extends EventEmitter {
  private _auth: Wire.GithubAuth | undefined;
  private _failure: string | undefined;
  /** Why the last refresh failed, including an unavailable token source; cleared on success. */
  private lastRefreshError: string | undefined;
  private tokenSource: (() => Promise<Wire.GithubAuth>) | undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<boolean> | null = null;
  private lastErrorRefreshAt = 0;
  /** Bumped by clear() so refreshes that resolve afterwards are discarded. */
  private generation = 0;

  constructor(private readonly options: GithubAppAuthOptions) {
    super();
  }

  /** True while bot credentials are in use for the current task. */
  get active(): boolean { return this._auth !== undefined; }
  get auth(): Wire.GithubAuth | undefined { return this._auth; }
  /** Why bot credentials couldn't be obtained or refreshed, if they couldn't. */
  get failure(): string | undefined { return this._failure; }

  /** Where fresh credentials come from (the foreman, via request_github_token). */
  setTokenSource(source: () => Promise<Wire.GithubAuth>): void {
    this.tokenSource = source;
  }

  /** Start (or keep) acting as the bot with these credentials. */
  async apply(auth: Wire.GithubAuth): Promise<void> {
    await this.install(auth, 0);
  }

  /** Apply credentials and schedule the next refresh no sooner than `minDelayMs`. */
  private async install(auth: Wire.GithubAuth, minDelayMs: number): Promise<void> {
    this._auth = auth;
    this._failure = undefined;
    this.lastRefreshError = undefined;
    this.writeGhConfig(auth);
    await this.options.getWorkspace?.()?.useBotIdentity(auth.token, { name: auth.bot.name, email: auth.bot.email });
    this.schedule(Math.max(minDelayMs, Date.parse(auth.expiresAt) - REFRESH_LEAD_MS - Date.now()));
    this.emit("change");
  }

  /** Record that bot credentials couldn't be obtained (e.g. the foreman couldn't mint a token). */
  fail(reason: string): void {
    const repeated = reason === this._failure;
    this._failure = reason;
    this.lastRefreshError = reason;
    // Retries can fail the same way every minute; only announce a new reason.
    if (!repeated) this.emit("refresh-failed", reason);
    this.emit("change");
  }

  /** Stop acting as the bot: remove its credentials and restore the user's git identity. */
  async clear(): Promise<void> {
    this.generation++;
    this.cancelTimer();
    this.inFlight = null;
    const wasActive = this.active;
    this._auth = undefined;
    this._failure = undefined;
    this.lastRefreshError = undefined;
    fs.rmSync(this.options.ghConfigDir, { recursive: true, force: true });
    if (wasActive) await this.options.getWorkspace?.()?.useUserIdentity();
    this.emit("change");
  }

  /**
   * Fetch and apply fresh credentials. Concurrent calls share one request.
   * Returns false (after recording the reason) if the refresh failed.
   */
  refresh(): Promise<boolean> {
    if (!this.active) return Promise.resolve(false);
    this.inFlight ??= this.doRefresh().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async doRefresh(): Promise<boolean> {
    const generation = this.generation;
    try {
      if (!this.tokenSource) throw new Error("No connection to the foreman to refresh the token");
      const auth = await this.tokenSource();
      if (generation !== this.generation) return false;
      // The floor keeps a token that's already near expiry from refreshing in a tight loop.
      await this.install(auth, RETRY_MS);
      return true;
    } catch (err) {
      if (generation !== this.generation) return false;
      const reason = err instanceof Error ? err.message : fmtError(err);
      if (err instanceof GithubTokenUnavailableError) this.lastRefreshError = reason;
      else this.fail(reason);
      this.schedule(RETRY_MS);
      return false;
    }
  }

  /** Environment for an agent query: gh reads the bot token from our config dir, never the user's. */
  queryEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> | undefined {
    if (!this.active) return undefined;
    const env: Record<string, string | undefined> = { ...base };
    // gh prefers these over hosts.yml, so leaving them would silently act as the user.
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    // These would override the bot's commit identity in the workspace git config.
    for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete env[key];
    env.GH_CONFIG_DIR = this.options.ghConfigDir;
    return env;
  }

  /** System-prompt instructions for recording the supervising human. */
  systemPromptAppend(): string | undefined {
    if (!this._auth) return undefined;
    const { bot, supervisor } = this._auth;
    return [
      `# GitHub identity`,
      `You are acting on GitHub as the bot account ${bot.login}; git and gh are already configured for it.`,
      `The human supervising this task is @${supervisor.login}. Record them on your work:`,
      `- End every commit message with this trailer, after a blank line: Co-authored-by: ${supervisor.name} <${supervisor.email}>`,
      `- Include the line "Supervised by @${supervisor.login}" in the body of every pull request you create.`,
    ].join("\n");
  }

  /**
   * Inspect a Bash tool's output for GitHub auth failures. On a match, refresh
   * the token and return context for the agent: retry the command, or why
   * GitHub writes are failing. Returns undefined when there's nothing to say.
   * When `command` is given, output is only inspected if the command talks to
   * GitHub, so e.g. grepping source for "Bad credentials" doesn't trigger it.
   */
  async handleToolOutput(output: string, command?: string): Promise<string | undefined> {
    if (!this.active || !AUTH_FAILURE_RE.test(output)) return undefined;
    if (command !== undefined && !GITHUB_COMMAND_RE.test(command)) return undefined;
    if (Date.now() - this.lastErrorRefreshAt < ERROR_REFRESH_COOLDOWN_MS && !this.lastRefreshError) {
      return "GitHub authentication failed, but Brunel just refreshed its GitHub App token, so an expired token is not the cause.";
    }
    this.lastErrorRefreshAt = Date.now();
    if (await this.refresh()) {
      return "GitHub authentication failed, probably because Brunel's GitHub App token expired. " +
        "Brunel has refreshed the token; re-run the command.";
    }
    return `GitHub authentication failed, and Brunel could not refresh its GitHub App token: ${this.lastRefreshError}. ` +
      "GitHub operations (push, PRs, comments) will keep failing until this is resolved. Tell the user.";
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  private schedule(delayMs: number): void {
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, delayMs);
    this.timer.unref?.();
  }

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Write gh's hosts.yml (and a minimal config.yml) atomically, readable only by us. */
  private writeGhConfig(auth: Wire.GithubAuth): void {
    const dir = this.options.ghConfigDir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    // JSON strings are valid YAML scalars, and quote the "[bot]" brackets.
    const token = JSON.stringify(auth.token);
    const login = JSON.stringify(auth.bot.login);
    const hosts = [
      "github.com:",
      "    users:",
      `        ${login}:`,
      `            oauth_token: ${token}`,
      `    oauth_token: ${token}`,
      `    user: ${login}`,
      "    git_protocol: https",
      "",
    ].join("\n");
    writeFileAtomic(path.join(dir, "hosts.yml"), hosts);
    writeFileAtomic(path.join(dir, "config.yml"), 'version: "1"\ngit_protocol: https\nprompt: disabled\n');
  }
}

/** Write via rename so a concurrent gh invocation never reads a half-written file. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
