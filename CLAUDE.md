# brunel

A GitHub-driven autonomous agent. Labels a GitHub issue `brunel:ready` → the foreman picks it up, assigns it to a worker → the worker runs a Claude Agent SDK loop and reports completion when finished.

## About this file

CLAUDE.md is loaded into every session, so it holds only what is needed to get oriented: project structure, the rules a change must not break, and workflows. It should **not** document individual file APIs, method signatures, or implementation details (those belong in the code), nor walk through how a feature behaves case by case (that belongs in `docs/`).

Before adding something here, ask: would a future change be likely to break something without it? If so, state the rule in a sentence or two. A description of behaviour, or a record of what a fix did, goes in the relevant doc below, or stays in the code and the PR.

Detailed references. Read the relevant one before working in that area:

- **`docs/protocol.md`** — before changing wire messages, the handshake, worker auth, bot credentials, claims, or disconnect handling
- **`docs/worker-lifecycle.md`** — before changing worker states, `^C`/keyboard handling, or workspace preparation
- **`docs/testing.md`** — before writing or fixing tests, especially WebSocket, TUI, browser or DB tests
- **`docs/type-system.md`** — before adding models or wire types

When making a change, check whether it affects anything documented here or in those docs, and update them in the same PR.

## Architecture

Two independent processes: **foreman** (server) and **worker** (agent). They communicate over WebSocket. The foreman has **zero imports from agent code** — `src/agent/` belongs entirely to the worker side.

### Foreman (`src/foreman/`)

MVC structure. Models own state; controllers handle external inputs.

- **Models** (`models/`) — `ActiveRecord` is the abstract base class. `Task`, `WebhookEvent`, `ForemanMessage`, `Repo`, `Worker`, and `Installation` are the main DB-backed models. `TaskManager` owns ephemeral in-memory state (branch mappings, blocker state) and encapsulates all issue/PR event lifecycle logic — one instance per repo, managed via a static registry. `Installation` represents a GitHub App installation; a repo's `installationId` is null when the App is not in use. `Worker` tracks both in-memory (connected) and DB-persisted state; use the registry for live connections, `Worker.get()` for DB lookups. Cross-table concerns (e.g. `activity-log.ts`, which merges webhook events and foreman messages for the dashboard) get their own module rather than living on either model class.
- **Servers** (`servers/`) — `http-server.ts` handles webhooks + REST + SPA (uses `ApiController` for API routes). `wss.ts` is a thin WebSocket transport layer that composes `WorkerController`, `WebhookController`, and `WorkerMessenger`. `admin-ws.ts` broadcasts state snapshots and log events to the admin dashboard.
- **Controllers** (`controllers/`) — `WorkerController` owns all worker message business logic (hello handshakes, task assignment, reconnect, claim); `WebhookController` owns webhook routing; `InstallationsController` handles GitHub App installation events. Both of the first two dispatch by naming convention: worker message `foo_bar` → `handleFooBar`, webhook event `foo_bar` → `routeFooBarEvent`. `WorkerMessenger` is the outbound send infrastructure (analogous to a renderer): all messages sent to workers go through it so it can log and broadcast to the admin dashboard. Comments and reviews posted by the App's own bot (i.e. by the agent) are logged but never forwarded or replayed to the worker. `ForemanMessage.log` masks credentials before they reach the DB; a new credential field on the wire must be masked there too.
- **Clients** (`clients/`) — `db-client.ts` wires the shared Supabase client. `GithubClient` supports two auth modes: personal-token and App installation token (auto-mints a short-lived token). Callers with an `Installation` record should use the installation auth mode.

### Agent/Worker (`src/agent/`)

A unified REPL + worker loop. `index.ts` is the composition root; `AgentController` handles running queries via the Claude SDK.

**Worker mode is human-supervised, not fully autonomous.** A human is always present at the terminal: they can type prompts, run slash commands, interrupt queries, and respond to confirmation dialogs. The foreman assigns tasks and sends prompts automatically, but the worker does not run unattended. Design accordingly — don't route around the human or assume no one is watching the console.

Follows MVC with three subdirectories:

- **Models** (`models/`) — `Workspace` (git/npm workspace management), `Settings` (runtime-settable preferences, seeded from config at startup, then owned by settings for runtime changes), `QueryStats` (token usage/turn counts and API cost from SDK messages), `GithubAppAuth` (bot credentials for the current task; see `docs/protocol.md`), `AgentStatus` (pure state model for worker status — emits `"change"` on updates, subscribed to by `Display` for reactive redraws)
- **Views** (`views/`) — `Display` (TUI terminal I/O — the single doorway to stdout), `LiveRegion` (owned by `Display`: the single owner of the bottom of the screen, including the prompt, suggestions, pickers and status bars, and the only code that moves the cursor, erases or handles resize), `Renderer` (pure string producers, no I/O), `Input` (readline-based REPL: state and keystrokes, rendered as layers of the `LiveRegion`), `Picker` (arrow-key menus, and `readSecret()` for hidden input such as a pasted token: state and keystrokes, rendered as the `LiveRegion`'s picker layer), `interrupt.ts` (`Foreground`, the single owner of ^C while a command or query runs; `CancelledError`; `readKeys` for prompts and pickers), `style.ts` (terminal color/style constants), `text-layout.ts` (pure terminal text measurement and layout), `paste-decoder.ts` (`PasteDecoder`, which splits raw stdin into typed keys and bracketed pastes; every view that reads keys decodes through it, so a paste is never taken as keystrokes)
- **Controllers** (`controllers/`) — `AgentController` (runs queries), `WorkerController` (consolidated worker mode lifecycle: WebSocket protocol, task state, reconnect/heartbeat, `/worker:*` commands), `WorkspaceController` (workspace lifecycle + `/workspace:*` slash commands), `CommandRegistry`/`CommandController` (slash command registration and dispatch; commands registered with `canRunFromArgs: true` can also be invoked directly from CLI args, e.g. `brunel worker:start`), `SettingsController` (all `/settings:*` commands and the `/settings` overview picker)

### Shared

- `src/` root — `config.ts` (unified config loader with `getConfig()` singleton; also parses a command name from positional CLI args), `wire.ts` (re-exports from `shared/wire.ts`)
- `shared/` — utilities needed by both Node backend and Vite frontend: `wire.ts` (wire protocol types and `PROTOCOL_VERSION`), `formatters.ts` (pure data-to-string helpers)

### Bundled skills (`.claude-plugin/`)

A Claude Code local plugin bundled with the npm package. `AgentController.runQuery()` loads it via the `plugins` SDK option so every worker session gets these skills automatically, without any user setup. Skills are in `.claude-plugin/skills/` (one subdirectory per skill, each with a `SKILL.md`). The plugin path is resolved at runtime relative to `agent-controller.ts` using `import.meta.url`. When adding or updating a skill, edit the file in `.claude-plugin/skills/` directly.

## Task lifecycle

Status is **derived from timestamps**, not stored: `completedAt` → complete, `issueClosedAt` → closed, `prMergedAt` → merged, `workerId` → assigned, `prNumber` → pushed, open blockers → blocked, else → pending.

**Tasks are always repo-scoped.** `taskId` is the issue number, so it is only unique within a repo; the `tasks` primary key is `(repo_id, task_id)`. `Task.get()` is disabled — look tasks up with `Task.getByRepoTaskId(repoId, taskId)` (or `repo.getTask(taskId)`), and filter any task-related query (events, messages) by `repo_id` as well as `task_id`. On the wire, `taskId` stays repo-relative (a worker only ever deals with its own repo). Dashboard task URLs are `/repos/:owner/:repo/tasks/:id` (API: `/api/repos/:owner/:repo/tasks/:id[/events]`).

`Task.upsert()` intentionally does not overwrite status fields on conflict, so re-syncing at startup never clobbers existing assignments.

`Repo.activate()` (App install, lazy org activation, or `activate_repo`) also creates the task label on the GitHub repo, so users never have to create it by hand. Label-creation failures are logged and never block activation.

Task assignment is **repo-scoped**: `TaskManager.tryAssignWork()` only assigns a task to a worker if (a) the worker's repo status is `"active"` and (b) the task's `repoId` matches the worker's repo. Workers from inactive or mismatched repos are silently skipped. Reconnect is scoped the same way: `handleAssignedHello` resolves the claimed `taskId` within the worker's own repo, so a worker can never resume a same-numbered task from another repo.

## Worker/Foreman protocol

Full reference: **`docs/protocol.md`**. The essentials:

- **Hello**: every `worker_hello` carries `repo`, `version` and `protocolVersion`. The foreman resolves the repo, so every registered `Worker` always has a `Repo`. A missing repo or an incompatible `protocolVersion` is a fatal error.
- **Additive changes use capabilities, not version bumps**: a worker lists optional features in `capabilities` on its hello, and the foreman only uses a feature with workers that advertise it. Bump `PROTOCOL_VERSION` only for incompatible changes.
- **Auth**: a GitHub token (preferred; needs the App installed on the repo or its org, and the user to have push access), falling back to the shared `workerSecret`.
- **Acting as the bot**: a worker that advertises `github_app_auth` gets a short-lived, repo-scoped installation token (`githubAuth`) with each task, and its git and `gh` act as the App's bot for that task. REPL mode, repos without the App, and older workers use the user's own credentials. The bot token is the only credential ever written into a workspace's git config; never write the user's token there (git uses the user's own credential helper instead).
- **`hello_ack`** answers every hello before any task is sent, with one of four statuses: `ready` (available for auto-assignment), `reserved` (registered but not auto-assignable), `assigned` (reconnection accepted, resume the task), `cancelled` (task was taken or completed; reset and become idle). It also carries `repoStatus`; the user must activate a `"new"` repo before it gets tasks.
- **State changes while connected**: `task_complete` (always leaves the worker `reserved`), `worker_ready` (reserved → ready), `worker_reserved` (ready → reserved).
- **Claims**: `claim_task` assigns a specific task to a reserved worker. Taking a task from another *connected* worker needs `--force`; taking over a crashed worker's task does not.
- **Connectivity is derived from the socket, never stored**: `isConnected` reads the socket's `readyState`. All cleanup of a gone worker goes through one idempotent routine, `WorkerController.workerGone()`; don't add separate disconnect bookkeeping.
- **Errors**: `foreman_error { fatal: true }` makes the worker stop reconnecting and return to the REPL. Auth failures at hello go to `auth_recovery` workers as non-fatal errors with a `code`, so a GitHub outage or a bad/missing token never ends the session (a rejected or missing token pauses the worker until the user runs `gh auth login` or pastes a token with `/worker:token`; a rejected env/config token gives way to `gh`'s login); lack of push access, and GitHub errors that retrying can't fix, stay fatal.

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
- `npm run coverage` — unit tests + coverage report; this is what CI runs, and in CI it fails if coverage drops below the thresholds in `vitest.config.ts` (see "Coverage thresholds" in `docs/testing.md`; use `npm test` locally for a faster feedback loop)
- `cd frontend && npm test` — frontend component tests (vitest + jsdom)
- `npm run smoke` — end-to-end smoke test: spawns real foreman + worker and asserts they connect
- `npm run test:worker-exit` — integration test verifying the worker process exits cleanly after `/exit`
- `npm run test:browser` — Playwright browser tests for the admin dashboard (requires `npm run build` first)
- `npm run lint` — ESLint (`src/` and `tests/`; tests use a relaxed rule set that allows `any`)
- `npx tsc --noEmit` — type check (`src/`, `shared/` and `tests/`)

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

Most tests run without Supabase. DB tests (`db.*.test.ts`, `pipeline.test.ts`) require `npx supabase start`; without it they are skipped locally but fail in CI. Wrap a DB test file's tests and hooks in `describeDb()`.

**Supabase CLI version** is pinned by the `supabase` devDependency. Workflows install it via the local composite action `.github/actions/setup-supabase-cli`, which reads the exact version from `package-lock.json` and passes it to `supabase/setup-cli`, so Dependabot upgrades the CLI the same way it upgrades other packages. Never use `version: latest` (`tests/workflows.supabase-cli.test.ts` enforces this). Run `npx supabase` locally to use the same version as CI.

**Postgres version**: `[db] major_version` in `supabase/config.toml` must match the hosted Supabase project, so local and CI DB tests run on production's Postgres. Hosted major upgrades are manual (dashboard) and Dependabot can't see them, so whenever the hosted database is upgraded, update `major_version` and `HOSTED_MAJOR_VERSION` in `tests/supabase-config.test.ts` in the same PR. Changing it means existing local DBs must be recreated once with `npx supabase stop --no-backup` (wipes local data).

## Type system

See **`docs/type-system.md`** for the full design. In brief: one server model class per concept, one `Wire.*` interface per concept in `shared/wire.ts` (imported as `import * as Wire from "../../shared/wire.js"`). Prefer a single wire type with optional fields over multiple types for the same concept.

## Key conventions

- **Output in agent/worker code**: use `display.print(...)` on an injected `display: WorkerDisplay` instance — it prints above the live region so messages don't corrupt the TUI. `WorkerDisplay` interface is defined in `controllers/worker-controller.ts`. Only `Display` and `LiveRegion` write to stdout or emit cursor-movement, erase or mode escapes (`tests/terminal-doorway.test.ts` enforces this; colour/style codes are fine anywhere). Something that redraws in place is state plus a render function registered as a `LiveRegion` layer (`setLayer`), which returns a frame and asks the region to `redraw()`; it never writes or handles `resize` itself. When calling `display.startBar()`, always call `display.stopBar()` in a `finally` block so the bar is cleared even if the surrounding code throws — leaving it active causes subsequent console output to visually concatenate with the bar text.
- **Measuring terminal width**: use the functions in `src/agent/views/text-layout.ts` (width, padding, truncation, wrapping, row/cursor layout, and grapheme boundaries for cursor movement), never `.length` or a code-point count. They ignore ANSI codes, count wide characters such as CJK and emoji as two columns, and never split a grapheme; don't write another copy of this logic in a view.
- **Verbose output**: gate detailed output (full paths, URLs, diagnostic info) behind `settings.verbose` (read from the `Settings` model, which is seeded from `config.verbose` at startup). Controllers that need it accept `{ verbose: boolean }` — `Settings` satisfies this interface since it has a `verbose` getter, and reading from listeners fires at event time so runtime changes apply immediately. Never print credentials or tokens even in verbose mode; mask them (e.g. `[token]`) in any displayed URL.
- **Worker state model** (reference: `docs/worker-lifecycle.md`): `WorkerController` has three explicit states — stopped (REPL prompt `>`), waiting (connected, no task; either ready or reserved), and active (task assigned). Each has one canonical entry point: every deactivation path must call `_deactivate()`, and every code path that enters waiting must call `_setIdleState()` (`transitionToIdle()` wraps it for reconnect paths). The foreman keeps reserved state only in memory, so the worker owns it: a reserved worker reconnects with `worker_hello { status: "reserved" }` until `worker_ready` or a task assignment clears it.
- **Workspace listeners are registered once**: `WorkspaceController` registers all event listeners in its constructor; do not add `workspace.on(…)` calls anywhere else.
- **Clean workspace before a task**: a clean workspace (on main, up to date, installed) is a precondition of taking a task, not a side effect of completing one. `Workspace.prepare(signal)` is the one repeatable operation that gets there; re-running it after a cancel or failure converges. Preparations triggered by foreman messages are requested via `requestPrepare()` and run by the routing loop, so the confirmation and ^C reach them.
- **^C has one owner**: stdin is in raw mode, so ^C arrives as a `\x03` byte, not SIGINT, and exactly one thing acts on each ^C. Prompts and pickers read keys via `readKeys` and handle ^C themselves; every command, query and workspace preparation runs inside `Foreground.run()`, which aborts that operation's `AbortSignal`. Never add a stdin listener of your own. Command handlers receive the signal as their second argument (`(args, signal)`): pass it down to anything slow. Cancellation is reported one way, as `CancelledError`, and is decided by the error, never by whether the signal aborted; translate a cancellation into `CancelledError` once, where it arises, and otherwise just throw: don't catch an error to report it, since the routing loop reports every foreground operation's failure in one place. What `^C`/`^D` do in each worker state is tabulated in `docs/worker-lifecycle.md`.
- **Pickers opened from SDK callbacks** (hooks, `canUseTool`): always pass the callback's `signal` to the `Picker` method. The SDK aborts it when it stops waiting (e.g. hook timeout), and the picker then tears itself down (`PickerAbortedError`). Without it, the picker stays subscribed to stdin invisibly and swallows later keystrokes. On abort, don't abort the query: the SDK has already moved on.
- **Real-time UIs**: prefer event-based designs — a model holds state and emits on change; the UI subscribes once rather than scattering manual refresh calls.
- **Pass model objects, not IDs**: controllers look up model objects from wire message IDs first, then pass the objects to helpers.
- **Peer-only dependencies**: when Dependabot regenerates a lockfile it drops packages marked both `peer` and `optional` — the native bindings of anything installed only to satisfy a peer dependency. That's why `vite` (vitest's peer) is a direct devDependency. `tests/package-lock.test.ts` fails if any such entry appears; fix it by adding the peer-installed parent as a direct dependency.
- **Wire types**: all live in `shared/wire.ts`, imported as `import * as Wire from "../../shared/wire.js"`.
- **Tests** (reference: `docs/testing.md`):
  - Application output (`console.*` and direct stdout/stderr writes) from passing tests is hidden; a failing test's output is still shown. Set `BRUNEL_TEST_LOGS=1` to see it all (see "Test output" in `docs/testing.md`).
  - The DB is initialised globally with an in-memory shim (`tests/setup.ts`); all shared test helpers (seed functions, factories, waits, WebSocket clients, fake stdin, output capture) live in `tests/helpers/`, listed in `docs/testing.md`. Import them rather than redefining a local copy. Repos start as `"new"`; call `repo.activate()` before any test that expects task assignment.
  - Unit tests never touch the real network: `tests/setup.ts` fails any test that fetches a non-local host. Stub the GitHub calls a test triggers (e.g. `stubGithubIssues()` in `tests/helpers/github.ts`).
  - Never sleep to wait for work; the `brunel/no-fixed-sleeps` ESLint rule fails lint if a test does. Await a real signal instead: `vi.waitFor(...)` or the spy-based waits in `tests/helpers/`.
  - A negative assertion passes at once inside `vi.waitFor`, before the write lands. First wait for a positive sign, then assert the negative once.
  - A `ready` `worker_hello` gets `hello_ack` *before* any `task_assigned`: buffer messages with a queue rather than assuming the first message is the assignment.
  - Display/TUI tests assert on what ends up on a virtual-terminal screen (`captureScreen()` in `tests/helpers/screen.ts`), not on escape sequences or internal state such as a `LiveRegion`'s layers. Resize is handled once, by `LiveRegion`: test a component's resize behaviour through the screen, not by giving it a `resize` listener. Dispose any `Display` or `BrunelAgent` a test constructs, and close any wss.
  - Browser tests share one server: use unique issue numbers, and never link a GitHub App installation to the shared `owner/repo`. Their shared helpers (server address, webhook and `/test/*` calls, next-page matching) live in `tests/browser/`, not `tests/helpers/`.
  - DB tests share one Supabase instance: use `"db-"`-prefixed identifiers and scope cleanups to rows the file owns.
