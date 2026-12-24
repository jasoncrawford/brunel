# Worker/foreman protocol

How the worker and the foreman talk over the WebSocket: the handshake, authentication, bot credentials, state transitions, claims, and what happens when a worker disappears. Read this before changing wire messages or any of those flows. `CLAUDE.md` carries only a summary; this is the reference. Wire types live in `shared/wire.ts` (see `docs/type-system.md`).

## Connection handling

`wss.ts` is a thin transport layer: ping/pong, upgrade, connect/disconnect. Each connection's messages and its close are handled strictly one at a time, in order, so a goodbye or close can't overtake an in-flight hello. On each ping tick it triggers `WorkerController.sweep()` of gone workers (see [Disconnects](#disconnects)).

## `worker_hello`

Every `worker_hello` includes a `repo` field (owner/name parsed from `git remote get-url origin`), a `version` string (package version), and a `protocolVersion` integer. It may also include `capabilities` (`Wire.WorkerCapability[]`): optional features the worker supports, for additive protocol changes that don't warrant a `PROTOCOL_VERSION` bump. The foreman keeps them on the in-memory `Worker` and only uses a feature with workers that advertise it. The foreman resolves the repo to a `Repo` via `Repo.findOrCreate()` and stores it on the `Worker` — every registered Worker always has a `Repo`. Missing or unresolvable repo is a fatal error (the worker also checks locally and refuses to start worker mode if it can't detect a repo, so this normally isn't reached). An incompatible `protocolVersion` is also a fatal error ("your worker is too old, please update"). `version` and `protocolVersion` are recorded in the `workers` table on each connection.

## Authentication

**Worker authentication** uses one of two paths, evaluated after repo resolution:
- **GitHub token auth** (preferred): if `worker_hello` carries a `githubToken` and the App is configured (`appId` + `appPrivateKey`), the foreman checks for a repo installation. If the repo has no `installationId`, the foreman checks for an org-level `Installation` whose `accountLogin` matches the repo owner (lazy activation for org installs). If one is found, the repo is linked, activated, and tasks are seeded before auth proceeds. If no installation exists at any level, the foreman sends a fatal `foreman_error` directing the user to install the App. If an installation is found, the foreman calls `GET /user` with the worker token to get the login, then `GET /repos/.../collaborators/{login}/permission` with a minted installation token. Workers without `push` or `admin` receive a fatal `foreman_error`.
- **Worker secret fallback**: if `githubToken` is absent or the App is not configured, the foreman falls back to comparing `msg.workerSecret` against `config.workerSecret` (no-op when neither is set). If the worker sent no token and the App is configured, a mismatch is reported as a missing token ("run `gh auth login`"), not as an invalid secret.

The worker resolves its token (config/env, else `gh auth token` with a timeout) afresh for every hello, so a token refreshed with `gh auth login` is picked up on the next connect.

### Recovering from auth failures

A worker that advertises the `auth_recovery` capability gets auth failures at hello as a **non-fatal** `foreman_error` with a `code` (`Wire.AuthErrorCode`); older workers get the same failures as fatal errors. The foreman doesn't register the worker in either case.

| `code` | Cause | Worker |
|---|---|---|
| `auth_unavailable` | GitHub or the network failed while checking the token: a network error, a 5xx or a rate limit (a 429, or a 403 with `x-ratelimit-remaining: 0` or `retry-after`) from `GET /user`, minting the foreman's installation token, or the permission check | Closes the socket and reconnects with the normal backoff. Like a WebSocket error, it is printed only for the first failure since the last `hello_ack`, so retries during an outage don't fill the screen (the status bar shows the connection state). |
| `auth_rejected` | `GET /user` returned 401 | Marks the token rejected (`GithubToken.reject()`), so a rejected config/env token gives way to `gh auth token`. The first time since the last `hello_ack`, reconnects at once with a freshly resolved token; after that, pauses. |
| `auth_missing` | No token, the App is configured, and the worker secret doesn't match | Pauses. |

While paused, the worker is disconnected but keeps its task, workspace and conversation (a running query is not aborted), and the pause message and status bar offer two fixes, neither of which needs a restart:

- **`gh auth login`** in another terminal. The worker checks for a new token every few seconds and reconnects with a normal hello (e.g. `assigned`, resuming the task) once it finds a token different from the one that was rejected; `/worker:reconnect` checks at once. Because a rejected `GITHUB_TOKEN`/`GH_TOKEN`/config token is set aside in favour of `gh auth token` (which runs with those variables removed from its environment, so it reports `gh`'s own login), this works for users whose token comes from the environment too. `reject()` also removes `GITHUB_TOKEN`/`GH_TOKEN` from brunel's own environment when they hold the rejected token (including one put there by `/worker:token`), so the `gh` and git the agent runs as the user fall back to `gh`'s login as well, rather than failing with the rejected token.
- **`/worker:token`**, which reads a token at a hidden prompt (`Picker.readSecret()`: only a dot per character is drawn, and the prompt is erased when it ends) and reconnects with it at once. The token is held in memory only (`GithubToken.set()`), and also put in brunel's own `GITHUB_TOKEN` (and `GH_TOKEN`, if set) so `gh` run by the agent as the user picks it up; bot-mode queries strip both, so it doesn't affect them. The command tells the user to update their shell profile as well. It works whether or not the worker is paused (or in worker mode at all): when not paused, the token is used from the next hello. It refuses a token given as an argument, so the token never reaches input history.

Meanwhile the worker reads as disconnected to the foreman, like any dropped worker. A real lack of push access, a repo without the App installed, and any other GitHub error (e.g. a 404 because the App was uninstalled) stay fatal, since retrying can't fix them. Only `GET /user` (the user's token) can yield `auth_rejected`: any other error from the foreman's own calls (minting its installation token, the permission check), including a 401, is a foreman-side problem, reported without telling the user to log in again. The foreman's `auth_rejected`/`auth_missing` messages to `auth_recovery` workers state only the problem; older workers, for which the error is fatal, also get the fix.

## Acting as the bot

When a worker advertises the `github_app_auth` capability, authenticated with a GitHub token, and its repo has an App installation, the foreman mints a short-lived installation token (scoped to that one repo and the permissions the agent needs, intersected with what the installation grants) and sends it as `githubAuth` on `task_assigned` and on `hello_ack { assigned }`, along with the bot's and the supervising user's git identities. The worker's `GithubAppAuth` makes git and `gh` act as `<slug>[bot]` for that task: the token goes in the workspace's local git config and in a worker-owned `GH_CONFIG_DIR/hosts.yml` (both re-read on every invocation, so refreshes apply mid-query), and `GH_TOKEN`/`GITHUB_TOKEN` are stripped from the query env. The system prompt asks the agent to add a `Co-authored-by` trailer for the supervising user and a "Supervised by @login" line to PR bodies. The worker refreshes ~12 min before expiry, and when a Bash `PostToolUse` hook spots a GitHub auth failure, via `request_github_token` → `github_token { githubAuth | error }` (each refresh re-checks the user's push access; minting fails with a clear error if the installation lacks `contents`/`pull_requests` write). If minting fails at assignment, the foreman still assigns the task and follows with `github_token { error }`; the worker falls back to the user's credentials and shows a status-bar warning. A refresh that can't reach the foreman (the worker is disconnected, or the connection drops before the reply) is expected, not a failure: it prints nothing, sets no warning, and is retried; reconnecting to an assigned task brings fresh credentials on `hello_ack`. Credentials are cleared when the task ends or worker mode stops. REPL mode, repos without the App, and older workers that don't advertise `github_app_auth` always use the user's credentials (the foreman sends them neither `githubAuth` nor `github_token`). The bot token is the only credential a workspace's git config ever holds: otherwise the workspace is a plain clone and git uses the user's own credentials (`gh`'s credential helper, a keychain, etc.), so the user's token is never written to disk and `gh auth login`/`switch` take effect without restarting. The token the worker resolves (`GithubToken`: config/env, then `gh auth token`) is sent only as `worker_hello`'s `githubToken`. Leaving bot mode removes the bot's header and commit identity, as does `Workspace.prepare()` outside bot mode (which also cleans up the user-token header older versions wrote). A clone or fetch that fails for lack of credentials suggests `gh auth setup-git`. The same Bash hooks also watch for GitHub auth failures while the agent uses the user's own credentials (REPL mode, repos without the App, or after a failed mint). Brunel can't refresh those, so the user sees the fix (`gh auth login`, or `gh auth setup-git` if `gh` is logged in but git has no credentials), and the agent is told to stop and ask the user via AskUserQuestion rather than retry or work around it. The query keeps running, so once the user confirms the fix the agent re-runs the command.

## `hello_ack`

Every `worker_hello` gets a `hello_ack` with one of four statuses before any task is sent:
- `ready` — worker is free and available for auto-assignment
- `reserved` — worker is registered but NOT available for auto-assignment (it may send `claim_task` next, or it is a reserved worker reconnecting)
- `assigned` — reconnection accepted, worker may resume the in-progress task
- `cancelled` — task was taken or completed; worker should reset and become idle

### Repo activation

`hello_ack` also carries `repoStatus: "new" | "active"`. If `"new"`, the worker prompts the user to activate the repo. On confirmation the worker sends `activate_repo`; the foreman activates the repo, seeds tasks from open labeled issues, and replies with `repo_activated`. The worker then transitions to idle and normal task assignment proceeds. If the user declines activation, the worker exits worker mode and returns to the interactive REPL.

## State transitions

Worker state transitions happen via dedicated messages while the worker stays connected:
- `task_complete { nextState: "reserved" }` — complete a task; always sends `reserved` so the foreman holds the worker out of the auto-assignment pool while the post-task picker is showing. Pass `nextState: "reserved"` explicitly in the claim flow to skip the picker entirely.
- `worker_ready` — transition from `reserved` → `ready`; sent after the user confirms "wait for next task" in the picker, by `/worker:start` (or its alias `/worker:ready`), or immediately in non-interactive mode
- `worker_reserved` — transition from `ready` → `reserved` without disconnecting; sent when the user presses `^C` while waiting (no task), or while the worker prepares its workspace. The foreman ignores it from a worker that already holds a task

## Claiming a task

The `/worker:claim` command connects with `status: "reserved"` (no `claimTaskId` in the hello), receives `hello_ack { status: "reserved" }`, then sends `claim_task { taskId }` separately. The foreman replies with `task_assigned`, a non-fatal `foreman_error`, or — if `taskId` isn't a tracked task but matches an open GitHub issue (not a pull request, even though they share a number space) not labeled `brunel:ready` — `claim_task_importable { taskId, title }`. The worker prompts the user to confirm, then resends `claim_task { taskId, confirmImport: true }`; the foreman imports the issue as a task (via the same path as `issues/labeled`, regardless of its labels) and proceeds with the claim. `TaskManager.claimTask()` does this GitHub lookup/import itself and reports it via the `importable` field on a non-ok `ClaimOutcome`.

### Forced claims

A claim of a task assigned to another *connected* worker is rejected unless the user passes `--force` (`/worker:claim 512 --force`), which sends `claim_task { force: true }`. The foreman then assigns the task to the claimer, releases the displaced worker (reserved, so it isn't auto-assigned), and closes its socket. The displaced worker reconnects with an `assigned` hello for the task, gets `hello_ack { cancelled }` (task now owned by another worker), prepares its workspace (asking before discarding unsaved work), and becomes idle. This needs no protocol change, so it works with older workers. A `worker_goodbye` naming a task now owned by another worker doesn't revert it.

### Taking over a crashed worker's task

To take over a crashed worker's task, run `/worker:claim <taskId>` from a new worker: the dead worker reads as disconnected, so no `--force` is needed (this also works if the foreman has restarted since). The new worker starts the task in a fresh workspace and Claude session; any unpushed work in the dead worker's checkout is not carried over. Older workers may still send `worker_hello { status: "revive" }` (from the removed `/worker:revive`); the foreman rejects it with a fatal `foreman_error` pointing to `/worker:claim`, rather than registering a fresh worker under the dead worker's ID. This needs no `PROTOCOL_VERSION` bump.

## Disconnects

Worker connectivity is derived from the socket, never stored in memory: a registered `Worker` holds its socket, and `isConnected` / `status === "disconnected"` read its `readyState`, so a socket that closed without its close handler running already reads as disconnected (other workers can claim its task without `--force`, it is never picked for auto-assignment, and webhook events aren't forwarded to it). Cleanup goes through one idempotent routine, `WorkerController.workerGone()`: it keeps the worker (as disconnected) if it holds a task, removes it otherwise, and logs `worker_disconnected`. It runs on the socket's close event (ignored if the socket was already replaced), on any failed send (detected once in `WorkerMessenger.send`), and on each ping tick for every registered worker whose socket isn't open, so correctness doesn't depend on the close event. A disconnected worker is removed once its task is no longer its own: right away when another worker claims the task, and otherwise on the next ping tick once the task is complete, closed, merged or reassigned (if it later reconnects, it gets `hello_ack { cancelled }` as usual). One deliberate exception: if `task_assigned` can't be sent (the socket can close while the foreman prepares the assignment), the foreman also reverts the task, drops the worker, and reassigns, since the worker never learned of the task.

## Errors

If a catastrophic error occurs, the foreman sends `foreman_error` (`{ type, message, fatal, code? }`). `fatal: true` causes the worker to stop reconnecting and return to interactive REPL mode. A non-fatal error with a `code` is a recoverable auth failure (see [Recovering from auth failures](#recovering-from-auth-failures)); other non-fatal errors are just shown.
