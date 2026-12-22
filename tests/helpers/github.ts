/**
 * Stubs for the GitHub issue lookups the foreman makes while assigning and
 * claiming tasks, so tests never reach api.github.com (see network-guard.ts).
 */
import { vi } from "vitest";
import { GithubClient, type GithubIssueComment } from "../../src/foreman/clients/github.js";
import type * as Wire from "../../shared/wire.js";

/** The comment `stubGithubIssues()` returns for every issue, as GitHub sends it. */
export const STUB_ISSUE_COMMENT: GithubIssueComment = {
  body: "A comment from the stubbed GitHub API",
  user: { login: "commenter" },
  created_at: "2026-01-01T00:00:00Z",
};

/** `STUB_ISSUE_COMMENT` as it appears in `task_assigned`'s `issue.comments`. */
export const STUB_WIRE_COMMENT: Wire.IssueComment = {
  author: "commenter",
  body: "A comment from the stubbed GitHub API",
  createdAt: "2026-01-01T00:00:00Z",
};

/**
 * Stubs `GithubClient` issue lookups: every issue has one comment
 * (`STUB_ISSUE_COMMENT`), which `task_assigned` carries, and `fetchIssue`
 * reports that no issue exists (a 404), so claiming an unknown task finds
 * nothing to import. Restored by `vi.restoreAllMocks()`; override either spy
 * per test with `mockResolvedValue`.
 */
export function stubGithubIssues() {
  return {
    fetchIssueComments: vi.spyOn(GithubClient.prototype, "fetchIssueComments").mockResolvedValue([STUB_ISSUE_COMMENT]),
    fetchIssue: vi.spyOn(GithubClient.prototype, "fetchIssue").mockResolvedValue(null),
  };
}
