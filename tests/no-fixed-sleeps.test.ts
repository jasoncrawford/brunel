import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Fixed sleeps make tests flaky: the work they wait for usually finishes in
// time, until a slow CI run (e.g. under coverage) proves otherwise. Wait for a
// positive sign that the work is done instead (see CLAUDE.md, "Tests"). A sleep
// that isn't waiting for anything (e.g. spacing out timestamps) may stay if the
// line, or the line above it, carries `// allow-sleep: <reason>`.

const SLEEP_PATTERNS: Array<{ name: string; re: RegExp }> = [
  // new Promise(r => setTimeout(r, 10)), including Promise.race([p, ...]) against one
  { name: "setTimeout with a bare resolver", re: /setTimeout\(\s*(?:r|res|resolve|done)\s*[,)]/g },
  // new Promise(r => setTimeout(() => r("timeout"), 50))
  { name: "setTimeout that calls a resolver", re: /setTimeout\(\s*\(\)\s*=>\s*(?:\{[^}]*?[\s;{])?(?:r|res|resolve|done)\(/g },
  // import { setTimeout as sleep } from "node:timers/promises"
  { name: "timers/promises import", re: /from\s+["'](?:node:)?timers\/promises["']/g },
];

const EXEMPTION = /\/\/\s*allow-sleep:\s*\S/;

/** Returns "line: pattern" for each unexempted fixed sleep in `source`. */
export function findFixedSleeps(source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (const { name, re } of SLEEP_PATTERNS) {
    for (const match of source.matchAll(re)) {
      const line = source.slice(0, match.index).split("\n").length; // 1-based
      const exempt = EXEMPTION.test(lines[line - 1]) || (line > 1 && EXEMPTION.test(lines[line - 2]));
      if (!exempt) found.push(`${line}: ${name}`);
    }
  }
  return found;
}

function testSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name))
    .filter((path) => path !== __filename && !path.includes("node_modules"));
}

describe("findFixedSleeps", () => {
  it.each([
    "await new Promise(r => setTimeout(r, 10));",
    "await new Promise((resolve) => setTimeout(resolve, 10));",
    "await new Promise<void>((res) => setTimeout(res));",
    "await new Promise((r) => setTimeout(\n  r,\n  10,\n));",
    "await Promise.race([p, new Promise((r) => setTimeout(() => r(\"timeout\"), 50))]);",
    "new Promise<void>((r) => setTimeout(() => { done = true; r(); }, 10))",
    "import { setTimeout as sleep } from \"node:timers/promises\";",
  ])("flags %j", (source) => {
    expect(findFixedSleeps(source)).toHaveLength(1);
  });

  it.each([
    // A deadline that fails the test is not a sleep.
    "Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(\"timeout\")), 5000))]);",
    "setTimeout(() => ac.abort(), 5);",
    "await new Promise((r) => setImmediate(r));",
    "await vi.waitFor(() => expect(spy).toHaveBeenCalled());",
  ])("does not flag %j", (source) => {
    expect(findFixedSleeps(source)).toEqual([]);
  });

  it("accepts an allow-sleep exemption with a reason, on the line or the line above", () => {
    expect(findFixedSleeps("await new Promise(r => setTimeout(r, 10)); // allow-sleep: spacing timestamps")).toEqual([]);
    expect(findFixedSleeps("// allow-sleep: spacing timestamps\nawait new Promise(r => setTimeout(r, 10));")).toEqual([]);
  });

  it("rejects an exemption without a reason", () => {
    expect(findFixedSleeps("await new Promise(r => setTimeout(r, 10)); // allow-sleep:")).toHaveLength(1);
  });

  it("reports the line of each sleep", () => {
    expect(findFixedSleeps("ok();\nawait new Promise(r => setTimeout(r, 10));")).toEqual(["2: setTimeout with a bare resolver"]);
  });
});

describe("tests/", () => {
  it("contain no fixed sleeps without an allow-sleep exemption", () => {
    const testsDir = __dirname;
    const offenders = testSources(testsDir).flatMap((path) =>
      findFixedSleeps(readFileSync(path, "utf8")).map((hit) => `${relative(testsDir, path)}:${hit}`),
    );
    expect(offenders).toEqual([]);
  });
});
