import "dotenv/config";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "url";
import { createRequire } from "node:module";

const _require = createRequire(import.meta.url);
const { version: PACKAGE_VERSION } = _require("../../package.json") as { version: string };
import { Display } from "./views/display.js";
import { c, s, hr } from "./views/style.js";
import { shortWorkerId } from "../../shared/utils.js";
import { AgentStatus } from "./models/agent-status.js";
import { Input } from "./views/input.js";
import { Picker } from "./views/picker.js";
import { WorkerController } from "./controllers/worker-controller.js";
import { loadConfig, parseCommandFromArgs, type BrunelConfig } from "../config.js";
import { PROTOCOL_VERSION } from "../../shared/wire.js";
import { Workspace } from "./models/workspace.js";
import { GithubAppAuth } from "./models/github-app-auth.js";
import { GithubToken } from "./models/github-token.js";
import { fmtError } from "../utils.js";
import { Settings } from "./models/settings.js";
import { CommandRegistry, CommandController, formatHelp } from "./controllers/command-controller.js";
import { SettingsController } from "./controllers/settings-controller.js";
import { WorkspaceController } from "./controllers/workspace-controller.js";
import { AgentController, logFull } from "./controllers/agent-controller.js";
import { Foreground } from "./views/interrupt.js";

// ── BrunelAgent ───────────────────────────────────────────────────────────────

/**
 * Composition root for the Brunel agent. The constructor builds the full
 * object graph (everything except the worker-mode session, which requires an
 * async handshake). Call `start(runWorkerMode)` to complete setup and enter
 * the routing loop.
 */
export class BrunelAgent {
  readonly display: Display;
  private readonly config: BrunelConfig;
  private readonly settings: Settings;
  private readonly agentStatus: AgentStatus;
  private readonly input: Input;
  private readonly picker: Picker;
  private readonly agentController: AgentController;
  private readonly settingsController: SettingsController;
  private readonly controller: CommandController;
  private readonly originalCwd: string;
  private readonly confirm: (msg: string) => Promise<boolean>;
  /** Bot credentials for worker tasks (see GithubAppAuth). */
  private readonly githubAppAuth: GithubAppAuth;
  /** The single owner of ^C while a command or query runs (see views/interrupt.ts). */
  private readonly foreground = new Foreground();
  /** Set in start(); lets githubAppAuth reach the current workspace. */
  private workspaceController: WorkspaceController | undefined;

  private signalHandlers: { SIGINT: () => void; SIGTERM: () => Promise<void> } | null = null;

  private removeSignalHandlers(): void {
    if (!this.signalHandlers) return;
    process.off("SIGINT", this.signalHandlers.SIGINT);
    process.off("SIGTERM", this.signalHandlers.SIGTERM);
    this.signalHandlers = null;
  }

  /** Release process-level resources (signal handlers, status bar). Safe to call repeatedly. */
  dispose(): void {
    this.removeSignalHandlers();
    this.display.dispose();
  }

  constructor(config: BrunelConfig) {
    this.config = config;
    this.settings = new Settings(config);
    this.agentStatus = new AgentStatus({ settings: this.settings });
    this.display = new Display(config, this.agentStatus, this.settings);
    this.input = new Input(this.display);
    this.picker = new Picker(this.display.region, () => this.input.cancel());
    this.githubAppAuth = new GithubAppAuth({
      // Per process, and outside the workspace dir so workspace pruning never touches it.
      ghConfigDir: path.join(os.homedir(), ".brunel", "gh", String(process.pid)),
      getWorkspace: () => this.workspaceController?.workspace,
    });
    this.agentController = new AgentController(this.display, this.picker, this.settings, this.githubAppAuth);
    this.originalCwd = process.cwd();
    this.confirm = async (msg: string): Promise<boolean> => {
      this.display.stopBar();
      this.display.print(c.amber(`\n⚠ Potential data loss:\n${msg}`));
      const idx = await this.picker.pick(["Yes, proceed", "No, cancel"]);
      return idx === 0;
    };

    this.settingsController = new SettingsController(this.settings, this.display, this.picker);
    const registry = new CommandRegistry();
    this.controller = new CommandController(registry);
  }

  /**
   * Complete setup and enter the routing loop.
   *
   * If cliCommand is provided, the named command is executed on startup (equivalent
   * to the user typing that slash command). Commands with exitAfterRunFromArgs will
   * exit after running instead of entering the REPL loop. Commands must have
   * canRunFromArgs: true to be invocable this way.
   *
   * Resolves with the process exit code once the agent should exit.
   */

  async start(cliCommand: { command: string; args: string } | null): Promise<number> {
    // Always detect the repo so /worker:start can use it at runtime.
    const repo = await AgentStatus.getRemoteRepo();
    // Show current branch in the minimal status bar before worker mode activates.
    await this.agentStatus.refreshBranch();

    // Resolve GitHub token: config/env → gh CLI fallback.
    const { config } = this;
    const githubTokenSource = new GithubToken(config);
    const githubToken = await githubTokenSource.resolve();
    if (!githubToken) {
      this.display.print(c.amber(
        "No GitHub token found. Run `gh auth login`, set GITHUB_TOKEN, or run /worker:token before starting worker mode.",
      ));
    }

    // Build workspace config. The workspace is a plain clone: git uses the
    // user's own credentials (e.g. gh's credential helper), so it doesn't
    // depend on the token above, which is only for authenticating to the
    // foreman (and is re-resolved at every connect).
    const repoUrl = config.repoUrl ?? (repo
      ? `https://github.com/${repo}.git`
      : undefined);
    const workspaceCfg = repoUrl
      ? {
          workspaceDir: config.workspaceDir ?? path.join(os.homedir(), ".brunel", "workers"),
          repoUrl,
        }
      : undefined;
    const workspace = workspaceCfg
      ? new Workspace(workspaceCfg.workspaceDir, this.agentStatus.agentId, workspaceCfg.repoUrl, this.originalCwd, this.confirm)
      : undefined;
    const workspaceController = new WorkspaceController(workspace, this.display, config);
    this.workspaceController = workspaceController;

    // doExit handles workspace cleanup and stdin/stdout teardown.
    // Returns true if exit should proceed, false if the user cancelled.
    // Called on exit from pure REPL mode (no active worker session).
    let tuiStarted = false;
    const doExit = async (): Promise<boolean> => {
      const ok = await workspaceController.onDestroy();
      if (!ok) return false;
      await this.githubAppAuth.clear(); // don't leave a bot token on disk
      if (tuiStarted) {
        // Erase the status bars (and re-show the cursor) so the shell prompt
        // isn't drawn next to a leftover bar (issue #1372).
        this.display.restoreTerminal();
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause();
      }
      return true;
    };

    // ── Routing queue ─────────────────────────────────────────────────────────
    //
    // Defined early so the prompts_ready/fatal listeners (which fire before the
    // routing loop starts) can enqueue session events into it.

    type RoutingEvent =
      | { type: "line"; value: string }
      | { type: "session"; event: "prompts_ready" | "fatal" };

    const routingQueue: RoutingEvent[] = [];
    let routingWaiter: ((e: RoutingEvent) => void) | null = null;

    const enqueueRoutingEvent = (event: RoutingEvent): void => {
      if (routingWaiter) { const w = routingWaiter; routingWaiter = null; w(event); }
      else routingQueue.push(event);
    };

    const nextRoutingEvent = (): Promise<RoutingEvent> => {
      if (routingQueue.length) return Promise.resolve(routingQueue.shift()!);
      return new Promise((resolve) => { routingWaiter = resolve; });
    };

    // ── Worker controller ─────────────────────────────────────────────────────

    const workerController = new WorkerController(this.agentStatus, this.display, this.picker, workspaceController, repo, {
      // Resolved afresh for every hello, so a refreshed token is picked up.
      githubToken: githubTokenSource,
      githubAppAuth: this.githubAppAuth,
    });
    workerController.on("prompts_ready", () => {
      this.input.cancel();
      enqueueRoutingEvent({ type: "session", event: "prompts_ready" });
    });
    workerController.on("fatal", () => {
      this.input.cancel();
      enqueueRoutingEvent({ type: "session", event: "fatal" });
    });
    this.input.on("firstKeystroke", () => {
      if (workerController.isActive) {
        workerController.pauseEvents();
      }
    });

    // ── Signal handlers ───────────────────────────────────────────────────────
    //
    // Registered once. Stdin is in raw mode, so a typed ^C arrives as a byte,
    // not SIGINT; a SIGINT from elsewhere is treated like ^C during an operation.

    this.removeSignalHandlers();
    const { foreground } = this;
    this.signalHandlers = {
      SIGINT: () => {
        if (!foreground.interrupt()) {
          // Nothing to interrupt — print a blank line to keep the terminal tidy.
          this.display.print("", { timestamp: false });
        }
      },
      SIGTERM: async () => {
      workerController.sendGoodbye();
      await workspaceController.onForceDestroy();
      await this.githubAppAuth.clear();
      this.display.restoreTerminal();
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.pause();
      process.exit(0);
      },
    };
    process.on("SIGINT", this.signalHandlers.SIGINT);
    process.on("SIGTERM", this.signalHandlers.SIGTERM);

    let sessionId: string | undefined;

    // Register all commands. All commands are present in both REPL and worker
    // modes; commands that require a foreman connection degrade gracefully.
    // Registered before the startup banner so exitAfterRunFromArgs commands
    // can be detected and the banner suppressed for non-interactive invocations.
    const registry = this.controller.registry;
    workspaceController.registerCommands(registry.scoped("workspace"));
    workerController.registerCommands(registry.scoped("worker"));
    registry.register("clear", {
      description: "Clear the conversation",
      handler: async () => {
        sessionId = undefined;
        this.display.print(this.display.renderer.clearBreak());
      },
    });
    this.settingsController.registerAll(
      registry.scoped("settings"),
      registry,
      () => this.agentController.fetchModels(),
    );
    registry.register("version", {
      description: "Print version information",
      canRunFromArgs: true,
      exitAfterRunFromArgs: true,
      handler: async () => {
        this.display.print(`v${PACKAGE_VERSION} (protocol version ${PROTOCOL_VERSION})`, { timestamp: false });
      },
    });
    registry.register("help", {
      description: "List available commands",
      canRunFromArgs: true,
      exitAfterRunFromArgs: true,
      handler: async () => {
        const wsUrl = config.foremanUrl;
        const dashboardUrl = wsUrl.replace(/^wss:\/\//, "https://").replace(/^ws:\/\//, "http://");
        this.display.print(formatHelp(registry.listAll(), { dashboardUrl }));
      },
    });
    registry.register("exit", {
      description: "Exit",
      aliases: ["quit"],
      handler: async () => {
        if (workerController.isActive) {
          await workerController.stop();
          if (workerController.isActive) return undefined; // user cancelled
        }
        return "exit";
      },
    });

    // ── CLI command ───────────────────────────────────────────────────────────
    //
    // A command from CLI args (e.g. `brunel worker:start`) is resolved like a
    // typed one (suffix matching, aliases) and must have canRunFromArgs. An
    // invalid one is a startup error. A valid one becomes the routing loop's
    // first action, so it runs (and fails) exactly like a typed command.
    let pendingCliCommand: { name: string; args: string; exitAfter: boolean } | null = null;
    if (cliCommand) {
      const slashResult = this.controller.parseSlashCommand(`/${cliCommand.command}`);
      let error: string | undefined;
      if (!slashResult || slashResult.type === "unknown_command") {
        error = `Unknown command: ${cliCommand.command}`;
      } else if (slashResult.type === "ambiguous_command") {
        const options = slashResult.matches.map(m => `/${m}`).join(", ");
        error = `Ambiguous command: ${cliCommand.command} — did you mean one of: ${options}`;
      } else if (!registry.lookup(slashResult.name)?.canRunFromArgs) {
        error = `Command cannot be invoked from command line args: /${slashResult.name}`;
      } else {
        pendingCliCommand = {
          name: slashResult.name,
          args: cliCommand.args,
          exitAfter: !!registry.lookup(slashResult.name)?.exitAfterRunFromArgs,
        };
      }
      if (error) {
        process.stderr.write(`Error: ${error}\n`);
        await doExit();
        process.exit(1);
        return 1;
      }
    }

    // exitAfterRunFromArgs commands run non-interactively; skip the startup banner,
    // status bar, and stdin setup so they produce only their own output.
    // (display.print() falls back to plain console output without them.)
    const skipStartupUI = !!pendingCliCommand?.exitAfter;

    if (!skipStartupUI) {
      tuiStarted = true;
      this.display.startPersistentBar();
      const _modelName = (!this.settings.model || this.settings.model === "default") ? "sonnet" : this.settings.model;
      const _effortStr = this.settings.effort ? ` (${this.settings.effort})` : "";
      const _permPart = this.settings.permissionMode && this.settings.permissionMode !== "default"
        ? ` ∙ ${this.settings.permissionMode}`
        : "";
      const _outputPart = this.settings.verbose ? " ∙ verbose" : this.settings.effectiveThinkOutLoud ? " ∙ think out loud" : "";
      this.display.print(c.sageGreen(hr("═")));
      this.display.print(
        c.skyBlue(s.bold(`  brunel-agent v${PACKAGE_VERSION}`)) +
        c.gray(` (protocol v${PROTOCOL_VERSION})`)
      );
      this.display.print(c.lavender(`  ${shortWorkerId(this.agentStatus.agentId)} ∙ ${_modelName}${_effortStr}${_permPart}${_outputPart}`));
      this.display.print(c.lavender(`  /worker:start to accept tasks, /help for other commands`));
      this.display.print(c.sageGreen(hr("═")));
      this.display.enableBracketedPaste();
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf8");
    }

    /**
     * Run a single prompt through agentController.runQuery. Aborting `signal`
     * (^C, via the foreground) interrupts it. Notifies the session before/after
     * so foreman messages can abort the query and pending events drain when it
     * finishes. Returns true if the query completed normally, false if
     * interrupted (caller should stop draining). Errors propagate to the
     * foreground runner, which reports them.
     *
     * If runQuery detects a first-message stall (stallRetry: true), retries the
     * same prompt up to MAX_STALL_RETRIES times before giving up.
     */
    const MAX_STALL_RETRIES = 2;
    const runPrompt = async (prompt: string, signal: AbortSignal): Promise<boolean> => {
      for (let attempt = 0; attempt <= MAX_STALL_RETRIES; attempt++) {
        if (signal.aborted) return false;
        // One controller per attempt (a stall aborts it), aborted by ^C too.
        const ac = new AbortController();
        const onAbort = () => ac.abort(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        workerController.notifyQueryStart(ac);
        try {
          const { sessionId: newId, stats, stallRetry } = await this.agentController.runQuery(prompt, sessionId, ac);
          if (stallRetry && attempt < MAX_STALL_RETRIES) {
            // Stall before first response: retry with the same prompt. Don't
            // update sessionId — the stalled session may be in a broken state.
            continue;
          }
          sessionId = newId ?? sessionId;
          if (workerController.isActive) {
            this.agentStatus.addQueryStats(stats.inputTokens, stats.outputTokens, stats.costUsd);
          }
          if (stallRetry) {
            this.display.print(c.amber(`\n⚠ Connection stalled — giving up after ${MAX_STALL_RETRIES} retries. Please try again.`));
            return false;
          }
          return !ac.signal.aborted;
        } finally {
          signal.removeEventListener("abort", onAbort);
          workerController.notifyQueryEnd(ac.signal.aborted);
        }
      }
      return false;
    };

    /**
     * Run a foreground operation (see Foreground): ^C aborts it. The one place
     * a foreground operation's failure is reported: a cancellation is silent,
     * any other error is printed with `label` and logged. `ok` is false only if
     * it failed; `value` is undefined if it failed or was cancelled.
     */
    const runForeground = async <T>(
      label: string,
      fn: (signal: AbortSignal) => Promise<T>,
    ): Promise<{ ok: boolean; value: T | undefined }> => {
      try {
        return { ok: true, value: await foreground.run(fn) };
      } catch (err) {
        this.display.print(c.boldRed(`${label} failed: ${fmtError(err)}`));
        logFull("ERROR", err instanceof Error ? { message: err.message, stack: err.stack } : err);
        return { ok: false, value: undefined };
      }
    };

    /**
     * Run a slash command, typed or from CLI args. Returns the process exit
     * code if the agent should exit afterwards: when the command returns
     * "exit", or always for an `exitAfter` CLI command (non-zero if it failed).
     * doExit() is always called here, never inside individual command
     * handlers, so every exit gets the same terminal cleanup.
     */
    const runCommand = async (name: string, args: string, exitAfter = false): Promise<number | undefined> => {
      const { ok, value } = await runForeground(`/${name}`, signal => registry.execute(name, args, signal));
      if (exitAfter) {
        // Non-interactive: there's no REPL to return to, so exit even if
        // cleanup was declined.
        await doExit();
        return ok ? 0 : 1;
      }
      if (value !== "exit") return undefined;
      if (!await doExit()) return undefined; // user cancelled data-loss confirmation — stay in loop
      return 0;
    };

    /**
     * Drain all pending foreman prompts through agentController.runQuery. Stops
     * draining if a prompt is interrupted or errors. Prepares the workspace
     * first if the foreman asked for it (e.g. a cancelled task, or a task
     * assigned while the workspace wasn't clean): a task's prompt never starts
     * until that succeeds.
     */
    const drainPendingPrompts = async (): Promise<void> => {
      while (true) {
        await runForeground("Workspace preparation", signal => workerController.runPendingPrepare(signal));
        const item = workerController.takeNextPrompt();
        if (!item) break;
        if (item.fresh) sessionId = undefined; // new task → fresh conversation
        const { value: completed } = await runForeground("Query", signal => runPrompt(item.prompt, signal));
        if (!completed) break;
      }
    };

    // ── Routing loop ──────────────────────────────────────────────────────────
    //
    // Session events and user input flow through the shared async event channel
    // defined above. The routing loop sleeps until the next event arrives.

    // One round of readline: shows the prompt and pushes to the channel when the
    // user submits real input. Fire-and-forget — the loop calls this when ready.
    // In worker mode with no active task, use an empty prompt so stdin remains
    // active (^D / ^C still work) but no "[agent] > " is displayed while waiting.
    const listenForInput = (): void => {
      const details = workerController.pendingEventDetails;
      if (details.length > 0) {
        const n = details.length;
        this.display.print(c.amber(`⚠ ${n} event${n === 1 ? "" : "s"} received (${details.join(", ")}) — /worker:resume-events to process them`));
      }
      const promptStr = workerController.isActive
        ? (workerController.hasTask() || workerController.isReserved ? "\n[agent] > " : "")
        : "\n> ";
      void this.input.ask(promptStr, () => this.controller.listCommands()).then((line) => {
        if (line !== null) enqueueRoutingEvent({ type: "line", value: line });
      });
    };

    while (true) {
      // A command from CLI args is the first action.
      if (pendingCliCommand) {
        const { name, args, exitAfter } = pendingCliCommand;
        pendingCliCommand = null;
        const exitCode = await runCommand(name, args, exitAfter);
        if (exitCode !== undefined) return exitCode;
        continue;
      }

      // Skip showing the prompt when session prompts are already queued
      // (avoids briefly flashing the prompt before immediately cancelling it).
      if (workerController.hasPendingPrompts() || workerController.hasPendingPrepare) {
        await drainPendingPrompts();
        continue;
      }

      listenForInput();
      const event = await nextRoutingEvent();

      if (event.type === "session") {
        // Always cancel the active ask() here. When "prompts_ready" fires while the
        // routing loop is executing (not sleeping in nextRoutingEvent), cancel() in the
        // session event handler is a no-op because ask() hasn't started yet. The event
        // lands in routingQueue. Later, listenForInput() starts a new ask(), then
        // nextRoutingEvent() returns the stale event immediately — without this call,
        // that ask() would never be cancelled, creating orphaned stdin listeners.
        this.input.cancel();
        await drainPendingPrompts(); // no-op for "fatal"
        continue;
      }

      // event.type === "line" — real user input
      const userInput = event.value;

      // ^D on empty buffer at a visible prompt — stop worker mode then exit.
      if (userInput === "__eof__") {
        if (workerController.isActive) {
          await workerController.stop();
          if (workerController.isActive) continue; // user cancelled — stay in loop
        }
        if (!await doExit()) continue; // user cancelled data-loss confirmation — stay in loop
        return 0;
      }

      // ^C at a prompt (empty buffer): its meaning depends on the worker state.
      // ^C while a command or query runs never reaches here: the foreground aborts it.
      if (userInput === "__ctrl_c__") {
        await workerController.handleCtrlC();
        continue;
      }

      const action = await this.controller.dispatch(userInput);

      if (action.type === "skip") continue;

      if (action.type === "unknown_command") {
        this.display.print(c.boldRed(`Unknown command: /${action.command}`));
        continue;
      }

      if (action.type === "ambiguous_command") {
        const options = action.matches.map(m => `/${m}`).join(", ");
        this.display.print(c.boldRed(`Ambiguous command: /${action.command} — which did you mean? ${options}`));
        continue;
      }

      if (action.type === "command") {
        const exitCode = await runCommand(action.name, action.args);
        if (exitCode !== undefined) return exitCode;
        continue;
      }

      // User typed a plain prompt → route to AgentController.runQuery.
      if (action.type !== "query") continue;

      await runForeground("Query", signal => runPrompt(action.prompt, signal));

      // Drain any foreman prompts that arrived during the user's query.
      await drainPendingPrompts();
    }
  }
}

// ── Startup ───────────────────────────────────────────────────────────────────

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = await loadConfig(process.argv);
  const cliCommand = parseCommandFromArgs(process.argv);
  const exitCode = await new BrunelAgent(config).start(cliCommand);
  // Force exit: after the routing loop ends, residual handles (WebSocket ping
  // timer, open sockets) can keep the event loop alive indefinitely. SIGTERM
  // already calls process.exit(0); this ensures the same for normal exits.
  process.exit(exitCode);
}
