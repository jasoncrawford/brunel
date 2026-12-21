import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { query, AbortError } from "@anthropic-ai/claude-agent-sdk";
import type { CanUseTool, HookCallback, HookCallbackMatcher, HookEvent, PermissionResult, PostToolUseFailureHookInput, PostToolUseHookInput, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { c } from "../views/style.js";
import type { Display } from "../views/display.js";
import { Picker, PickerAbortedError, PickerCancelledError } from "../views/picker.js";
import type { PickQuestionResult } from "../views/picker.js";
import { Settings } from "../models/settings.js";
import type { ModelInfo } from "../models/settings.js";
import { QueryStats, STALL_THRESHOLD_SECS } from "../models/query-stats.js";
import type { GithubAppAuth } from "../models/github-app-auth.js";

// ── Plugin path ───────────────────────────────────────────────────────────────

// Resolve the bundled .claude-plugin directory relative to this file's location.
// This file lives at src/agent/controllers/; the package root is three levels up.
const PLUGIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..", ".claude-plugin");

// ── Log file ──────────────────────────────────────────────────────────────────

const LOG_FILE = "repl.log";

/**
 * How long the SDK waits on the AskUserQuestion PreToolUse hook before giving up
 * (HookCallbackMatcher.timeout, in seconds). Deliberately short: if the user isn't
 * around to answer, the agent can usually make a reasonable call on its own and
 * carry on rather than sitting blocked. On timeout the picker tears itself down.
 */
const ASK_USER_QUESTION_TIMEOUT_SECS = 15 * 60;

export function logFull(label: string, data: unknown) {
  const entry =
    `\n${"=".repeat(70)}\n` +
    `${new Date().toISOString()}  ${label}\n` +
    `${"-".repeat(70)}\n` +
    JSON.stringify(data, null, 2) +
    "\n";
  fs.appendFileSync(LOG_FILE, entry);
}

// ── Types ─────────────────────────────────────────────────────────────────────

type QuestionOption = { label: string; description: string };
type Question = { question: string; header: string; options: QuestionOption[]; multiSelect: boolean };

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The SDK query object exposes supportedModels() as an undocumented extension. */
type QueryWithModels = { supportedModels?: () => Promise<ModelInfo[]> };

// ── GitHub App auth hooks ──────────────────────────────────────────────────────

/** Flatten a Bash tool response ({stdout, stderr, ...} or a string) to text. */
/**
 * Whether an error from the SDK's message stream is the query being
 * interrupted (by aborting `signal`, which also closes the query) rather than
 * a failure: the SDK's AbortError, its "aborted by user" error when the
 * process is killed, or a "Query closed before …" error from our close().
 */
function isQueryCancellation(err: unknown, signal: AbortSignal): boolean {
  if (err instanceof AbortError) return true;
  if (!(err instanceof Error)) return false;
  if (/aborted by user/i.test(err.message)) return true;
  return signal.aborted && /^Query closed before/.test(err.message);
}

function toolResponseText(response: unknown): string {
  if (typeof response === "string") return response;
  if (response && typeof response === "object") {
    const { stdout, stderr } = response as { stdout?: unknown; stderr?: unknown };
    if (typeof stdout === "string" || typeof stderr === "string") {
      return [stdout, stderr].filter((s): s is string => typeof s === "string").join("\n");
    }
  }
  return JSON.stringify(response) ?? "";
}

function bashCommand(toolInput: unknown): string | undefined {
  const command = (toolInput as { command?: unknown } | null)?.command;
  return typeof command === "string" ? command : undefined;
}

/**
 * Bash hooks that spot GitHub auth failures (e.g. an expired bot token), refresh
 * the token, and tell the agent to retry — or why GitHub writes are failing.
 * Registered on every query; they no-op unless the worker is acting as the bot.
 */
function githubAuthHooks(gh: GithubAppAuth): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const postToolUse: HookCallback = async (input) => {
    const { tool_response, tool_input } = input as PostToolUseHookInput;
    const context = await gh.handleToolOutput(toolResponseText(tool_response), bashCommand(tool_input));
    return context ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } } : {};
  };
  const postToolUseFailure: HookCallback = async (input) => {
    const { error, tool_input } = input as PostToolUseFailureHookInput;
    const context = await gh.handleToolOutput(error, bashCommand(tool_input));
    return context ? { hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: context } } : {};
  };
  return {
    PostToolUse: [{ matcher: "Bash", hooks: [postToolUse] }],
    PostToolUseFailure: [{ matcher: "Bash", hooks: [postToolUseFailure] }],
  };
}

// ── AgentController ───────────────────────────────────────────────────────────

/**
 * Handles the agent query action: runs a single prompt through the Claude SDK,
 * manages the status bar lifecycle, handles tool permissions and AskUserQuestion
 * callbacks, captures the session ID, and returns it for the next turn.
 *
 * index.ts owns setup, command registration, and the routing loop.
 * AgentController owns the single action of executing one query turn.
 */
export class AgentController {
  private currentAbortController: AbortController | null = null;

  constructor(
    private display: Display,
    private picker: Picker,
    private settings: Settings,
    /** Bot credentials for worker tasks; queries act as the GitHub App's bot while it's active. */
    private githubAppAuth?: GithubAppAuth,
  ) {}

  /** Fetches available Claude models from the SDK. Used by the /model command. */
  async fetchModels(): Promise<ModelInfo[]> {
    const q = query({ prompt: "", options: { cwd: process.cwd(), systemPrompt: { type: "preset", preset: "claude_code" }, permissionMode: this.settings.permissionMode } });
    const qm = q as unknown as QueryWithModels;
    if (typeof qm.supportedModels === "function") return qm.supportedModels();
    return [];
  }

  /**
   * Run a single prompt through the Claude SDK. Manages the status bar,
   * streams output, handles tool permissions, and returns the session ID
   * so the next turn can resume the same conversation.
   *
   * Aborting `abortController` interrupts the query. The routing loop aborts
   * it on ^C (see Foreground); this method doesn't listen for keys itself.
   */
  async runQuery(
    prompt: string,
    sessionId: string | undefined,
    abortController?: AbortController,
  ): Promise<{ sessionId: string | undefined; stats: QueryStats; stallRetry: boolean }> {
    logFull("QUERY", { prompt, sessionId });
    const { display } = this;
    // Save and clear the input callbacks while the query runs. In worker
    // mode, ask() registers drawFresh() as the callback so the prompt redraws
    // after background WebSocket messages — but during a query run the callback
    // fires on every display.print() call, adding an extra \r\n after each piece
    // of output and causing double-spacing. After the query finishes we restore
    // and invoke the callback so the prompt redraws once (fixes issue #108).
    const savedInputCallback = display.inputPrint;
    const savedStatusCallback = display.inputStatus;
    const savedClearCallback = display.inputClear;
    display.inputPrint = null;
    display.inputStatus = null;
    display.inputClear = null;
    if (savedInputCallback) {
      // ask() was active when this query started (e.g., debounce-triggered while the
      // worker prompt was showing). Clear from cursor to end of screen so the prompt
      // area is wiped and _clearStatus/_drawStatus can track the cursor correctly.
      process.stdout.write("\r\n\x1b[J");
    }

    const stats = new QueryStats();
    const getStatusText = () => c.darkGray(stats.getStatusText());
    display.startBar(getStatusText);

    const allowDangerouslySkipPerms = this.settings.permissionMode === "bypassPermissions";

    // AskUserQuestion is handled via a PreToolUse hook rather than canUseTool because
    // hooks still fire when permissionMode is "bypassPermissions" — canUseTool does not
    // (the SDK auto-approves every tool before consulting it, which is also why canUseTool
    // is omitted entirely below in that mode, to avoid its CLAUDE_SDK_CAN_USE_TOOL_SHADOWED warning).
    const askUserQuestionHook: HookCallback = async (input, _toolUseID, { signal }) => {
      const { tool_input } = input as PreToolUseHookInput;
      const result = await this.handleAskUserQuestion(tool_input as Record<string, unknown>, getStatusText, signal);
      if (result.behavior === "allow") {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: result.updatedInput } };
      }
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: result.message } };
    };

    const canUseTool: CanUseTool = async (toolName, input, { signal }) =>
      this.handleToolPermission(toolName, input, getStatusText, signal);

    // Use caller-provided AbortController (worker mode) or create our own (REPL mode).
    const ac = abortController ?? new AbortController();
    this.currentAbortController = ac;

    const gh = this.githubAppAuth;
    const actAsBot = !!gh?.active;
    const append = actAsBot ? gh.systemPromptAppend() : undefined;
    const env = actAsBot ? gh.queryEnv() : undefined;

    const iterable = query({
      prompt,
      options: {
        cwd: process.cwd(),
        systemPrompt: { type: "preset", preset: "claude_code", ...(append && { append }) },
        settingSources: ["user", "project"],
        permissionMode: this.settings.permissionMode,
        includePartialMessages: true,
        hooks: {
          PreToolUse: [{ matcher: "AskUserQuestion", hooks: [askUserQuestionHook], timeout: ASK_USER_QUESTION_TIMEOUT_SECS }],
          ...(gh && githubAuthHooks(gh)),
        },
        ...(env && { env }),
        abortController: ac,
        plugins: [{ type: "local", path: PLUGIN_PATH }],
        ...(allowDangerouslySkipPerms ? { allowDangerouslySkipPermissions: true } : { canUseTool }),
        ...(sessionId ? { resume: sessionId } : {}),
        ...(this.settings.model ? { model: this.settings.model } : {}),
        ...(this.settings.effort ? { effort: this.settings.effort } : {}),
      },
    });

    // Cache the available models list from the SDK (fire-and-forget).
    const qm = iterable as unknown as QueryWithModels;
    if (typeof qm.supportedModels === "function") {
      qm.supportedModels().then(models => { this.settings.setCachedModels(models); }).catch(() => {});
    }

    // However the query is aborted (^C, a stall, the foreman ending the task), stop the SDK process.
    const closeQuery = () => { (iterable as unknown as { close?: () => void }).close?.(); };
    if (ac.signal.aborted) closeQuery();
    else ac.signal.addEventListener("abort", closeQuery, { once: true });

    let capturedSessionId = sessionId;
    let resultReceived = false;
    let receivedSubstantiveContent = false;
    let stallRetry = false;
    let isCompacting = false;

    // Log a single warning when no SDK message has arrived for STALL_THRESHOLD_SECS.
    // This fires via a watchdog so it captures hangs inside the for-await wait itself.
    // If no substantive content has arrived yet, auto-abort and signal the caller to retry.
    // Compaction can legitimately take longer than the stall threshold, so skip while compacting.
    let stallLogged = false;
    const stallWatcher = setInterval(() => {
      if (!stallLogged && stats.secsSinceLastActivity >= STALL_THRESHOLD_SECS && !isCompacting) {
        stallLogged = true;
        logFull("STALL_DETECTED", {
          secsSinceLastActivity: stats.secsSinceLastActivity,
          totalElapsedSecs: stats.elapsedSecs,
        });
        if (!receivedSubstantiveContent) {
          stallRetry = true;
          display.print(c.amber("\n⚠ Connection stalled before receiving a response — retrying…"));
          ac.abort();
        }
      }
    }, 10_000);

    try {
      for await (const message of iterable) {
        stats.noteActivity();
        if (message.type !== "system") receivedSubstantiveContent = true;

        // Track compaction to suppress false stall during (potentially slow) context compaction.
        const sysMsg = message as { type: string; subtype?: string; status?: string };
        if (sysMsg.type === "system" && sysMsg.subtype === "status" && sysMsg.status === "compacting") {
          isCompacting = true;
        } else if (sysMsg.type === "system" && sysMsg.subtype === "compact_boundary") {
          isCompacting = false;
        } else if (sysMsg.type !== "system") {
          isCompacting = false;
        }

        if (!(message.type === "stream_event" && (message.event as { type?: string }).type === "content_block_delta")) {
          logFull("MESSAGE", message);
        }

        if (message.type === "system" && message.subtype === "init" && !capturedSessionId) {
          capturedSessionId = message.session_id;
        }

        if (message.type === "stream_event") {
          if (message.parent_tool_use_id == null) {
            stats.update(message.event as Parameters<typeof stats.update>[0]);
          }
          continue;
        }

        if (message.type === "result") {
          resultReceived = true;
          display.stopBar();
          stats.update(message as Parameters<typeof stats.update>[0]);
        }

        display.printMessage(message);
      }
    } catch (err) {
      if (!isQueryCancellation(err, ac.signal)) throw err;
    } finally {
      clearInterval(stallWatcher);
      ac.signal.removeEventListener("abort", closeQuery);
      this.currentAbortController = null;
      display.stopBar();
    }

    if (!resultReceived && !stallRetry) {
      display.print(c.darkGray("\nInterrupted. What should the agent do instead?"));
    }

    display.inputPrint = savedInputCallback;
    display.inputStatus = savedStatusCallback;
    display.inputClear = savedClearCallback;
    savedInputCallback?.();

    return { sessionId: capturedSessionId, stats, stallRetry };
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async handleAskUserQuestion(
    input: Record<string, unknown>,
    getStatusText: () => string,
    signal?: AbortSignal,
  ): Promise<PermissionResult> {
    const { display } = this;
    display.stopBar();
    const questions = (input.questions as Question[]) ?? [];
    const answers: Record<string, string> = {};

    try {
      for (const q of questions) {
        display.print(c.yellow(`\n? ${q.question}`));
        if (q.multiSelect) {
          const lines = q.options.map((o: QuestionOption) => o.description ? `${o.label} — ${o.description}` : o.label);
          const idxs = await this.picker.pickMultiple(lines, undefined, signal);
          answers[q.question] = idxs.map((i: number) => q.options[i].label).join(", ");
        } else {
          const result: PickQuestionResult = await this.picker.pickQuestion(q.options, signal);
          if (result.type === "discuss") {
            display.startBar(getStatusText);
            return { behavior: "deny", message: "The user would like to discuss more before answering. Prompt them to begin the discussion." };
          }
          answers[q.question] = result.type === "answer" ? result.value : result.text;
        }
      }
    } catch (err) {
      if (err instanceof PickerCancelledError) {
        display.startBar(getStatusText);
        this.currentAbortController?.abort();
        return { behavior: "deny", message: "User cancelled" };
      }
      if (err instanceof PickerAbortedError) {
        // The SDK stopped waiting on this hook (e.g. timeout) and has already moved on,
        // so don't abort the query — just tidy up and skip any remaining questions.
        display.print(c.darkGray("question timed out — the agent will continue without an answer"));
        display.startBar(getStatusText);
        return { behavior: "deny", message: "Question timed out" };
      }
      throw err;
    }

    display.startBar(getStatusText);
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  private async handleToolPermission(
    toolName: string,
    input: Record<string, unknown>,
    getStatusText: () => string,
    signal?: AbortSignal,
  ): Promise<PermissionResult> {
    const { display } = this;
    display.stopBar();
    display.print(c.amber(`\n⚠ ${toolName}(${display.fmtArgs(input)})`));
    let idx: number;
    try {
      idx = await this.picker.pick(["Allow", "Deny"], undefined, signal);
    } catch (err) {
      if (!(err instanceof PickerAbortedError)) throw err;
      // The SDK withdrew the permission request; it has already moved on.
      display.startBar(getStatusText);
      return { behavior: "deny", message: "Permission request withdrawn" };
    }
    display.startBar(getStatusText);
    if (idx === -1) {
      // ^C pressed — abort the running query
      this.currentAbortController?.abort();
      return { behavior: "deny", message: "User cancelled" };
    }
    if (idx === 0) return { behavior: "allow", updatedInput: input };
    return { behavior: "deny", message: "User denied tool request" };
  }
}
