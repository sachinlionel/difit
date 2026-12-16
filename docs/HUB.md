# difit hub

One browser page for all your git worktrees: each with its live diff and a Claude (or Grok) chat
beside it, plus PR status, reviews, notebooks, todos and a Postgres editor.

```mermaid
flowchart LR
  H[difit hub<br/>localhost:4960] --> R[repos under your roots]
  R --> W[each worktree:<br/>diff + chat]
  H --> X[Reviews · Notebooks · Postgres · Todos]
```

## Install

Needs Node 21+, pnpm, git and the GitHub CLI (`gh auth login`).

```sh
git clone https://github.com/sachinlionel/difit.git
cd difit
pnpm install
pnpm build
npm link            # puts `difit` on your PATH
```

## Run

```sh
difit hub                     # opens http://localhost:4960
difit hub --grok              # chats on Grok through Cursor instead of Claude
difit hub --root ~/code --owner my-org   # where repos live, whose PRs to show
```

| Option                        | Default                                                              |
| ----------------------------- | -------------------------------------------------------------------- |
| `--root <dir>` (repeatable)   | `DIFIT_HUB_ROOTS`, else `~/old_dev`, `~/dev`, `~/code`, `~/src`, ... |
| `--owner <name>` (repeatable) | `DIFIT_HUB_OWNERS`, else every local repo plus you and your orgs     |
| `--port <n>`                  | 4960 (localhost only)                                                |
| `--grok`                      | off: chats use Claude Code                                           |
| `--cleanup [--dry-run]`       | remove merged or idle worktrees once, then exit                      |

After pulling changes, the hub's ↺ button rebuilds and restarts it.

## Optional extras

| For                        | Install                                                                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude chats               | Claude Code, logged in (`claude`)                                                                                                                        |
| Grok chats and Lean review | Cursor CLI: `cursor-agent login`, `cursor-agent update`                                                                                                  |
| Notebooks panel            | `uv` and a `~/pynbs` uv project with jupyterlab                                                                                                          |
| macOS notifications        | `brew install terminal-notifier`                                                                                                                         |
| Postgres panel             | connections in `~/.config/pgconsole/pgconsole.toml`; `password_command = '...'` fetches a password (e.g. from AWS Secrets Manager) instead of storing it |
| Personas                   | agent files in `~/.claude/agents/*.md` with `persona: true`                                                                                              |
