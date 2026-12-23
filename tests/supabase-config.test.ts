import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The local/CI Postgres major version (`[db] major_version` in
// supabase/config.toml) must match the hosted Supabase project, so DB tests run
// against the same Postgres as production (see #1493). Hosted upgrades are
// manual, so nothing else signals the repo when one happens.

const supabaseDir = join(__dirname, "..", "supabase");

// The hosted project's major version as of the last check. Raise this when the
// hosted database is upgraded.
const HOSTED_MAJOR_VERSION = 17;

function configMajorVersion(): number {
  const config = readFileSync(join(supabaseDir, "config.toml"), "utf8");
  const db = config.split(/^\[db\]\s*$/m)[1]?.split(/^\[/m)[0] ?? "";
  const match = db.match(/^major_version\s*=\s*(\d+)\s*$/m);
  if (!match) throw new Error("no [db] major_version in supabase/config.toml");
  return Number(match[1]);
}

describe("supabase/config.toml Postgres version", () => {
  it("matches the hosted project's major version", () => {
    expect(configMajorVersion()).toBe(HOSTED_MAJOR_VERSION);
  });

  it("matches the version recorded by a linked checkout, if any", () => {
    // `supabase link` records the hosted version here; it is gitignored, so
    // this only checks anything in a checkout linked to the hosted project.
    const recorded = join(supabaseDir, ".temp", "postgres-version");
    if (!existsSync(recorded)) return;
    const hostedMajor = Number(readFileSync(recorded, "utf8").trim().split(".")[0]);
    expect(configMajorVersion()).toBe(hostedMajor);
  });
});
