import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Everything the worker draws reaches the terminal through one doorway:
// `Display` prints output, and `LiveRegion` owns the bottom of the screen and
// is the only code that moves the cursor or erases (see
// docs/2026-12-21-terminal-live-region.md). Components return frames; they
// never write to stdout or position the cursor themselves. This test scans the
// source so new code can't reintroduce hand-rolled cursor movement.
//
// Colour and style codes (SGR, `\x1b[...m`) are fine anywhere. Escape
// sequences inside regular expressions (`\x1b\[A`) are input parsing, not
// output, and are not matched.

const root = join(__dirname, "..");
const agentDir = join(root, "src", "agent");

/** The doorway itself: the only files allowed to write to the terminal. */
const DOORWAY = ["views/display.ts", "views/live-region.ts"];

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return listTs(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

const allFiles = listTs(agentDir).map((path) => ({
  name: relative(agentDir, path),
  text: readFileSync(path, "utf8"),
}));
const files = allFiles.filter((f) => !DOORWAY.includes(f.name));

/** The only file allowed to construct a `LiveRegion`: there is one region, the display's. */
const REGION_OWNER = "views/display.ts";
const CONSTRUCTS_REGION = /\bnew\s+LiveRegion\b/;

function hitsFor(pattern: RegExp, scanned: { name: string; text: string }[]): string[] {
  return scanned.flatMap((f) =>
    f.text.split("\n").flatMap((line, i) => (pattern.test(line) ? [`${f.name}:${i + 1}: ${line.trim()}`] : [])),
  );
}

/** Escape introducer as written in TS source: \x1b, \u001b, \u{1b} or \033. */
const ESC = String.raw`\\(?:x1b|u001b|u\{1b\}|033)`;

const RULES: { what: string; pattern: RegExp }[] = [
  { what: "a direct stdout write", pattern: /\bstdout\s*\.\s*write\s*\(/ },
  { what: "console output to stdout", pattern: /\bconsole\s*\.\s*(?:log|info|debug|table|dir)\s*\(/ },
  {
    what: "a cursor or erase method",
    pattern: /\b(?:cursorTo|moveCursor|clearLine|clearScreenDown)\s*\(/,
  },
  {
    // CSI cursor movement (A–H, f), erase (J, K), scroll (S, T), save/restore
    // (s, u) and mode set/reset (h, l: cursor visibility, bracketed paste,
    // alternate screen). The `[` must follow the escape directly, so regex
    // literals such as /\x1b\[A/ (input parsing) don't match.
    what: "a cursor, erase or mode escape sequence",
    pattern: new RegExp(String.raw`${ESC}\[[0-9;?]*[A-HJKSTfsuhl]`),
  },
  { what: "a DEC cursor save/restore or reset escape", pattern: new RegExp(String.raw`${ESC}[78c]`) },
];

describe("single terminal-drawing doorway", () => {
  it("scans the agent source", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.map((f) => f.name)).toContain("index.ts");
  });

  for (const { what, pattern } of RULES) {
    it(`no file under src/agent/ outside Display and LiveRegion contains ${what}`, () => {
      expect(hitsFor(pattern, files)).toEqual([]);
    });
  }

  it("only Display constructs a LiveRegion", () => {
    // A second region would be a second owner of the bottom of the screen.
    expect(hitsFor(CONSTRUCTS_REGION, allFiles.filter((f) => f.name !== REGION_OWNER))).toEqual([]);
    // Guard against the check passing vacuously.
    expect(hitsFor(CONSTRUCTS_REGION, allFiles.filter((f) => f.name === REGION_OWNER))).toHaveLength(1);
    expect(CONSTRUCTS_REGION.test("const r = new LiveRegion(() => 80);")).toBe(true);
    expect(CONSTRUCTS_REGION.test("new  LiveRegion(cols)")).toBe(true);
    expect(CONSTRUCTS_REGION.test("region: LiveRegion")).toBe(false);
  });

  it("the rules catch what they are meant to", () => {
    const matches = (src: string) => RULES.some(({ pattern }) => pattern.test(src));
    expect(matches(`process.stdout.write("hi")`)).toBe(true);
    expect(matches(`console.log("hi")`)).toBe(true);
    expect(matches(`readline.cursorTo(process.stdout, 0)`)).toBe(true);
    expect(matches(String.raw`const up = "\x1b[2A";`)).toBe(true);
    expect(matches(String.raw`"\x1b[K"`)).toBe(true);
    expect(matches(String.raw`"\u001b[J"`)).toBe(true);
    expect(matches(String.raw`"\033[?25l"`)).toBe(true);
    expect(matches(String.raw`"\x1b[?2004h"`)).toBe(true);
    expect(matches(String.raw`"\x1b7"`)).toBe(true);
    // Allowed: colour/style codes, and escape sequences in input-parsing regexes.
    expect(matches(String.raw`"\x1b[38;5;117m"`)).toBe(false);
    expect(matches(String.raw`data.replace(/\x1b\[A/g, "\x10")`)).toBe(false);
    expect(matches(String.raw`chunk.indexOf("\x1b[201~")`)).toBe(false);
  });
});
