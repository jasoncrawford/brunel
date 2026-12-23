# Testing guide

Patterns and pitfalls for writing tests in this repo. Read the relevant section before writing or fixing tests, especially WebSocket, TUI, browser or DB tests. `CLAUDE.md` carries only the headline rules; this is the reference. For which script runs which tests, see "Useful scripts" in `CLAUDE.md`.

## Setup and helpers

- The DB is initialised globally with an in-memory shim (`tests/setup.ts`).
- Shared helpers live in `tests/helpers/` (listed under "Shared helpers" below). Before writing a helper in a test file, check there; if a helper is needed by more than one file, add it there rather than copying it.
- Repos start as `"new"`; call `repo.activate()` before any test that expects task assignment.
- `Repo.activate()` creates the task label on the GitHub repo. `tests/setup.ts` stubs this GitHub call globally so activating a repo doesn't hit the network or consume fetch mocks.
- **No real network access.** `tests/setup.ts` replaces `fetch` with a guard (`tests/helpers/network-guard.ts`): a request to any host other than `localhost`/`127.0.0.1`/`::1` (the tests' own HTTP and WebSocket servers, and local Supabase) is rejected and fails the test that made it, even if the code under test catches the error. Stub every GitHub call a test triggers, either with `vi.stubGlobal("fetch", ...)` or by spying on `GithubClient` methods; `stubGithubIssues()` in `tests/helpers/github.ts` covers the issue and comment lookups made when a task is assigned or claimed. Then assert on the stubbed result, so a test can't quietly pass through an error path. `tests/setup.ts` also removes `GITHUB_TOKEN`, `GH_TOKEN`, `BRUNEL_GITHUB_TOKEN` and the enterprise token variables from the environment, so tests never pick up a developer's token.
- The in-memory DB shim (`tests/helpers/memory-db.ts`) is generic — it works for any table and needs no changes when the schema evolves. When adding a new table with `NOT NULL DEFAULT` columns that models read, add an entry to `columnDefaultFns` in `memory-db.ts` so the shim mirrors those defaults.

## Shared helpers

One definition of each, in `tests/helpers/`. Import from the module directly.

| Area | Module | Helpers |
|---|---|---|
| DB and models | `task.ts` | `resetDb`, `createTestRepo`, `createTestTaskManager`, `fakeRepo`, `seedRepoWithInstallation`, `seedWebhookEvent`, `seedWorker`, `seedTask`, `findTask` |
| | `db.ts` | `createTestSupabase` (real local Supabase, for `db.*` tests), `describeDb` (skipped without Supabase) |
| | `memory-db.ts` | the in-memory DB shim installed by `tests/setup.ts` |
| GitHub | `github.ts` | `stubGithubIssues`, `STUB_ISSUE_COMMENT`, `STUB_WIRE_COMMENT` |
| Waiting | `spy.ts` | `spyOnNextCall` (wait for a method's next call to settle) |
| | `wait.ts` | `waitUntil` (poll a predicate, yielding to the event loop) |
| Foreman servers | `server.ts` | `startServer` (listen on a free port, resolve with it), `stopServer` |
| WebSocket clients | `ws.ts` | `connectWorker` (optionally sending a hello on open), `makeQueue`, `nextMsg`, `collectMessages`, `send`, `closeClient`, `roundTrip`, `spyOnNextAssignPass`, `spyOnNextDepsLoadedAssignPass` |
| Worker | `worker.ts` | `spyOnNextMessageHandled`, `makeMockDisplay`, `makeMockWsFactory` |
| Commands | `commands.ts` | `registerTestCommands` |
| Keyboard input | `stdin.ts` | `withFakeStdin` (one test), `installFakeStdin` (`beforeEach`/`afterEach`) |
| Printed output | `output.ts` | `captureOutput` (stdout and `console.log` as one string), `captureConsole` (line by line), `stripAnsi` |
| Screen | `screen.ts`, `virtual-terminal.ts` | `captureScreen`, `recordFrames`, `VirtualTerminal` (see "Display/TUI tests") |

Helpers that only make sense for one file (e.g. payload factories, `helloAndAwaitAssignment` in `foreman.websocket.test.ts`) stay in that file. The Playwright specs in `tests/browser/` don't use these: they talk to the test server over HTTP, and share their own helpers in `tests/browser/` instead:

| Area | Module | Helpers |
|---|---|---|
| Test server | `test-server.ts` | `BASE_URL`, `TEST_SERVER_PORT` (also used by `playwright.config.ts`), `postWebhook`, `linkInstallation`, `connectWorker`, `disconnectWorker` |
| Pagination | `next-page.ts` | `isNextPageOf` (matches a list's `?before=` request), `trackNextPage` |

`tests/browser-helpers.test.ts` fails if a spec defines its own copy of one of these or hard-codes the server's address.

## Test output

A passing run prints the reporter's summary and little else. Application output from passing tests is hidden; output from a failing test is still shown with its failure.

- `console.*` calls are hidden by vitest's `silent: "passed-only"` (`vitest.config.ts`).
- Direct `process.stdout`/`process.stderr` writes (e.g. `Display`'s printed lines and status bars) are buffered per test by `tests/helpers/quiet-output.ts` (installed in `tests/setup.ts`) and replayed only if the test fails. Writes outside a test (module load, `beforeAll`/`afterAll`) are dropped.
- To see all of it while debugging, set `BRUNEL_TEST_LOGS=1`, e.g. `BRUNEL_TEST_LOGS=1 npx vitest run tests/foreman.websocket.test.ts`.
- Tests that assert on output are unaffected: spies and mocks on `console.*` or `process.stdout.write` (including `captureScreen()`) wrap the buffering `write` and restore it afterwards. The buffering `write` is installed by assignment rather than `vi.spyOn`, so `vi.restoreAllMocks()` doesn't remove it.
- Vitest switches to its "agent" reporter when it detects an AI agent (e.g. `CLAUDECODE` in the environment), which hides console output on its own. To see what CI's default reporter shows, run with `--reporter=default`.
- `tests/test-output.test.ts` checks all this by running the real config on a fixture file.
- The frontend suite (`frontend/`) prints no application output, so it has no such setup.

## Waiting for work: no fixed sleeps

The ESLint rule `brunel/no-fixed-sleeps` (`eslint-rules/no-fixed-sleeps.js`, run by `npm run lint` on `tests/`) flags any test that sleeps: a `new Promise` whose resolver is passed to, or called from, a `setTimeout` callback (including inside `Promise.race`), or any import of `timers/promises`. A timer that only rejects (a deadline that fails the test) is allowed. A sleep that isn't waiting for work (e.g. spacing out `created_at` timestamps) may stay with `// eslint-disable-next-line brunel/no-fixed-sleeps -- <reason>`; the reason is required (`eslint-comments/require-description`). To test a timeout or debounce itself, prefer fake timers.

**Fire-and-forget DB operations** use `vi.waitFor(...)` rather than fixed timeouts — fixed delays are flaky under coverage instrumentation.

**Negative assertions inside `vi.waitFor`**: a negative assertion (`not.toContain`, `toBeNull`) passes at once inside `vi.waitFor`, before the write lands. So first wait for a positive sign that the write has landed (e.g. the row's final status), then assert the negative once.

## WebSocket protocol tests

- A `ready` `worker_hello` gets `hello_ack` *before* any `task_assigned`, so buffer messages with a queue (see `makeQueue` in `tests/helpers/ws.ts` and `helloAndAwaitAssignment` in `foreman.websocket.test.ts`) rather than assuming the first message is the assignment.
- **Asserting that *no* message was sent**: don't race against a fixed timeout. Wait for the foreman's post-message `assignWork` pass to finish, then do a ping/pong round trip, and assert on the full list of received messages (see `spyOnNextAssignPass` / `roundTrip` / `collectMessages` in `tests/helpers/ws.ts`).
- **When the work isn't triggered by a worker message** (a webhook, `reconcile()`): await the call that triggers it (e.g. `handleEvent()`) before the round trip. If it starts a blocker load (`issues/labeled`, `issues/opened`), also await the assignment pass that follows (`spyOnNextDepsLoadedAssignPass`), since `handleEvent()` returns before it runs.
- **Never sleep as a stand-in for "the foreman has processed this"**: to know a worker message has been *handled*, await its `assignWork` pass (`spyOnNextAssignPass`); to know the foreman has *received* earlier messages (e.g. so they're queued behind a gated handler), do a `roundTrip`, since the ping arrives after them.
- Foreman `WorkerController` registers a listener on the static `TaskManager.events`; it is removed via `dispose()` when `ForemanWss`'s WebSocket server closes, so tests should close the wss.

## HTTP server tests

`HttpServer` serves the SPA from the package's `dist/` by default, so a test that constructs one without `staticRoot` behaves differently once someone runs `npm run build`. Always pass `staticRoot`: a path that doesn't exist for "no static build", or a temporary directory holding a fake `index.html` to test the SPA fallback (see `withStaticServer` in `tests/foreman.http.test.ts`). Only the Playwright server (`tests/browser/server.ts`) uses the real `dist/`, on purpose.

## Worker/REPL tests

To know the worker has finished handling a foreman message (including any picker or reply), use `spyOnNextMessageHandled` from `tests/helpers/worker.ts`. Fake stdin needs no wait, since pushing to a flowing `PassThrough` delivers data synchronously.

## Display/TUI tests

- Assert on stdout output (behavioral), not on internal state.
- For output that moves the cursor (redraws, wrapping, status bars, prompts), feed stdout into `tests/helpers/virtual-terminal.ts` and assert on the resulting screen (`lines()`, `cursor()`, `foreground()`/`background()`), never on escape sequences or on internal state such as the `LiveRegion`'s layers or `Display`'s status-bar state. `captureScreen(cols)` in `tests/helpers/screen.ts` routes `process.stdout.write` and `console.log` into a fresh terminal. `display.print()` writes through `process.stdout.write` (one write per print, together with the region), not `console.log`, so a test that collects printed text spies on `process.stdout.write`. The terminal's `resize(cols, "reflow" | "truncate")` models both ways terminals handle a width change.
- To show a redraw went up too far, write a line of earlier output first: the screen never scrolls and clamps the cursor at row 0, so a redraw that overshoots the top of an empty screen is invisible.
- Flicker (a bar erased and redrawn more often than it should be) never shows in the final screen: snapshot every frame with `recordFrames(term)` and assert on those.
- Whatever redraws in place must redraw on `resize`; since terminals differ on reflow, it erases from the higher of the old-width and new-width cursor rows. `LiveRegion` does this, in one place, for everything it draws (prompt, suggestions, pickers and status bars); a component that redraws in place registers a layer instead of listening for `resize` itself.
- `tests/terminal-doorway.test.ts` scans `src/agent/` and fails if any file other than `views/display.ts` and `views/live-region.ts` writes to stdout or contains a cursor-movement, erase or mode escape sequence, or if any file other than `views/display.ts` constructs a `LiveRegion`. Route new terminal output through `Display` rather than widening the allow-list.
- `VirtualTerminal.isWrapped(row)` tells whether a row continues the one above via auto-wrap, for checking that a line was left to the terminal to wrap (so it copies as one line) rather than broken.
- **Clean up**: tests that construct a `Display` or `BrunelAgent` and mock `process.exit` must clean up afterward (e.g. in `afterEach`): call `agent.dispose()` for a `BrunelAgent` (removes its SIGINT/SIGTERM handlers and disposes the display) or `display.dispose()` for a bare `Display`. Otherwise the status bar keeps rendering to stdout and signal handlers accumulate (`MaxListenersExceededWarning`) during later tests.

## Browser tests

- The server is shared across all tests — use unique issue numbers rather than resetting server state.
- Test helper endpoints (`/test/*`) must await async side effects before responding.
- Specs reach the server through `tests/browser/test-server.ts` (webhooks and `/test/*` calls) and relative `page.goto()` paths; add a new `/test/*` call there rather than in a spec.
- Pagination tests match their next-page (`?before=`) request with `isNextPageOf(pathname)` and track it with `trackNextPage` (both in `tests/browser/next-page.ts`): fulfill it with `nextPage.fulfill()` and assert the appended row with `nextPage.expectRendered()`, so an intermittent stall (#1388, #1481) fails with the stage where the request stopped. Failed tests also keep a Playwright trace (`trace: "retain-on-failure"`), which CI uploads in the `test-results` artifact.
- **Do not link a GitHub App installation to `owner/repo`** (the shared test repo). Once a repo has `installationId` set, `GithubClient` switches to App token auth for all API calls (including `fetchNativeBlockers`); without `appId`/`appPrivateKey` configured, this silently prevents `deps_loaded` from firing and breaks task-assignment tests. Use a dedicated fresh repo for any test that needs installation data (via the `/test/link-installation` endpoint).

## Coverage thresholds

`npm run coverage` enforces the thresholds in `COVERAGE_THRESHOLDS` (`vitest.config.ts`) only when `CI` is set. They are measured against the full CI run, DB tests included; locally the DB tests are skipped when Supabase isn't running, which lowers coverage, so a local run reports the numbers but never fails on them. To check the gate locally, start Supabase and run `CI=1 npm run coverage`. `src/database.types.ts` (generated) and `src/foreman/index.ts` (process entry point, covered only by the smoke test) are excluded from the totals.

The thresholds are a ratchet. When a PR raises coverage, raise them to just below the new levels CI reports (the "All files" row of the coverage step's output, or the uploaded `coverage-report` artifact), rounding down so normal fluctuation doesn't fail the next PR. Never lower a threshold to get a PR through: add tests instead, or, if code was legitimately removed or excluded, say so in the PR.

## DB test isolation

`db.*.test.ts` and `pipeline.test.ts` require `npx supabase start` and run in parallel against the same Supabase instance.

- **Without Supabase.** `tests/globalSetup.ts` looks for a service-role key (`SUPABASE_SERVICE_ROLE_KEY`, or `supabase status`). Locally, if it finds none, it warns and the DB test files are reported as skipped, so `npm test` still exits zero. In CI (`CI` is set) a missing Supabase is a hard failure instead, so a broken `supabase start` step can't silently turn the DB tests off.
- **"The local database was initialized by Postgres N".** `supabase start` refuses to run if your local DB volume was created by a different Postgres major version than `[db] major_version` in `supabase/config.toml` (which tracks the hosted project). Recreate it once with `npx supabase stop --no-backup` (wipes local data), then `npx supabase start`.
- **Every test and hook in a DB test file goes inside `describeDb()`** (`tests/helpers/db.ts`), the `describe` that is skipped when Supabase is unavailable. `createTestSupabase()` and `initDb()` may stay at module level. `tests/db-availability.test.ts` enforces this for every file that imports `createTestSupabase`.

- `pipeline.test.ts` owns `task_id` values `"42"`, `"55"`, `"70"`, `"91"`, `"92"`, `"100"` and `worker_id` values `"w1"`, `"w2"`, `"w-reclaim"`, `"w-blocked"`, `"w-pr"` — avoid those in `db.*.test.ts` to prevent row-count contamination.
- Prefer a `"db-"` prefix (e.g. `"db-w1"`, `"db-filter-42"`) for identifiers unique to `db.*.test.ts`.
- Scope `beforeEach` cleanups to rows this file owns (by `worker_id`, `delivery_id`, etc.) rather than blanket-deleting entire tables.
