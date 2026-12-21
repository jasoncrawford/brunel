import { describe, it } from "vitest";
import { RuleTester } from "eslint";
import tsparser from "@typescript-eslint/parser";
import rule from "../eslint-rules/no-fixed-sleeps.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { parser: tsparser } });
const sleep = { messageId: "sleep" };
const timersPromises = { messageId: "timersPromises" };

tester.run("no-fixed-sleeps", rule, {
  valid: [
    // A deadline that fails the test is not a sleep.
    "Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))]);",
    "setTimeout(() => ac.abort(), 5);",
    "await new Promise((r) => setImmediate(r));",
    "await vi.waitFor(() => expect(spy).toHaveBeenCalled());",
    // The resolver is called from something other than a timer.
    "new Promise((r) => emitter.once('done', r));",
    // A timer inside the executor that doesn't settle the promise.
    "new Promise((r) => { setTimeout(() => tick(), 5); emitter.once('done', r); });",
    // A same-named variable that isn't the executor's resolver.
    "const r = () => {}; setTimeout(r, 10);",
  ],
  invalid: [
    { code: "await new Promise(r => setTimeout(r, 10));", errors: [sleep] },
    { code: "await new Promise((resolve) => setTimeout(resolve, 10));", errors: [sleep] },
    { code: "await new Promise<void>((res) => setTimeout(res));", errors: [sleep] },
    { code: "await new Promise((r) => setTimeout(\n  r,\n  10,\n));", errors: [sleep] },
    { code: "await Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), 50))]);", errors: [sleep] },
    { code: "new Promise<void>((r) => setTimeout(() => { done = true; r(); }, 10))", errors: [sleep] },
    // Any resolver name, and globalThis.setTimeout.
    { code: "new Promise((finish) => globalThis.setTimeout(finish, 10));", errors: [sleep] },
    // Resolving through a nested callback still waits on the timer.
    { code: "new Promise((r) => setTimeout(() => { if (x) { r(1); } }, 10));", errors: [sleep] },
    // setTimeout(r, 10) twice in one executor reports each timer.
    { code: "new Promise((r) => { setTimeout(r, 10); setTimeout(r, 20); });", errors: [sleep, sleep] },
    { code: "import { setTimeout as sleep } from 'node:timers/promises';", errors: [timersPromises] },
    { code: "import { setTimeout } from 'timers/promises';", errors: [timersPromises] },
    { code: "await import('node:timers/promises');", errors: [timersPromises] },
  ],
});
