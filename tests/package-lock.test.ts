import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// When Dependabot regenerates a lockfile, it drops every package that is both
// `peer` and `optional` — i.e. the optional deps (typically platform-specific
// native bindings) of a package that is only installed to satisfy a peer
// dependency. That broke every Dependabot PR in #1368: vite was installed only
// as vitest's peer, so rolldown's native bindings vanished and vitest could not
// start ("Cannot find native binding"). Packages whose optional deps matter
// must be direct dependencies so nothing in their subtree is marked `peer`.

const root = join(__dirname, "..");

describe.each(["package-lock.json", "frontend/package-lock.json"])("%s", (lockPath) => {
  it("has no optional packages that are only installed as peers", () => {
    const lock = JSON.parse(readFileSync(join(root, lockPath), "utf8"));
    const peerOptional = Object.entries(lock.packages as Record<string, { peer?: boolean; optional?: boolean }>)
      .filter(([, entry]) => entry.peer && entry.optional)
      .map(([path]) => path);
    expect(peerOptional).toEqual([]);
  });
});
