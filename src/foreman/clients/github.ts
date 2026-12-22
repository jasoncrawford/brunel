import { createSign } from "node:crypto";
import { getConfig } from "../../config.js";

// ── GitHub API helpers ────────────────────────────────────────────────────────

function ghHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

function mintAppJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const iat = now - 60;
  const exp = iat + 600;
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: appId,
    iat,
    exp,
  })).toString("base64url");
  const data = `${header}.${payload}`;
  const sign = createSign("RSA-SHA256");
  sign.update(data);
  return `${data}.${sign.sign(privateKey, "base64url")}`;
}

/** A GitHub API request that got a non-2xx response. */
export class GithubApiError extends Error {
  constructor(
    readonly status: number,
    /** GitHub refused the request for exceeding a rate limit; retrying later can succeed. */
    readonly rateLimited = status === 429,
  ) {
    super(`GitHub API error: ${status}${rateLimited ? " (rate limited)" : ""}`);
  }

  /**
   * Builds the error for a failed response. GitHub reports most rate limits
   * as 403, not 429: a primary limit with `x-ratelimit-remaining: 0`, a
   * secondary limit with `retry-after`. Only the headers tell them apart from
   * a real "forbidden".
   */
  static from(res: Response): GithubApiError {
    // Test doubles often omit headers.
    const header = (name: string) => (res.headers as Headers | undefined)?.get(name) ?? null;
    const rateLimited = res.status === 429 ||
      (res.status === 403 && (header("x-ratelimit-remaining") === "0" || header("retry-after") !== null));
    return new GithubApiError(res.status, rateLimited);
  }
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface GithubIssue {
  number: number;
  title: string;
  body: string | null;
  labels: Array<{ name: string }>;
  state: string;
  /** Present when the "issue" is actually a pull request. */
  pull_request?: unknown;
}

export interface GithubIssueComment {
  body: string | null;
  user: { login: string } | null;
  created_at: string;
}

/** A GitHub account, identified by login and numeric user id. */
export interface GithubIdentity {
  login: string;
  id: number;
}

/** A short-lived installation access token handed to a worker for task work. */
export interface WorkerToken {
  token: string;
  /** ISO 8601 expiry timestamp, as returned by GitHub. */
  expiresAt: string;
}

type PermissionLevel = "read" | "write";

/**
 * Permissions the agent needs for task work (git push, PRs, comments, CI status).
 * When minting a worker token, each is requested only if the installation has
 * been granted it, and at no more than the granted level — requesting an
 * ungranted permission makes GitHub reject the whole request.
 */
const WORKER_TOKEN_PERMISSIONS: Record<string, PermissionLevel> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  checks: "read",
  statuses: "read",
  actions: "read",
  workflows: "write",
};

function workerPermissions(granted: Record<string, string>): Record<string, PermissionLevel> {
  const result: Record<string, PermissionLevel> = {};
  for (const [name, wanted] of Object.entries(WORKER_TOKEN_PERMISSIONS)) {
    const has = granted[name];
    if (has === "write") result[name] = wanted;
    else if (has === "read") result[name] = "read";
  }
  return result;
}

// ── GitHub client ─────────────────────────────────────────────────────────────

const TOKEN_TTL_MS = 55 * 60 * 1000;
const TOKEN_BUFFER_MS = 5 * 60 * 1000;

export class GithubClient {
  private readonly owner: string;
  private readonly repoName: string;
  private readonly installationGithubId?: number;

  private static tokenCache = new Map<number, { token: string; expiresAt: number }>();

  /** The App's bot account, fetched once per process (the App never changes at runtime). */
  private static appBot: GithubIdentity | null = null;

  static _resetTokenCache(): void {
    GithubClient.tokenCache.clear();
    GithubClient.appBot = null;
  }

  constructor(repo: string, installationGithubId?: number) {
    const [owner, repoName] = repo.split("/");
    this.owner = owner;
    this.repoName = repoName;
    this.installationGithubId = installationGithubId;
  }

  private static appJwt(): string {
    const { appId, appPrivateKey } = getConfig();
    if (!appId || !appPrivateKey) {
      throw new Error("GitHub App credentials not configured (appId and appPrivateKey required)");
    }
    return mintAppJwt(appId, appPrivateKey);
  }

  private requireInstallationId(): number {
    if (this.installationGithubId === undefined) {
      throw new Error("No installation ID set on this GithubClient");
    }
    return this.installationGithubId;
  }

  /** Mints a short-lived installation access token using the App private key. */
  async mintInstallationToken(): Promise<string> {
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const jwt = GithubClient.appJwt();
    const res = await fetch(`${apiUrl}/app/installations/${this.requireInstallationId()}/access_tokens`, {
      method: "POST",
      headers: ghHeaders(jwt),
    });
    if (!res.ok) throw GithubApiError.from(res);
    const body = await res.json() as { token: string };
    return body.token;
  }

  /**
   * Mints an installation access token for a worker's task work: scoped to this
   * client's single repo and to the permissions the agent needs. Not cached —
   * each worker gets its own token, and refreshes mint a new one.
   */
  async mintWorkerToken(): Promise<WorkerToken> {
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const jwt = GithubClient.appJwt();
    const installationId = this.requireInstallationId();
    const instRes = await fetch(`${apiUrl}/app/installations/${installationId}`, { headers: ghHeaders(jwt) });
    if (!instRes.ok) throw GithubApiError.from(instRes);
    const { permissions = {} } = await instRes.json() as { permissions?: Record<string, string> };
    const missing = ["contents", "pull_requests"].filter(p => permissions[p] !== "write");
    if (missing.length) {
      throw new Error(`the GitHub App installation lacks ${missing.map(p => `${p}: write`).join(" and ")} permission`);
    }
    const res = await fetch(`${apiUrl}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { ...ghHeaders(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: [this.repoName], permissions: workerPermissions(permissions) }),
    });
    if (!res.ok) throw GithubApiError.from(res);
    const body = await res.json() as { token: string; expires_at: string };
    return { token: body.token, expiresAt: body.expires_at };
  }

  /** Returns the App's bot account (`<slug>[bot]`) and its user id. Cached after the first success. */
  static async fetchAppBot(): Promise<GithubIdentity> {
    if (GithubClient.appBot) return GithubClient.appBot;
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const appRes = await fetch(`${apiUrl}/app`, { headers: ghHeaders(GithubClient.appJwt()) });
    if (!appRes.ok) throw GithubApiError.from(appRes);
    const { slug } = await appRes.json() as { slug: string };
    // Public endpoint: no auth needed, and the App JWT isn't accepted outside /app.
    const userRes = await fetch(`${apiUrl}/users/${encodeURIComponent(`${slug}[bot]`)}`, {
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!userRes.ok) throw GithubApiError.from(userRes);
    const { login, id } = await userRes.json() as GithubIdentity;
    GithubClient.appBot = { login, id };
    return GithubClient.appBot;
  }

  private async cachedInstallationToken(): Promise<string> {
    const id = this.installationGithubId!;
    const now = Date.now();
    const entry = GithubClient.tokenCache.get(id);
    if (entry && entry.expiresAt - now > TOKEN_BUFFER_MS) {
      return entry.token;
    }
    const token = await this.mintInstallationToken();
    GithubClient.tokenCache.set(id, { token, expiresAt: now + TOKEN_TTL_MS });
    return token;
  }

  private async resolveToken(): Promise<string> {
    if (this.installationGithubId !== undefined) {
      return this.cachedInstallationToken();
    }
    const token = getConfig().githubToken;
    if (!token) throw new Error("GitHub token not configured");
    return token;
  }

  async fetchIssues(): Promise<GithubIssue[]> {
    const token = await this.resolveToken();
    const { taskLabel, githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const url = `${apiUrl}/repos/${this.owner}/${this.repoName}/issues?labels=${encodeURIComponent(taskLabel)}&state=open&per_page=100`;
    const res = await fetch(url, { headers: ghHeaders(token) });
    if (!res.ok) throw GithubApiError.from(res);
    return res.json() as Promise<GithubIssue[]>;
  }

  async fetchIssueComments(issueNumber: number): Promise<GithubIssueComment[]> {
    const token = await this.resolveToken();
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const url = `${apiUrl}/repos/${this.owner}/${this.repoName}/issues/${issueNumber}/comments?per_page=100`;
    const res = await fetch(url, { headers: ghHeaders(token) });
    if (!res.ok) throw GithubApiError.from(res);
    return res.json() as Promise<GithubIssueComment[]>;
  }

  /** Fetches a single issue by number, for importing an untracked issue on demand (e.g. /worker:claim).
   *  Returns null if the issue does not exist (404). */
  async fetchIssue(issueNumber: number): Promise<GithubIssue | null> {
    const token = await this.resolveToken();
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const url = `${apiUrl}/repos/${this.owner}/${this.repoName}/issues/${issueNumber}`;
    const res = await fetch(url, { headers: ghHeaders(token) });
    if (res.status === 404) return null;
    if (!res.ok) throw GithubApiError.from(res);
    return res.json() as Promise<GithubIssue>;
  }

  async fetchIssueStates(issueNumbers: number[]): Promise<Map<number, "open" | "closed">> {
    if (issueNumbers.length === 0) return new Map();
    const token = await this.resolveToken();
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const result = new Map<number, "open" | "closed">();
    await Promise.all(
      issueNumbers.map(async (n) => {
        const url = `${apiUrl}/repos/${this.owner}/${this.repoName}/issues/${n}`;
        const res = await fetch(url, { headers: ghHeaders(token) });
        if (!res.ok) throw GithubApiError.from(res);
        const issue = await res.json() as { number: number; state: string };
        result.set(issue.number, issue.state === "open" ? "open" : "closed");
      }),
    );
    return result;
  }

  /** Creates a label on the repo if it doesn't already exist.
   *  Returns true if the label was created, false if it already existed. */
  async ensureLabel(name: string, color: string, description: string): Promise<boolean> {
    const token = await this.resolveToken();
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const res = await fetch(`${apiUrl}/repos/${this.owner}/${this.repoName}/labels`, {
      method: "POST",
      headers: { ...ghHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ name, color, description }),
    });
    // 422 = validation failed, i.e. a label with this name already exists.
    if (res.status === 422) return false;
    if (!res.ok) throw GithubApiError.from(res);
    return true;
  }

  /** Fetches the login and user id of the user owning the given personal access token. */
  async fetchUser(personalToken: string): Promise<GithubIdentity> {
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const res = await fetch(`${apiUrl}/user`, { headers: ghHeaders(personalToken) });
    if (!res.ok) throw GithubApiError.from(res);
    const { login, id } = await res.json() as GithubIdentity;
    return { login, id };
  }

  /**
   * Checks whether the given user has push (or admin) access to this repo.
   * Uses an installation token minted for this client's installationGithubId.
   */
  async verifyPushAccess(username: string): Promise<boolean> {
    const token = await this.cachedInstallationToken();
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const res = await fetch(
      `${apiUrl}/repos/${this.owner}/${this.repoName}/collaborators/${username}/permission`,
      { headers: ghHeaders(token) },
    );
    if (!res.ok) throw GithubApiError.from(res);
    const body = await res.json() as { permission: string };
    return body.permission === "push" || body.permission === "admin";
  }

  async fetchNativeBlockers(issueNumber: number): Promise<number[]> {
    const token = await this.resolveToken();
    const { githubApiUrl: apiUrl = "https://api.github.com" } = getConfig();
    const query = `
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) {
          blockedBy(first: 50) {
            nodes { number }
          }
        }
      }
    }
  `;
    const res = await fetch(`${apiUrl}/graphql`, {
      method: "POST",
      headers: { ...ghHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { owner: this.owner, repo: this.repoName, number: issueNumber } }),
    });
    if (!res.ok) throw GithubApiError.from(res);
    const body = await res.json() as {
      data?: { repository?: { issue?: { blockedBy?: { nodes: Array<{ number: number }> } | null } | null } | null };
    };
    return body.data?.repository?.issue?.blockedBy?.nodes?.map((n) => n.number) ?? [];
  }
}
