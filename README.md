**Brunel** orchestrates a team of Claude coding agents to work on GitHub issues and file pull requests:

* Tag an issue `brunel:ready`, and it will be assigned to an agent
* Agents automatically respond to test failures, code reviews, and any comments you leave on the PR
* Agents run in your terminal, and use any skills you have installed
* Agents push commits, open PRs, and comment as the Brunel GitHub App's bot (`brunel-foreman[bot]`), crediting you as co-author and supervisor, so you can review and approve their PRs yourself

## Quickstart

1. Install the Brunel GitHub App on your repo: [github.com/apps/brunel-foreman](https://github.com/apps/brunel-foreman)
2. Install the Brunel client locally: `npm install -g brunel-agent`
3. Put an Anthropic key/token in your env: `export ANTHROPIC_API_KEY=sk-ant-...` or `export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-...`
4. Log in to GitHub with the [GitHub CLI](https://cli.github.com): `gh auth login` (choose HTTPS, and let it authenticate git). If you're already logged in, run `gh auth setup-git` so git can use your `gh` login. Workers clone your repo into their own workspaces with git's usual credentials, and authenticate to Brunel with your `gh` token (or `GITHUB_TOKEN`)
5. Run `brunel worker:start` in your repo
6. Tag issues `brunel:ready` in GitHub (Brunel creates the label for you when the repo is connected)

Go to [brunel.dev](https://brunel.dev) and find your repo in the dashboard to see the status of tasks and workers.

## Configuration

Optional: create a `brunel.config.ts` file in your repo, e.g.:

```
export default {
  model: "sonnet",
  effort: "high",
  permissionMode: "acceptEdits",
  verbose: false,
  thinkOutLoud: true,
};
```

### Permission modes

`permissionMode` controls how much the agent asks before using tools. Valid values: `default`, `acceptEdits`, `plan`, `dontAsk`, `auto`, `bypassPermissions`.

- **`default`** — if you're not sure, start here. Prompts for confirmation before most tool uses.
- **`auto`** — recommended for fewer prompts when running on your host machine (no devcontainer/sandbox). A classifier reviews each tool call and only prompts for risky ones. Note: the classifier can occasionally time out or over-block a call, so expect the odd spurious prompt.
- **`bypassPermissions`** — auto-approves every tool call with no review at all. Only use this inside a devcontainer or other sandbox (see [`.devcontainer/`](.devcontainer)), since an unreviewed agent can run arbitrary commands on your machine.
