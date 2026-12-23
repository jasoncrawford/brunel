import { describe, it, expect } from "vitest";
import config, { coverageThresholds, COVERAGE_THRESHOLDS } from "../vitest.config.js";

describe("coverage config", () => {
  it("enforces thresholds in CI", () => {
    expect(coverageThresholds({ CI: "true" })).toEqual(COVERAGE_THRESHOLDS);
  });

  it("does not enforce thresholds locally, where the DB tests may be skipped", () => {
    expect(coverageThresholds({})).toBeUndefined();
  });

  it("sets every metric", () => {
    for (const metric of ["statements", "branches", "functions", "lines"] as const) {
      expect(COVERAGE_THRESHOLDS[metric]).toBeGreaterThan(0);
    }
  });

  it("excludes the generated DB types and the foreman entry point", () => {
    const coverage = config.test?.coverage as { exclude?: string[] };
    expect(coverage.exclude).toEqual(
      expect.arrayContaining(["src/database.types.ts", "src/foreman/index.ts"]),
    );
  });
});
