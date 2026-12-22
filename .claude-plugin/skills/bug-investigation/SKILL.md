---
name: bug-investigation
description: Use when investigating a reported bug or about to implement a bug fix — verify the cause before making changes
---

# Bug Investigation

## Reproduce Before You Fix

The sequence is: **hypothesis → verify → fix**. Never skip the verify step.

Reading code and thinking "ah, this looks like it could cause the problem" is a hypothesis. It is not a verified cause. Before changing any code, you must observe the failure.

The verification bar: write a test, script, or REPL invocation that exercises the code path and **watch it fail in the way the bug describes**. That observation is your proof of cause. Once you have it, the fix follows naturally — and your repro becomes a regression test.

## When You Can't Reproduce

Some bugs require prod data, specific timing, or environment conditions that are hard to replicate locally. If you genuinely cannot reproduce the bug:

**Do not guess at a fix.** A speculative code change has no verified effect and risks introducing regressions.

Instead, add **targeted diagnostics**:
- Add logging, assertions, or error messages at the specific points your hypotheses implicate
- Make sure each diagnostic is designed to confirm or refute a specific hypothesis — "log everything" is not a strategy
- Report what you added and what to look for: "I couldn't repro this. I added logging at X and Y. If hypothesis A is right, you'll see [specific output]. If hypothesis B is right, you'll see [other output]."

Wait for the next real occurrence to gather evidence, then return to fix with actual data.

## Bugs That Only Show in CI

A failure that won't reproduce locally may depend on the platform, not on luck. Tools differ between macOS and Linux (git, filesystems, timestamp resolution, coreutils), and the local build can hide the bug entirely.

- Reproduce in an environment that matches CI: a Linux container (e.g. `docker run` with the same tool versions CI uses), not just more local runs.
- For a flake, run the failing steps in a loop and **count** failures (e.g. 8 of 1500). Then run the fixed version as many times or more and show zero. A handful of passing runs proves nothing.
- Once you know the triggering condition, write a test that sets it up deterministically, rather than one that depends on timing. Note in the test if it can only fail on some platforms.

## Not Acceptable

- Changing code because it "looks suspicious" without observing the failure
- Claiming "I believe this is the root cause" without evidence
- Trying a fix speculatively when you haven't reproduced the bug ("let's see if this helps")
- Adding a change that might address multiple possible causes, hedging because you don't know which applies
