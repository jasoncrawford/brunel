import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PassThrough } from "stream";
import { Input } from "../src/agent/views/input.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import { getConfig } from "../src/config.js";
import { CommandRegistry, CommandController, type ListDir, type CommandSuggestion } from "../src/agent/controllers/command-controller.js";
import { registerTestCommands } from "./helpers/commands.js";
import { captureScreen } from "./helpers/screen.js";
import type { VirtualTerminal } from "./helpers/virtual-terminal.js";

// ── Test harness for ask() integration tests ──────────────────────────────────

function makeStdin() {
  const stream = new PassThrough();
  stream.setEncoding("utf8");
  (stream as any).setRawMode = vi.fn();
  return stream;
}

let origStdin: NodeJS.ReadStream;
let registry: CommandController;
let testAgentStatus: AgentStatus;
let testInput: Input;
let testDisplay: Display;

/** An 80-column terminal showing everything the prompt draws. */
function startScreen(): VirtualTerminal {
  testDisplay.getColumns = () => 80;
  return captureScreen(80);
}

function withFakeStdin(fn: (stdin: PassThrough) => Promise<void>): Promise<void> {
  const stdin = makeStdin();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  return fn(stdin).finally(() => {
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  });
}

beforeEach(() => {
  origStdin = process.stdin;
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  registry = new CommandController(new CommandRegistry());
  testAgentStatus = new AgentStatus({ agentId: "test-agent" });
  testDisplay = new Display(getConfig(), testAgentStatus);
  testInput = new Input(testDisplay);
});

afterEach(() => {
  testDisplay.dispose();
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  vi.restoreAllMocks();
});

const cmds = (): CommandSuggestion[] => [
  { name: "brainstorm", description: "Brainstorm ideas" },
  { name: "clear",      description: "Clear conversation" },
  { name: "exit",       description: "Exit the REPL" },
];

// ── listCommandNames ──────────────────────────────────────────────────────────

describe("listCommandNames", () => {
  beforeEach(async () => { registry = await registerTestCommands(); });

  it("always includes builtins clear and exit", () => {
    const result = registry.listCommandNames(() => null);
    expect(result).toContain("clear");
    expect(result).toContain("exit");
  });

  it("returns only builtins when directory is missing", () => {
    const result = registry.listCommandNames(() => null);
    expect(result).toEqual([
      "clear", "exit", "help", "settings", "settings:effort", "settings:model",
      "settings:permissions", "settings:think-out-loud", "settings:verbose",
      "version", "worker:claim", "worker:complete", "worker:resume-events", "worker:start", "worker:stop",
      "workspace:create", "workspace:prune", "workspace:remove", "workspace:reset",
    ]);
  });

  it("includes a file at root level", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [{ name: "brainstorm.md", isDir: false }];
      return null;
    };
    const result = registry.listCommandNames(listDir);
    expect(result).toContain("brainstorm");
  });

  it("converts subdirectory file to colon-separated name", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [{ name: "foo", isDir: true }];
      if (dir.endsWith("/foo")) return [{ name: "bar.md", isDir: false }];
      return null;
    };
    const result = registry.listCommandNames(listDir);
    expect(result).toContain("foo:bar");
  });

  it("handles three levels of nesting", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [{ name: "a", isDir: true }];
      if (dir.endsWith("/a")) return [{ name: "b", isDir: true }];
      if (dir.endsWith("/b")) return [{ name: "c.md", isDir: false }];
      return null;
    };
    const result = registry.listCommandNames(listDir);
    expect(result).toContain("a:b:c");
  });

  it("deduplicates when a file name matches a builtin", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [{ name: "clear.md", isDir: false }];
      return null;
    };
    const result = registry.listCommandNames(listDir);
    const clears = result.filter(c => c === "clear");
    expect(clears).toHaveLength(1);
  });

  it("ignores non-.md files", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [
        { name: "notes.txt", isDir: false },
        { name: "script.sh", isDir: false },
        { name: "valid.md", isDir: false },
      ];
      return null;
    };
    const result = registry.listCommandNames(listDir);
    expect(result).not.toContain("notes");
    expect(result).not.toContain("script");
    expect(result).toContain("valid");
  });

  it("result is sorted alphabetically", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [
        { name: "zebra.md", isDir: false },
        { name: "alpha.md", isDir: false },
      ];
      return null;
    };
    const result = registry.listCommandNames(listDir);
    expect(result).toEqual([...result].sort());
  });

  it("includes skill names from listSkillNames", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("/.claude/skills")) return [{ name: "my-skill", isDir: true }];
      return null;
    };
    const readFile = (path: string) => {
      if (path.endsWith("SKILL.md")) return "---\nname: my-skill\n---\n";
      return null;
    };
    const result = registry.listCommandNames(listDir, readFile);
    expect(result).toContain("my-skill");
  });

  it("includes worker:complete", () => {
    const result = registry.listCommandNames(() => null);
    expect(result).toContain("worker:complete");
  });

  it("excludes alias entries (worker:done, quit)", () => {
    const result = registry.listCommandNames(() => null);
    expect(result).not.toContain("worker:done");
    expect(result).not.toContain("quit");
  });

  it("deduplicates when skill name matches a command name", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [{ name: "shared.md", isDir: false }];
      if (dir.endsWith("/.claude/skills")) return [{ name: "shared", isDir: true }];
      return null;
    };
    const readFile = (path: string) => {
      if (path.endsWith("SKILL.md")) return "---\nname: shared\n---\n";
      return null;
    };
    const result = registry.listCommandNames(listDir, readFile);
    const shared = result.filter(c => c === "shared");
    expect(shared).toHaveLength(1);
  });
});

// ── listCommands ─────────────────────────────────────────────────────────────

describe("listCommands", () => {
  beforeEach(async () => { registry = await registerTestCommands(); });

  it("returns CommandSuggestion objects with name and description", () => {
    const result = registry.listCommands(() => null);
    expect(result.length).toBeGreaterThan(0);
    for (const cmd of result) {
      expect(cmd).toHaveProperty("name");
      expect(cmd).toHaveProperty("description");
    }
  });

  it("builtins have non-empty descriptions", () => {
    const result = registry.listCommands(() => null);
    const clear = result.find(c => c.name === "clear");
    expect(clear).toBeDefined();
    expect(clear!.description).toBeTruthy();
    const exit = result.find(c => c.name === "exit");
    expect(exit).toBeDefined();
    expect(exit!.description).toBeTruthy();
  });

  it("skill with description frontmatter uses that as description", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("/.claude/skills")) return [{ name: "my-skill", isDir: true }];
      return null;
    };
    const readFile = (path: string) => {
      if (path.endsWith("SKILL.md")) return "---\nname: my-skill\ndescription: Does a great thing\n---\n# Body\nSome content";
      return null;
    };
    const result = registry.listCommands(listDir, readFile);
    const skill = result.find(c => c.name === "my-skill");
    expect(skill).toBeDefined();
    expect(skill!.description).toBe("Does a great thing");
  });

  it("skill without description falls back to first non-empty line of body", () => {
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("/.claude/skills")) return [{ name: "my-skill", isDir: true }];
      return null;
    };
    const readFile = (path: string) => {
      if (path.endsWith("SKILL.md")) return "---\nname: my-skill\n---\n# First line heading\nMore content";
      return null;
    };
    const result = registry.listCommands(listDir, readFile);
    const skill = result.find(c => c.name === "my-skill");
    expect(skill).toBeDefined();
    expect(skill!.description).toBe("# First line heading");
  });

  it("command file with description frontmatter uses that", () => {
    const home = process.env.HOME ?? "";
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [{ name: "mycmd.md", isDir: false }];
      return null;
    };
    const readFile = (path: string) => {
      if (path === `${home}/.claude/commands/mycmd.md`) return "---\ndescription: My command description\n---\nDo something";
      return null;
    };
    const result = registry.listCommands(listDir, readFile);
    const cmd = result.find(c => c.name === "mycmd");
    expect(cmd).toBeDefined();
    expect(cmd!.description).toBe("My command description");
  });

  it("command file without description uses first line", () => {
    const home = process.env.HOME ?? "";
    const listDir: ListDir = (dir) => {
      if (dir.endsWith("commands")) return [{ name: "mycmd.md", isDir: false }];
      return null;
    };
    const readFile = (path: string) => {
      if (path === `${home}/.claude/commands/mycmd.md`) return "Do something useful\nMore text";
      return null;
    };
    const result = registry.listCommands(listDir, readFile);
    const cmd = result.find(c => c.name === "mycmd");
    expect(cmd).toBeDefined();
    expect(cmd!.description).toBe("Do something useful");
  });

  it("result is sorted alphabetically by name", () => {
    const result = registry.listCommands(() => null);
    const names = result.map(c => c.name);
    expect(names).toEqual([...names].sort());
  });

  it("excludes alias entries from results", () => {
    const result = registry.listCommands(() => null);
    const names = result.map(c => c.name);
    expect(names).not.toContain("quit");
    expect(names).not.toContain("worker:done");
  });

  it("canonical commands include aliases array for filtering", () => {
    const result = registry.listCommands(() => null);
    const exitCmd = result.find(c => c.name === "exit");
    expect(exitCmd?.aliases).toContain("quit");
    const completeCmd = result.find(c => c.name === "worker:complete");
    expect(completeCmd?.aliases).toContain("worker:done");
  });
});

// ── Tab completion ────────────────────────────────────────────────────────────

describe("ask() - Tab completion", () => {
  it("Tab with no match is a no-op", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/zzz");
      stdin.push("\x09"); // Tab
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/zzz");
    });
  });

  it("Tab with one match completes buffer", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/ex");
      stdin.push("\x09"); // Tab
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("Tab with multiple matches completes to first (alphabetical)", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push("\x09"); // Tab — "brainstorm" is first alphabetically
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/brainstorm");
    });
  });

  it("Tab on non-slash input is a no-op", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("hello");
      stdin.push("\x09"); // Tab
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("hello");
    });
  });

  it("Tab with cursor not at end completes and moves cursor to end", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/ex");
      stdin.push("\x1b[D"); // left arrow (cursor now at position 2)
      stdin.push("\x09");   // Tab
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("Tab adds trailing space so arguments can be typed immediately", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/ex");
      stdin.push("\x09");   // Tab — completes to "/exit "
      stdin.push("arg1");   // type argument right away, no extra space needed
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit arg1");
    });
  });
});

// ── Enter completion ──────────────────────────────────────────────────────────

describe("ask() - Enter completion", () => {
  it("Enter with one match completes and submits", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/ex");
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("Enter with no match (slash prefix) submits as-is", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/zzz");
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/zzz");
    });
  });

  it("Enter on non-slash input submits as-is (no completion)", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("hello world");
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("hello world");
    });
  });

  it("Enter with space after command does not complete (no suggestions)", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/exit foo");
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit foo");
    });
  });

  it("\\n also triggers Enter completion", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/ex");
      stdin.push("\n");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });
});

// ── Edge cases ────────────────────────────────────────────────────────────────

describe("ask() - autocomplete edge cases", () => {
  it("bare / shows all commands and Enter picks first", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => [
        { name: "alpha", description: "" },
        { name: "beta",  description: "" },
        { name: "gamma", description: "" },
      ]);
      stdin.push("/");
      stdin.push("\r"); // Enter completes with first match
      const result = await p;
      expect(result).toBe("/alpha");
    });
  });

  it("^K leaving / in buffer; Tab completes from all commands", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/exit");
      stdin.push("\x01");    // ^A → start of buffer
      stdin.push("\x1b[C"); // right arrow → position 1 (after /)
      stdin.push("\x0b");   // ^K → kill "exit"; buffer is now "/"
      stdin.push("\x09");   // Tab → should complete to first command "brainstorm"
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/brainstorm");
    });
  });

  it("submit without ever showing suggestions (clearSuggestions guard)", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", () => []);
      stdin.push("hello");
      stdin.push("\r");
      const result = await p;
      // Just verifies no crash; clearSuggestions guard prevents spurious escapes
      expect(result).toBe("hello");
    });
  });

  it("pasted slash prefix triggers Tab completion", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("\x1b[200~/ex\x1b[201~"); // paste "/ex"
      stdin.push("\x09"); // Tab → should complete to "/exit"
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("paste of non-slash text into non-slash buffer: no suggestions", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("ab");
      stdin.push("\x1b[D"); // left
      stdin.push("\x1b[200~hello\x1b[201~"); // paste "hello" mid-buffer
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("ahellob");
    });
  });

  it("typing / shows every command below the prompt", async () => {
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      expect(term.lines()).toEqual([
        "> /",
        "  /brainstorm  Brainstorm ideas",
        "  /clear       Clear conversation",
        "  /exit        Exit the REPL",
      ]);
      expect(term.cursor()).toEqual({ row: 0, col: 3 });
      stdin.push("\r");
      await p;
    });
  });

  it("typing /ex narrows suggestion to only /exit", async () => {
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push("ex");
      expect(term.lines()).toEqual(["> /ex", "  /exit  Exit the REPL"]);
      stdin.push("\r");
      await p;
    });
  });

  it("space after /ex hides the suggestions; a second space keeps them hidden", async () => {
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/ex");
      stdin.push(" ");
      expect(term.lines()).toEqual(["> /ex"]);
      stdin.push(" ");
      expect(term.lines()).toEqual(["> /ex"]);
      stdin.push("\r");
      await p;
    });
  });

  it("^U kill then non-slash char: suggestions do not appear", async () => {
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/exit");
      stdin.push("\x15"); // ^U — kill to start; buffer is now ""
      stdin.push("h");
      expect(term.lines()).toEqual(["> h"]);
      stdin.push("\r");
      await p;
    });
  });

  it("Enter on empty input submits empty string (clearSuggestions guard fires silently)", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("");
    });
  });

  it("shows up to 5 suggestions (not more)", async () => {
    const sixCmds = (): CommandSuggestion[] => [
      { name: "alpha",   description: "d1" },
      { name: "bravo",   description: "d2" },
      { name: "charlie", description: "d3" },
      { name: "delta",   description: "d4" },
      { name: "echo",    description: "d5" },
      { name: "foxtrot", description: "d6" },
    ];
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", sixCmds);
      stdin.push("/");
      expect(term.lines()).toEqual([
        "> /",
        "  /alpha    d1",
        "  /bravo    d2",
        "  /charlie  d3",
        "  /delta    d4",
        "  /echo     d5",
      ]);
      stdin.push("\r");
      await p;
    });
  });

  it("suggestions shrinking from several rows to one leave no stale rows behind", async () => {
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push("b");
      expect(term.lines()).toEqual(["> /b", "  /brainstorm  Brainstorm ideas"]);
      stdin.push("\r");
      await p;
    });
  });

  it("descriptions are left-aligned (same column start)", async () => {
    const fixedCmds = (): CommandSuggestion[] => [
      { name: "short",     description: "Short desc" },
      { name: "muchlonger", description: "Long desc" },
    ];
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", fixedCmds);
      stdin.push("/");
      const [, shortLine, longLine] = term.lines();
      expect(shortLine.indexOf("Short desc")).toBe(longLine.indexOf("Long desc"));
      stdin.push("\r");
      await p;
    });
  });
});

// ── Substring and description matching ────────────────────────────────────────

describe("ask() - substring and description autocomplete", () => {
  const extCmds = (): CommandSuggestion[] => [
    { name: "brainstorm",  description: "Brainstorm ideas" },
    { name: "clear",       description: "Clear conversation" },
    { name: "exit",        description: "Exit the REPL" },
    { name: "run-tests",   description: "Run the test suite" },
  ];

  it("non-prefix substring of command name triggers Tab completion", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", extCmds);
      stdin.push("/xit");   // non-prefix substring of "exit"
      stdin.push("\x09");   // Tab
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("description substring shows matching command in suggestions", async () => {
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", extCmds);
      stdin.push("/suite"); // matches "run-tests" description
      expect(term.lines()).toEqual(["> /suite", "  /run-tests  Run the test suite"]);
      stdin.push("\r");     // Enter
      await p;
    });
  });

  it("description substring Enter-completes to matching command", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", extCmds);
      stdin.push("/suite"); // only matches "run-tests" via description
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/run-tests");
    });
  });

  it("matching is case-insensitive for command name", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", extCmds);
      stdin.push("/EXIT");
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("matching is case-insensitive for description", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", extCmds);
      stdin.push("/SUITE");
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/run-tests");
    });
  });

  it("sort order: prefix name match comes before description-only match", async () => {
    const sortCmds = (): CommandSuggestion[] => [
      { name: "run-tests",  description: "Execute the suite"   },
      { name: "brainstorm", description: "Run ideas by the AI" },  // description matches "run"
    ];
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", sortCmds);
      stdin.push("/run");
      stdin.push("\r"); // Enter picks first match
      const result = await p;
      expect(result).toBe("/run-tests"); // prefix match before description match
    });
  });

  it("un-namespaced query matches namespaced command via segment prefix", async () => {
    const namespacedCmds = (): CommandSuggestion[] => [
      { name: "worker:complete", description: "Complete the task" },
    ];
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", namespacedCmds);
      stdin.push("/comp");
      stdin.push("\r"); // Enter picks the only match
      const result = await p;
      expect(result).toBe("/worker:complete");
    });
  });

  it("sort order: segment prefix match ranked before non-prefix substring match", async () => {
    // "/st" is a prefix of the "start" segment in "worker:start" (depth 1)
    // "/st" is NOT a prefix of any segment in "restart" (substring match only)
    const mixedCmds = (): CommandSuggestion[] => [
      { name: "restart",     description: "" },
      { name: "worker:start", description: "" },
    ];
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", mixedCmds);
      stdin.push("/st");
      stdin.push("\r"); // Enter picks first match
      const result = await p;
      expect(result).toBe("/worker:start"); // segment prefix beats substring
    });
  });
});

// ── Arrow navigation in autocomplete ─────────────────────────────────────────

const DOWN = "\x1b[B";
const UP   = "\x1b[A";

describe("ask() - arrow navigation in autocomplete", () => {
  it("down arrow then Enter selects first suggestion", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // highlight first suggestion (brainstorm)
      stdin.push("\r");   // Enter selects it
      const result = await p;
      expect(result).toBe("/brainstorm");
    });
  });

  it("down arrow twice then Enter selects second suggestion", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // highlight brainstorm
      stdin.push(DOWN);  // highlight clear
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/clear");
    });
  });

  it("down arrow three times then Enter selects third suggestion", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // brainstorm
      stdin.push(DOWN);  // clear
      stdin.push(DOWN);  // exit
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("down arrow past last suggestion wraps or clamps at last", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // brainstorm
      stdin.push(DOWN);  // clear
      stdin.push(DOWN);  // exit (last)
      stdin.push(DOWN);  // should stay at exit
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("down then up arrow returns to unselected, Enter completes to first match", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // highlight brainstorm
      stdin.push(UP);    // back to unselected
      stdin.push("\r");   // Enter with no selection → completes to first match
      const result = await p;
      expect(result).toBe("/brainstorm");
    });
  });

  it("Tab with arrow-selected suggestion completes with trailing space", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // highlight brainstorm
      stdin.push(DOWN);  // highlight clear
      stdin.push("\x09"); // Tab — completes to "/clear "
      stdin.push("arg");
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("/clear arg");
    });
  });

  it("typing after arrow selection resets selection and updates buffer", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // highlight brainstorm
      stdin.push("e");   // type 'e' — resets selection, buffer becomes "/e"
      stdin.push("\r");   // Enter completes to first match of "/e" → exit
      const result = await p;
      expect(result).toBe("/exit");
    });
  });

  it("down arrow with no suggestions is a no-op", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("hello");  // no slash, no suggestions
      stdin.push(DOWN);
      stdin.push("\r");
      const result = await p;
      expect(result).toBe("hello");
    });
  });

  it("the selected suggestion is marked with ▶", async () => {
    const term = startScreen();
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // highlight first suggestion
      stdin.push(DOWN);  // then the second
      expect(term.lines()).toEqual([
        "> /",
        "  /brainstorm  Brainstorm ideas",
        "▶ /clear       Clear conversation",
        "  /exit        Exit the REPL",
      ]);
      stdin.push("\r");
      await p;
    });
  });

  it("arrow-selected Enter submits directly (does not just fill buffer)", async () => {
    await withFakeStdin(async (stdin) => {
      const p = testInput.ask("> ", cmds);
      stdin.push("/");
      stdin.push(DOWN);  // highlight brainstorm
      stdin.push(DOWN);  // highlight clear
      stdin.push("\r");   // Enter submits /clear
      const result = await p;
      expect(result).toBe("/clear");
    });
  });
});

