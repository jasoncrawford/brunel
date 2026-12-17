import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("dark theme", () => {
  const css = readFileSync("src/index.css", "utf8");
  it("supports both light and dark via prefers-color-scheme", () => {
    expect(css).toMatch(/color-scheme:\s*light dark/);
    expect(css).toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)/);
    expect(css).not.toMatch(/color-scheme:\s*dark\s*;/);
    expect(css).toMatch(/body\s*{[^}]*background:\s*var\(--bg\)/);
  });
  it("leaves no hardcoded light hex colors in components", () => {
    for (const f of ["App.tsx", "pages/Dashboard.tsx", "pages/TaskDetail.tsx", "pages/RepoDetail.tsx"]) {
      expect(readFileSync(`src/${f}`, "utf8")).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
    }
  });
});
