import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "child_process";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { stripVTControlCharacters } from "util";

/**
 * Runs the real vitest config (and so tests/setup.ts) on a fixture file
 * outside the repo, and checks what reaches the run's output: application
 * output from passing tests is silenced unless BRUNEL_TEST_LOGS is set, and
 * output from a failing test is still shown.
 */

const FIXTURE = `
import { it, expect } from "vitest";
it("passes", () => {
  console.log("PASS-CONSOLE-LOG");
  console.error("PASS-CONSOLE-ERROR");
  process.stdout.write("PASS-STDOUT-WRITE\\n");
  process.stderr.write("PASS-STDERR-WRITE\\n");
});
it("fails", () => {
  console.log("FAIL-CONSOLE-LOG");
  process.stdout.write("FAIL-STDOUT-WRITE\\n");
  process.stderr.write("FAIL-STDERR-WRITE\\n");
  expect(1).toBe(2);
});
it("passes after a failure", () => {
  process.stdout.write("LATER-STDOUT-WRITE\\n");
});
`;

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "brunel-test-output-"));
  writeFileSync(join(dir, "probe.test.ts"), FIXTURE);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runFixture(extraEnv: Record<string, string> = {}): string {
  // Drop the parent run's vitest variables so the nested run behaves like one
  // started from a shell. The default reporter is forced because vitest's
  // agent reporter (chosen when it detects an AI agent) hides console output
  // on its own, which would mask what the config does.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("VITEST") && k !== "BRUNEL_TEST_LOGS") env[k] = v;
  }
  const root = resolve(import.meta.dirname, "..");
  const result = spawnSync(
    process.execPath,
    [join(root, "node_modules/vitest/vitest.mjs"), "run", "--dir", dir, "--reporter=default"],
    { cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8" },
  );
  return stripVTControlCharacters(result.stdout + result.stderr);
}

describe("test output", () => {
  it("hides application output from passing tests and shows it for failing ones", () => {
    const out = runFixture();
    expect(out).toContain("1 failed | 2 passed");
    expect(out).not.toContain("PASS-CONSOLE-LOG");
    expect(out).not.toContain("PASS-CONSOLE-ERROR");
    expect(out).not.toContain("PASS-STDOUT-WRITE");
    expect(out).not.toContain("PASS-STDERR-WRITE");
    expect(out).not.toContain("LATER-STDOUT-WRITE");
    expect(out).toContain("FAIL-CONSOLE-LOG");
    expect(out).toContain("FAIL-STDOUT-WRITE");
    expect(out).toContain("FAIL-STDERR-WRITE");
  }, 60_000);

  it("shows all application output when BRUNEL_TEST_LOGS is set", () => {
    const out = runFixture({ BRUNEL_TEST_LOGS: "1" });
    expect(out).toContain("1 failed | 2 passed");
    expect(out).toContain("PASS-CONSOLE-LOG");
    expect(out).toContain("PASS-CONSOLE-ERROR");
    expect(out).toContain("PASS-STDOUT-WRITE");
    expect(out).toContain("PASS-STDERR-WRITE");
    expect(out).toContain("FAIL-CONSOLE-LOG");
  }, 60_000);
});
