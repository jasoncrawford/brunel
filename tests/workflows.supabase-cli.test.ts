import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The Supabase CLI version used in CI must come from package-lock.json (the
// `supabase` devDependency) so Dependabot bumps it like any other dependency,
// instead of floating on `version: latest` (see #1323, #1328). All workflows
// install the CLI through one local composite action that does this.

const root = join(__dirname, "..");
const actionPath = join(root, ".github", "actions", "setup-supabase-cli", "action.yml");
const workflowsDir = join(root, ".github", "workflows");
const workflows = readdirSync(workflowsDir)
  .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
  .map((f) => ({ name: f, text: readFileSync(join(workflowsDir, f), "utf8") }));

describe("Supabase CLI version in CI", () => {
  it("is a devDependency with an exact version in the lockfile", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
    expect(pkg.devDependencies.supabase).toBeDefined();
    expect(lock.packages["node_modules/supabase"].version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  describe("setup-supabase-cli composite action", () => {
    const action = readFileSync(actionPath, "utf8");

    it("reads the version from package-lock.json before setup-cli", () => {
      const readStep = action.indexOf("id: supabase-version");
      const setupStep = action.indexOf("supabase/setup-cli@");
      expect(readStep).toBeGreaterThanOrEqual(0);
      expect(readStep).toBeLessThan(setupStep);
      expect(action).toContain(`.packages["node_modules/supabase"].version`);
      expect(action).toContain("package-lock.json");
      expect(action.slice(setupStep)).toMatch(
        /^[^\n]*\n\s+with:\n\s+version: \$\{\{ steps\.supabase-version\.outputs\.version \}\}/,
      );
    });

    it("never uses version: latest", () => {
      expect(action).not.toMatch(/version:\s*latest/);
    });

    it("is covered by Dependabot so the setup-cli pin stays current", () => {
      const dependabot = readFileSync(join(root, ".github", "dependabot.yml"), "utf8");
      expect(dependabot).toContain("/.github/actions/setup-supabase-cli");
    });
  });

  it("is installed via the composite action in every workflow that needs it", () => {
    const users = workflows
      .filter((w) => w.text.includes("./.github/actions/setup-supabase-cli"))
      .map((w) => w.name)
      .sort();
    expect(users).toEqual(["ci.yml", "migrate.yml", "regen-db-types.yml", "smoke-test.yml"]);
  });

  for (const w of workflows) {
    it(`${w.name} does not call supabase/setup-cli directly`, () => {
      expect(w.text).not.toContain("supabase/setup-cli@");
    });
  }
});
