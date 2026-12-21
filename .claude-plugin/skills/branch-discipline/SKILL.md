---
name: branch-discipline
description: Use when editing files in projects that have CI or PRs set up, or otherwise use branches, or whenever multiple agents might work in parallel
---

# Branch Discipline

## When This Skill Applies

This skill applies when a project has:
- GitHub CI configured (Actions workflows, branch protection rules), **or**
- Pull requests as the standard integration path, **or**
- Multiple agents working in parallel on independent tasks

**It may not apply** in the earliest experimental or prototype stages of a project, or in small repos that have no automated tests and consist mainly of config rather than code — situations where the overhead of branches and PRs adds friction without providing meaningful safety. When in doubt, ask the user.

## Overview

All changes go through branches and pull requests. Nothing is ever committed directly to main. The only way code reaches main is through a PR that passes CI. No exceptions — not for "quick fixes," not for "just one line," not for config changes.

## The Rule

```
main is read-only. Always.
```

## Worktrees

Whether you need a worktree depends on your environment:

- **Isolated checkout** (e.g., a worker agent with its own cloned workspace): just create a branch — you're already isolated.
- **Shared checkout** (a repo directory used by multiple agents or by a human alongside you): use a worktree to avoid cross-contamination. See the `superpowers:using-git-worktrees` skill.

## Workflow

1. **Pull latest main** before making any changes
2. **Create a branch** (and a worktree if needed — see above)
3. **Do all work** on the branch — commits, edits, iterations
4. **Push the branch and open a PR** — but do not auto-merge
5. **CI runs** automatically on the PR
6. **User reviews** → merges when satisfied → branch is deleted
7. **CI fails** → fix on the same branch, push again, CI re-runs

**Never enable auto-merge.** Always leave the PR open for the user to review and merge.

**If the user has enabled auto-merge and you then push** (e.g. a rebase because the branch fell behind), GitHub may never merge the PR, even after all checks pass and `mergeStateStatus` is `CLEAN`. When you report that the PR is ready, tell the user it may not merge on its own after your push, and that turning auto-merge off and on again, or merging by hand, fixes it. Don't toggle auto-merge yourself: turning it back on from your account amounts to merging the PR yourself.

**Create the PR proactively.** Don't wait to be asked — when the branch is ready, push it and open the PR as part of completing the work.

If this PR resolves a GitHub issue, include a closing keyword in the PR body: `Closes #42` / `Fixes #42` / `Resolves #42`. A plain link (`see #42`) does NOT auto-close the issue on merge.

## Anti-Patterns

**Never cherry-pick** — see `no-cherry-pick` skill. If you think you need it, you have a workflow problem. Ask the user.

**Never force-push to main** — see `no-force-push-main` skill. On feature branches, `--force-with-lease` after a rebase is correct. On main, never.

**Bad git state?** Ask the user before taking any destructive action. Explain what went wrong and propose a safe fix.

## Branch Naming

Keep it short and descriptive. Use the work being done, not metadata:

- `add-hyperlink-support`
- `fix-cursor-position`
- `ci-setup`
- `issue-42-sync-retry`

## When CI Fails

Fix on the same branch. Do not:
- Merge with failing CI
- Bypass branch protection
- Push the fix directly to main "to unblock things"

The branch stays open until CI is green. This is the point — the gate works because it's non-negotiable.

## When CI Checks Don't Appear At All

If a PR shows no `pull_request`-triggered checks (not even "pending" — just absent) more than a minute or two after pushing, suspect a merge conflict with the base branch before assuming CI is slow or misconfigured. `pull_request`-triggered workflows run against a test-merge commit that GitHub computes from head + base; when the PR has conflicts, GitHub can't compute that commit, so the workflows (and the checks they'd produce) silently never dispatch. Checks whose triggers don't depend on the merge commit (e.g. third-party app-based checks like Socket Security, or a deploy preview) can still appear normally, which makes the absence of the *other* checks easy to miss.

Confirm with `gh pr view <N> --json mergeable,mergeStateStatus` — `"mergeable": "CONFLICTING"` is the tell. Rebase onto the latest base branch and resolve the conflict; the checks should start dispatching shortly after the push.

## When PR Review Requests Changes

Push fixes to the same branch — the PR updates automatically. See `receiving-code-review` skill. Do not open a new PR.

## Multiple Workstreams

Each piece of work gets its own branch, based on current main. Don't stack branches, except as a GitHub stacked PR for dependent changes (below). If main moves forward, rebase before merging.

## Dependent Changes

Never leave two PRs open against main where one must merge before the other, with nothing enforcing that order. It is easy to merge them in the wrong order, and the user has to remember a rule the tooling doesn't know.

If a change seems to need two ordered PRs (for example, a project rule that a database migration ships before the code that uses it), **ask the user before splitting**. Offer:
- **One PR**, if the risk of shipping together is small (say what the risk is), or
- **A stacked PR**, using GitHub's native stacked PRs (no setup needed). The bottom PR targets main, and each PR above targets the branch below it, so they can only merge bottom-up. CI and branch protection for every PR in the stack are evaluated against main. When the bottom PR merges, GitHub retargets and rebases the next one onto main.

### Creating and maintaining a stack

- CLI: `gh extension install github/gh-stack` (needs gh 2.90+), then `gh stack init` → commit → `gh stack add <branch>` → commit → `gh stack submit`. `gh stack link` turns existing branches/PRs into a stack.
- Without the extension: create the bottom PR against main, then the next PR against the bottom PR's branch (on the web or with `gh pr create --base <bottom-branch>`). Then confirm GitHub shows them as a stack (stack icon / stack map on the PR). If it doesn't, link them with `gh stack link`, or tell the user so they can — an unlinked PR targeting another branch does not get CI against main or automatic rebasing.
- Stacks require linear history between their branches. If anything pushes to a lower branch (including a CI bot, such as a workflow that commits regenerated types), rebase the stack: the **Rebase stack** button on the PR, or `gh stack rebase && gh stack push`. Approvals survive if the diff doesn't change.

### Merging a stack whose order matters for deployment

A stack enforces **order**, not a **gap in time**. Merging a PR merges every PR below it in the same atomic operation, so clicking merge on the top PR lands everything at once. For a migration-first stack:

1. Merge **only the bottom PR** (the migration).
2. Wait for the deploy/migrate workflow triggered by that merge to succeed.
3. Only then merge the next PR.

Tell the user this explicitly when you open the stack, and say it in the upper PR's description (e.g. "Do not merge until the migration in #N has been applied to production").

## What Belongs on a Branch

Everything — features, fixes, refactors, config, docs, dependency upgrades, "one-line fixes." No change is too small to skip the branch workflow.

## One Concern Per Branch

**Each branch must contain only work related to a single concern.** Never commit work for concern X onto a branch that belongs to concern Y.

This applies especially to spec and plan documents: a spec or plan for feature X must go on its own dedicated branch (e.g., `docs/feature-x`), not on an existing feature branch for unrelated work. Mixing concerns:
- Makes PR review confusing ("why is this plan doc here?")
- Can require destructive cleanup (force-push) to separate them
- Creates misleading history

Before committing any spec, plan, or document: check your current branch. If it belongs to different work, create a new dedicated branch first.

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "It's just a one-line fix" | One-line fixes can break things. Branch takes 30 seconds. |
| "CI is slow, I'll push to main and fix later" | "Fix later" means "forget and ship broken." |
| "I'm the only one working on this" | Once CI exists, you're not — AI agents may be working in parallel, and future-you is a collaborator too. |
| "I need this on main right now" | Push the branch, CI runs in minutes. If it's truly urgent, the test suite is your friend, not your obstacle. |
| "Branch protection is slowing me down" | The "slowness" is CI doing its job. Push, open a PR, let the user review. |
| Deleting a branch without pulling main first | `git branch -d` can't verify the branch is merged until local main is up to date. Always `git pull --rebase origin main` before cleanup — otherwise you'll need `git branch -D` (force delete). |

## Checklist

- [ ] Currently on a branch, not main
- [ ] `git pull --rebase origin main` run before branching
- [ ] Branch is based on latest main
- [ ] Tests written for any new behavior or bug fixes (see `no-skipped-tests`)
- [ ] All tests pass with zero skipped
- [ ] Checked whether CLAUDE.md, README, or other project docs need updating to reflect this change; included any updates in this PR
- [ ] PR created — auto-merge NOT enabled; left for user to review and merge
- [ ] PR body includes `Closes #N` / `Fixes #N` / `Resolves #N` if this resolves a GitHub issue (a plain link does not auto-close)
- [ ] CI passing before merge (enforced by branch protection)
- [ ] Branch deleted after merge
