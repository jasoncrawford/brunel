import { defineConfig } from "vitest/config";

// Console output from passing tests is hidden unless BRUNEL_TEST_LOGS is set
// (see "Test output" in docs/testing.md). Direct stdout/stderr writes are
// handled the same way by tests/helpers/quiet-output.ts.
const showLogs = !!process.env.BRUNEL_TEST_LOGS;

export default defineConfig({
  test: {
    silent: showLogs ? false : "passed-only",
    environment: "node",
    globalSetup: "./tests/globalSetup.ts",
    setupFiles: ["./tests/setup.ts"],
    testTimeout: 15000,
    exclude: ["node_modules", "frontend/**", ".worktrees/**", ".claude/**", "tests/browser/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
    },
  },
});
