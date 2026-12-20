import { describe, it, expect, vi, beforeEach, afterEach, afterAll, beforeAll } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { GithubClient } from "../src/foreman/clients/github.js";
import { Worker } from "../src/foreman/models/worker.js";
import { getConfig } from "../src/config.js";

beforeEach(() => {
  Worker._reset();
  GithubClient._resetTokenCache();
  vi.stubGlobal("fetch", vi.fn());
  getConfig().githubToken = "token123";
  getConfig().taskLabel = "brunel:ready";
  getConfig().appId = undefined as unknown as string;
  getConfig().appPrivateKey = undefined as unknown as string;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fetchIssues", () => {
  it("fetches open issues with the task label and returns them", async () => {
    const mockIssues = [
      { number: 1, title: "First issue", body: "body 1", labels: [{ name: "brunel:ready" }] },
      { number: 2, title: "Second issue", body: null, labels: [{ name: "brunel:ready" }] },
    ];
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => mockIssues } as any);

    const client = new GithubClient("owner/repo");
    const issues = await client.fetchIssues();

    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("owner/repo/issues"),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer token123" }) }),
    );
    expect(issues).toHaveLength(2);
    expect(issues[0].title).toBe("First issue");
    expect(issues[1].body).toBeNull();
  });

  it("includes the task label in the query string", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => [] } as any);
    await new GithubClient("owner/repo").fetchIssues();
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("labels=brunel%3Aready"),
      expect.anything(),
    );
  });

  it("throws on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403 } as any);
    await expect(new GithubClient("owner/repo").fetchIssues()).rejects.toThrow("403");
  });
});

describe("fetchIssueStates", () => {
  it("returns open/closed state for each issue number", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ number: 1, state: "open" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ number: 2, state: "closed" }) } as any);
    const states = await new GithubClient("owner/repo").fetchIssueStates([1, 2]);
    expect(states.get(1)).toBe("open");
    expect(states.get(2)).toBe("closed");
  });

  it("uses the repo from the constructor in the API URL", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ number: 1, state: "open" }) } as any);
    await new GithubClient("other-owner/other-repo").fetchIssueStates([1]);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("other-owner/other-repo/issues/1"),
      expect.anything(),
    );
  });

  it("returns empty map for empty input without calling fetch", async () => {
    const states = await new GithubClient("owner/repo").fetchIssueStates([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(states.size).toBe(0);
  });

  it("throws on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 500 } as any);
    await expect(new GithubClient("owner/repo").fetchIssueStates([1])).rejects.toThrow("500");
  });
});

describe("fetchIssueComments", () => {
  it("fetches comments for an issue", async () => {
    const mockComments = [
      { body: "First comment", user: { login: "alice" }, created_at: "2024-01-01T00:00:00Z" },
      { body: "Second comment", user: { login: "bob" }, created_at: "2024-01-02T00:00:00Z" },
    ];
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => mockComments } as any);

    const comments = await new GithubClient("owner/repo").fetchIssueComments(42);

    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("owner/repo/issues/42/comments"),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer token123" }) }),
    );
    expect(comments).toHaveLength(2);
    expect(comments[0].user?.login).toBe("alice");
    expect(comments[1].body).toBe("Second comment");
  });

  it("throws on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 404 } as any);
    await expect(new GithubClient("owner/repo").fetchIssueComments(42)).rejects.toThrow("404");
  });
});

describe("fetchNativeBlockers", () => {
  it("returns blocker issue numbers from GraphQL response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          repository: {
            issue: {
              blockedBy: { nodes: [{ number: 5 }, { number: 7 }] },
            },
          },
        },
      }),
    } as any);
    const blockers = await new GithubClient("owner/repo").fetchNativeBlockers(42);
    expect(blockers).toEqual([5, 7]);
  });

  it("uses the repo from the constructor in the GraphQL variables", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { repository: { issue: { blockedBy: { nodes: [] } } } } }),
    } as any);
    await new GithubClient("other-owner/other-repo").fetchNativeBlockers(42);
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.variables.owner).toBe("other-owner");
    expect(body.variables.repo).toBe("other-repo");
  });

  it("returns empty array when issue has no blockers", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: { repository: { issue: { blockedBy: { nodes: [] } } } },
      }),
    } as any);
    expect(await new GithubClient("owner/repo").fetchNativeBlockers(42)).toEqual([]);
  });

  it("returns empty array when GraphQL field is null (feature unavailable)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: { repository: { issue: { blockedBy: null } } },
      }),
    } as any);
    expect(await new GithubClient("owner/repo").fetchNativeBlockers(42)).toEqual([]);
  });

  it("throws on non-ok HTTP response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403 } as any);
    await expect(new GithubClient("owner/repo").fetchNativeBlockers(42)).rejects.toThrow("403");
  });
});

// ── Installation ID on constructor ────────────────────────────────────────────

function makeTestKeyPair() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const [, payloadB64] = jwt.split(".");
  return JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
}

describe("GithubClient with installationGithubId", () => {
  it("fetchIssues auto-mints an installation token and uses it", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    // First fetch: mintInstallationToken POST; second fetch: actual issues GET
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any);

    await new GithubClient("owner/repo", 456).fetchIssues();

    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/app/installations/456/access_tokens"),
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("owner/repo/issues"),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer ghs_inst" }) }),
    );
  });

  it("fetchIssueStates auto-mints an installation token and uses it", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ number: 1, state: "open" }) } as any);

    await new GithubClient("owner/repo", 456).fetchIssueStates([1]);

    expect(fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer ghs_inst" }) }),
    );
  });

  it("fetchNativeBlockers auto-mints an installation token and uses it", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst" }) } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { repository: { issue: { blockedBy: { nodes: [] } } } } }),
      } as any);

    await new GithubClient("owner/repo", 456).fetchNativeBlockers(42);

    const graphqlCall = vi.mocked(fetch).mock.calls[1];
    expect((graphqlCall[1] as RequestInit & { headers: Record<string, string> }).headers.Authorization).toBe("Bearer ghs_inst");
  });
});

// ── mintInstallationToken ─────────────────────────────────────────────────────

describe("mintInstallationToken", () => {
  it("calls POST /app/installations/{id}/access_tokens and returns the token", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_install_token" }) } as any);

    const token = await new GithubClient("owner/repo", 456).mintInstallationToken();

    expect(token).toBe("ghs_install_token");
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/app/installations/456/access_tokens"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("sends a JWT Authorization header signed with the app private key", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ token: "t" }) } as any);

    await new GithubClient("owner/repo", 456).mintInstallationToken();

    const authHeader = (vi.mocked(fetch).mock.calls[0][1] as RequestInit & { headers: Record<string, string> }).headers.Authorization;
    expect(authHeader).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("JWT iss claim matches the configured appId", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "app-99";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ token: "t" }) } as any);

    await new GithubClient("owner/repo", 1).mintInstallationToken();

    const authHeader = (vi.mocked(fetch).mock.calls[0][1] as RequestInit & { headers: Record<string, string> }).headers.Authorization;
    const payload = decodeJwtPayload(authHeader.replace("Bearer ", ""));
    expect(payload.iss).toBe("app-99");
  });

  it("JWT iat is ~60 seconds before now and exp is iat + 600", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "1";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ token: "t" }) } as any);

    const before = Math.floor(Date.now() / 1000);
    await new GithubClient("owner/repo", 1).mintInstallationToken();
    const after = Math.floor(Date.now() / 1000);

    const authHeader = (vi.mocked(fetch).mock.calls[0][1] as RequestInit & { headers: Record<string, string> }).headers.Authorization;
    const payload = decodeJwtPayload(authHeader.replace("Bearer ", ""));
    const iat = payload.iat as number;
    const exp = payload.exp as number;
    expect(iat).toBeGreaterThanOrEqual(before - 61);
    expect(iat).toBeLessThanOrEqual(after - 59);
    expect(exp - iat).toBe(600);
  });

  it("throws on non-ok response", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "1";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 401 } as any);

    await expect(new GithubClient("owner/repo", 1).mintInstallationToken()).rejects.toThrow("401");
  });

  it("throws when appId is not configured", async () => {
    getConfig().appPrivateKey = "some-key";
    await expect(new GithubClient("owner/repo", 1).mintInstallationToken()).rejects.toThrow();
  });

  it("throws when appPrivateKey is not configured", async () => {
    getConfig().appId = "1";
    await expect(new GithubClient("owner/repo", 1).mintInstallationToken()).rejects.toThrow();
  });

  it("throws when no installationGithubId set on the client", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "1";
    getConfig().appPrivateKey = privateKey;
    await expect(new GithubClient("owner/repo").mintInstallationToken()).rejects.toThrow();
  });
});

// ── fetchUser ─────────────────────────────────────────────────────────────────

describe("fetchUser", () => {
  it("returns the GitHub login and id for the authenticated user", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ login: "octocat", id: 583231 }) } as any);
    const user = await new GithubClient("owner/repo").fetchUser("personal-token");
    expect(user).toEqual({ login: "octocat", id: 583231 });
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/user"),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer personal-token" }) }),
    );
  });

  it("throws on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 401 } as any);
    await expect(new GithubClient("owner/repo").fetchUser("bad-token")).rejects.toThrow("401");
  });
});

// ── mintWorkerToken ───────────────────────────────────────────────────────────

describe("mintWorkerToken", () => {
  function setupApp() {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
  }

  it("scopes the token to the single repo and returns token + expiresAt", async () => {
    setupApp();
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permissions: { contents: "write", pull_requests: "write", issues: "write", metadata: "read" } }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_worker", expires_at: "2026-12-20T21:00:00Z" }) } as any);

    const result = await new GithubClient("owner/repo", 456).mintWorkerToken();

    expect(result).toEqual({ token: "ghs_worker", expiresAt: "2026-12-20T21:00:00Z" });
    const [url, init] = vi.mocked(fetch).mock.calls[1] as [string, RequestInit];
    expect(url).toContain("/app/installations/456/access_tokens");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body));
    expect(body.repositories).toEqual(["repo"]);
    expect(body.permissions).toEqual({ contents: "write", pull_requests: "write", issues: "write" });
  });

  it("only requests permissions the installation has been granted, at no more than the granted level", async () => {
    setupApp();
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permissions: { contents: "write", pull_requests: "write", issues: "read", checks: "write", administration: "write" } }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "t", expires_at: "x" }) } as any);

    await new GithubClient("owner/repo", 456).mintWorkerToken();

    const body = JSON.parse(String((vi.mocked(fetch).mock.calls[1][1] as RequestInit).body));
    expect(body.permissions).toEqual({ contents: "write", pull_requests: "write", issues: "read", checks: "read" });
  });

  it("throws a clear error when the installation can't push or open PRs", async () => {
    setupApp();
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permissions: { contents: "read", pull_requests: "write" } }) } as any);
    await expect(new GithubClient("owner/repo", 456).mintWorkerToken()).rejects.toThrow(/contents: write/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("throws on non-ok mint response", async () => {
    setupApp();
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permissions: { contents: "write", pull_requests: "write" } }) } as any)
      .mockResolvedValueOnce({ ok: false, status: 422 } as any);
    await expect(new GithubClient("owner/repo", 456).mintWorkerToken()).rejects.toThrow("422");
  });
});

// ── fetchAppBot ───────────────────────────────────────────────────────────────

describe("fetchAppBot", () => {
  it("returns the App's bot login and user id, and caches it", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ slug: "brunel-foreman" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "brunel-foreman[bot]", id: 4242 }) } as any);

    const bot = await GithubClient.fetchAppBot();
    expect(bot).toEqual({ login: "brunel-foreman[bot]", id: 4242 });
    expect(vi.mocked(fetch).mock.calls[0][0]).toMatch(/\/app$/);
    expect(vi.mocked(fetch).mock.calls[1][0]).toContain("/users/brunel-foreman%5Bbot%5D");

    // Second call is served from the cache.
    expect(await GithubClient.fetchAppBot()).toEqual(bot);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not cache failures", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 500 } as any);
    await expect(GithubClient.fetchAppBot()).rejects.toThrow("500");
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ slug: "b" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ login: "b[bot]", id: 1 }) } as any);
    expect(await GithubClient.fetchAppBot()).toEqual({ login: "b[bot]", id: 1 });
  });
});

// ── verifyPushAccess ──────────────────────────────────────────────────────────

describe("verifyPushAccess", () => {
  it("returns true when user has admin permission", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "inst_token" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "admin" }) } as any);
    expect(await new GithubClient("owner/repo", 456).verifyPushAccess("testuser")).toBe(true);
  });

  it("returns true when user has push permission", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "inst_token" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "push" }) } as any);
    expect(await new GithubClient("owner/repo", 456).verifyPushAccess("testuser")).toBe(true);
  });

  it("returns false when user has pull permission", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "inst_token" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "pull" }) } as any);
    expect(await new GithubClient("owner/repo", 456).verifyPushAccess("testuser")).toBe(false);
  });

  it("returns false when user has read permission", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "inst_token" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "read" }) } as any);
    expect(await new GithubClient("owner/repo", 456).verifyPushAccess("testuser")).toBe(false);
  });

  it("uses installation token for the permission check", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_inst_token" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "push" }) } as any);
    await new GithubClient("owner/repo", 456).verifyPushAccess("someuser");
    const permCall = vi.mocked(fetch).mock.calls[1];
    expect(permCall[0]).toContain("/collaborators/someuser/permission");
    expect((permCall[1] as RequestInit & { headers: Record<string, string> }).headers.Authorization)
      .toBe("Bearer ghs_inst_token");
  });

  it("throws on non-ok permission check response", async () => {
    const { privateKey } = makeTestKeyPair();
    getConfig().appId = "123";
    getConfig().appPrivateKey = privateKey;
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "inst_token" }) } as any)
      .mockResolvedValueOnce({ ok: false, status: 403 } as any);
    await expect(new GithubClient("owner/repo", 456).verifyPushAccess("testuser")).rejects.toThrow("403");
  });
});

// ── No auth configured ────────────────────────────────────────────────────────

describe("GithubClient without auth", () => {
  it("throws 'GitHub token not configured' when no token and no installation ID", async () => {
    getConfig().githubToken = undefined as unknown as string;
    await expect(new GithubClient("owner/repo").fetchIssues()).rejects.toThrow("GitHub token not configured");
  });

  it("throws 'GitHub token not configured' for fetchIssueStates without auth", async () => {
    getConfig().githubToken = undefined as unknown as string;
    await expect(new GithubClient("owner/repo").fetchIssueStates([1])).rejects.toThrow("GitHub token not configured");
  });
});

// ── Installation token caching ────────────────────────────────────────────────

describe("installation token cache", () => {
  // Generate one key pair for the whole block to avoid repeated expensive RSA generation.
  let sharedPrivateKey: string;
  beforeAll(() => {
    sharedPrivateKey = makeTestKeyPair().privateKey;
  });

  beforeEach(() => {
    getConfig().appId = "123";
    getConfig().appPrivateKey = sharedPrivateKey;
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it("reuses the cached token on a second resolveToken call without re-minting", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_cached" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any);

    const client = new GithubClient("owner/repo", 789);
    await client.fetchIssues();
    await client.fetchIssues();

    const mintCalls = vi.mocked(fetch).mock.calls.filter((c) =>
      (c[0] as string).includes("/access_tokens"),
    );
    expect(mintCalls).toHaveLength(1);
  });

  it("different installationGithubIds use separate cache entries", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_a" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_b" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any);

    await new GithubClient("owner/repo", 111).fetchIssues();
    await new GithubClient("owner/repo", 222).fetchIssues();

    const mintCalls = vi.mocked(fetch).mock.calls.filter((c) =>
      (c[0] as string).includes("/access_tokens"),
    );
    expect(mintCalls).toHaveLength(2);
  });

  it("re-mints when the cached token is within the expiry buffer", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_old" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_new" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any);

    const client = new GithubClient("owner/repo", 789);
    await client.fetchIssues();

    // Advance time so the token is within 5 minutes of expiry (55 min TTL, advance 51 min)
    vi.advanceTimersByTime(51 * 60 * 1000);
    await client.fetchIssues();

    const mintCalls = vi.mocked(fetch).mock.calls.filter((c) =>
      (c[0] as string).includes("/access_tokens"),
    );
    expect(mintCalls).toHaveLength(2);

    vi.useRealTimers();
  });

  it("verifyPushAccess uses the cached token from a prior resolveToken call", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "ghs_shared" }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ permission: "push" }) } as any);

    const client = new GithubClient("owner/repo", 789);
    await client.fetchIssues();
    await client.verifyPushAccess("someuser");

    const mintCalls = vi.mocked(fetch).mock.calls.filter((c) =>
      (c[0] as string).includes("/access_tokens"),
    );
    expect(mintCalls).toHaveLength(1);
  });
});

describe("ensureLabel", () => {
  it("POSTs the label to the repo labels endpoint and returns true when created", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({}) } as any);
    const created = await new GithubClient("owner/repo").ensureLabel("brunel:ready", "0E8A16", "Ready for Brunel");
    expect(created).toBe(true);
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/repos/owner/repo/labels");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token123");
    expect(JSON.parse(init.body as string)).toEqual({ name: "brunel:ready", color: "0E8A16", description: "Ready for Brunel" });
  });

  it("returns false when the label already exists (422)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 422 } as any);
    const created = await new GithubClient("owner/repo").ensureLabel("brunel:ready", "0E8A16", "Ready for Brunel");
    expect(created).toBe(false);
  });

  it("throws on other non-ok responses", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403 } as any);
    await expect(new GithubClient("owner/repo").ensureLabel("brunel:ready", "0E8A16", "x")).rejects.toThrow("403");
  });
});
