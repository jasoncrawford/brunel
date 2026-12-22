// ── Wire types shared between the backend (src/) and frontend (frontend/src/)
// Import with a namespace alias for clarity: import * as Wire from "../../shared/wire.js"

export type TaskStatus = "pending" | "assigned" | "pushed" | "merged" | "closed" | "complete" | "blocked";

/** Current foreman ↔ worker wire protocol version. Increment when making incompatible changes. */
export const PROTOCOL_VERSION = 1;

// ── Admin WebSocket wire types (admin dashboard ↔ server) ────────────────────

export interface BlockerInfo {
  issueNumber: number;
  isOpen: boolean;
}

/** Wire representation of a GitHub App installation. */
export interface Installation {
  installationId: number;
  githubId: number;
  accountLogin: string;
  accountType: "User" | "Organization";
}

/** Wire representation of a repo — sent over the admin WebSocket and REST API. */
export interface Repo {
  repoId: number;
  fullName: string;
  status: "new" | "active";
  // Extended field — present in REST responses, absent from WebSocket snapshots
  installation?: Installation | null;
}

/** Wire representation of a task — sent over the admin WebSocket and REST API. */
export interface Task {
  taskId: string;
  issueNumber: number;
  title: string;
  status: TaskStatus;
  assignedWorkerId?: string;
  prNumber?: number;
  prUrl?: string;
  blockers?: BlockerInfo[];
  // Extended fields — present in REST responses, optional in WebSocket snapshots
  repo?: string;
  branch?: string;
  createdAt?: string;
  assignedAt?: string;
  completedAt?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

/** Wire representation of a worker — sent over the admin WebSocket and REST API. */
export interface Worker {
  workerId: string;
  status: "ready" | "reserved" | "assigned" | "disconnected";
  currentTaskId?: string;
  repo?: string;
  version?: string;
  protocolVersion?: number;
  // Diagnostic fields — present in REST responses, optional in WebSocket snapshots
  firstConnectedAt?: string;
  lastConnectedAt?: string;
  numConnections?: number;
  disconnectedAt?: string;
}

/** A single entry in the activity log — sent over the admin WebSocket and REST API. */
export interface LogEntry {
  kind: "webhook" | "message";
  id: number | undefined;
  timestamp: string;
  taskId: string | null;
  workerId: string | null;
  repo?: string;
  summary: string;
}

export interface AdminSnapshot {
  tasks: Task[];
  workers: Worker[];
  repos: Repo[];
}

export type AdminMessage =
  | { type: "snapshot"; tasks: Task[]; workers: Worker[]; repos: Repo[] }
  | { type: "initial_log"; entries: LogEntry[] }
  | { type: "log_event"; entry: LogEntry };

// ── Foreman ↔ Worker wire protocol ───────────────────────────────────────────

/** A GitHub event received by a worker via event_notification. */
export interface WebhookEvent {
  id: string;           // x-github-delivery header value
  name: string;         // e.g. "check_run", "pull_request_review_comment"
  payload: Record<string, unknown>;
}

/** A single comment on the GitHub issue, fetched at assignment time for inclusion in the initial prompt. */
export interface IssueComment {
  author: string;
  body: string;
  createdAt: string;
}

export interface TaskIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  repoUrl: string;
  status: TaskStatus;
  prNumber?: number | null;
  branch?: string | null;
  comments?: IssueComment[];
}

/** A git commit identity: `name <email>`. */
export interface GitIdentity {
  name: string;
  email: string;
}

/**
 * GitHub credentials for a worker's task work, so the agent acts as the
 * GitHub App's bot account rather than as the human user. Only sent when the
 * repo has the App installed and the worker authenticated with a GitHub token.
 */
export interface GithubAuth {
  /** Short-lived installation access token, scoped to the worker's repo. */
  token: string;
  /** ISO 8601 expiry of `token` (~1h after minting). */
  expiresAt: string;
  /** The App's bot account, used as the commit author. */
  bot: GitIdentity & { login: string };
  /** The human supervising the worker, recorded as commit co-author and in PR bodies. */
  supervisor: GitIdentity & { login: string };
}

/**
 * Optional features a worker advertises in worker_hello, so the foreman only
 * uses them with workers that understand them (protocol additions that don't
 * warrant a PROTOCOL_VERSION bump).
 *   - github_app_auth: accepts bot credentials (githubAuth, github_token).
 *   - auth_recovery: recovers from auth failures at hello, so the foreman sends
 *     them as non-fatal foreman_errors with an AuthErrorCode.
 */
export type WorkerCapability = "github_app_auth" | "auth_recovery";

/**
 * Why the foreman couldn't authenticate a worker's hello, sent (non-fatal) to
 * workers advertising auth_recovery. A real lack of push access stays fatal.
 *   - auth_rejected: GitHub rejected the worker's token
 *   - auth_missing: the worker sent no token, and the foreman needs one
 *   - auth_unavailable: GitHub or the network failed while checking the token
 */
export type AuthErrorCode = "auth_rejected" | "auth_missing" | "auth_unavailable";

// Worker → Foreman messages
export type WorkerMessage =
  | { type: "worker_hello"; workerId: string; repo: string; taskId?: string; status: "ready" | "reserved" | "assigned"; workerSecret?: string; lastSeenEventSeqId?: number; githubToken?: string; version?: string; protocolVersion?: number; capabilities?: WorkerCapability[] }
  | { type: "task_complete"; workerId: string; taskId: string; nextState?: "ready" | "reserved"; stats?: { inputTokens: number; outputTokens: number; costUsd?: number } }
  | { type: "worker_goodbye"; workerId: string; taskId?: string; task_complete?: boolean; stats?: { inputTokens: number; outputTokens: number; costUsd?: number } }
  | { type: "activate_repo"; workerId: string }
  /** force: take the task even if another connected worker is assigned to it. */
  | { type: "claim_task"; workerId: string; taskId: string; confirmImport?: boolean; force?: boolean }
  | { type: "worker_ready"; workerId: string }
  | { type: "worker_reserved"; workerId: string }
  | { type: "request_github_token"; workerId: string };

// Foreman → Worker messages
export type ForemanMessage =
  | { type: "task_assigned"; taskId: string; issue: TaskIssue; baseSeqId?: number; githubAuth?: GithubAuth }
  | { type: "event_notification"; taskId: string; event: WebhookEvent; seqId?: number }
  | { type: "hello_ack"; workerId: string; status: "ready" | "reserved" | "assigned" | "cancelled"; repoStatus: "new" | "active"; githubAuth?: GithubAuth }
  /** Reply to request_github_token: either fresh credentials or the reason none could be minted. */
  | { type: "github_token"; githubAuth?: GithubAuth; error?: string }
  | { type: "repo_activated"; workerId: string }
  | { type: "claim_task_importable"; taskId: string; title: string }
  | { type: "foreman_error"; message: string; fatal: boolean; code?: AuthErrorCode };
