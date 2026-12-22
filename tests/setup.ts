/**
 * Vitest per-worker setup file. Runs in each test worker before any tests.
 *
 * Always initialises the DB with the in-memory shim so that unit tests that
 * trigger model side effects (e.g. ForemanMessage.log / WebhookEvent.log)
 * have a real db reference rather than undefined. DB tests (db.*.test.ts,
 * pipeline.test.ts) override this at module level with initDb(createTestSupabase()).
 *
 * Also initialises the config singleton (required by display.ts, status-bar.ts,
 * and other modules that call getConfig() at runtime). Tests that need to toggle
 * verbose can do getConfig().verbose = true/false directly.
 *
 * Stubs TaskManager.ensureTaskLabel (called from Repo.activate()) so that activating
 * a repo in tests doesn't hit the GitHub API or consume tests' fetch mocks. Tests of
 * the real behavior call mockRestore() on it first.
 *
 * Hides direct stdout/stderr writes from passing tests (quietDirectOutput);
 * set BRUNEL_TEST_LOGS=1 to see them.
 */

import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { initDb } from "../src/foreman/clients/db-client.js";
import { TaskManager } from "../src/foreman/models/task-manager.js";
import { createMemoryTaskDb } from "./helpers/memory-db.js";
import { loadDefaultConfig } from "../src/config.js";
import { assertNoBlockedRequests, clearGithubTokenEnv, installNetworkGuard } from "./helpers/network-guard.js";
import { quietDirectOutput } from "./helpers/quiet-output.js";

clearGithubTokenEnv();
installNetworkGuard();
quietDirectOutput();

await loadDefaultConfig();
initDb(createMemoryTaskDb());

beforeEach(() => {
  vi.spyOn(TaskManager.prototype, "ensureTaskLabel").mockResolvedValue(undefined);
});

afterEach(() => {
  assertNoBlockedRequests();
});

// Catches requests fired after a file's last test (e.g. fire-and-forget work).
afterAll(() => {
  assertNoBlockedRequests();
});
