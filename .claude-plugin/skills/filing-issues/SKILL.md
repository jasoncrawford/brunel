---
name: filing-issues
description: Use when creating a GitHub issue (e.g. a followup), or adding labels to any issue — especially before applying `brunel:ready` or any other label that queues work for an agent
---

# Filing Issues

## Never mark an issue ready

**Never add the `brunel:ready` label** (or whatever label the project uses to queue issues for agents) to any issue — not when you file it, not afterward, not even if the issue looks small, obvious, or urgent.

Applying that label hands the issue to the foreman, which assigns it to a worker automatically. Deciding what work gets queued, and when, is the user's call: they may want to refine the spec, reprioritize, batch it with other work, or drop it entirely. An agent that labels its own followups ready is assigning itself work without the user's approval.

This also applies to:
- `gh issue create --label ...` — omit the ready label from the label list
- `gh issue edit --add-label ...` on existing issues
- Removing the label from an issue to "un-queue" it, unless the user asked you to

If you think an issue is ready to work on, say so in your message to the user (or in the issue body) and let them apply the label.

## Filing a good issue

- Search first (`gh issue list --search "..."`) to avoid duplicates.
- Title: a short statement of the problem or desired change.
- Body: what's wrong or missing, why it matters, and any context the next agent will need (links to the PR, files, or discussion that prompted it). Don't prescribe an implementation unless you're confident it's right.
- Descriptive labels like `bug`, `enhancement`, or area labels are fine.
- Tell the user which issues you filed, with links.
