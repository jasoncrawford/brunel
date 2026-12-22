import { describe } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../src/database.types.js";

/**
 * True when a local Supabase is running. tests/globalSetup.ts sets
 * SUPABASE_UNAVAILABLE when it can't find one (outside CI; in CI that's a
 * hard failure).
 */
export const supabaseAvailable = process.env.SUPABASE_UNAVAILABLE !== "true";

/**
 * `describe` for DB tests: skipped when Supabase isn't running. Every test
 * and hook in a DB test file goes inside one (enforced by
 * tests/db-availability.test.ts).
 */
export const describeDb = describe.skipIf(!supabaseAvailable);

/**
 * Creates a Supabase client pointed at the local test instance.
 * Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the environment.
 * Both are set by tests/globalSetup.ts before any test worker starts.
 *
 * Safe to call at module level when Supabase is unavailable: the client is
 * created with a placeholder key and never used, because describeDb() skips
 * every test and hook that would use it.
 */
export function createTestSupabase(): SupabaseClient<Database> {
  const url = process.env.SUPABASE_URL || "http://127.0.0.1:54321";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "supabase-unavailable";
  return createClient<Database>(url, key, {
    auth: { persistSession: false },
  });
}

/**
 * Deletes all rows from the DB tables used by tests.
 * Call this in `beforeEach` to give each test a clean slate.
 */
export async function truncateTables(supabase: SupabaseClient<Database>): Promise<void> {
  await Promise.all([
    supabase.from("webhook_events").delete().gt("id", 0),
    supabase.from("foreman_messages").delete().gt("id", 0),
    supabase.from("tasks").delete().neq("task_id", ""),
  ]);
}
