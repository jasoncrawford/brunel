import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCb);

/** `gh auth token` runs on every connect, so a hung gh mustn't stall it. */
const GH_AUTH_TOKEN_TIMEOUT_MS = 10_000;

export class GithubToken {
  constructor(private readonly config: { githubToken?: string }) {}

  /**
   * Resolve a GitHub token in priority order:
   * 1. Config/env token (GITHUB_TOKEN / BRUNEL_GITHUB_TOKEN)
   * 2. gh CLI (`gh auth token`)
   *
   * Returns null if no token is available. Cheap enough to call on every
   * connect, so a token refreshed with `gh auth login` is picked up.
   */
  async resolve(): Promise<string | null> {
    if (this.config.githubToken) return this.config.githubToken;
    return this._fromCli();
  }

  private async _fromCli(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: GH_AUTH_TOKEN_TIMEOUT_MS });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }
}
