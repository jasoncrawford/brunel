import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCb);

/** `gh auth token` runs on every connect, so a hung gh mustn't stall it. */
const GH_AUTH_TOKEN_TIMEOUT_MS = 10_000;

/** Environment variables gh reads a token from, ahead of its own login. */
const GH_TOKEN_ENV_VARS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

/**
 * The user's GitHub token, used to authenticate to the foreman. Never print it.
 */
export class GithubToken {
  /** The token given by config/env, or pasted with /worker:token (which takes its place). */
  private token: string | undefined;
  /** Tokens the foreman has rejected: a rejected `token` gives way to gh's. */
  private readonly rejected = new Set<string>();

  constructor(config: { githubToken?: string }) {
    this.token = config.githubToken;
  }

  /**
   * Resolve a GitHub token in priority order:
   * 1. A token pasted with set(), else the config/env token
   *    (GITHUB_TOKEN / BRUNEL_GITHUB_TOKEN), unless it has been rejected
   * 2. gh CLI (`gh auth token`)
   *
   * Returns null if no token is available. Cheap enough to call on every
   * connect, so a token refreshed with `gh auth login` is picked up.
   */
  async resolve(): Promise<string | null> {
    if (this.token && !this.rejected.has(this.token)) return this.token;
    return this._fromCli();
  }

  /**
   * Record that the foreman rejected `token`. If it is the configured (or
   * pasted) token, resolve() falls back to gh from now on, so `gh auth login`
   * can recover a session whose GITHUB_TOKEN has gone bad.
   *
   * It also leaves this process's environment, so the gh and git the agent
   * runs as the user fall back to gh's login too, rather than failing with it.
   */
  reject(token: string): void {
    this.rejected.add(token);
    for (const key of GH_TOKEN_ENV_VARS) {
      if (process.env[key] === token) delete process.env[key];
    }
  }

  /**
   * Use `token` from now on (held in memory only, for this process). It also
   * goes in this process's environment, so the gh and git the agent runs as
   * the user pick it up.
   */
  set(token: string): void {
    this.token = token;
    this.rejected.delete(token);
    process.env.GITHUB_TOKEN = token;
    // gh prefers GH_TOKEN, so a stale one would win over the new token.
    if (process.env.GH_TOKEN !== undefined) process.env.GH_TOKEN = token;
  }

  private async _fromCli(): Promise<string | null> {
    // Without these, `gh auth token` would report the env token (possibly the
    // rejected one) rather than the user's gh login.
    const env = { ...process.env };
    for (const key of GH_TOKEN_ENV_VARS) delete env[key];
    try {
      const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: GH_AUTH_TOKEN_TIMEOUT_MS, env });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }
}
