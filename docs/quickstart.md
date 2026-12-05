# Quickstart Guide

_Git for humans, wtlane for Agents. Parallel agents. Zero collisions. Zero zombies._

Get parallel git worktrees running with isolated ports, databases, Docker Compose stacks, and `.localhost` URLs in under a minute — **even in repositories with no `wtlane.toml`**.

## Prerequisites

- **Supported platforms:** **macOS**, **Linux**, and **WSL2** _(native Windows support is on the roadmap)_
- **Node.js >= 22.12.0**
- **Git** with worktree support
- Optional: **Docker Desktop / Docker Engine** with Docker Compose `>= 2.24.4` recommended (`>= 2.20.0` minimum; `2.24.4+` enables `!reset null` for `container_name`)
- Optional: [**Worktrunk**](https://github.com/max-sixty/worktrunk) (`wt`) and [**portless**](https://github.com/vercel-labs/portless) (with `portless_telemetry = "chain"` enabled by default so Control Tower receives live traffic telemetry alongside `:443` HTTPS; or run built-in `:1355` with optional `wtlane proxy start --tls mkcert`)

## 1. Install `wtlane` Globally (Once Per Machine)

From npm (requires **Node.js >= 22.12.0**):

```sh
npm i -g wtlane
wtlane --version
```

Or install from GitHub source (requires **Node.js >= 22.12.0** and **pnpm**, e.g. before an npm release or to track `main`):

```sh
git clone https://github.com/Fangwenky/wtlane.git
cd wtlane
pnpm install
pnpm build
npm link
wtlane --version
```

## 2. Connect Your AI Coding Agents Once (`wtlane setup`)

Run `wtlane setup` once to detect every coding agent installed on your machine (Claude Code, OpenAI Codex CLI, Cursor, Gemini CLI, Antigravity, OpenCode, Windsurf) and register the global `wtlane` Skill, global multi-repo MCP server, and tiered **`guard`** hooks for Claude Code, Cursor, Codex CLI, Gemini CLI, and Antigravity — without touching existing configs or creating directories for uninstalled agents:

```sh
# Preview changes without writing any files
wtlane setup --dry-run

# Install global Skill + global multi-repo MCP server + default tiered guard hooks
wtlane setup

# Optionally switch global hook mode (guard default | advise | enforce)
wtlane setup --hook-mode guard

# Verify PATH reachability, Skill sync, and MCP/Hook status
wtlane setup --status
```

> **Next step:** After `wtlane setup` completes, **start a new agent session or restart your editor/CLI** so the newly registered global Skill, MCP server, and Hooks take effect.

Customization & rollback options:

- Pass `--no-hooks` (`wtlane setup --no-hooks`) to install only the global Skill and MCP server without touching `settings.json` or `hooks.json` (`--with-hooks` is still accepted for backward compatibility; combining `--with-hooks` and `--no-hooks` returns an argument conflict error).
- Pass `--skills-only` or `--mcp-only` to configure only one component (neither installs hooks).
- Or install the bundled `agentskills.io` Skill directly with `npx skills add Fangwenky/wtlane -g`.
- Remove everything `wtlane setup` registered at any time with `wtlane setup --uninstall`.

See the [Integrations Guide](./integrations.md) for full details on `wtlane setup`, global MCP, and hooks.

## 3. Start Immediately with Zero-Config (Zero Repo Pollution)

You do **not** need to commit a `wtlane.toml` to use `wtlane`. In any existing or new Git repository, Zero-Config automatically detects web/API services, allocates collision-free ports and `.localhost` routes, and stores runtime artifacts under `$WTLANE_STATE_DIR` (`artifact_storage: "state-dir"`) so `git status` stays completely clean.

### Using `wtlane wt` (Creates Worktree + Auto-Provisions Lane)

```sh
# Create a linked worktree and run `wtlane up` automatically
wtlane wt add ../my-app-feat-a -b feat/a
wtlane wt add ../my-app-feat-b -b feat/b

# Inspect effective config layer (`zero-config`, `sidecar`, or `repo`)
wtlane config show --worktree ../my-app-feat-a

# Inspect allocated ports, routes, and status
wtlane status

# Launch dev servers under zero-zombie PGID tracking (foreground, --daemon, or -i TTY)
wtlane exec --worktree ../my-app-feat-a --daemon -- pnpm dev
wtlane exec --worktree ../my-app-feat-b --daemon -- pnpm dev

# Inspect managed processes and stream redacted rotating logs
wtlane ps --all
wtlane logs --worktree ../my-app-feat-a --follow
```

Pass `--no-up` to `wtlane wt add` if you only want to create the worktree without provisioning yet, or `--skip-bootstrap` to skip automatic `.worktreeinclude` / CoW `node_modules` hydration. If a repository defines custom lifecycle hooks in `wtlane.toml`, approve them once with `wtlane trust`.

### Using Plain `git worktree`

```sh
git worktree add ../my-app-feat-a -b feat/a
cd ../my-app-feat-a
wtlane exec -- pnpm dev
```

`wtlane exec` automatically provisions the lane (`wtlane up`) if it is not active yet. Alternatively, export isolated variables into your current shell:

```sh
eval "$(wtlane env)"
```

## 4. Isolate Databases & Docker Compose When Needed

If a linked worktree inherits a `.env` pointing to your primary Postgres, Redis, SQLite, or Docker Compose stack, `wtlane`'s **Primary-State Fuse** immediately halts before anything can corrupt your main database.

Choose whichever configuration mode fits your repo:

### Option A: Zero-Pollution Sidecar Config (Recommended for Shared / OSS Repos)

```sh
# Auto-detect Postgres / SQLite / Redis env signals and write active [state.*] blocks (env var names only, zero plaintext secrets)
wtlane init --global --auto-isolate
```

Creates a repository-keyed sidecar config under `~/.config/wtlane/repos/<repoKey>.toml` (with `artifact_storage: "state-dir"` and `env.output_mode = "none"`) — **zero files written inside the repository**, leaving `git status` and `.gitignore` completely untouched. Omit `--auto-isolate` (`wtlane init --global`) if you prefer commented templates to customize manually.

### Option B: Repo-Checked-In `wtlane.toml` (Team-Shared Config)

```sh
wtlane init --auto-isolate --with-wt
wtlane doctor --fix
```

Creates `wtlane.toml` in the repository root with auto-detected isolation blocks, prints optional Worktrunk hooks (`.config/wt.toml`), and `wtlane doctor --fix` automatically appends `.wtlane/` and `.env.wtlane` to `.gitignore` (while reporting actionable guidance for any other checks).

Inspect which configuration layer is active at any time:

```sh
wtlane config show
```

## 5. With Worktrunk (`wt`)

Add the hooks printed by `wtlane init --with-wt` to `.config/wt.toml`:

```toml
[hooks]
post-create = "wtlane up"
pre-remove = "wtlane down"
```

Now every new worktree is provisioned automatically:

```sh
wt switch --create feat/checkout
wtlane status
wtlane exec -- npm run dev
```

## 6. Observe All Lanes Live (`wtlane ui` & `wtlane top`)

Monitor every active worktree lane, TCP port health probe, `.localhost` route, isolated state summary, and sanitized proxy request stream across all repositories on your machine:

```sh
# Open the built-in zero-dependency Web Control Tower (SSE redacted logs, Reset DB, Copy Env, Stop Lane, GC)
wtlane ui

# Print the URL without opening a browser, or stop a standalone UI daemon
wtlane ui --no-open
wtlane ui --stop

# Zero-dependency live terminal dashboard (interactive keys: j/k navigate, l/Enter logs, d stop lane, g gc)
wtlane top
wtlane top --repo --once
```

## 7. Try the Zero-Dependency Fullstack Demo

Clone or copy [`examples/fullstack-demo/`](../examples/fullstack-demo/) into a git repository and run:

```sh
wtlane doctor --fix
wtlane up
wtlane exec -- node api.mjs &
wtlane exec -- node web.mjs &
wtlane status
```

Each worktree receives its own isolated Redis container (overriding `"6379:6379"` via `!override`), distinct `WEB_PORT` / `API_PORT`, matching `CORS_ORIGINS` (`{{routes.web.url}}`), and live `.localhost` routes.

## 8. Teardown & Orphan Cleanup

When finished with a worktree:

```sh
# Tear down isolated state & remove the git worktree in one step
wtlane wt remove ../my-app-feat-a
```

Or run `wtlane down` manually inside a worktree:

```sh
wtlane down
```

Keep isolated state resources intact across restarts with `wtlane down --keep-state` (or `wtlane wt remove --keep-state`), or recreate a clean database/stack with `wtlane up --reset-state`.

If you deleted a worktree directory manually (`rm -rf`), reclaim all orphaned databases, Docker Compose stacks, ports, and proxy routes with:

```sh
wtlane gc --dry-run
wtlane gc
```

Add `--all` (`wtlane gc --all`) to sweep orphans across all repositories on this machine.

## Further Reading

- [Configuration Reference (`wtlane.toml` v1, Global Config & Sidecars)](./configuration.md)
- [Integrations Guide (`wtlane setup`, Global MCP, Skills, Hooks, `wtlane wt`, Worktrunk, `portless`, Docker Compose)](./integrations.md)
