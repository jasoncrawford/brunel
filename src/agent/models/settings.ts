import { EventEmitter } from "node:events";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ModelInfo = { value: string; displayName: string; description: string };
export type FetchModelsFn = () => Promise<ModelInfo[]>;
export type ThinkOutLoudValue = boolean | "default";

// ── Settings ──────────────────────────────────────────────────────────────────

/** Owns the runtime-settable preferences (model, effort, permissionMode, verbose, thinkOutLoud)
 * and operations on them. Emits "change" whenever any setting is updated. */
export class Settings extends EventEmitter {
  // ── Effort levels ──────────────────────────────────────────────────────────

  static readonly EFFORT_LEVELS = [
    { value: "auto",   displayName: "Auto (default)", description: "Let Claude decide" },
    { value: "low",    displayName: "Low",            description: "Minimal thinking, fastest responses" },
    { value: "medium", displayName: "Medium",         description: "Moderate thinking" },
    { value: "high",   displayName: "High",           description: "Deep reasoning" },
    { value: "max",    displayName: "Max",            description: "Maximum effort" },
  ] as const;

  /** The valid effort values accepted as config/CLI input (excludes "auto"). */
  static readonly VALID_EFFORT_VALUES = ["low", "medium", "high", "max"] as const;

  // ── Permission modes ───────────────────────────────────────────────────────

  static readonly PERMISSION_MODES = [
    { value: "default" as PermissionMode,           displayName: "Default",           description: "Ask for permission on each tool use" },
    { value: "acceptEdits" as PermissionMode,       displayName: "Accept Edits",      description: "Auto-approve file edits, ask for other tools" },
    { value: "plan" as PermissionMode,              displayName: "Plan",              description: "Auto-approve planning, ask for file/tool use" },
    { value: "dontAsk" as PermissionMode,           displayName: "Don't Ask",         description: "Skip prompts, let the agent decide" },
    { value: "auto" as PermissionMode,              displayName: "Auto",              description: "Classifier reviews each tool call; fewer prompts without a sandbox" },
    { value: "bypassPermissions" as PermissionMode, displayName: "Bypass",            description: "Auto-approve all tools without asking (devcontainer/sandbox only)" },
  ] as const;

  // ── Verbose options ────────────────────────────────────────────────────────

  static readonly VERBOSE_OPTIONS = [
    { value: "false" as const, displayName: "Off", description: "Quiet output" },
    { value: "true" as const,  displayName: "On",  description: "Show full Claude message stream" },
  ] as const;

  // ── Think-out-loud options ─────────────────────────────────────────────────

  static readonly THINK_OUT_LOUD_OPTIONS = [
    { value: "default" as const, displayName: "Default", description: "Same as verbose" },
    { value: "false" as const,   displayName: "Off",     description: "Never show thinking" },
    { value: "true" as const,    displayName: "On",      description: "Always show thinking" },
  ] as const;

  // ── Matching ───────────────────────────────────────────────────────────────

  /**
   * Find a model by exact value match. SDK values are short aliases like
   * "default", "opus", "haiku" (and "sonnet[1m]", "opus[1m]").
   */
  static findModel(models: ModelInfo[], input: string): ModelInfo | undefined {
    return models.find(m => m.value === input);
  }

  // ── Instance ───────────────────────────────────────────────────────────────

  private _model: string | undefined;
  private _effort: EffortValue | undefined;
  private _permissionMode: PermissionMode | undefined;
  private _verbose: boolean;
  private _thinkOutLoud: ThinkOutLoudValue;
  private _cachedModels: ModelInfo[] | null = null;

  constructor(initial: {
    model?: string;
    effort?: EffortValue;
    permissionMode?: PermissionMode;
    verbose?: boolean;
    thinkOutLoud?: boolean;
  } = {}) {
    super();
    this._model = initial.model;
    this._effort = initial.effort;
    this._permissionMode = initial.permissionMode;
    this._verbose = initial.verbose ?? false;
    this._thinkOutLoud = initial.thinkOutLoud !== undefined ? initial.thinkOutLoud : "default";
  }

  get model(): string | undefined { return this._model; }
  get effort(): EffortValue | undefined { return this._effort; }
  get permissionMode(): PermissionMode | undefined { return this._permissionMode; }
  get verbose(): boolean { return this._verbose; }
  get thinkOutLoud(): ThinkOutLoudValue { return this._thinkOutLoud; }

  /** The resolved thinkOutLoud value: uses verbose when set to "default". */
  get effectiveThinkOutLoud(): boolean {
    return this._thinkOutLoud === "default" ? this._verbose : this._thinkOutLoud;
  }

  _setModel(v: string | undefined): void { this._model = v; this.emit("change"); }
  _setEffort(v: EffortValue | undefined): void { this._effort = v; this.emit("change"); }
  _setPermissionMode(v: PermissionMode | undefined): void { this._permissionMode = v; this.emit("change"); }
  _setVerbose(v: boolean): void { this._verbose = v; this.emit("change"); }
  _setThinkOutLoud(v: ThinkOutLoudValue): void { this._thinkOutLoud = v; this.emit("change"); }

  /** Returns the cached model list, or null if no query has been run yet. */
  getCachedModels(): ModelInfo[] | null { return this._cachedModels; }

  /** Update the cached models list (called from runQuery). */
  setCachedModels(models: ModelInfo[]): void { this._cachedModels = models; }
}

export type EffortValue = typeof Settings.VALID_EFFORT_VALUES[number];
