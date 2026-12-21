# brunel

A GitHub-driven autonomous agent. Labels a GitHub issue `brunel:ready` → the foreman picks it up, assigns it to a worker → the worker runs a Claude Agent SDK loop and reports completion when finished.

## About this file

CLAUDE.md should contain high-level information about project structure, conventions, and workflows — things that help orient a developer quickly and that aren't obvious from reading the code. It should **not** document individual file APIs, method signatures, or implementation details; those belong in the code itself. Keep it concise so it doesn't consume unnecessary context tokens or drift out of date.

When making a change, check whether it affects anything documented here and update this file in the same PR.

## Architecture

Two independent processes: **foreman** (server) and **worker** (agent). They communicate over WebSocket. The foreman has **zero imports from agent code** — `src/agent/` belongs entirely to the worker side.

### Foreman (`src/foreman/`)

MVC structure. Models own state; controllers handle external inputs.

- **Models** (`models/`) — `ActiveRecord` is the abstract base class. `Task`, `WebhookEvent`, `ForemanMessage`, `Repo`, `Worker`, and `Installation` are the main DB-backed models. `TaskManager` owns ephemeral in-memory state (branch mappings, blocker state) and encapsulates all issue/PR event lifecycle logic — one instance per repo, managed via a static registry. `Installation` represents a GitHub App installation; `repos.installation_id` is a nullable FK (null = App not in use). `Worker` tracks both in-memory (connected) and DB-persisted state; use the registry for live connections, `Worker.get()` for DB lookups. `activity-log.ts` provides a cross-table merge of webhook events and foreman messages for the admin dashboard — cross-table concerns like this don't belong to either model class.
- **Servers** (`servers/`) — `http-server.ts` handles webhooks + REST + SPA (uses `ApiController` for API routes); accepts `webhookSecret?` and owns the `Webhooks` instance it exposes as `readonly webhooks`. `wss.ts` is a thin WebSocket transport layer (ping/pong, triggering `WorkerController.sweep()` of gone workers on each ping tick, upgrade, connect/disconnect; each connection's messages and its close are handled strictly one at a time, in order, so a goodbye or close can't overtake an in-flight hello) that composes `WorkerController`, `WebhookController`, and `WorkerMessenger`; it exposes both sub-controllers as `readonly` properties and wires the `onAny` listener directly. `admin-ws.ts` broadcasts state snapshots and log events to the admin dashboard.
- **Controllers** (`controllers/`) — `WorkerController` owns all worker message business logic (hello handshakes, task assignment, reconnect, claim); `dispatch()` routes messages by convention: `foo_bar` → `handleFooBar`, `deps_loaded` listener is registered in the constructor. `WebhookController` owns webhook routing by convention: `foo_bar` event → `routeFooBarEvent` (e.g. `routePullRequestEvent`, `routeCheckRunEvent`, `routeIssuesEvent`, `routeIssueCommentEvent`); `handleEvent()` is the public entry point, `forwardEvent()` sends to the worker. Comments and reviews posted by the App's own bot (i.e. by the agent) are logged but never forwarded or replayed to the worker (`WebhookEvent.isFromAppBot()`). `WorkerMessenger` is the outbound send infrastructure (analogous to a renderer): all messages sent to workers go through it so it can log and broadcast to the admin dashboard. `ForemanMessage.log` masks credentials (`githubToken`, `workerSecret`, `githubAuth.token`) before they reach the DB. `InstallationsController` handles GitHub App installation events (`installation.created/deleted`, `installation_repositories.added/removed`): creates/deletes `Installation` records, links/unlinks and activates/deactivates repos, and seeds tasks from GitHub.
- **Clients** (`clients/`) — `db-client.ts` wires the shared Supabase client. `GithubClient` supports two auth modes: personal-token and App installation token (auto-mints a short-lived token). Callers with an `Installation` record should use the installation auth mode.

### Agent/Worker (`src/agent/`)

A unified REPL + worker loop. `index.ts` is the composition root; `AgentController` handles running queries via the Claude SDK.

**Worker mode is human-supervised, not fully autonomous.** A human is always present at the terminal: they can type prompts, run slash commands, interrupt queries, and respond to confirmation dialogs. The foreman assigns tasks and sends prompts automatically, but the worker does not run unattended. Design accordingly — don't route around the human or assume no one is watching the console.

Follows MVC with three subdirectories:

- **Models** (`models/`) — `Workspace` (git/npm workspace management), `Settings` (runtime-settable preferences: model, effort, permissions, verbose, thinkOutLoud — seeded from config at startup, then owned by settings for runtime changes), `QueryStats` (token usage/turn counts and API cost from SDK messages), `GithubAppAuth` (bot credentials for the current task: writes the token to a worker-owned `GH_CONFIG_DIR` and the workspace git config, refreshes on a timer and on auth failures, supplies the query env/system-prompt additions), `AgentStatus` (pure state model for worker status — emits `"change"` on updates, subscribed to by `Display` for reactive redraws; also owns static git/id utilities `getCurrentBranch`, `getRemoteRepo`, `generateAgentId`)
- **Views** (`views/`) — `Display` (TUI terminal I/O — the single doorway to stdout), `Renderer` (pure string producers, no I/O), `Input` (readline-based REPL), `Picker` (arrow-key menus), `interrupt.ts` (^C listeners for long-running steps while no prompt is reading stdin), `style.ts` (terminal color/style constants)
- **Controllers** (`controllers/`) — `AgentController` (runs queries), `WorkerController` (consolidated worker mode lifecycle: WebSocket protocol, task state, reconnect/heartbeat, `/worker:*` commands; maintains an explicit three-state model: stopped / waiting / active — `transitionToIdle()` is the canonical entry point for the waiting state), `WorkspaceController` (workspace lifecycle + `/workspace:*` slash commands; event listeners are registered once in the constructor, not in `onCreate()` or other per-operation methods), `CommandRegistry`/`CommandController` (slash command registration and dispatch; commands registered with `canRunFromArgs: true` can be invoked directly from CLI args, e.g. `brunel worker:start`; `exitAfterRunFromArgs: true` causes the process to exit after the command completes rather than entering the REPL and also suppresses the startup banner), `SettingsController` (all `/settings:*` commands and the `/settings` overview picker; call `registerAll()` from the composition root to register commands)

### Shared

- `src/` root — `config.ts` (unified config loader with `getConfig()` singleton; also exports `parseCommandFromArgs()` which extracts the first positional CLI arg as a command name for direct CLI invocation), `wire.ts` (re-exports from `shared/wire.ts`)
- `shared/` — utilities needed by both Node backend and Vite frontend: `wire.ts` (wire protocol types and `PROTOCOL_VERSION`), `formatters.ts` (pure data-to-string helpers)

### Bundled skills (`.claude-plugin/`)

A Claude Code local plugin bundled with the npm package. `AgentController.runQuery()` loads it via the `plugins` SDK option so every worker session gets these skills automatically, without any user setup. Skills are in `.claude-plugin/skills/` (one subdirectory per skill, each with a `SKILL.md`). The plugin path is resolved at runtime relative to `agent-controller.ts` using `import.meta.url`. When adding or updating a skill, edit the file in `.claude-plugin/skills/` directly.

## Task lifecycle

Status is **derived from timestamps**, not stored: `completedAt` → complete, `issueClosedAt` → closed, `prMergedAt` → merged, `workerId` → assigned, `prNumber` → pushed, open blockers → blocked, else → pending.

**Tasks are always repo-scoped.** `taskId` is the issue number, so it is only unique within a repo; the `tasks` primary key is `(repo_id, task_id)`. `Task.get()` is disabled — look tasks up with `Task.getByRepoTaskId(repoId, taskId)` (or `repo.getTask(taskId)`), and filter any task-related query (events, messages) by `repo_id` as well as `task_id`. On the wire, `taskId` stays repo-relative (a worker only ever deals with its own repo). Dashboard task URLs are `/repos/:owner/:repo/tasks/:id` (API: `/api/repos/:owner/:repo/tasks/:id[/events]`).

`Task.upsert()` intentionally does not overwrite status fields on conflict, so re-syncing at startup never clobbers existing assignments.

`Repo.activate()` (App install, lazy org activation, or `activate_repo`) also creates the task label on the GitHub repo, so users never have to create it by hand. Label-creation failures are logged and never block activation. In tests, `tests/setup.ts` stubs this GitHub call globally so activating a repo doesn't hit the network or consume fetch mocks.

Task assignment is **repo-scoped**: `TaskManager.tryAssignWork()` only assigns a task to a worker if (a) the worker's repo status is `"active"` and (b) the task's `repoId` matches the worker's repo. Workers from inactive or mismatched repos are silently skipped. Reconnect is scoped the same way: `handleAssignedHello` resolves the claimed `taskId` within the worker's own repo, so a worker can never resume a same-numbered task from another repo.

## Worker/Foreman handshake

Every `worker_hello` includes a `repo` field (owner/name parsed from `git remote get-url origin`), a `version` string (package version), and a `protocolVersion` integer. It may also include `capabilities` (`Wire.WorkerCapability[]`): optional features the worker supports, for additive protocol changes that don't warrant a `PROTOCOL_VERSION` bump. The foreman keeps them on the in-memory `Worker` and only uses a feature with workers that advertise it. The foreman resolves the repo to a `Repo` via `Repo.findOrCreate()` and stores it on the `Worker` — every registered Worker always has a `Repo`. Missing or unresolvable repo is a fatal error (the worker also checks locally and refuses to start worker mode if it can't detect a repo, so this normally isn't reached). An incompatible `protocolVersion` is also a fatal error ("your worker is too old, please update"). `version` and `protocolVersion` are recorded in the `workers` table on each connection.

**Worker authentication** uses one of two paths, evaluated after repo resolution:
- **GitHub token auth** (preferred): if `worker_hello` carries a `githubToken` and the App is configured (`appId` + `appPrivateKey`), the foreman checks for a repo installation. If the repo has no `installationId`, the foreman checks for an org-level `Installation` whose `accountLogin` matches the repo owner (lazy activation for org installs). If one is found, the repo is linked, activated, and tasks are seeded before auth proceeds. If no installation exists at any level, the foreman sends a fatal `foreman_error` directing the user to install the App. If an installation is found, the foreman calls `GET /user` with the worker token to get the login, then `GET /repos/.../collaborators/{login}/permission` with a minted installation token. Workers without `push` or `admin` receive a fatal `foreman_error`.
- **Worker secret fallback**: if `githubToken` is absent or the App is not configured, the foreman falls back to comparing `msg.workerSecret` against `config.workerSecret` (no-op when neither is set).

**Acting as the bot.** When a worker advertises the `github_app_auth` capability, authenticated with a GitHub token, and its repo has an App installation, the foreman mints a short-lived installation token (scoped to that one repo and the permissions the agent needs, intersected with what the installation grants) and sends it as `githubAuth` on `task_assigned` and on `hello_ack { assigned }`, along with the bot's and the supervising user's git identities. The worker's `GithubAppAuth` makes git and `gh` act as `<slug>[bot]` for that task: the token goes in the workspace's local git config and in a worker-owned `GH_CONFIG_DIR/hosts.yml` (both re-read on every invocation, so refreshes apply mid-query), and `GH_TOKEN`/`GITHUB_TOKEN` are stripped from the query env. The system prompt asks the agent to add a `Co-authored-by` trailer for the supervising user and a "Supervised by @login" line to PR bodies. The worker refreshes ~12 min before expiry, and when a Bash `PostToolUse` hook spots a GitHub auth failure, via `request_github_token` → `github_token { githubAuth | error }` (each refresh re-checks the user's push access; minting fails with a clear error if the installation lacks `contents`/`pull_requests` write). If minting fails at assignment, the foreman still assigns the task and follows with `github_token { error }`; the worker falls back to the user's credentials and shows a status-bar warning. Credentials are cleared when the task ends or worker mode stops. REPL mode, repos without the App, and older workers that don't advertise `github_app_auth` always use the user's credentials (the foreman sends them neither `githubAuth` nor `github_token`).

Every `worker_hello` gets a `hello_ack` with one of four statuses before any task is sent:
- `ready` — worker is free and available for auto-assignment
- `reserved` — worker is registered but NOT available for auto-assignment (it may send `claim_task` next, or it is a reserved worker reconnecting)
- `assigned` — reconnection accepted, worker may resume the in-progress task
- `cancelled` — task was taken or completed; worker should reset and become idle

Worker state transitions happen via dedicated messages while the worker stays connected:
- `task_complete { nextState: "reserved" }` — complete a task; always sends `reserved` so the foreman holds the worker out of the auto-assignment pool while the post-task picker is showing. Pass `nextState: "reserved"` explicitly in the claim flow to skip the picker entirely.
- `worker_ready` — transition from `reserved` → `ready`; sent after the user confirms "wait for next task" in the picker, by `/worker:start` (or its alias `/worker:ready`), or immediately in non-interactive mode
- `worker_reserved` — transition from `ready` → `reserved` without disconnecting; sent when the user presses `^C` while waiting (no task), or while the worker prepares its workspace. The foreman ignores it from a worker that already holds a task

The `/worker:claim` command connects with `status: "reserved"` (no `claimTaskId` in the hello), receives `hello_ack { status: "reserved" }`, then sends `claim_task { taskId }` separately. The foreman replies with `task_assigned`, a non-fatal `foreman_error`, or — if `taskId` isn't a tracked task but matches an open GitHub issue (not a pull request, even though they share a number space) not labeled `brunel:ready` — `claim_task_importable { taskId, title }`. The worker prompts the user to confirm, then resends `claim_task { taskId, confirmImport: true }`; the foreman imports the issue as a task (via the same path as `issues/labeled`, regardless of its labels) and proceeds with the claim. `TaskManager.claimTask()` does this GitHub lookup/import itself and reports it via the `importable` field on a non-ok `ClaimOutcome`.

A claim of a task assigned to another *connected* worker is rejected unless the user passes `--force` (`/worker:claim 512 --force`), which sends `claim_task { force: true }`. The foreman then assigns the task to the claimer, releases the displaced worker (reserved, so it isn't auto-assigned), and closes its socket. The displaced worker reconnects with an `assigned` hello for the task, gets `hello_ack { cancelled }` (task now owned by another worker), prepares its workspace (asking before discarding unsaved work), and becomes idle. This needs no protocol change, so it works with older workers. A `worker_goodbye` naming a task now owned by another worker doesn't revert it.

Worker connectivity is derived from the socket, never stored in memory: a registered `Worker` holds its socket, and `isConnected` / `status === "disconnected"` read its `readyState`, so a socket that closed without its close handler running already reads as disconnected (other workers can claim its task without `--force`, it is never picked for auto-assignment, and webhook events aren't forwarded to it). Cleanup goes through one idempotent routine, `WorkerController.workerGone()`: it keeps the worker (as disconnected) if it holds a task, removes it otherwise, and logs `worker_disconnected`. It runs on the socket's close event (ignored if the socket was already replaced), on any failed send (detected once in `WorkerMessenger.send`), and on each ping tick for every registered worker whose socket isn't open, so correctness doesn't depend on the close event. A disconnected worker is removed once its task is no longer its own: right away when another worker claims the task, and otherwise on the next ping tick once the task is complete, closed, merged or reassigned (if it later reconnects, it gets `hello_ack { cancelled }` as usual). One deliberate exception: if `task_assigned` can't be sent (the socket can close while the foreman prepares the assignment), the foreman also reverts the task, drops the worker, and reassigns, since the worker never learned of the task.

To take over a crashed worker's task, run `/worker:claim <taskId>` from a new worker: the dead worker reads as disconnected, so no `--force` is needed (this also works if the foreman has restarted since). The new worker starts the task in a fresh workspace and Claude session; any unpushed work in the dead worker's checkout is not carried over. Older workers may still send `worker_hello { status: "revive" }` (from the removed `/worker:revive`); the foreman rejects it with a fatal `foreman_error` pointing to `/worker:claim`, rather than registering a fresh worker under the dead worker's ID. This needs no `PROTOCOL_VERSION` bump.

`hello_ack` also carries `repoStatus: "new" | "active"`. If `"new"`, the worker prompts the user to activate the repo. On confirmation the worker sends `activate_repo`; the foreman activates the repo, seeds tasks from open labeled issues, and replies with `repo_activated`. The worker then transitions to idle and normal task assignment proceeds. If the user declines activation, the worker exits worker mode and returns to the interactive REPL.

If a catastrophic error occurs, the foreman sends `foreman_error` (`{ type, message, fatal }`). `fatal: true` causes the worker to stop reconnecting and return to interactive REPL mode.

## Dev workflow

Three terminals:

```
# terminal 1 — proxy GitHub webhooks to localhost
npx smee-client --url https://smee.io/YOUR_CHANNEL --target http://localhost:3000/webhook

# terminal 2 — run the foreman
npm start

# terminal 3 — run a worker
npm run worker
```

Config via `.env` or `brunel.config.ts` (CLI flags also accepted). See `src/config.ts` for all options. Positional args that aren't flag values are treated as command invocations (e.g. `brunel worker:start`, `brunel workspace:prune`, `brunel worker:claim 512`, `brunel version`, `brunel help`). Unknown `--flags` after the command are passed to it as args (e.g. `brunel worker:claim 512 --force`); config flags are consumed wherever they appear. The `--version` flag is a shorthand for `brunel version`.

## Useful scripts

- `npm test` — unit tests (vitest); excludes `frontend/**`
- `npm run coverage` — unit tests + coverage report; this is what CI runs (use `npm test` locally for a faster feedback loop)
- `cd frontend && npm test` — frontend component tests (vitest + jsdom)
- `npm run smoke` — end-to-end smoke test: spawns real foreman + worker and asserts they connect
- `npm run test:worker-exit` — integration test verifying the worker process exits cleanly after `/exit`
- `npm run test:browser` — Playwright browser tests for the admin dashboard (requires `npm run build` first)
- `npm run lint` — ESLint
- `npx tsc --noEmit` — type check

All six run in CI on every PR (coverage, frontend tests, browser tests, lint, type check, worker-exit).

## Releases

To publish a new version to npm, bump the version in a PR, then tag the merge commit on main — CI handles the rest:

```
# on a branch (e.g. bump-X.Y.Z), then open a PR
npm version patch --no-git-tag-version   # or minor / major
git commit -am "X.Y.Z"

# after the PR merges
git checkout main && git pull
git tag vX.Y.Z && git push --tags
```

`.github/workflows/publish.yml` triggers on `v*` tags, builds the frontend, and publishes to npm via OIDC trusted publishing.

## Database

Supabase (hosted Postgres). Migrations live in `supabase/migrations/`. After adding a migration, `src/database.types.ts` is regenerated automatically by CI (`.github/workflows/regen-db-types.yml`) and committed back to the PR branch. To regenerate locally:

```
npx supabase gen types typescript > src/database.types.ts   # Supabase CLI v3: local stack by default
```

Most tests run without Supabase. DB tests (`db.*.test.ts`, `pipeline.test.ts`) require `npx supabase start`.

**Supabase CLI version** is pinned by the `supabase` devDependency. Workflows install it via the local composite action `.github/actions/setup-supabase-cli`, which reads the exact version from `package-lock.json` and passes it to `supabase/setup-cli`, so Dependabot upgrades the CLI the same way it upgrades other packages. Never use `version: latest` (`tests/workflows.supabase-cli.test.ts` enforces this). Run `npx supabase` locally to use the same version as CI.

## Type system

See **`docs/type-system.md`** for the full design. In brief: one server model class per concept, one `Wire.*` interface per concept in `shared/wire.ts` (imported as `import * as Wire from "../../shared/wire.js"`). Prefer a single wire type with optional fields over multiple types for the same concept.

## Key conventions

- **Output in agent/worker code**: use `display.print(...)` on an injected `display: WorkerDisplay` instance — it routes through the status-bar-aware renderer so messages don't corrupt the TUI. `WorkerDisplay` interface is defined in `controllers/worker-controller.ts`. When calling `display.startBar()`, always call `display.stopBar()` in a `finally` block so the bar is cleared even if the surrounding code throws — leaving it active causes subsequent console output to visually concatenate with the bar text.
- **Measuring terminal width**: use `stringWidth()` from `string-width` (it ignores ANSI codes and counts wide characters such as CJK and emoji as two columns), never `.length` or a code-point count.
- **Verbose output**: gate detailed output (full paths, URLs, diagnostic info) behind `settings.verbose` (read from the `Settings` model, which is seeded from `config.verbose` at startup). Controllers that need it accept `{ verbose: boolean }` — `Settings` satisfies this interface since it has a `verbose` getter, and reading from listeners fires at event time so runtime changes apply immediately. Never print credentials or tokens even in verbose mode; mask them (e.g. `[token]`) in any displayed URL.
- **Worker state model**: `WorkerController` has three explicit states — stopped (REPL prompt `>`), waiting (connected, no task), and active (task assigned). `_deactivate()` is the canonical entry for the stopped state — every deactivation path (`stop()`, fatal `foreman_error`) must call it; it sets `_isActive`, `workerModeActive`, `connectionStatus`, and `reconnectAt` atomically. `_setIdleState()` is the canonical entry point for the waiting state — every code path that enters waiting must call it; `transitionToIdle()` wraps it for reconnect paths that also need connection setup. The waiting state has two sub-states tracked by `_isReserved`: ready (auto-assignable, status bar shows "waiting for task") and reserved (not auto-assignable, status bar shows "no current task"). The `workerReady` field on `AgentStatus` carries this distinction to the renderer. The foreman keeps reserved state only in memory, so the worker owns it: a reserved worker (including one that sent `claim_task`, even if the claim failed, or one that sent `task_complete` and is showing the post-task picker) reconnects with `worker_hello { status: "reserved" }` until `worker_ready` or a task assignment clears it. `WorkspaceController` registers all event listeners once in the constructor; do not add `workspace.on(…)` calls anywhere else.
- **Clean workspace before a task**: a clean workspace (on main, up to date, installed) is a precondition of taking a task, not a side effect of completing one. `Workspace.prepare(signal)` is the one repeatable operation (clones if there's no checkout, otherwise fetch/checkout/reset/clean/install, falling back to a re-clone via `create()`); re-running it after a cancel or failure converges. The worker prepares the workspace (asking before discarding unsaved work, ^C cancels) before `worker_ready`, before a claim, and before a newly assigned task's first prompt, and skips it while the workspace is known clean. If preparing is declined, cancelled or fails, the worker stays reserved and `/worker:start` or `/worker:claim` tries again. Completing a task asks about unsaved work once, before `task_complete` (declining keeps the task); the reset after it can't un-complete the task. `WorkspaceController` remembers an agreed discard as a `Workspace.snapshot()` (HEAD, upstream and file contents), so a later reset or removal (e.g. after "Stop working for now" or "Exit") doesn't ask again unless the workspace has changed since. Preparations triggered by foreman messages (`hello_ack { cancelled }`, a task assigned while the workspace isn't clean) are requested via `requestPrepare()` and run by the routing loop in `index.ts` (`runPendingPrepare()`) before it takes prompts, so the confirmation and ^C reach them; `takeNextPrompt()` returns nothing until then.
- **Keyboard rules**: `^C`/`^D` at a visible prompt (states 1, 3-at-prompt, or 2-reserved) = quit — calls `stop()` (with task-quit confirmation if active) then attempts exit on `^D`/`/exit`. Exit may be cancelled: if a workspace exists with uncommitted or unpushed work the user hasn't already agreed to discard, the user is prompted; choosing "No, cancel" returns to the REPL prompt without exiting. `^C` with no visible prompt (state 3 running a query) = interrupt. `^C` while worker mode is connecting (before the first `hello_ack`) = cancel the start: sends `worker_goodbye`, closes the socket, and returns to the REPL without reserving. `^C` with no visible prompt (state 2 waiting, `ask("")`) = reserve — calls `workerController.reserve()`, sends `worker_reserved` to foreman, transitions to a visible prompt so the user can `/worker:claim`. `^D` with no visible prompt (state 2, `ask("")`) = no-op. `^C` while `/worker:start` creates the workspace (git clone + npm install) = cancel the start: kills the child process, removes the partial checkout, and returns to the REPL without connecting; likewise during `/workspace:create`. `^C` while preparing the workspace (resetting it before the worker becomes ready or claims, or `/workspace:reset`) = cancel it; the worker stays reserved, and a task completed just before stays complete. Long-running steps started from a command should listen for ^C (raw mode means it arrives as a `\x03` byte on stdin, not SIGINT) via `onCtrlC`/`withCtrlCAbort` in `views/interrupt.ts`, and stop promptly.
- **Pickers opened from SDK callbacks** (hooks, `canUseTool`): always pass the callback's `signal` to the `Picker` method. The SDK aborts it when it stops waiting (e.g. hook timeout), and the picker then tears itself down (`PickerAbortedError`). Without it, the picker stays subscribed to stdin invisibly and swallows later keystrokes. On abort, don't abort the query: the SDK has already moved on.
- **Real-time UIs**: prefer event-based designs — a model holds state and emits on change; the UI subscribes once rather than scattering manual refresh calls.
- **Pass model objects, not IDs**: controllers look up model objects from wire message IDs first, then pass the objects to helpers.
- **Peer-only dependencies**: when Dependabot regenerates a lockfile it drops packages marked both `peer` and `optional` — the native bindings of anything installed only to satisfy a peer dependency. That's why `vite` (vitest's peer) is a direct devDependency. `tests/package-lock.test.ts` fails if any such entry appears; fix it by adding the peer-installed parent as a direct dependency.
- **Wire types**: all live in `shared/wire.ts`, imported as `import * as Wire from "../../shared/wire.js"`.
- **Tests**: the DB is initialised globally with an in-memory shim (`tests/setup.ts`). Helper utilities live in `tests/helpers/` — look there for seed functions, repo/task factories, and reset helpers. Repos start as `"new"`; call `repo.activate()` before any test that expects task assignment. **Display/TUI tests** should assert on stdout output (behavioral), not on internal state; for output that moves the cursor (redraws, wrapping), feed stdout into `tests/helpers/virtual-terminal.ts` and assert on the resulting screen (its `resize(cols, "reflow" | "truncate")` models both ways terminals handle a width change). Components that redraw in place (pickers, `ask()`, status bars) must redraw on `resize`; since terminals differ on reflow, they erase from the higher of the old-width and new-width cursor rows. Tests that construct a `Display` or `BrunelAgent` and mock `process.exit` must clean up afterward (e.g. in `afterEach`): call `agent.dispose()` for a `BrunelAgent` (removes its SIGINT/SIGTERM handlers and disposes the display) or `display.dispose()` for a bare `Display`. Otherwise the status bar keeps rendering to stdout and signal handlers accumulate (`MaxListenersExceededWarning`) during later tests. Likewise, foreman `WorkerController` registers a listener on the static `TaskManager.events`; it is removed via `dispose()` when `ForemanWss`'s WebSocket server closes, so tests should close the wss. **Fire-and-forget DB operations** use `vi.waitFor(...)` rather than fixed timeouts — fixed delays are flaky under coverage instrumentation. A negative assertion (`not.toContain`, `toBeNull`) passes at once inside `vi.waitFor`, before the write lands. So first wait for a positive sign that the write has landed (e.g. the row's final status), then assert the negative once. **WebSocket protocol tests**: a `ready` `worker_hello` gets `hello_ack` *before* any `task_assigned`, so buffer messages with a queue (see `makeQueue` / `helloAndAwaitAssignment` in `foreman.websocket.test.ts`) rather than assuming the first message is the assignment. To assert that *no* message was sent, don't race against a fixed timeout: wait for the foreman's post-message `assignWork` pass to finish, then do a ping/pong round trip, and assert on the full list of received messages (see `spyOnNextAssignPass` / `roundTrip` / `collectMessages`). When the work isn't triggered by a worker message (a webhook, `reconcile()`), await the call that triggers it (e.g. `handleEvent()`) before the round trip. Never sleep as a stand-in for "the foreman has processed this": to know a worker message has been *handled*, await its `assignWork` pass (`spyOnNextAssignPass`); to know the foreman has *received* earlier messages (e.g. so they're queued behind a gated handler), do a `roundTrip`, since the ping arrives after them.
- **Browser tests**: the server is shared across all tests — use unique issue numbers rather than resetting server state. Test helper endpoints (`/test/*`) must await async side effects before responding. The in-memory DB shim (`tests/helpers/memory-db.ts`) is generic — it works for any table and needs no changes when the schema evolves. When adding a new table with `NOT NULL DEFAULT` columns that models read, add an entry to `columnDefaultFns` in `memory-db.ts` so the shim mirrors those defaults. **Do not link a GitHub App installation to `owner/repo`** (the shared test repo) — once a repo has `installationId` set, `GithubClient` switches to App token auth for all API calls (including `fetchNativeBlockers`); without `appId`/`appPrivateKey` configured, this silently prevents `deps_loaded` from firing and breaks task-assignment tests. Use a dedicated fresh repo for any test that needs installation data (via the `/test/link-installation` endpoint).
- **DB test isolation**: `db.*.test.ts` and `pipeline.test.ts` run in parallel against the same Supabase instance. `pipeline.test.ts` owns `task_id` values `"42"`, `"55"`, `"70"`, `"91"`, `"92"`, `"100"` and `worker_id` values `"w1"`, `"w2"`, `"w-reclaim"`, `"w-blocked"`, `"w-pr"` — avoid those in `db.*.test.ts` to prevent row-count contamination. Prefer a `"db-"` prefix (e.g. `"db-w1"`, `"db-filter-42"`) for identifiers unique to `db.*.test.ts`. Scope `beforeEach` cleanups to rows this file owns (by `worker_id`, `delivery_id`, etc.) rather than blanket-deleting entire tables.
