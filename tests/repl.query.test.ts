import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getConfig } from "../src/config.js";
import { stripAnsi } from "./helpers.js";

// Mock the SDK before importing AgentController
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(),
  AbortError: class AbortError extends Error { override name = "AbortError"; },
}));

// Also mock fs.appendFileSync so logFull doesn't write to disk in tests
vi.mock("fs", () => ({
  default: {
    appendFileSync: vi.fn(),
  },
}));

import { PassThrough } from "stream";
import { query, AbortError } from "@anthropic-ai/claude-agent-sdk";
import { AgentController } from "../src/agent/controllers/agent-controller.js";
import { Settings } from "../src/agent/models/settings.js";
import { Input } from "../src/agent/views/input.js";
import { Picker, PickerAbortedError } from "../src/agent/views/picker.js";
import { Display } from "../src/agent/views/display.js";
import { AgentStatus } from "../src/agent/models/agent-status.js";
import type { QueryStats } from "../src/agent/models/query-stats.js";

let testDisplay: Display;
let testSettings: Settings;
let testController: AgentController;
let mockPicker: {
  pick: ReturnType<typeof vi.fn>;
  pickMultiple: ReturnType<typeof vi.fn>;
  pickQuestion: ReturnType<typeof vi.fn>;
};

const FAKE_MODELS = [
  { value: "sonnet", displayName: "Sonnet 4.6", description: "Best for everyday tasks" },
  { value: "opus", displayName: "Opus 4.6", description: "Most capable for complex work" },
  { value: "haiku", displayName: "Haiku 4.5", description: "Fastest for quick answers" },
];

function mockQueryMessages(messages: object[], models = FAKE_MODELS) {
  (query as any).mockImplementation((_opts: any) => {
    const gen = (async function* () {
      for (const m of messages) yield m;
    })();
    (gen as any).supportedModels = () => Promise.resolve(models);
    return gen;
  });
}

function captureConsole() {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((s: any) => { lines.push(String(s)); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((s: any) => { lines.push(String(s)); });
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  return {
    lines,
    restore() {
      logSpy.mockRestore();
      errSpy.mockRestore();
      writeSpy.mockRestore();
    },
  };
}

beforeEach(() => {
  testDisplay = new Display(getConfig(), new AgentStatus({ agentId: "test-agent" }));
  testDisplay.toolUseNames.clear();
  testDisplay.stopBar();
  mockPicker = {
    pick: vi.fn().mockResolvedValue(0),
    pickMultiple: vi.fn().mockResolvedValue([]),
    pickQuestion: vi.fn().mockResolvedValue({ type: "answer", value: "Fast" }),
  };
  testSettings = new Settings({});
  testController = new AgentController(testDisplay, mockPicker as unknown as Picker, testSettings);
  getConfig().verbose = false;
  vi.clearAllMocks();
});

afterEach(() => {
  testDisplay.stopBar();
  vi.restoreAllMocks();
});

describe("runQuery - session ID", () => {
  it("system/init message with session_id → runQuery returns it", async () => {
    mockQueryMessages([
      { type: "system", subtype: "init", session_id: "abc-123" },
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 20 } },
    ]);
    const cap = captureConsole();
    try {
      const { sessionId } = await testController.runQuery("hello", undefined);
      expect(sessionId).toBe("abc-123");
    } finally {
      cap.restore();
    }
  });

  it("no system/init message → returns undefined", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 20 } },
    ]);
    const cap = captureConsole();
    try {
      const { sessionId } = await testController.runQuery("hello", undefined);
      expect(sessionId).toBeUndefined();
    } finally {
      cap.restore();
    }
  });

  it("runQuery with existing sessionId → query called with resume", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 20 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("hello", "existing-session-id");
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    expect(callArg.options.resume).toBe("existing-session-id");
  });

  it("runQuery with undefined sessionId → query called without resume key", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 20 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("hello", undefined);
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    expect(callArg.options.resume).toBeUndefined();
  });
});

describe("runQuery - stream event stat accumulation", () => {
  it("multi-turn stat accumulation", async () => {
    mockQueryMessages([
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { usage: { input_tokens: 100 } } } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 50 } } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { usage: { input_tokens: 200 } } } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 30 } } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } },
      { type: "result", duration_ms: 2000, num_turns: 2, usage: { input_tokens: 300, output_tokens: 80 } },
    ]);

    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const plain = cap.lines.map(stripAnsi).join("\n");
    expect(plain).toContain("2s");
  });

  it("stream events with parent_tool_use_id != null → not counted in stats", async () => {
    mockQueryMessages([
      // subagent stream events should not increment stats
      { type: "stream_event", parent_tool_use_id: "toolu_agent", event: { type: "message_start", message: { usage: { input_tokens: 999 } } } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { usage: { input_tokens: 50 } } } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } },
      { type: "result", duration_ms: 1000, num_turns: 1, usage: { input_tokens: 50, output_tokens: 10 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const plain = cap.lines.map(stripAnsi).join("\n");
    expect(plain).not.toContain("999");
  });
});

describe("runQuery - message processing", () => {
  it("stream_event messages not passed to printMessage (only to stats)", async () => {
    mockQueryMessages([
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { usage: { input_tokens: 10 } } } },
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const plain = cap.lines.map(stripAnsi).join("\n");
    expect(plain).not.toContain("message_start");
  });

  it("non-stream messages are printed", async () => {
    mockQueryMessages([
      { type: "assistant", message: { content: [{ type: "text", text: "I can help." }] } },
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const plain = cap.lines.map(stripAnsi).join("\n");
    expect(plain).toContain("I can help.");
  });
});

describe("runQuery - logFull behavior", () => {
  it("content_block_delta stream events NOT logged", async () => {
    const { default: fs } = await import("fs");
    mockQueryMessages([
      { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } },
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const calls = (fs.appendFileSync as any).mock.calls;
    const hasContentBlockDelta = calls.some((call: any[]) =>
      String(call[1]).includes("content_block_delta")
    );
    expect(hasContentBlockDelta).toBe(false);
  });

  it("non-stream messages ARE logged", async () => {
    const { default: fs } = await import("fs");
    mockQueryMessages([
      { type: "assistant", message: { content: [{ type: "text", text: "response" }] } },
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const calls = (fs.appendFileSync as any).mock.calls;
    const hasAssistantMessage = calls.some((call: any[]) =>
      String(call[1]).includes("MESSAGE")
    );
    expect(hasAssistantMessage).toBe(true);
  });
});

describe("runQuery - error handling", () => {
  it("query() throws Error → error propagates out of runQuery", async () => {
    (query as any).mockImplementation(() => {
      throw new Error("network failure");
    });
    const cap = captureConsole();
    let thrown: unknown;
    try {
      await testController.runQuery("test", undefined);
    } catch (err) {
      thrown = err;
    } finally {
      cap.restore();
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("network failure");
  });

  it("status bar is stopped when the query iterator throws a non-abort error", async () => {
    (query as any).mockImplementation(() => {
      const gen = (async function* () {
        throw new Error("API Error: Connection refused");
      })();
      (gen as any).close = () => {};
      return gen;
    });
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined).catch(() => {});
    } finally {
      cap.restore();
    }
    // Bar must be inactive so that a subsequent display.print() doesn't
    // concatenate output with status bar text (the root cause of issue #962).
    expect(testDisplay.active).toBe(false);
  });
});

describe("runQuery - canUseTool callback registration", () => {
  it("query() is called with a canUseTool callback defined", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    expect(typeof callArg.options.canUseTool).toBe("function");
  });

  // canUseTool is never consulted by the SDK when permissionMode is "bypassPermissions"
  // (it auto-approves every tool first) — passing it anyway triggers the SDK's
  // CLAUDE_SDK_CAN_USE_TOOL_SHADOWED warning, so it must be omitted in that mode (issue #1248).
  it("omits canUseTool when permissionMode is bypassPermissions", async () => {
    testSettings._setPermissionMode("bypassPermissions");
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    expect(callArg.options.canUseTool).toBeUndefined();
    expect(callArg.options.allowDangerouslySkipPermissions).toBe(true);
  });
});

describe("runQuery - AskUserQuestion handling", () => {
  const FAKE_HOOK_OPTIONS = { signal: new AbortController().signal };

  const singleQuestion = {
    questions: [{
      question: "Which approach?",
      header: "Approach",
      options: [
        { label: "Fast", description: "Speed first" },
        { label: "Safe", description: "Safety first" },
      ],
      multiSelect: false,
    }],
  };

  // AskUserQuestion is gated via a PreToolUse hook (not canUseTool) so it still works
  // in bypassPermissions mode, where the SDK never consults canUseTool. See runQuery().
  function getAskUserQuestionHook(callArg: any): Function {
    const matchers = callArg.options.hooks.PreToolUse;
    const matcher = matchers.find((m: any) => m.matcher === "AskUserQuestion");
    return matcher.hooks[0];
  }

  function hookInput(toolInput: unknown) {
    return { tool_name: "AskUserQuestion", tool_input: toolInput, tool_use_id: "tu_1" };
  }

  it("returns permissionDecision:allow with answer injected for single-select", async () => {
    mockPicker.pickQuestion.mockResolvedValueOnce({ type: "answer", value: "Safe" });
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let hook: Function;
    try {
      await testController.runQuery("test", undefined);
      hook = getAskUserQuestionHook((query as any).mock.calls[0][0]);
    } finally {
      cap.restore();
    }

    const result = await hook(hookInput(singleQuestion), "tu_1", FAKE_HOOK_OPTIONS);
    expect(result.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(result.hookSpecificOutput.updatedInput.answers).toEqual({ "Which approach?": "Safe" });
  });

  it("returns permissionDecision:deny when user picks Let's discuss", async () => {
    mockPicker.pickQuestion.mockResolvedValueOnce({ type: "discuss" });
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let hook: Function;
    try {
      await testController.runQuery("test", undefined);
      hook = getAskUserQuestionHook((query as any).mock.calls[0][0]);
    } finally {
      cap.restore();
    }

    const result = await hook(hookInput(singleQuestion), "tu_1", FAKE_HOOK_OPTIONS);
    expect(result.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("uses free text as answer when user picks Other:", async () => {
    mockPicker.pickQuestion.mockResolvedValueOnce({ type: "other", text: "Something custom" });
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let hook: Function;
    try {
      await testController.runQuery("test", undefined);
      hook = getAskUserQuestionHook((query as any).mock.calls[0][0]);
    } finally {
      cap.restore();
    }

    const result = await hook(hookInput(singleQuestion), "tu_1", FAKE_HOOK_OPTIONS);
    expect(result.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(result.hookSpecificOutput.updatedInput.answers).toEqual({ "Which approach?": "Something custom" });
  });

  it("handles multi-select: joins selected labels with comma", async () => {
    mockPicker.pickMultiple.mockResolvedValue([0, 1]); // user picks both
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let hook: Function;
    try {
      await testController.runQuery("test", undefined);
      hook = getAskUserQuestionHook((query as any).mock.calls[0][0]);
    } finally {
      cap.restore();
    }

    const multiInput = {
      questions: [{
        question: "Which features?",
        header: "Features",
        options: [
          { label: "Auth", description: "Authentication" },
          { label: "Logs", description: "Logging" },
        ],
        multiSelect: true,
      }],
    };

    const result = await hook(hookInput(multiInput), "tu_1", FAKE_HOOK_OPTIONS);
    expect(result.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(result.hookSpecificOutput.updatedInput.answers).toEqual({ "Which features?": "Auth, Logs" });
  });

  it("preserves other input fields in updatedInput", async () => {
    mockPicker.pickQuestion.mockResolvedValueOnce({ type: "answer", value: "Fast" });
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let hook: Function;
    try {
      await testController.runQuery("test", undefined);
      hook = getAskUserQuestionHook((query as any).mock.calls[0][0]);
    } finally {
      cap.restore();
    }

    const result = await hook(hookInput(singleQuestion), "tu_1", FAKE_HOOK_OPTIONS);
    expect(result.hookSpecificOutput.updatedInput.questions).toEqual(singleQuestion.questions);
  });

  it("the hook is registered even when permissionMode is bypassPermissions", async () => {
    testSettings._setPermissionMode("bypassPermissions");
    mockPicker.pickQuestion.mockResolvedValueOnce({ type: "answer", value: "Safe" });
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let hook: Function;
    try {
      await testController.runQuery("test", undefined);
      hook = getAskUserQuestionHook((query as any).mock.calls[0][0]);
    } finally {
      cap.restore();
    }

    const result = await hook(hookInput(singleQuestion), "tu_1", FAKE_HOOK_OPTIONS);
    expect(result.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(result.hookSpecificOutput.updatedInput.answers).toEqual({ "Which approach?": "Safe" });
  });
});

// When the SDK gives up waiting on the AskUserQuestion hook (timeout), it aborts the
// hook's signal. The picker must be torn down rather than left reading stdin (issue #1342).
describe("runQuery - AskUserQuestion hook timeout / abort (issue #1342)", () => {
  const twoQuestions = {
    questions: [
      {
        question: "Which approach?",
        header: "Approach",
        options: [{ label: "Fast", description: "" }, { label: "Safe", description: "" }],
        multiSelect: false,
      },
      {
        question: "Which features?",
        header: "Features",
        options: [{ label: "Auth", description: "" }, { label: "Logs", description: "" }],
        multiSelect: true,
      },
    ],
  };

  async function startQuery(ac = new AbortController()) {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined, ac);
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    const matcher = callArg.options.hooks.PreToolUse.find((m: any) => m.matcher === "AskUserQuestion");
    return { matcher, hook: matcher.hooks[0] as Function, ac };
  }

  /** Make a picker mock behave like the real one: reject with PickerAbortedError when the signal aborts. */
  function rejectOnAbort(_opts: unknown, maybeSignal?: AbortSignal, maybeSignal2?: AbortSignal) {
    const signal = (maybeSignal2 ?? maybeSignal) as AbortSignal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new PickerAbortedError()), { once: true });
    });
  }

  it("registers the AskUserQuestion matcher with a 15-minute timeout", async () => {
    const { matcher } = await startQuery();
    expect(matcher.timeout).toBe(15 * 60);
  });

  it("passes the hook's abort signal to pickQuestion and pickMultiple", async () => {
    mockPicker.pickQuestion.mockResolvedValueOnce({ type: "answer", value: "Fast" });
    mockPicker.pickMultiple.mockResolvedValueOnce([0]);
    const { hook } = await startQuery();
    const hookAc = new AbortController();

    const cap = captureConsole();
    try {
      await hook({ tool_name: "AskUserQuestion", tool_input: twoQuestions }, "tu_1", { signal: hookAc.signal });
    } finally {
      cap.restore();
    }

    expect(mockPicker.pickQuestion.mock.calls[0][1]).toBe(hookAc.signal);
    expect(mockPicker.pickMultiple.mock.calls[0][2]).toBe(hookAc.signal);
  });

  it("abort settles the hook with deny, prints a notice, skips remaining questions, and does not abort the query", async () => {
    mockPicker.pickQuestion.mockImplementationOnce(rejectOnAbort);
    const { hook, ac } = await startQuery();
    const hookAc = new AbortController();
    const printSpy = vi.spyOn(testDisplay, "print");
    const startBarSpy = vi.spyOn(testDisplay, "startBar");

    const cap = captureConsole();
    let result: any;
    try {
      const pending = hook({ tool_name: "AskUserQuestion", tool_input: twoQuestions }, "tu_1", { signal: hookAc.signal });
      hookAc.abort();
      result = await pending;
    } finally {
      cap.restore();
    }

    expect(result.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(mockPicker.pickMultiple).not.toHaveBeenCalled();
    expect(ac.signal.aborted).toBe(false);
    const printed = printSpy.mock.calls.map((c) => stripAnsi(String(c[0]))).join("\n");
    expect(printed).toMatch(/timed out/i);
    expect(startBarSpy).toHaveBeenCalled();
  });

  it("abort during a multi-select question also settles without aborting the query", async () => {
    mockPicker.pickQuestion.mockResolvedValueOnce({ type: "answer", value: "Fast" });
    mockPicker.pickMultiple.mockImplementationOnce(rejectOnAbort);
    const { hook, ac } = await startQuery();
    const hookAc = new AbortController();

    const cap = captureConsole();
    let result: any;
    try {
      const pending = hook({ tool_name: "AskUserQuestion", tool_input: twoQuestions }, "tu_1", { signal: hookAc.signal });
      await vi.waitFor(() => expect(mockPicker.pickMultiple).toHaveBeenCalled());
      hookAc.abort();
      result = await pending;
    } finally {
      cap.restore();
    }

    expect(result.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(ac.signal.aborted).toBe(false);
  });
});

describe("runQuery - tool permission prompt abort (issue #1342)", () => {
  it("passes canUseTool's signal to the picker; abort denies without aborting the query", async () => {
    mockPicker.pick.mockImplementationOnce((_opts: unknown, _config: unknown, signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new PickerAbortedError()), { once: true });
      }));
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const ac = new AbortController();
    const cap = captureConsole();
    let canUseTool: Function;
    try {
      await testController.runQuery("test", undefined, ac);
      canUseTool = (query as any).mock.calls[0][0].options.canUseTool;
    } finally {
      cap.restore();
    }

    const permAc = new AbortController();
    const cap2 = captureConsole();
    let result: any;
    try {
      const pending = canUseTool("Bash", { command: "ls" }, { signal: permAc.signal, toolUseID: "tu_3" });
      permAc.abort();
      result = await pending;
    } finally {
      cap2.restore();
    }

    expect(mockPicker.pick.mock.calls[0][2]).toBe(permAc.signal);
    expect(result.behavior).toBe("deny");
    expect(ac.signal.aborted).toBe(false);
  });
});

describe("runQuery - tool permission handling (non-bypass mode)", () => {
  const FAKE_OPTIONS = { signal: new AbortController().signal, toolUseID: "tu_2" };

  it("unknown tool: pick index 0 (Allow) → returns behavior:allow", async () => {
    mockPicker.pick.mockResolvedValue(0); // Allow
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let canUseTool: Function;
    try {
      await testController.runQuery("test", undefined);
      canUseTool = (query as any).mock.calls[0][0].options.canUseTool;
    } finally {
      cap.restore();
    }

    const input = { command: "rm -rf /" };
    const result = await canUseTool("Bash", input, FAKE_OPTIONS);
    expect(result.behavior).toBe("allow");
    expect((result as any).updatedInput).toEqual(input);
  });

  it("unknown tool: pick index 1 (Deny) → returns behavior:deny with message", async () => {
    mockPicker.pick.mockResolvedValue(1); // Deny
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let canUseTool: Function;
    try {
      await testController.runQuery("test", undefined);
      canUseTool = (query as any).mock.calls[0][0].options.canUseTool;
    } finally {
      cap.restore();
    }

    const result = await canUseTool("Bash", { command: "rm -rf /" }, FAKE_OPTIONS);
    expect(result.behavior).toBe("deny");
    expect(typeof (result as any).message).toBe("string");
  });
});

describe("runQuery - interrupt support", () => {
  it("passes provided abortController to SDK query options", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    const ac = new AbortController();
    try {
      await testController.runQuery("test", undefined, ac);
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    expect(callArg.options.abortController).toBe(ac);
  });

  it("aborted mid-query → returns without throwing, prints Interrupted.", async () => {
    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const cap = captureConsole();
    const ac = new AbortController();
    let thrown: unknown;
    try {
      setTimeout(() => ac.abort(), 5);
      await testController.runQuery("test", "sess-1", ac);
    } catch (err) {
      thrown = err;
    } finally {
      cap.restore();
    }

    expect(thrown).toBeUndefined();
    const output = cap.lines.map(stripAnsi).join("\n");
    expect(output).toContain("Interrupted.");
  });

  it("aborted mid-query → returns sessionId", async () => {
    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        yield { type: "system", subtype: "init", session_id: "new-sess" };
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const cap = captureConsole();
    const ac = new AbortController();
    let sessionId: string | undefined;
    try {
      setTimeout(() => ac.abort(), 5);
      ({ sessionId } = await testController.runQuery("test", undefined, ac));
    } finally {
      cap.restore();
    }
    expect(sessionId).toBe("new-sess");
  });

  it("normal completion does not print Interrupted.", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const output = cap.lines.map(stripAnsi).join("\n");
    expect(output).not.toContain("Interrupted.");
  });

  it("stdin data listener is removed after normal query completion", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const before = process.stdin.listenerCount("data");
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    expect(process.stdin.listenerCount("data")).toBe(before);
  });
});

describe("runQuery - interrupt", () => {
  it("aborting the controller (^C, via the routing loop's Foreground) closes the query iterable", async () => {
    let closeCalls = 0;
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => { resolveClose = resolve; });

    let started!: () => void;
    const startedP = new Promise<void>((resolve) => { started = resolve; });
    (query as any).mockImplementation((_opts: any) => {
      const gen = (async function* () {
        started();
        await closePromise;
      })();
      (gen as any).close = () => { closeCalls++; resolveClose(); };
      return gen;
    });

    const cap = captureConsole();
    const before = process.stdin.listenerCount("data");
    try {
      const ac = new AbortController();
      const queryPromise = testController.runQuery("test", undefined, ac);
      await startedP; // the query is running
      expect(process.stdin.listenerCount("data")).toBe(before); // doesn't read keys itself
      ac.abort();
      await queryPromise;
    } finally {
      cap.restore();
    }

    expect(closeCalls).toBe(1);
    expect(cap.lines.map(stripAnsi).join("\n")).toContain("Interrupted.");
  });

  it("^C on stdin doesn't interrupt a query on its own (the routing loop owns ^C)", async () => {
    let resolveQuery!: () => void;
    const done = new Promise<void>((resolve) => { resolveQuery = resolve; });
    let closed = false;
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => { started = resolve; });
    (query as any).mockImplementation((_opts: any) => {
      const gen = (async function* () {
        started();
        await done;
        yield { type: "result", duration_ms: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } };
      })();
      (gen as any).close = () => { closed = true; };
      return gen;
    });

    const cap = captureConsole();
    try {
      const ac = new AbortController();
      const queryPromise = testController.runQuery("test", undefined, ac);
      await startedP; // the query is running
      process.stdin.emit("data", "\x03");
      expect(ac.signal.aborted).toBe(false);
      resolveQuery();
      await queryPromise;
    } finally {
      cap.restore();
    }
    expect(closed).toBe(false);
  });

  it("SDK throwing 'aborted by user' error is caught, not rethrown, prints Interrupted.", async () => {
    (query as any).mockImplementation((_opts: any) => {
      const gen = (async function* () {
        throw new Error("Claude Code process aborted by user");
      })();
      (gen as any).close = () => {};
      return gen;
    });

    const cap = captureConsole();
    let thrown: unknown;
    try {
      await testController.runQuery("test", "sess-1");
    } catch (err) {
      thrown = err;
    } finally {
      cap.restore();
    }

    expect(thrown).toBeUndefined();
    const output = cap.lines.map(stripAnsi).join("\n");
    expect(output).toContain("Interrupted.");
  });

  /** A query whose iterator throws `makeErr()` once the caller's signal aborts (as the SDK does when closed). */
  function mockQueryThrowingOnAbort(makeErr: () => Error) {
    (query as any).mockImplementation(({ options }: any) => {
      const signal: AbortSignal = options.abortController.signal;
      const gen = (async function* () {
        await new Promise(r => signal.addEventListener("abort", r, { once: true }));
        throw makeErr();
      })();
      (gen as any).close = () => {};
      return gen;
    });
  }

  it.each([
    ["the SDK's AbortError", () => new AbortError("Connection aborted")],
    ["'Query closed' from closing the query", () => new Error("Query closed before response received")],
  ])("^C that makes the SDK throw %s interrupts the query with no error", async (_label, makeErr) => {
    mockQueryThrowingOnAbort(makeErr);
    const ac = new AbortController();
    const cap = captureConsole();
    let thrown: unknown;
    try {
      const p = testController.runQuery("test", "sess-1", ac);
      ac.abort();
      await p;
    } catch (err) {
      thrown = err;
    } finally {
      cap.restore();
    }
    expect(thrown).toBeUndefined();
    expect(cap.lines.map(stripAnsi).join("\n")).toContain("Interrupted.");
  });

  it("'Query closed' without an abort still propagates", async () => {
    (query as any).mockImplementation(() => {
      const gen = (async function* () { throw new Error("Query closed before response received"); })();
      (gen as any).close = () => {};
      return gen;
    });
    const cap = captureConsole();
    try {
      await expect(testController.runQuery("test", undefined)).rejects.toThrow("Query closed");
    } finally {
      cap.restore();
    }
  });

  it("SDK throwing unrelated error still propagates", async () => {
    (query as any).mockImplementation((_opts: any) => {
      const gen = (async function* () {
        throw new Error("network failure");
      })();
      (gen as any).close = () => {};
      return gen;
    });

    const cap = captureConsole();
    let thrown: unknown;
    try {
      await testController.runQuery("test", undefined);
    } catch (err) {
      thrown = err;
    } finally {
      cap.restore();
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("network failure");
  });
});

describe("runQuery - model option", () => {

  it("passes model to SDK query options when set on settings", async () => {
    testSettings._setModel("opus");
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    expect(callArg.options.model).toBe("opus");
  });

  it("omits model from SDK query options when undefined", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const callArg = (query as any).mock.calls[0][0];
    expect(callArg.options.model).toBeUndefined();
  });

  it("caches supportedModels from the query object", async () => {
    mockQueryMessages([
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    expect(testSettings.getCachedModels()).toBeNull();
    const cap = captureConsole();
    try {
      await testController.runQuery("test", undefined);
    } finally {
      cap.restore();
    }
    const models = testSettings.getCachedModels();
    expect(models).toEqual(FAKE_MODELS);
  });
});

describe("runQuery - prompt redraw after query (worker mode integration)", () => {
  it("redraws input prompt on stdout after query completes, not during query output", async () => {
    (query as any).mockImplementation(async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "assistant output" }] } };
      yield { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } };
    });

    const written: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: any) => written.push(String(s)));
    vi.spyOn(process.stdout, "write").mockImplementation((s: any) => { written.push(String(s)); return true; });

    const origStdin = process.stdin;
    const fakeStdin = new PassThrough();
    fakeStdin.setEncoding("utf8");
    (fakeStdin as any).setRawMode = vi.fn();
    Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });

    try {
      const askPromise = new Input(testDisplay).ask("[worker] > ", () => []);

      await testController.runQuery("test", undefined);

      const promptIdx = written.findIndex(s => s.includes("[worker] > "));
      const assistantIdx = written.findIndex(s => stripAnsi(s).includes("assistant output"));
      const lastPromptIdx = written.map((s, i) => s.includes("[worker] > ") ? i : -1).filter(i => i >= 0).at(-1)!;

      expect(promptIdx).toBeGreaterThan(-1);
      expect(assistantIdx).toBeGreaterThan(-1);
      expect(lastPromptIdx).toBeGreaterThan(assistantIdx);

      fakeStdin.push("\r");
      await askPromise;
    } finally {
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
      vi.restoreAllMocks();
    }
  });

  it("prompt does not appear between output lines when ask() is active during query (issue #554)", async () => {
    (query as any).mockImplementation(async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "First line" }] } };
      yield { type: "assistant", message: { content: [{ type: "text", text: "Second line" }] } };
      yield { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 5, output_tokens: 10 } };
    });

    const written: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: any) => written.push(String(s)));
    vi.spyOn(process.stdout, "write").mockImplementation((s: any) => { written.push(String(s)); return true; });

    const origStdin = process.stdin;
    const fakeStdin = new PassThrough();
    fakeStdin.setEncoding("utf8");
    (fakeStdin as any).setRawMode = vi.fn();
    Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });

    try {
      const askPromise = new Input(testDisplay).ask("\n[worker] > ", () => []);

      await testController.runQuery("test", undefined);

      const allOutput = written.join("");
      const firstIdx  = allOutput.indexOf("First line");
      const secondIdx = allOutput.indexOf("Second line");
      expect(firstIdx).toBeGreaterThan(-1);
      expect(secondIdx).toBeGreaterThan(firstIdx);

      const between = allOutput.slice(firstIdx + "First line".length, secondIdx);
      expect(between).not.toContain("[worker] > ");

      fakeStdin.push("\r");
      await askPromise;
    } finally {
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
      vi.restoreAllMocks();
    }
  });
});

describe("runQuery - stall detection", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("secsSinceLastActivity is 0 after normal query (noteActivity called on each message)", async () => {
    vi.useFakeTimers();
    mockQueryMessages([
      { type: "system", subtype: "init", session_id: "s1" },
      { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 5, output_tokens: 5 } },
    ]);
    const cap = captureConsole();
    let returnedStats: QueryStats;
    try {
      ({ stats: returnedStats } = await testController.runQuery("test", undefined));
    } finally {
      cap.restore();
    }
    expect(returnedStats.secsSinceLastActivity).toBe(0);
  });

  it("stall watchdog logs STALL_DETECTED after 120s without any SDK messages", async () => {
    vi.useFakeTimers();
    const { default: fs } = await import("fs");

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const ac = new AbortController();
    const cap = captureConsole();
    const queryPromise = testController.runQuery("test", undefined, ac);

    // Advance past stall threshold (120s) plus watchdog check interval (10s)
    await vi.advanceTimersByTimeAsync(130_000);

    const stallCalls = (fs.appendFileSync as any).mock.calls.filter(
      (call: any[]) => String(call[1]).includes("STALL_DETECTED")
    );
    expect(stallCalls.length).toBeGreaterThan(0);

    // Clean up
    ac.abort();
    try { await queryPromise; } catch { /* aborted */ }
    cap.restore();
  });

  it("stall watchdog does NOT log before threshold (90s)", async () => {
    vi.useFakeTimers();
    const { default: fs } = await import("fs");

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const ac = new AbortController();
    const cap = captureConsole();
    const queryPromise = testController.runQuery("test", undefined, ac);

    // Advance to just under threshold
    await vi.advanceTimersByTimeAsync(90_000);

    const stallCalls = (fs.appendFileSync as any).mock.calls.filter(
      (call: any[]) => String(call[1]).includes("STALL_DETECTED")
    );
    expect(stallCalls.length).toBe(0);

    // Clean up
    ac.abort();
    try { await queryPromise; } catch { /* aborted */ }
    cap.restore();
  });
});

describe("runQuery - first-message stall auto-retry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns stallRetry: true when stall fires before any substantive content", async () => {
    vi.useFakeTimers();

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        // Only a system message arrives — not substantive
        yield { type: "system", subtype: "status", status: "requesting" };
        // Then silence until abort
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const cap = captureConsole();
    const queryPromise = testController.runQuery("test", undefined);

    await vi.advanceTimersByTimeAsync(130_000);

    const result = await queryPromise;
    cap.restore();

    expect(result.stallRetry).toBe(true);
  });

  it("prints the stall-retry warning message before aborting", async () => {
    vi.useFakeTimers();

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        yield { type: "system", subtype: "status", status: "requesting" };
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const cap = captureConsole();
    const queryPromise = testController.runQuery("test", undefined);
    await vi.advanceTimersByTimeAsync(130_000);
    await queryPromise;
    cap.restore();

    const output = cap.lines.map(stripAnsi).join("\n");
    expect(output).toContain("Connection stalled before receiving a response");
  });

  it("does NOT set stallRetry when stall fires after a non-system message was received", async () => {
    vi.useFakeTimers();

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        yield { type: "system", subtype: "init", session_id: "s1" };
        // Substantive content: a result message
        yield { type: "result", duration_ms: 100, num_turns: 1, usage: { input_tokens: 5, output_tokens: 5 } };
        // Then silence — loop will exit after result because generator is done
      })();
    });

    const cap = captureConsole();
    const result = await testController.runQuery("test", undefined);
    cap.restore();

    expect(result.stallRetry).toBeFalsy();
  });

  it("does not print the 'Interrupted' message when stallRetry fires", async () => {
    vi.useFakeTimers();

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        yield { type: "system", subtype: "status", status: "requesting" };
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const cap = captureConsole();
    const queryPromise = testController.runQuery("test", undefined);
    await vi.advanceTimersByTimeAsync(130_000);
    await queryPromise;
    cap.restore();

    const output = cap.lines.map(stripAnsi).join("\n");
    expect(output).not.toContain("Interrupted");
  });
});

describe("runQuery - stall suppression during compaction", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does NOT trigger stallRetry when silence exceeds threshold while compacting", async () => {
    vi.useFakeTimers();

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        yield { type: "system", subtype: "status", status: "compacting" };
        // Compaction takes longer than the stall threshold — hang until abort
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const ac = new AbortController();
    const cap = captureConsole();
    const queryPromise = testController.runQuery("test", undefined, ac);

    // Advance well past the stall threshold
    await vi.advanceTimersByTimeAsync(130_000);

    // The stall warning should NOT have been printed
    const output = cap.lines.map(stripAnsi).join("\n");
    expect(output).not.toContain("Connection stalled before receiving a response");

    // Clean up — the query is still running (not auto-aborted)
    ac.abort();
    const result = await queryPromise;
    cap.restore();

    expect(result.stallRetry).toBe(false);
  });

  it("resumes normal stall detection after compaction ends", async () => {
    vi.useFakeTimers();

    let resolveCompaction!: () => void;
    const compactionDone = new Promise<void>((resolve) => { resolveCompaction = resolve; });

    (query as any).mockImplementation((opts: any) => {
      return (async function* () {
        yield { type: "system", subtype: "status", status: "compacting" };
        await compactionDone;
        yield { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } };
        // Silence again after compaction — long enough to trigger stall
        await new Promise<void>((resolve) => {
          opts.options.abortController.signal.addEventListener("abort", resolve, { once: true });
        });
      })();
    });

    const cap = captureConsole();
    const queryPromise = testController.runQuery("test", undefined);

    // Advance into the compaction window — stall should NOT fire
    await vi.advanceTimersByTimeAsync(130_000);
    expect(cap.lines.map(stripAnsi).join("\n")).not.toContain("Connection stalled");

    // Resolve compaction
    resolveCompaction();
    await vi.advanceTimersByTimeAsync(10);

    // Advance past stall threshold again, now after compaction
    await vi.advanceTimersByTimeAsync(130_000);
    await queryPromise;
    cap.restore();

    const output = cap.lines.map(stripAnsi).join("\n");
    expect(output).toContain("Connection stalled before receiving a response");
  });
});
