/**
 * Blocks real network access from unit tests (installed by tests/setup.ts).
 *
 * `installNetworkGuard()` replaces `globalThis.fetch` with a wrapper that lets
 * requests to the tests' own local servers (localhost / 127.0.0.1 / ::1, which
 * includes local Supabase for DB tests) through, and rejects every other
 * request. Code under test often catches and logs fetch errors, so a rejection
 * alone would not fail the test: each blocked request is also recorded, and
 * `assertNoBlockedRequests()` (run in setup's afterEach/afterAll) fails the test
 * that made it.
 *
 * Tests that mock fetch (`vi.stubGlobal("fetch", ...)` or `vi.spyOn`) replace
 * this wrapper for their duration; restoring the mock restores the guard.
 */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Environment variables a GitHub token could leak into tests through. */
export const GITHUB_TOKEN_ENV_VARS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "BRUNEL_GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const;

let blocked: string[] = [];

function describeRequest(input: RequestInfo | URL, init?: RequestInit): { url: URL; label: string } {
  const href = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const url = new URL(href);
  return { url, label: `${method} ${url.href}` };
}

export function installNetworkGuard(): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const { url, label } = describeRequest(input, init);
    if (LOCAL_HOSTS.has(url.hostname)) return realFetch(input, init);
    blocked.push(label);
    return Promise.reject(new Error(
      `Unit tests must not make network requests (blocked ${label}). ` +
      `Stub the call, e.g. vi.stubGlobal("fetch", ...). See docs/testing.md.`,
    ));
  };
}

/** Returns and clears the requests blocked so far. */
export function takeBlockedRequests(): string[] {
  const taken = blocked;
  blocked = [];
  return taken;
}

export function assertNoBlockedRequests(): void {
  const taken = takeBlockedRequests();
  if (taken.length === 0) return;
  throw new Error(
    `Unit tests must not make network requests; blocked:\n` +
    taken.map((r) => `  ${r}`).join("\n") +
    `\nStub the call, e.g. vi.stubGlobal("fetch", ...). See docs/testing.md.`,
  );
}

/** Removes GitHub tokens from the environment so tests never send a real one. */
export function clearGithubTokenEnv(): void {
  for (const key of GITHUB_TOKEN_ENV_VARS) delete process.env[key];
}
