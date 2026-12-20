import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The Supabase CLI version used in CI must come from package-lock.json (the
// `supabase` devDependency) so Dependabot bumps it like any other dependency,
// instead of floating on `version: latest` (see #1323, #1328).

const workflowsDir = join(__dirname, "..", ".github", "workflows");
const workflows = readdirSync(workflowsDir)
  .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
  .map((f) => ({ name: f, text: readFileSync(join(workflowsDir, f), "utf8") }))
  .filter((w) => w.text.includes("supabase/setup-cli@"));

describe("Supabase CLI version in workflows", () => {
  it("finds the workflows that install the CLI", () => {
    expect(workflows.map((w) => w.name).sort()).toEqual(
      ["ci.yml", "migrate.yml", "regen-db-types.yml", "smoke-test.yml"],
    );
  });

  it("is a devDependency with an exact version in the lockfile", () => {
    const root = join(__dirname, "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
    expect(pkg.devDependencies.supabase).toBeDefined();
    expect(lock.packages["node_modules/supabase"].version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  for (const w of workflows) {
    describe(w.name, () => {
      it("never uses version: latest", () => {
        expect(w.text).not.toMatch(/version:\s*latest/);
      });

      it("reads the version from package-lock.json before setup-cli", () => {
        const readStep = w.text.indexOf("id: supabase-version");
        const setupStep = w.text.indexOf("supabase/setup-cli@");
        expect(readStep).toBeGreaterThanOrEqual(0);
        expect(readStep).toBeLessThan(setupStep);
        expect(w.text).toContain(`.packages["node_modules/supabase"].version`);
        expect(w.text).toContain("package-lock.json");
        const after = w.text.slice(setupStep);
        expect(after).toMatch(
          /^[^\n]*\n\s+with:\n\s+version: \$\{\{ steps\.supabase-version\.outputs\.version \}\}/,
        );
      });
    });
  }
});
