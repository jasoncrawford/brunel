import { describe, it, expect } from "vitest";
import { isGithubAuthFailure } from "../src/agent/models/github-auth-failure.js";

describe("isGithubAuthFailure", () => {
  it.each([
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
    "remote: Invalid username or token. Password authentication is not supported for Git operations.",
    "HTTP 401: Bad credentials (https://api.github.com/graphql)",
    "gh: Bad credentials (HTTP 401)",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "error: The requested URL returned error: 401",
    "curl: (22) The requested URL returned error: 401",
    '{\n  "message": "Bad credentials",\n  "documentation_url": "https://docs.github.com/rest"\n}',
    '{"message":"Bad credentials","documentation_url":"https://docs.github.com/rest","status":"401"}',
    "HTTP request sent, awaiting response... 401 Unauthorized\nUsername/Password Authentication Failed.",
    "Exit code 128\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
    "Already up to date.\r\nfatal: Authentication failed for 'https://github.com/o/r.git/'\r\n",
  ])("matches auth failures: %s", (output) => {
    expect(isGithubAuthFailure(output)).toBe(true);
    expect(isGithubAuthFailure(output, "git push")).toBe(true);
  });

  it("ignores output without an auth failure", () => {
    expect(isGithubAuthFailure("To github.com:o/r.git\n * [new branch] x -> x", "git push")).toBe(false);
  });

  it("ignores commands that don't talk to GitHub", () => {
    expect(isGithubAuthFailure("src/x.ts: const RE = /Bad credentials/", 'grep -r "Bad credentials" src')).toBe(false);
    expect(isGithubAuthFailure("HTTP 401: Bad credentials", "npm test")).toBe(false);
  });

  describe("auth-error text that git/gh/curl didn't print as an error (#1472)", () => {
    const compound = "git pull --rebase origin main -q && git checkout -b x && cat src/agent/models/github-auth-failure.ts && grep -rn 401 tests";
    it.each([
      // Source code
      "const AUTH_FAILURE_RE = /Bad credentials|Authentication failed|Invalid username or (?:password|token)|could not read Username|HTTP 401\\b|401 Unauthorized|returned error: 401\\b/i;",
      // Test fixtures
      '    "remote: Invalid username or password.\\nfatal: Authentication failed for \'https://github.com/o/r.git/\'",',
      '    expect(await gh.handleToolOutput("HTTP 401: Bad credentials", "npm test")).toBeUndefined();',
      "    'gh: Bad credentials (HTTP 401)',",
      // grep -n output
      "tests/x.test.ts:12:      error: \"HTTP 401: Bad credentials\",",
      "src/x.ts:3:fatal: Authentication failed",
      // Prose
      "The hook took that as an auth failure (Bad credentials, Authentication failed).",
      "- returns 401 Unauthorized when the token is wrong",
    ])("ignores: %s", (output) => {
      expect(isGithubAuthFailure(`Switched to a new branch 'x'\n${output}`, compound)).toBe(false);
    });
  });
});
