import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { handleMissingSupabase } from "./globalSetup.js";

const testsDir = path.dirname(fileURLToPath(import.meta.url));

describe("handleMissingSupabase", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("locally, flags Supabase as unavailable and warns that DB tests will be skipped", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env: NodeJS.ProcessEnv = {};

    handleMissingSupabase(env);

    expect(env.SUPABASE_UNAVAILABLE).toBe("true");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("DB tests will be skipped"));
  });

  it("in CI, fails instead of skipping the DB tests", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const env: NodeJS.ProcessEnv = { CI: "true" };

    expect(() => handleMissingSupabase(env)).toThrow(/Supabase/);
    expect(env.SUPABASE_UNAVAILABLE).toBeUndefined();
  });
});

describe("DB test files", () => {
  // A DB test file must put all its tests and hooks inside describeDb(), so
  // they are skipped (not failed) when Supabase isn't running.
  const dbFiles = readdirSync(testsDir)
    .filter((f) => f.endsWith(".test.ts"))
    .filter((f) => readFileSync(path.join(testsDir, f), "utf8").match(/import \{[^}]*createTestSupabase[^}]*\} from "\.\/helpers\/db\.js"/));

  it("include the known DB test files", () => {
    expect(dbFiles).toEqual(
      expect.arrayContaining([
        "db.test.ts",
        "db.tasks.test.ts",
        "db.repos.test.ts",
        "db.installations.test.ts",
        "pipeline.test.ts",
      ]),
    );
  });

  it.each(dbFiles)("%s wraps every test and hook in describeDb()", (file) => {
    const source = readFileSync(path.join(testsDir, file), "utf8");
    const topLevel = source
      .split("\n")
      .filter((line) => /^(describe|it|test|beforeEach|afterEach|beforeAll|afterAll)\b/.test(line));
    expect(topLevel).toEqual([]);
    expect(source).toMatch(/^describeDb\(/m);
  });
});
