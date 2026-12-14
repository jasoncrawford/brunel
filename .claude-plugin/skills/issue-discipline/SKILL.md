---
name: issue-discipline
description: Use when commenting on a GitHub issue, or when a plan or decision on an issue changes — defines when to edit the issue body vs. post a comment
---

# Issue Discipline

## Body vs. Comments

An issue has two kinds of content, and they serve different readers:

- **Body = living plan-of-record.** The current understanding: what's being done, the approach, acceptance criteria, open questions. Edit it in place as understanding changes — it should always state the *current* plan, not a stale one.
- **Comments = append-only narrative.** Investigation notes, discussion, rationale for why a decision was made, status pings, links to related PRs or commits. Never rewritten — each comment is a point-in-time record.

Think of the body as the spec and the comments as the changelog. Someone skimming the issue should get the right answer from the body alone; someone reconstructing *why* should find it in the comments.

## When the Plan Changes

Do both:
1. **Comment** with the reasoning — what was wrong with the old plan, what changed, why.
2. **Edit the body** so it states the new plan cleanly, as if it had always said that.

Never record a changed plan *only* as a comment. A reader who trusts the body — human or agent — will act on stale information if the body isn't kept current.

## When to Comment Only

Routine status updates, approaches that were tried and ruled out without changing the overall plan, and discussion that doesn't alter current understanding. These belong in comments; don't touch the body for them.

## Not Acceptable

- Updating the plan in a comment and leaving the body stale
- Editing the body to reflect a new decision without a comment explaining why (loses the rationale trail)
- Rewriting or deleting prior comments instead of adding a new one
- Comment spam for routine status that doesn't change anything a reader needs to know
