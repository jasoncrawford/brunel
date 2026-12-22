import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Workspace } from "../src/agent/models/workspace.js";

// Runs real git against a throwaway repo: the snapshot is only useful if it
// tracks actual working-tree content.

let baseDir: string;
let ws: Workspace;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: ws.dir, encoding: "utf8" });
}

function write(file: string, content: string): void {
  fs.writeFileSync(path.join(ws.dir, file), content);
}

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "brunel-snapshot-"));
  ws = new Workspace(baseDir, "w1", "https://example.invalid/repo.git", "/", async () => true);
  fs.mkdirSync(ws.dir, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  write(".gitignore", "ignored/\n");
  write("a.txt", "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});

afterEach(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
});

describe("Workspace.snapshot", () => {
  it("is stable while nothing changes", async () => {
    write("a.txt", "two\n");
    write("new.txt", "untracked\n");
    expect(await ws.snapshot()).toBe(await ws.snapshot());
  });

  it("changes when an already-modified file is edited again", async () => {
    write("a.txt", "two\n");
    const before = await ws.snapshot();
    write("a.txt", "three\n");
    expect(await ws.snapshot()).not.toBe(before);
  });

  it("changes when an untracked file is added or edited", async () => {
    const clean = await ws.snapshot();
    write("new.txt", "x\n");
    const added = await ws.snapshot();
    expect(added).not.toBe(clean);
    write("new.txt", "y\n");
    expect(await ws.snapshot()).not.toBe(added);
  });

  it("notices an edit that leaves the file's stat info unchanged", async () => {
    // Recreates, deterministically, an edit made in the same filesystem
    // timestamp tick as the last index write: same size, same inode, same
    // mtime as the index entry, and an index no newer than the file. Git
    // treats such an entry as "racily clean" and re-hashes it; the snapshot
    // must too, or two snapshots of the same workspace can differ depending
    // on whether a clock tick passed between them. (ctime can't be set, so
    // stop git from comparing it.)
    //
    // Some git builds (e.g. Apple's) rewrite the index on every write-tree,
    // smudging the racy entry and hiding the bug; Linux git, as in CI, shows it.
    git("config", "core.trustctime", "false");
    const stamp = new Date(Math.floor(Date.now() / 1000 - 60) * 1000);
    fs.utimesSync(path.join(ws.dir, "a.txt"), stamp, stamp);
    git("add", "a.txt"); // record the old mtime; the index is newer, so the entry isn't smudged
    const before = await ws.snapshot();
    write("a.txt", "two\n"); // same size as "one\n"
    fs.utimesSync(path.join(ws.dir, "a.txt"), stamp, stamp);
    fs.utimesSync(path.join(ws.dir, ".git", "index"), stamp, stamp);
    // git itself sees the edit (diff-files only reads the index)
    expect(git("diff-files", "--name-only")).toBe("a.txt\n");
    expect(await ws.snapshot()).not.toBe(before);
  });

  it("changes when a commit is made", async () => {
    write("a.txt", "two\n");
    const before = await ws.snapshot();
    git("commit", "-q", "-am", "more");
    expect(await ws.snapshot()).not.toBe(before);
  });

  it("changes when staging changes", async () => {
    write("a.txt", "two\n");
    const before = await ws.snapshot();
    git("add", "a.txt");
    expect(await ws.snapshot()).not.toBe(before);
  });

  it("ignores ignored files", async () => {
    const before = await ws.snapshot();
    fs.mkdirSync(path.join(ws.dir, "ignored"));
    write("ignored/x.txt", "x\n");
    expect(await ws.snapshot()).toBe(before);
  });

  it("leaves the real index untouched", async () => {
    write("new.txt", "x\n");
    write("a.txt", "two\n");
    const status = git("status", "--porcelain");
    await ws.snapshot();
    expect(git("status", "--porcelain")).toBe(status);
  });
});
