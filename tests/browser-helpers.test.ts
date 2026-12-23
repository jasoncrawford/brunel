import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The Playwright specs share one definition of each test-server helper, in
// tests/browser/test-server.ts (and the next-page matcher in next-page.ts).
// This test scans the specs so a new one can't quietly grow a local copy
// (#1489). The specs themselves run under Playwright, not vitest.

const browserDir = join(__dirname, "browser");
const specs = readdirSync(browserDir).filter((name) => name.endsWith(".spec.ts"));

const SHARED = ["postWebhook", "linkInstallation", "connectWorker", "disconnectWorker"];

describe("Playwright specs use the shared browser helpers", () => {
  it("finds the specs", () => {
    expect(specs.length).toBeGreaterThan(0);
  });

  for (const spec of specs) {
    const source = readFileSync(join(browserDir, spec), "utf8");

    it(`${spec} defines none of the shared helpers locally`, () => {
      const local = SHARED.filter((name) =>
        new RegExp(`(function\\s+${name}\\b|(const|let)\\s+${name}\\s*=\\s*(async\\b|\\())`).test(source),
      );
      expect(local).toEqual([]);
    });

    it(`${spec} matches its next-page request with isNextPageOf`, () => {
      expect(source).not.toMatch(/searchParams\.has\(\s*["']before["']/);
    });

    it(`${spec} doesn't hard-code the test server's address`, () => {
      expect(source).not.toMatch(/localhost:\d+|const\s+BASE\b/);
    });
  }
});
