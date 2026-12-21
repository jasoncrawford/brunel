import { c } from "../views/style.js";
import type { CommandRegistry } from "./command-controller.js";
import type { WorkerDisplay } from "./worker-controller.js";
import { Workspace, confirmIfUnsafe } from "../models/workspace.js";
import { fmtError } from "../../utils.js";
import { withCtrlCAbort } from "../views/interrupt.js";

/** Thrown when the user explicitly cancels an operation (e.g. workspace reset). */
export class UserCancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "UserCancelledError";
  }
}

/**
 * WorkspaceController owns workspace lifecycle (creation, reset between tasks,
 * and destruction on exit) and registers the /workspace:* slash commands.
 * Constructed once in index.ts and injected into startWorkerMode.
 *
 * Pass `undefined` workspace when no GitHub repo is configured — commands that
 * require a workspace will print an appropriate error message, and lifecycle
 * methods are no-ops.
 */
export class WorkspaceController {
  private _workspace: Workspace | undefined;
  private display: WorkerDisplay;
  private config: { verbose: boolean };

  get workspace(): Workspace | undefined {
    return this._workspace;
  }

  constructor(
    workspace: Workspace | undefined,
    display: WorkerDisplay,
    config: { verbose: boolean },
  ) {
    this.display = display;
    this.config = config;
    this._workspace = workspace;
    if (workspace) this._registerListeners(workspace);
  }

  private _registerListeners(workspace: Workspace): void {
    const { display } = this;
    workspace.on("create-start", () => {
      if (!this.config.verbose) display.print(c.sageGreen("Creating workspace..."));
    });
    workspace.on("clone-start", ({ repoUrl: url, dir }: { repoUrl: string; dir: string }) => {
      if (this.config.verbose) display.print(c.sageGreen(`Cloning ${url} → ${dir}`));
    });
    workspace.on("npm-install", ({ dir }: { dir: string }) => {
      if (this.config.verbose) display.print(c.sageGreen(`Installing dependencies in ${dir}`));
    });
    workspace.on("reset-start", ({ dir }: { dir: string }) => {
      display.print(c.sageGreen(this.config.verbose ? `Resetting ${dir}` : "Resetting workspace..."));
    });
    workspace.on("reset-retry", ({ error }: { dir: string; error: string }) => {
      display.print(c.amber(`Reset failed, retrying: ${error}`));
    });
    workspace.on("reset-reclone", ({ dir, error }: { dir: string; error: string; repoUrl: string }) => {
      display.print(c.amber(this.config.verbose ? `Reset failed again, re-cloning ${dir}: ${error}` : `Reset failed again, re-cloning: ${error}`));
    });
    workspace.on("destroy", ({ dir }: { dir: string }) => {
      display.print(c.sageGreen(this.config.verbose ? `Destroying ${dir}` : "Destroying workspace..."));
    });
    workspace.on("prune-start", ({ workspaceDir: dir }: { workspaceDir: string }) => {
      display.print(c.sageGreen(this.config.verbose ? `Pruning orphaned workspaces in ${dir}` : "Pruning orphaned workspaces..."));
    });
    workspace.on("prune-remove", ({ dir }: { dir: string }) => {
      display.print(c.darkGray(`  Removed: ${dir}`));
    });
  }

  /**
   * Attach to an existing workspace directory for a dead worker (resume flow).
   * Creates a new Workspace for the given agentId, calls attach() on it, and
   * replaces the current workspace. Registers event listeners on the new workspace.
   */
  async attachExisting(agentId: string, githubToken?: string): Promise<void> {
    const current = this._workspace;
    if (!current) return;
    const newWorkspace = new Workspace(
      current.workspaceDir,
      agentId,
      current.repoUrl,
      current.originalCwd,
      current.confirm,
      githubToken,
    );
    await newWorkspace.attach();
    this._registerListeners(newWorkspace);
    this._workspace = newWorkspace;
  }

  /**
   * Register workspace commands into the given registry (which should already
   * be scoped, e.g. registry.scoped("workspace")). Call this once at startup.
   */
  registerCommands(registry: CommandRegistry): void {
    const ctrl = this;

    registry.register("create", {
      description: "Create an isolated git checkout for this session",
      handler: async () => {
        const { workspace, display } = ctrl;
        if (!workspace) {
          display.print(c.boldRed("Cannot create workspace: no GitHub repo configured."));
          return;
        }
        if (workspace.isCreated) {
          display.print(c.amber(`Workspace already exists: ${workspace.dir}`));
          return;
        }
        try {
          await withCtrlCAbort(signal => ctrl.onCreate(signal));
        } catch (err) {
          if (err instanceof UserCancelledError) return;
          throw err;
        }
        display.print(c.sageGreen(`Workspace created: ${workspace.dir}`));
      },
    });

    registry.register("reset", {
      description: "Reset workspace to clean main branch",
      handler: async () => {
        const { workspace, display } = ctrl;
        if (!workspace?.isCreated) {
          display.print(c.boldRed("No workspace. Use /workspace:create first."));
          return;
        }
        const ok = await confirmIfUnsafe(workspace, workspace.confirm);
        if (!ok) return;
        try {
          await ctrl.resetInterruptibly(workspace);
        } catch (err) {
          if (!(err instanceof UserCancelledError)) throw err;
          display.print(c.amber("Workspace reset cancelled."));
          return;
        }
        display.print(c.sageGreen("Workspace reset to main."));
      },
    });

    registry.register("remove", {
      description: "Remove the workspace checkout for this session",
      handler: async () => {
        const { workspace, display } = ctrl;
        if (!workspace?.isCreated) {
          display.print(c.boldRed("No workspace in this session."));
          return;
        }
        const ok = await confirmIfUnsafe(workspace, workspace.confirm);
        if (!ok) return;
        await workspace.destroy();
        process.chdir(workspace.originalCwd);
        display.print(c.sageGreen(`Workspace removed. Now in: ${workspace.originalCwd}`));
      },
    });

    registry.register("prune", {
      description: "Remove orphaned worker workspace directories",
      canRunFromArgs: true,
      exitAfterRunFromArgs: true,
      handler: async () => {
        const { workspace, display } = ctrl;
        if (!workspace) {
          display.print(c.boldRed("Cannot prune: no workspace directory configured."));
          return;
        }
        const removed = await workspace.prune();
        if (removed.length === 0) {
          display.print(c.sageGreen("Nothing to prune."));
        } else {
          display.print(c.sageGreen(`Pruned ${removed.length} orphaned workspace(s).`));
        }
      },
    });
  }

  /**
   * Create the workspace directory and change into it.
   * No-op if no workspace is configured or if workspace is already created
   * (e.g. after attach() in the resume flow).
   *
   * Aborting `signal` cancels creation (killing git/npm and removing the
   * partial checkout) and rejects with UserCancelledError.
   */
  async onCreate(signal?: AbortSignal): Promise<void> {
    const { workspace } = this;
    if (!workspace) return;
    if (workspace.isCreated) {
      process.chdir(workspace.dir);
      return;
    }
    try {
      await workspace.create(signal);
    } catch (err) {
      if (signal?.aborted) {
        this.display.print(c.amber("Workspace creation cancelled."));
        throw new UserCancelledError();
      }
      throw err;
    }
    process.chdir(workspace.dir);
  }

  /**
   * Reset the workspace to a clean state after a task completes. Used as the
   * `afterTask` callback in WorkerSession — throws on cancellation or failure
   * so the task is NOT marked complete when reset fails.
   * ^C while the reset runs cancels it and throws UserCancelledError.
   * No-op if no workspace is configured.
   */
  async onReset(): Promise<void> {
    const { workspace, display } = this;
    if (!workspace) return;

    const ok = await confirmIfUnsafe(workspace, workspace.confirm);
    if (!ok) {
      display.print(c.amber("Workspace reset cancelled. Task not marked complete."));
      throw new UserCancelledError();
    }
    try {
      await this.resetInterruptibly(workspace);
    } catch (err) {
      if (err instanceof UserCancelledError) {
        display.print(c.amber("Workspace reset cancelled. Task not marked complete."));
        throw err;
      }
      display.print(c.boldRed(`Workspace reset failed: ${fmtError(err)}. Task not marked complete.`));
      throw err;
    }
  }

  /** Reset the workspace, letting ^C cancel it. Throws UserCancelledError if the user cancelled. */
  private async resetInterruptibly(workspace: Workspace): Promise<void> {
    await withCtrlCAbort(async signal => {
      try {
        await workspace.reset(signal);
      } catch (err) {
        if (signal.aborted) throw new UserCancelledError();
        throw err;
      }
    });
  }

  /**
   * Detach from a resume-attached workspace without destroying it. Releases the
   * lock file, clears isCreated, and returns to the original cwd. Called when
   * the foreman rejects a resume attempt after attach() has already run.
   */
  onDetach(): void {
    const { workspace } = this;
    if (!workspace?.isCreated) return;
    workspace.detach();
    process.chdir(workspace.originalCwd);
  }

  /**
   * Confirm if unsafe, then destroy the workspace. Used during clean shutdown
   * (^D, /exit). Returns true if the caller should proceed with exit (no workspace,
   * workspace not yet created, or user confirmed), false if the user cancelled.
   */
  async onDestroy(): Promise<boolean> {
    const { workspace } = this;
    if (!workspace?.isCreated) return true;
    const ok = await confirmIfUnsafe(workspace, workspace.confirm);
    if (ok) await workspace.destroy();
    return ok;
  }

  /**
   * Destroy the workspace immediately without prompting. Used on SIGTERM
   * (system/orchestrator shutdown). No-op if no workspace is configured
   * or not yet created.
   */
  async onForceDestroy(): Promise<void> {
    const { workspace } = this;
    if (!workspace?.isCreated) return;
    await workspace.destroy();
  }
}
