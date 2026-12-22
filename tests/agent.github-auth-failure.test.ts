import { describe, it, expect } from "vitest";
import { isGithubAuthFailure } from "../src/agent/models/github-auth-failure.js";

describe("isGithubAuthFailure", () => {
  it.each([
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
    "HTTP 401: Bad credentials (https://api.github.com/graphql)",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "error: The requested URL returned error: 401",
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
});
