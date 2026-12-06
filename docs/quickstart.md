# Quickstart Guide

_Git for humans, wtlane for Agents. Parallel agents. Zero collisions. Zero zombies._

Get parallel git worktrees running with isolated ports, databases, instant snapshots, Docker Compose stacks, and `.localhost` URLs in under a minute — **even in repositories with no `wtlane.toml`**.

## Prerequisites

- **Supported platforms:** **macOS**, **Linux**, and **WSL2** _(native Windows support is on the roadmap)_
- **Node.js >= 22.12.0**
- **Git** with worktree support
- Optional: **GitHub CLI (`gh`)** for `wtlane pr <number>`
- Optional: **Docker Desktop / Docker Engine** with Docker Compose `>= 2.24.4` recommended (`>= 2.20.0` minimum; `2.24.4+` enables `!reset null` for `container_name`)
- Optional: [**Worktrunk**](https://github.com/max-sixty/worktrunk) (`wt`) and [**portless**](https://github.com/vercel-labs/portless) (with `portless_telemetry = "chain"` enabled by default so Control Tower receives live traffic telemetry alongside `:443` HTTPS; or run built-in `:1355` with optional `wtlane proxy start --tls mkcert`)

## 1. Install `wtlane` Globally (Once Per Machine)

From npm (requires **Node.js >= 22.12.0**):

```sh
npm i -g wtlane
wtlane --version
```

Or install from GitHub source (requires **Node.js >= 22.12.0** and **pnpm**):

```sh
git clone https://github.com/Fangwenky/wtlane.git
cd wtlane
pnpm install
pnpm build
npm link
wtlane --version
```

## 2. Connect Your AI Coding Agents Once (`wtlane setup`)

Run `wtlane setup` once to detect every coding agent installed on your machine (Claude Code, OpenAI Codex CLI, Cursor, Gemini CLI, Antigravity, OpenCode, Windsurf) and register the global `wtlane` Skill, global multi-repo MCP server (8 read-only tools by default), and tiered **`guard`** hooks for Claude Code, Cursor, Codex CLI, Gemini CLI, and Antigravity — without touching existing configs or creating directories for uninstalled agents:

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

- Pass `--no-hooks` (`wtlane setup --no-hooks`) to install only the global Skill and MCP server without touching `settings.json` or `hooks.json`.
- Pass `--skills-only` or `--mcp-only` to configure only one component (neither installs hooks).
- Install the bundled `agentskills.io` Skill directly with `npx skills add Fangwenky/wtlane -g`.
- Remove everything `wtlane setup` registered at any time with `wtlane setup --uninstall`.

See the [Integrations Guide](./integrations.md) for full details on `wtlane setup`, global MCP, and hooks.

## 3. Daily 6-Verb Workflow (`go`, `run`, `pr`, `snap`, `ui`, `down`)

You do **not** need to commit a `wtlane.toml` to use `wtlane`. Zero-Config automatically detects web/API services, allocates collision-free ports and `.localhost` routes, and stores runtime artifacts under `$WTLANE_STATE_DIR` (`artifact_storage: "state-dir"`) so `git status` stays completely clean.

### Optional: One-Line Shell `cd` Integration (Zero-`eval`)

To let `wtlane go` switch your shell's working directory automatically without ever executing shell output via `eval`, add the directive-file wrapper once:

```sh
# zsh (~/.zshrc)
source <(wtlane shell-init zsh)

# bash (~/.bashrc)
source <(wtlane shell-init bash)

# fish (~/.config/fish/config.fish)
wtlane shell-init fish | source
```

### Jump Into a Parallel Lane (`wtlane`, `wtlane go` & `wtlane pr`)

```sh
# Create or reuse a linked worktree + bootstrap + provision ports/DB/routes in one command
wtlane go feat-auth

# Jump back to the previous lane, or launch a command directly inside a lane without switching shell
wtlane go -
wtlane go feat-auth -x pnpm dev

# Interactive lane picker (lists active lanes across your repo; use `wtlane --help --all` for full CLI reference)
wtlane

# Check out a GitHub PR into its own isolated worktree lane (via gh), open preview, and clean up when done
wtlane pr 42 --open
wtlane pr 42 --done

# Run your dev server (PGID-managed + transparent port flag injection for Next.js/Vite/Nuxt/Astro/Remix/Uvicorn/Flask/Django/Rails)
wtlane run -- pnpm dev
wtlane run --service api --no-auto-snap -- pnpm migrate

# Or run as a detached background daemon and stream redacted logs
wtlane exec --daemon -- pnpm dev
wtlane ps --all
wtlane logs --follow
```

Prefer explicit paths? `wtlane wt add ../my-app-feat-a -b feat/a` and plain `git worktree add` + `wtlane run -- pnpm dev` continue to work identically.

## 4. Isolate Databases & Use the Database Time Machine (`wtlane snap`)

If a linked worktree inherits a `.env` pointing to your primary Postgres, Redis, SQLite, or Docker Compose stack, `wtlane`'s **Primary-State Fuse** immediately halts before anything can corrupt your main database.

### Option A: Zero-Pollution Sidecar Config (Recommended for Shared / OSS Repos)

```sh
# Auto-detect Postgres / SQLite / Redis env signals (env var names only, zero plaintext secrets)
wtlane init --global --auto-isolate
```

Creates a repository-keyed sidecar config under `~/.config/wtlane/repos/<repoKey>.toml` (`artifact_storage: "state-dir"`, `env.output_mode = "none"`) — **zero files written inside the repository**.

### Option B: Repo-Checked-In `wtlane.toml` (Team-Shared Config)

```sh
wtlane init --auto-isolate --with-wt
wtlane doctor --fix
```

### Instant Database Snapshots (`wtlane snap`)

Before running risky migrations or destructive seed scripts in a linked worktree, `wtlane` automatically takes a rolling pre-migrate snapshot (keeping the 3 most recent auto snapshots while never deleting manual ones; skipping Postgres DBs `> 500 MB` automatically). You can also take and restore named snapshots anytime:

```sh
wtlane snap save before-billing
wtlane snap list
wtlane snap restore before-billing   # auto-saves a safety snapshot before replacing data
wtlane snap delete before-billing
```

> `wtlane snap` is strictly forbidden on the primary worktree (`PRIMARY_LANE_FORBIDDEN`) and never touches your primary database.

## 5. Observe All Lanes Live (`wtlane ui` & `wtlane top`)

Open the built-in zero-dependency **War Room Control Tower** on a secondary screen or browser tab:

```sh
# Local Web Control Tower (Error Spotlight, Copy Error Pack, Memory/Idle radar, Snap popover, Cursor/VS Code launch, Logs)
wtlane ui

# Print the URL without opening a browser, or stop a standalone UI daemon
wtlane ui --no-open
wtlane ui --stop

# Zero-dependency live terminal dashboard (interactive keys: j/k navigate, l/Enter logs, d stop lane, g gc)
wtlane top
wtlane top --repo --once
```

## 6. Try the Zero-Dependency Fullstack Demo

Clone or copy [`examples/fullstack-demo/`](../examples/fullstack-demo/) into a git repository and run:

```sh
wtlane doctor --fix
wtlane up
wtlane exec -- node api.mjs &
wtlane exec -- node web.mjs &
wtlane status
```

Each worktree receives its own isolated Redis container (overriding `"6379:6379"` via `!override`), distinct `WEB_PORT` / `API_PORT`, matching `CORS_ORIGINS` (`{{routes.web.url}}`), and live `.localhost` routes.

## 7. Teardown & Orphan Cleanup

When finished with a worktree:

```sh
# Tear down isolated state, snapshots, PGID processes & remove the git worktree
wtlane wt remove ../my-app-feat-a
```

Or run `wtlane down` inside a worktree (`--keep-state` preserves DB state across restarts; `wtlane up --reset-state` auto-saves a safety snapshot before resetting isolated state).

If you deleted a worktree directory manually (`rm -rf`), reclaim all orphaned databases, `wtlane_snap_*` snapshot databases, Docker Compose stacks, ports, and proxy routes:

```sh
wtlane gc --dry-run
wtlane gc --all
```

## Further Reading

- [Configuration Reference (`wtlane.toml` v1, `[snapshots]`, `[lanes]`, `[exec]`, `[bootstrap]`, `[proxy]` TLS/Chain)](./configuration.md)
- [Integrations Guide (`wtlane setup`, Global MCP, `shell-init`, Hooks, `wtlane ui`, Worktrunk, `portless`, Docker Compose)](./integrations.md)
