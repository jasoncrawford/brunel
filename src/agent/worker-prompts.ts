import * as Wire from "../../shared/wire.js";

function normalizeLineEndings(text: unknown): string {
  return String(text ?? "").replace(/\r\n/g, "\n");
}

function formatCommentLocation(
  path: unknown,
  line?: unknown,
  startLine?: unknown
): string {
  const pathStr = `\`${path}\``;
  if (line == null) return pathStr;
  if (startLine != null && startLine !== line) return `${pathStr} lines ${startLine}-${line}`;
  return `${pathStr} line ${line}`;
}

// ── buildInitialPrompt ────────────────────────────────────────────────────────
// Structured as five sections:
//   1. Issue header (generic)
//   2. Task status context, including PR/branch details if relevant
//   3. Workspace context (generic)
//   4. Action guidance, specific to task status
//   5. Standing instructions (generic)

export function buildRevivePrompt(issue: Wire.TaskIssue): string {
  return `You are resuming work on GitHub issue #${issue.number}: "${issue.title}". Please review the conversation history to recall the current state of the work, and continue from where the previous session left off.`;
}

export function buildInitialPrompt(issue: Wire.TaskIssue, isolatedCheckout: boolean): string {
  return [
    section1IssueHeader(issue),
    section1bComments(issue),
    section2TaskStatus(issue),
    section3WorkspaceContext(isolatedCheckout),
    section4ActionGuidance(issue, isolatedCheckout),
    SECTION_5_STANDING_INSTRUCTIONS,
  ].filter(Boolean).join("\n\n");
}

function section1IssueHeader(issue: Wire.TaskIssue): string {
  return `You are being assigned GitHub issue #${issue.number}: "${issue.title}" in ${issue.repoUrl}.

Issue description:

---------------
${normalizeLineEndings(issue.body) || "(no description)"}
---------------

Labels: ${issue.labels.join(", ") || "(none)"}`;
}

function section1bComments(issue: Wire.TaskIssue): string {
  const comments = issue.comments;
  if (!comments || comments.length === 0) return "";

  const rendered = comments
    .map((c) => `[${c.author}, ${c.createdAt}]:\n${normalizeLineEndings(c.body)}`)
    .join("\n\n---\n\n");

  return `Comments on the issue:

---------------
${rendered}
---------------`;
}

function section2TaskStatus(issue: Wire.TaskIssue): string {
  const { status, prNumber, branch } = issue;
  const prRef = prNumber != null ? `PR #${prNumber}` : null;
  const branchRef = branch ? `branch \`${branch}\`` : null;

  if (status === "pushed") {
    const detail = prRef && branchRef ? ` — ${prRef} on ${branchRef}` : prRef ? ` — ${prRef}` : branchRef ? ` on ${branchRef}` : "";
    return `There is already an open PR for this task${detail}. You are picking up work in progress.`;
  }

  if (status === "merged") {
    const detail = prRef && branchRef ? ` (${prRef}, ${branchRef})` : prRef ? ` (${prRef})` : branchRef ? ` (${branchRef})` : "";
    return `The PR for this task has already been merged${detail}, but the issue is still open.`;
  }

  if (status === "closed" || status === "complete") {
    const detail = prRef && branchRef ? ` ${prRef} on ${branchRef} was merged.` : prRef ? ` ${prRef} was merged.` : "";
    return `The issue is now closed.${detail}`;
  }

  return "";
}

function section3WorkspaceContext(isolatedCheckout: boolean): string {
  return isolatedCheckout
    ? "You are working in an isolated workspace with your own checkout of the repo."
    : "You are working in a potentially shared workspace.";
}

function section4ActionGuidance(issue: Wire.TaskIssue, isolatedCheckout: boolean): string {
  const { status } = issue;

  if (status === "pushed") return section4Pushed(issue, isolatedCheckout);
  if (status === "merged") return section4Merged();
  if (status === "closed" || status === "complete") return section4Closed();
  return section4Assigned(issue, isolatedCheckout);
}

function section4Assigned(issue: Wire.TaskIssue, isolatedCheckout: boolean): string {
  const branchInstruction = isolatedCheckout
    ? "Create a new branch for this task (no need for a worktree). Make all changes on the branch."
    : "Create a new branch and an isolated worktree for this task. Make no changes in the main workspace, only in the worktree.";

  return `You should ask for any clarifications you need about requirements or product spec, but you should decide on the technical implementation on your own. If the technical design is complex enough to need review, use a subagent instead of asking the user.

Use your branch-discipline skill, and remember key practices:

1. Pull main to get the latest before making any edits.
2. ${branchInstruction}
3. As much as possible, use test-driven development.
4. Before creating a PR, check whether your changes call for updates to project documentation. Include any doc updates in the same PR as the code changes.
5. Create a PR when done, and include the text "Closes #${issue.number}".`;
}

function section4Pushed(issue: Wire.TaskIssue, isolatedCheckout: boolean): string {
  const { prNumber, branch } = issue;
  const prRef = prNumber != null ? ` #${prNumber}` : "";
  const step1 = isolatedCheckout
    ? branch
      ? `Fetch and switch to the branch: \`git fetch origin ${branch} && git checkout ${branch}\``
      : "Fetch and switch to the existing branch for this PR."
    : branch
      ? `Create a worktree for the branch and work within it: \`git fetch origin ${branch} && git worktree add <path> ${branch}\`. Make no changes in the main workspace, only in the worktree.`
      : "Create a worktree for the existing branch and work within it. Make no changes in the main workspace, only in the worktree.";

  return `Use your branch-discipline skill, and please do the following:

1. ${step1}
2. Review the open PR${prRef} and any code review comments on it.
3. Determine whether any more work needs to be done on this PR right now, and do it if so.
4. Before creating any new commits, check whether any project documentation should be updated to reflect your changes.`;
}

function section4Merged(): string {
  return "Please inspect the issue to understand why it was not closed when the PR was merged, and determine the appropriate next steps.";
}

function section4Closed(): string {
  return `Please review the issue and the PR that was merged.\n\n${FOLLOWUP_CHECKLIST}`;
}

const SECTION_5_STANDING_INSTRUCTIONS = "Do not work on any other issues: leave task assignment to the foreman. Do not merge any PRs or set them to auto-merge: leave merging to the user after UAT.";

const FOLLOWUP_CHECKLIST = `Before we end this session, consider:

* Are there any followup issues we should file?
* Are there any updates to skills that we should make, or new skills to record?
* Are there any updates to be made to project documentation?
* Should we bump any version numbers, and at what level?

Do not use project memories: they may not persist across sessions, and they aren't available to other users or projects. Capture general practices in skills, and project-specific information in project docs.`;

/** Vercel's deployment-status bot comment: marker line, bot login, or its standard intro text. */
function isVercelBotComment(comment: { body?: unknown; user?: { login?: unknown } } | undefined): boolean {
  if (!comment) return false;
  if (comment.user?.login === "vercel[bot]") return true;
  const body = String(comment.body ?? "");
  return /^\s*\[vc\]:/.test(body) || body.includes("Learn more about [Vercel for GitHub]");
}

export function buildEventPrompt(events: Wire.WebhookEvent[]): string {
  const coalesced = coalesceEvents(events);
  const sorted = sortEvents(coalesced);

  const parts = sorted
    .map(e => resolveEventTemplate(EVENT_FMT, e.name, e))
    .filter(Boolean);

  if (parts.length === 0) return "";

  const body = parts.join("\n\n---\n\n");

  if (coalesced.length > 1) {
    return `Multiple events have happened:\n\n${body}`;
  }

  return body;
}

function coalesceEvents(events: Wire.WebhookEvent[]): Wire.WebhookEvent[] {
  const result: Wire.WebhookEvent[] = [];

  // Separate check_suite events
  const checkSuites = events.filter(e => e.name === "check_suite");
  const nonCheckSuites = events.filter(e => e.name !== "check_suite");

  // Coalesce check_suite events into _check_suites
  if (checkSuites.length > 0) {
    const failed: string[] = [];
    const succeeded: string[] = [];
    for (const e of checkSuites) {
      const cs = e.payload.check_suite as Record<string, unknown> | undefined;
      const csName =
        (cs?.name as string | undefined) ??
        ((cs?.app as Record<string, unknown> | undefined)?.name as string | undefined) ??
        "unknown";
      const conclusion = cs?.conclusion as string | undefined;
      if (conclusion === "failure" || conclusion === "action_required") {
        failed.push(csName);
      } else {
        succeeded.push(csName);
      }
    }
    result.push({
      id: checkSuites[0].id,
      name: "_check_suites",
      payload: {
        status: failed.length > 0 ? "failed" : "succeeded",
        failed,
        succeeded,
      },
    });
  }

  // Separate pull_request_review and pull_request_review_comment
  const reviews = nonCheckSuites.filter(e => e.name === "pull_request_review");
  const reviewComments = nonCheckSuites.filter(e => e.name === "pull_request_review_comment");
  const rest = nonCheckSuites.filter(
    e => e.name !== "pull_request_review" && e.name !== "pull_request_review_comment"
  );

  // Coalesce review + review comments into _code_review
  if (reviews.length > 0 || reviewComments.length > 0) {
    const primary = reviews[0] ?? reviewComments[0];
    const comments = reviewComments.map(e => {
      const comment = e.payload.comment as Record<string, unknown> | undefined;
      return {
        path: comment?.path,
        body: comment?.body,
        line: comment?.line,
        startLine: comment?.start_line,
      };
    });
    result.push({
      id: primary.id,
      name: "_code_review",
      payload: {
        pull_request: primary.payload.pull_request ?? reviewComments[0]?.payload.pull_request,
        review: reviews[0]?.payload.review ?? { state: "", body: "" },
        comments,
      },
    });
  }

  result.push(...rest);

  return result;
}

const SORT_PRIORITY: Record<string, number> = {
  issue_comment: 1,
  _code_review: 2,
  pull_request_review: 2,
  pull_request_review_comment: 2,
  _check_suites: 3,
  check_suite: 3,
  pull_request: 5,
};

function eventSortKey(event: Wire.WebhookEvent): number {
  // pull_request/opened goes first so the worker sees PR creation before CI noise
  if (event.name === "pull_request" && event.payload?.action === "opened") return 0;
  return SORT_PRIORITY[event.name] ?? 4;
}

function sortEvents(events: Wire.WebhookEvent[]): Wire.WebhookEvent[] {
  return [...events].sort((a, b) => eventSortKey(a) - eventSortKey(b));
}

// ── Event formatter table ─────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type EventTemplateFmt = (payload: any, event: Wire.WebhookEvent) => string;
type EventTemplateFmtTable = Record<string, EventTemplateFmt>;

function resolveEventTemplate(table: EventTemplateFmtTable, key: string, event: Wire.WebhookEvent): string {
  const fmt = table[key] ?? table._default;
  if (!fmt) return "";
  return fmt(event.payload, event);
}

const BRANCH_REVIEW_PROMPT =
  "Check whether all tests have passed. If not, do not sleep or poll waiting for results — you will be notified when each check completes. " +
  "If all tests passed, check if the branch is up to date, and if not, rebase it. " +
  "Then check if the PR can be merged. If anything is blocking merge, resolve it, but do not merge yourself. " +
  "Also remember to check whether any project documentation should be updated to reflect your changes, and include those updates in this PR.";

const CODE_REVIEW_PROMPT = "Please respond in whatever way you think is most appropriate, replying and/or making code changes.";

const EVENT_FMT: EventTemplateFmtTable = {
  _check_suites: (p) => {
    const failed = p.failed as string[];
    if (p.status === "failed") {
      return `Checks have failed: ${failed.join(", ")}. Please review the failing checks on your PR and fix any issues.`;
    }
    const succeeded = p.succeeded as string[];
    return `Checks succeeded: ${succeeded.join(", ")}. ${BRANCH_REVIEW_PROMPT}`;
  },

  _code_review: (p) => {
    const pr = p.pull_request as Record<string, unknown> | undefined;
    const review = p.review as Record<string, unknown> | undefined;
    const comments = p.comments as Array<{ path: unknown; body: unknown; line?: unknown; startLine?: unknown }> | undefined;
    const lines: string[] = [
      `A review was submitted on PR #${pr?.number}: state=${review?.state}.`,
    ];
    if (review?.body) {
      lines.push(`\n${normalizeLineEndings(review.body)}`);
    }
    if (comments && comments.length > 0) {
      lines.push("\nInline comments:");
      for (const c of comments) {
        lines.push(`\n- ${formatCommentLocation(c.path, c.line, c.startLine)}: ${normalizeLineEndings(c.body)}`);
      }
    }
    lines.push("\n\n" + CODE_REVIEW_PROMPT);
    return lines.join("").trim();
  },

  check_suite: (p) =>
    (p.check_suite?.conclusion === "failure" || p.check_suite?.conclusion === "action_required")
      ? `CI suite failed (${p.check_suite?.conclusion}). Please review the failing checks on your PR and fix any issues.`
      : `CI suite completed with conclusion: ${p.check_suite?.conclusion}. ${BRANCH_REVIEW_PROMPT}`,

  pull_request: (p) => {
    const pr = p.pull_request as Record<string, unknown> | undefined;
    const prNumber = pr?.number;
    if (p.action === "opened") {
      return `PR #${prNumber} has been created. While waiting for user feedback and CI checks, consider whether any project documentation should be updated, and include those updates in this PR.`;
    }
    if (p.action === "auto_merge_enabled") {
      return `Auto-merge was enabled on PR #${prNumber}. ${BRANCH_REVIEW_PROMPT}`;
    }
    if (p.action === "closed") {
      return `PR #${prNumber} was ${pr?.merged ? 'merged' : 'closed without merging'}. Please delete the local branch (no need to delete it from origin, though). Also remove your worktree, if any.

${FOLLOWUP_CHECKLIST}`;
    }
    return "";
  },

  pull_request_review: (p) =>
    `A review was submitted on PR #${p.pull_request?.number}: state=${p.review?.state}.\n\n${normalizeLineEndings(p.review?.body)}\n\n${CODE_REVIEW_PROMPT}`.trim(),

  pull_request_review_comment: (p) =>
    `A review comment was added on PR #${p.pull_request?.number} at ${formatCommentLocation(p.comment?.path, p.comment?.line, p.comment?.start_line)}:\n\n${normalizeLineEndings(p.comment?.body)}\n\n${CODE_REVIEW_PROMPT}`.trim(),

  issue_comment: (p) =>
    isVercelBotComment(p.comment) ? "" :
    `A comment was added on issue #${p.issue?.number}:\n\n${normalizeLineEndings(p.comment?.body)}`.trim(),
};
