/**
 * AgentController ↔ GithubAppAuth: while the worker acts as the GitHub App's bot,
 * queries get a bot-only gh environment, attribution instructions, and Bash hooks
 * that refresh the token on auth failures.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getConfig } from "../src/config.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(),
}));

import { query } from "@anthropic-ai/claude-agent-sdk";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { AgentController } from "../src/agent/controllers/agent-controller.js";
import { Settings } from "../src/agent/models/settings.js";
import { Picker } from "../src/agent/views/picker.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import type { GithubAppAuth } from "../src/agent/models/github-app-auth.js";
import { GithubToken } from "../src/agent/models/github-token.js";
import { captureScreen } from "./helpers/screen.js";

type Options = {
  env?: Record<string, string | undefined>;
  systemPrompt: { type: string; preset: string; append?: string };
  hooks: Record<string, Array<{ matcher?: string; hooks: HookCallback[] }>>;
};

let display: Display;
let writeSpy: ReturnType<typeof vi.spyOn>;
let gh: {
  active: boolean;
  queryEnv: ReturnType<typeof vi.fn>;
  systemPromptAppend: ReturnType<typeof vi.fn>;
  handleToolOutput: ReturnType<typeof vi.fn>;
};

function controller(): AgentController {
  return new AgentController(display, {} as Picker, new Settings({}), gh as unknown as GithubAppAuth);
}

async function runAndCaptureOptions(ac: AgentController): Promise<Options> {
  (query as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => (async function* () { /* no messages */ })());
  await ac.runQuery("hi", undefined);
  return (query as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0].options as Options;
}

function hook(opts: Options, event: string): HookCallback {
  const entry = opts.hooks[event]?.find((h) => h.matcher === "Bash");
  if (!entry) throw new Error(`no Bash ${event} hook`);
  return entry.hooks[0];
}

const signal = new AbortController().signal;

beforeEach(() => {
  getConfig().verbose = false;
  writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  display = new Display(getConfig(), new AgentStatus({ agentId: "test-agent" }));
  gh = {
    active: true,
    queryEnv: vi.fn().mockReturnValue({ PATH: "/bin", GH_CONFIG_DIR: "/tmp/gh" }),
    systemPromptAppend: vi.fn().mockReturnValue("Supervised by @alice"),
    handleToolOutput: vi.fn().mockResolvedValue(undefined),
  };
  vi.clearAllMocks();
});

afterEach(() => {
  display.dispose();
  writeSpy.mockRestore();
});

describe("query options while acting as the bot", () => {
  it("passes the bot environment and attribution instructions", async () => {
    const opts = await runAndCaptureOptions(controller());
    expect(opts.env).toEqual({ PATH: "/bin", GH_CONFIG_DIR: "/tmp/gh" });
    expect(opts.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "Supervised by @alice" });
  });

  it("leaves env and system prompt alone when not acting as the bot", async () => {
    gh.active = false;
    const opts = await runAndCaptureOptions(controller());
    expect(opts.env).toBeUndefined();
    expect(opts.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
  });

  it("passes no env without a GithubAppAuth", async () => {
    const ac = new AgentController(display, {} as Picker, new Settings({}));
    const opts = await runAndCaptureOptions(ac);
    expect(opts.env).toBeUndefined();
  });
});

describe("query environment after the foreman rejects the user's env token", () => {
  let saved: { GITHUB_TOKEN?: string; GH_TOKEN?: string };
  beforeEach(() => {
    saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("a user-mode query no longer carries the rejected token, so its gh uses gh's login", async () => {
    process.env.GITHUB_TOKEN = "rejected-token";
    process.env.GH_TOKEN = "rejected-token";
    new GithubToken({ githubToken: "rejected-token" }).reject("rejected-token");
    gh.active = false;
    const opts = await runAndCaptureOptions(controller());
    // With no env option, the query inherits this process's environment.
    const env = opts.env ?? process.env;
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
  });
});

describe("Bash auth-failure hooks", () => {
  it("PostToolUse passes Bash output to GithubAppAuth and returns its context", async () => {
    gh.handleToolOutput.mockResolvedValue("re-run the command");
    const opts = await runAndCaptureOptions(controller());
    const result = await hook(opts, "PostToolUse")({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push" },
      tool_response: { stdout: "", stderr: "remote: Invalid username or token.\nfatal: Authentication failed" },
      tool_use_id: "t1",
      session_id: "s", transcript_path: "", cwd: "",
    }, "t1", { signal });
    expect(gh.handleToolOutput).toHaveBeenCalledWith(expect.stringContaining("Authentication failed"), "git push");
    expect(result).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "re-run the command" } });
  });

  it("PostToolUseFailure passes the error text", async () => {
    gh.handleToolOutput.mockResolvedValue("refreshed");
    const opts = await runAndCaptureOptions(controller());
    const result = await hook(opts, "PostToolUseFailure")({
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "gh pr create" },
      error: "HTTP 401: Bad credentials",
      tool_use_id: "t2",
      session_id: "s", transcript_path: "", cwd: "",
    }, "t2", { signal });
    expect(gh.handleToolOutput).toHaveBeenCalledWith("HTTP 401: Bad credentials", "gh pr create");
    expect(result).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "refreshed" } });
  });

  it("returns nothing when there's no auth failure", async () => {
    const opts = await runAndCaptureOptions(controller());
    const result = await hook(opts, "PostToolUse")({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_response: "file.txt",
      tool_use_id: "t3",
      session_id: "s", transcript_path: "", cwd: "",
    }, "t3", { signal });
    expect(gh.handleToolOutput).toHaveBeenCalledWith("file.txt", "ls");
    expect(result).toEqual({});
  });
});

describe("Bash auth-failure hooks while acting as the user", () => {
  function postToolUse(command: string, stderr: string) {
    return {
      hook_event_name: "PostToolUse" as const,
      tool_name: "Bash",
      tool_input: { command },
      tool_response: { stdout: "", stderr },
      tool_use_id: "u1",
      session_id: "s", transcript_path: "", cwd: "",
    };
  }

  it.each([
    ["not acting as the bot", () => controller()],
    ["no GithubAppAuth (REPL without bot auth)", () => new AgentController(display, {} as Picker, new Settings({}))],
  ])("tells the agent to stop and ask the user (%s)", async (_label, make) => {
    gh.active = false;
    const opts = await runAndCaptureOptions(make());
    const result = await hook(opts, "PostToolUse")(
      postToolUse("git push", "fatal: Authentication failed for 'https://github.com/o/r.git/'"), "u1", { signal });
    const context = (result as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    expect(context).toMatch(/user's (own )?GitHub credentials/i);
    expect(context).toMatch(/AskUserQuestion/);
    expect(context).toMatch(/don't retry|do not retry/i);
    expect(context).toContain("gh auth login");
    expect(context).toContain("gh auth setup-git");
    expect(gh.handleToolOutput).not.toHaveBeenCalled();
  });

  it("shows the user how to fix their credentials", async () => {
    gh.active = false;
    writeSpy.mockRestore();
    const screen = captureScreen(120);
    try {
      const opts = await runAndCaptureOptions(controller());
      await hook(opts, "PostToolUseFailure")({
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        tool_input: { command: "gh pr create" },
        error: "HTTP 401: Bad credentials",
        tool_use_id: "u2",
        session_id: "s", transcript_path: "", cwd: "",
      }, "u2", { signal });
      const text = screen.text();
      expect(text).toMatch(/GitHub credentials/);
      expect(text).toContain("gh auth login");
      expect(text).toContain("gh auth setup-git");
    } finally {
      vi.restoreAllMocks();
      writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    }
  });

  it("ignores auth-failure text from commands that don't talk to GitHub", async () => {
    gh.active = false;
    const opts = await runAndCaptureOptions(controller());
    const result = await hook(opts, "PostToolUse")(postToolUse("npm test", "HTTP 401: Bad credentials"), "u3", { signal });
    expect(result).toEqual({});
  });
});
