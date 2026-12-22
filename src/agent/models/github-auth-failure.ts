/** What git, gh and curl say when GitHub rejects credentials. */
const AUTH_FAILURE_TEXT = String.raw`Bad credentials|Authentication failed|Invalid username or (?:password|token)|could not read Username|HTTP 401\b|401 Unauthorized|returned error: 401\b`;

/**
 * Tool output that indicates GitHub rejected our credentials. Only the lines
 * the tools themselves print count: git's `remote:`/`fatal:`/`error:` lines,
 * gh's `HTTP 401` and `gh:` errors, curl's errors and GitHub's JSON error
 * body, and wget's 401. Each must start a line, so the same words in source,
 * tests, docs or grep output (e.g. `cat`ed by a compound command) don't count.
 */
const AUTH_FAILURE_RE = new RegExp(
  [
    String.raw`^(?:remote|fatal|error|gh|curl):[ \t].*(?:${AUTH_FAILURE_TEXT})`,
    String.raw`^HTTP 401\b`,
    String.raw`^\s*\{?\s*"message":\s*"Bad credentials"`,
    String.raw`^HTTP request sent, awaiting response\.\.\. 401\b`,
    String.raw`^Username/Password Authentication Failed`,
  ].join("|"),
  "im",
);

/** Commands whose output is worth inspecting for GitHub auth failures. */
const GITHUB_COMMAND_RE = /(?:^|[\s;&|(`])(?:git|gh|curl|wget)(?:\s|$)|github\.com/;

/**
 * True if a command's output shows GitHub rejecting its credentials. When
 * `command` is given, output is only inspected if the command talks to GitHub,
 * so e.g. grepping source for "Bad credentials" doesn't count.
 */
export function isGithubAuthFailure(output: string, command?: string): boolean {
  if (!AUTH_FAILURE_RE.test(output)) return false;
  return command === undefined || GITHUB_COMMAND_RE.test(command);
}

/** How the user fixes their own GitHub credentials. */
export const USER_AUTH_FIX = "run `gh auth login`, or `gh auth setup-git` if gh is logged in but git has no credentials";

/**
 * Context for the agent when a GitHub command fails with the user's own
 * credentials. Nothing Brunel can refresh: the human at the terminal has to
 * fix it, and asking via AskUserQuestion keeps the same query going.
 */
export const USER_AUTH_FAILURE_CONTEXT =
  "GitHub authentication failed using the user's own GitHub credentials, so those credentials aren't working " +
  "(e.g. a revoked token, logged out of gh, or no git credential helper). " +
  "Don't retry the command and don't work around it (no other auth methods, tokens in URLs, or switching remotes). " +
  `Stop and ask the user with the AskUserQuestion tool to fix their credentials (${USER_AUTH_FIX}), ` +
  "with an option to confirm when they've done it. Once they confirm, re-run the command.";
