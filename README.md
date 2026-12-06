<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_Parallel agents. Zero collisions. Zero zombies._<br />
<sub>Isolated ports, Postgres/Redis/SQLite, zero-config Docker Compose, PGID process-group teardown &amp; Primary-State Fuse for parallel AI coding agents.</sub>

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

**English** | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | [한국어](./README.ko.md) | [Español](./README.es.md)

</div>

---

## Set It Up in One Prompt

Using Claude Code, Codex CLI, Cursor, Gemini CLI, Antigravity, OpenCode, or Windsurf on **macOS, Linux, or WSL2**? Paste this once into your agent:

```text
Install wtlane globally (`npm i -g wtlane`, requires Node >= 22.12), run `wtlane setup`, and verify with `wtlane setup --status`.
Remind me to start a new session or restart my agent/editor so the global Skill, MCP server, and guard Hooks take effect.
```

> **What `wtlane setup` configures:** Installs the global Skill + multi-repo MCP server for all 7 detected agents without overwriting existing configs, and enables tiered **`guard`** hooks by default for **Claude Code, Cursor, Codex CLI, Gemini CLI, and Antigravity** (blocks destructive DB/volume wipes in linked worktrees while keeping regular `dev`/`test` runs non-blocking; pass `--no-hooks` to skip hooks or `--hook-mode advise|guard|enforce` to customize). Native Windows support is on the roadmap (use WSL2 today).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane Control Tower UI — live parallel worktree lanes, managed processes, redacted SSE logs, clickable .localhost routes, and real-time proxy traffic" width="100%" />
  </picture>
</p>

<p align="center"><em>Built-in local War Room Control Tower (<code>wtlane ui</code>) &amp; interactive terminal monitor (<code>wtlane top</code>) — sticky Error Spotlight, one-click redacted Copy Error Pack, memory/idle radar, DB Snap popover, Cursor/VS Code launch, redacted SSE logs, and zero-zombie stop.</em></p>

## Why `wtlane`?

`git worktree` isolates your code, not your runtime—running multiple branches or AI coding agents in parallel breaks down as soon as ports, databases, Docker containers, cookies, and orphaned background processes collide. `wtlane` isolates every stateful piece of your local stack.

| Without `wtlane`                                                                                                   | With `wtlane`                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spin up 3 parallel branches in Claude Code, Codex, or Antigravity → `EADDRINUSE: address already in use :::3000`.  | Deterministic cross-repo port slots verified against live dual-stack TCP (`127.0.0.1` + `::1`) + two-stage Monorepo auto-detection (pnpm/npm/yarn/Nx/Turbo/Go/Rust, up to 6 svcs).                  |
| Agent B runs `prisma migrate reset` or `dropdb` → wipes your main dev database mid-feature.                        | Tiered **`guard`** hooks block destructive commands unwrapped in linked worktrees, backed by isolated DBs (`TEMPLATE`/schema-dump/Prisma `?schema=`/SQLite/Redis) + **Primary-State Fuse**.         |
| `wtlane down` or closing an agent leaves orphaned child/grandchild dev servers clinging to ports.                  | PGID process-group management (`wtlane exec --daemon`, `wtlane ps`, `wtlane logs`) with cross-platform quad-tuple anti-PID-reuse verification eliminates zombie processes.                          |
| Every fresh worktree stalls minutes reinstalling `node_modules` and recreating ignored files.                      | Cold-start `[bootstrap]` copies `.worktreeinclude` (hard-excluding `.env*`/`.venv`) and CoW-clones `node_modules` (`deps = "cow"`) when lockfile hashes match, gated by `wtlane trust`.             |
| `docker-compose.yml` has `container_name` and hardcoded ports; `rm -rf` leaves orphan containers & volumes behind. | Zero-touch Compose (`!reset null` + `networks.aliases` + `ports_mode = "auto"` + labeled named volumes) and 4-guardrail Docker label GC (`wtlane gc`) sweep everything back to zero.                |
| A bad migration or seed script ruins your isolated test data and forces a slow full rebuild.                       | Built-in **Database Time Machine** (`wtlane snap save/restore/list/delete`) auto-snapshots SQLite & Postgres (`<= 500 MB`) before migrations (keeps 3 rolling auto snaps) and before restore/reset. |

Works **Zero-Config** out of the box—no `wtlane.toml` required in your repo. Need Postgres, SQLite, Redis, or Docker Compose isolation without touching `git status`? Run **`wtlane init --global --auto-isolate`** once (env var names only, never plaintext secrets), or opt into native worktree bridges with **`wtlane init --with-claude`** / **`wtlane init --with-cursor`**.

## Where `wtlane` Fits

`wtlane` does not reinvent git worktree management or local HTTPS routing—it fills the stateful runtime gap between them.

| Tool                                                                          | Owns                                                        | Role in Your Stack                                                                          |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | Branches & directories                                      | **Code isolation** — create, switch, and remove worktrees                                   |
| [`portless`](https://github.com/vercel-labs/portless)                         | Local `.localhost` HTTPS                                    | **Routing & TLS** — named local hostnames and `:443` HTTPS                                  |
| **`wtlane`**                                                                  | **Ports, `.env`, DBs, Compose, PGID Procs, Fuse, GC & MCP** | **Stateful runtime isolation** — makes parallel stacks actually runnable without collisions |

## Core Capabilities

1. **Zero-Friction Daily Workflow & Fast Engine (`go`, `run`, `pr`, `shell-init`, `[bootstrap]`, `wtlane trust`)**
   - Minimal 6-verb CLI (`go`, `run`, `pr`, `snap`, `ui`, `down`; run `wtlane --help --all` for the full list) with lazy subcommand loading and fast-path hook entrypoint (`dist/hook-fast.js`).
   - `wtlane go <branch|-> [-x <cmd...>]` creates or reuses a worktree (or jumps back to the previous lane with `-`, or runs a command inside it via `-x`), bootstraps, provisions ports/DB/routes, and switches your shell directory via zero-`eval` `wtlane shell-init <zsh|bash|fish>` directive files (run bare `wtlane` for an interactive lane picker, or `wtlane pr <number> [--open | --done]` to check out, open, or tear down a GitHub PR lane via `gh`).
   - `wtlane run -- <cmd>` transparently injects framework port flags (Next.js, Vite, Nuxt, Astro, Remix, Uvicorn, Flask, Django, Rails; configurable via `--no-port-inject` / `--service <name>`) when omitted, skips auto pre-migrate snap with `--no-auto-snap`, and prints restrained 1-line micro-receipts with measured timings (zero emoji, `NO_COLOR`-safe).
   - First `wtlane up` in a linked worktree copies `.worktreeinclude` files (strictly excluding `.env*`, `.wtlane/`, and Python `.venv`) and CoW-clones `node_modules` (`deps = "cow"` default: lockfile SHA-256 pre-check + macOS same-volume `cp -cRP` / Linux `--reflink=always` probe, zero physical-copy surprises). Repo-defined hooks require one-time approval via `wtlane trust`.

2. **Database Time Machine (`wtlane snap`), Zero-Config Compose & DB Isolation (0 Native Addons)**
   - **Database Time Machine (`wtlane snap save/restore/list/delete`)**: Transactional SQLite (`FICLONE` + read-locked WAL checkpoint -> `VACUUM INTO` + sidecar-cleaned atomic restore) and PostgreSQL (`template` 2-phase atomic temp+rename swap + `schema` `pg_dump`/`pg_restore` via `PGPASSWORD` env only). Auto-snapshots before `migrate_cmd`/`seed_cmd` and recognized migrations (keeps latest 3 rolling auto snapshots, never deletes manual ones; skips PG DBs `> 500 MB`), auto-saves a safety snapshot before `restore` and `reset`, hard-blocks primary lanes (`PRIMARY_LANE_FORBIDDEN`), and sweeps orphan `wtlane_snap_*` DBs on `down`/`gc` (PG `< 13` safe).
   - **Docker Compose**: Never edits your `docker-compose.yml`. Auto-resets `container_name` via Compose v2.24.4+ `!reset null` (preserving cross-container hostnames with `networks.aliases`), losslessly remaps short/long/range port mappings (`ports_mode = "auto"`), tags named volumes with `com.wtlane.managed=true`, supports `wtlane down --volumes`, and sweeps orphaned containers + volumes via 4-guardrail label GC (`wtlane gc`, never touching `external: true` volumes).
   - **PostgreSQL / SQLite / Redis**: PG `hidden_template` (`wtlane_tpl_*`), `on_template_busy = "error" | "schema-dump" | "terminate"`, `url_schema_style = "auto"` (automatic Prisma `?schema=` compatibility + Primary-State Fuse normalization), `migrate_cmd`/`seed_cmd`; SQLite WAL-safe snapshots; exclusive Redis `db-index` leases (DB 0 reserved for primary); dual-stack (`127.0.0.1` + `::1`) port probing.

3. **Zero-Zombie PGID Process Management & Agent Closed-Loop MCP (`exec`/`run`, `ps`, `logs`, `mcp`)**
   - `wtlane run -- <cmd>` / `wtlane exec --daemon -- <cmd>` runs in a managed PGID process group (`-i` / auto-detected interactive CLIs pass straight through to the native TTY) with dual quad-tuple PID verification before `SIGTERM` → `SIGKILL` and shared streaming secret redaction (`2 MB × 2` rotating logs).
   - **Global Multi-Repo MCP (`wtlane mcp`)**: Strictly 8 read-only tools by default (`status`, `env`, `routes`, `doctor`, `ps`, `logs`, `traffic`, `recent_errors` with ±2000ms 5xx + stderr stack correlation). Opt-in `--allow-up` adds `wtlane_ensure`; opt-in `--allow-ops` adds `wtlane_ensure`, `wtlane_restart`, `wtlane_snapshot`, and `wtlane_restore` (strictly non-primary, `ops.lock`, fail-closed redacted `audit.jsonl`, zero arbitrary commands).

4. **War Room Control Tower (`wtlane ui`) & Interactive Terminal Monitor (`wtlane top`)**
   - **`wtlane ui`**: Zero-dependency (`<= 45 KiB` raw / `<= 16 KiB` gzipped with `Vary: Accept-Encoding`, zero `innerHTML`, zero external CDNs, 4-layer CSRF protection) local War Room Web UI featuring sticky **Error Spotlight** (absent from DOM when healthy, dynamic red-dot favicon/title, one-click redacted **Copy Error Pack**), 4 KPIs (`Lanes`, `Processes`, `Memory`, `Requests · 60s`), per-lane RSS & idle radar, **Snap Popover** (`Save now`, inline-confirm `Restore`, `Reset to fresh…` with safety snapshot and hard `403` on primary), one-click **Open in Cursor / VS Code** (`cursor://file/` & `vscode://file/` whitelist), **Redacted SSE Log Drawer**, **Stop Lane**, and monthly protection footer backed by privacy-free local `$WTLANE_STATE_DIR/stats.json`.
   - **`wtlane top`**: Live terminal dashboard with keyboard shortcuts (`↑/↓/j/k` navigate, `l`/`Enter` logs, `d` stop lane, `g` GC).

5. **Tiered `guard` Hooks, 7+ Agent Adapters & Opt-in Worktree Bridges**
   - Global default Hook mode is **`guard`**: hard-denies destructive commands (`prisma migrate reset`, `prisma db push --force-reset`, `drizzle-kit push`, `dropdb`, `rails db:reset/drop/purge`, `mix ecto.reset/drop`, `alembic downgrade`, `php artisan migrate:fresh/refresh/reset|db:wipe`, `sqlx database drop/reset`, `goose reset/down`, `docker compose down -v/--volumes`, `pnpm/npm/yarn/bun db:reset`) in linked worktrees with exact `wtlane exec -- <cmd>` rewrites, while keeping normal `dev`/`test` commands non-blocking (`advise`) and short-circuiting primary worktrees/submodules in `< 5ms` (always fail-open on errors).
   - Supports **Claude Code**, **Cursor** (with double-trigger deduplication), **Codex CLI** (`~/.codex/hooks.json` + `/hooks` trust hint), **Gemini CLI** (`BeforeTool` strict pure-JSON stdout), **Antigravity** (`~/.gemini/config` & `~/.gemini/antigravity-cli` + `hooks.json`), **OpenCode**, and **Windsurf**.
   - Opt-in project bridges: `wtlane init --with-claude` (`.claude/settings.local.json` `WorktreeCreate`/`WorktreeRemove` with strict single-line absolute-path stdout) and `wtlane init --with-cursor` (non-destructive `.cursor/worktrees.json` merge).

6. **Two-Stage Monorepo Static Detection (`< 50ms`)**
   - Automatically discovers runnable services across `pnpm-workspace.yaml` (with `!` negation), `package.json#workspaces`, `nx.json`, `turbo.json` (`persistent: true` tasks), `go.mod` (`gin`/`echo`/`fiber`/`chi`), and `Cargo.toml` (`axum`/`actix-web`/`rocket`), strictly filtering out pure utility libraries (`packages/utils`, `packages/ui`, etc.), capping at 6 deterministic services with warnings, and scanning all sub-package `package.json` scripts in `wtlane doctor`.

7. **HTTPS + Live Traffic Telemetry Dual-Track (`portless` Chain Mode & Optional `mkcert`/`custom` TLS)**
   - **With `portless` (`portless_telemetry = "chain"`, default)**: Runs a lightweight loopback telemetry relay (preferring `:13558`, never conflicting with `portless` `:1355`) so `https://<slug>.localhost` flows through `portless` → `wtlane` relay → app—giving you `:443` HTTPS **and** live Control Tower traffic telemetry (with `508 Loop Detected` protection, `X-Forwarded-Proto: https` fidelity, `X-Forwarded-Host` fallback, and automatic self-healing fallback to `"direct"`).
   - **Without `portless` (`tls = "off" | "mkcert" | "custom"`, default `"off"`)**: Run `wtlane proxy start --tls mkcert` (uses host `mkcert`, stores certs in `$WTLANE_STATE_DIR/certs/` at `0o700`/`0o600`, never builds a custom OS Root CA) or `--tls custom --tls-cert <pem> --tls-key <key>` for native `node:https` + WSS + full telemetry.

## 30-Second Quickstart

### 1. Install & Connect Your Coding Agents Once

```sh
npm i -g wtlane
wtlane setup
```

### 2. Spin Up Parallel Agent Lanes (Zero-Config or Auto-Isolate)

```sh
# Jump into a parallel lane (creates/reuses worktree + bootstrap + ports/routes; no wtlane.toml needed)
wtlane go feat-auth

# Or check out a GitHub PR into its own isolated lane
wtlane pr 42

# Run your dev server with automatic framework port injection & zero-zombie PGID tracking
wtlane run -- pnpm dev

# Save & restore isolated DB snapshots anytime (auto-snapshots before migrations too)
wtlane snap save before-migration
wtlane snap restore before-migration

# Need Postgres / Redis / SQLite / Docker Compose isolation with clean git status?
wtlane init --global --auto-isolate
```

### 3. Monitor & Control Every Lane Live (`wtlane ui` / `wtlane top`)

```sh
wtlane ui   # Web Control Tower (Logs, Reset DB, Copy Env, Stop Lane, GC)
wtlane top  # Interactive terminal monitor (j/k, l, d, g)
```

Want to try it right now with zero setup? Check out [`examples/fullstack-demo/`](./examples/fullstack-demo/).

## CLI Cheat Sheet

| Command                                                                                                                       | Description                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `wtlane` / `wtlane --help --all`                                                                                              | Interactive lane picker (bare `wtlane`) and full subcommand reference (`--help --all`)                                           |
| `wtlane go <branch\|-> [-x <cmd...>] [--no-up] [--json]` / `wtlane shell-init <zsh\|bash\|fish>`                              | Jump into or switch back (`-`) to an isolated lane (1-step create/reuse + bootstrap + up + zero-`eval` shell `cd` or `-x` exec)  |
| `wtlane pr <number> [--open] [--done] [--no-up] [--json]`                                                                     | Check out a GitHub PR into an isolated lane via `gh`, open its preview URL (`--open`), or clean it up (`--done`)                 |
| `wtlane run [--daemon \| -i] [--no-auto-snap] [--no-port-inject] [--service <name>] [--worktree <path>] -- <cmd...>` (`exec`) | Run a command with isolated env, framework port auto-injection, auto pre-migrate snap, and zero-zombie PGID tracking             |
| `wtlane snap save [name] \| restore [name\|latest] \| list \| delete <name>`                                                  | Save/restore SQLite & Postgres snapshots (auto keeps 3 rolling snaps, `> 500 MB` guard, safety snap before restore, non-primary) |
| `wtlane setup [--agents <list>] [--hook-mode advise\|guard\|enforce] [--no-hooks] [--dry-run] [--status] [--uninstall]`       | Configure global Skill, multi-repo MCP (7 agents), and tiered `guard` hooks (Claude, Cursor, Codex, Gemini, Antigravity)         |
| `wtlane init [--global] [--auto-isolate] [--with-claude] [--with-cursor] [--with-wt] [--force] [--json]`                      | Generate `wtlane.toml` (or zero-pollution sidecar), auto-isolate DB/Compose, and opt into Claude/Cursor/Worktrunk bridges        |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--skip-bootstrap] \| remove <path> [--force] [--keep-state]`                    | Create or remove git worktrees with automatic `wtlane up` / bootstrap / zero-zombie `wtlane down`                                |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--skip-bootstrap] [--non-interactive] [--json]`                  | Provision ports, bootstrap files/CoW deps, isolated state drivers, proxy routes, and env                                         |
| `wtlane down [--worktree <path>] [--volumes] [--keep-state] [--stop-timeout <ms>] [--json]`                                   | Gracefully stop PGID process groups, tear down state/snapshots/routes/volumes, and release ports                                 |
| `wtlane ps [--all] [--json]` / `wtlane logs [--proc <id>] [--follow] [--tail <n>]`                                            | List managed lane processes and inspect/tail redacted rotating logs                                                              |
| `wtlane trust [--status] [--revoke] [--json]` / `wtlane bootstrap [--force] [--json]`                                         | Approve/revoke repository hook fingerprints and run/re-run worktree bootstrap                                                    |
| `wtlane status [--all] [--json]` / `wtlane config show [--json]` / `wtlane env [--shell ...]`                                 | Inspect active lanes, effective config layers, and export isolated env vars                                                      |
| `wtlane ui [--port <n>] [--no-open] [--stop]` / `wtlane top [--repo] [--once]`                                                | Launch the War Room Web Control Tower or interactive terminal dashboard                                                          |
| `wtlane proxy start [--port <p>] [--tls [mkcert\|custom]] \| stop \| status \| logs`                                          | Manage `portless` (with Chain Mode telemetry relay) or built-in `:1355` HTTP/HTTPS proxy                                         |
| `wtlane gc [--dry-run] [--all] [--force] [--json]` / `wtlane doctor [--fix] [--json]`                                         | Reclaim orphaned DBs, `wtlane_snap_*` snapshots & Docker containers/volumes; audit scripts, Compose & drivers                    |
| `wtlane mcp [--worktree <path>] [--allow-up \| --allow-ops]`                                                                  | Start global multi-repo MCP server (8 read-only tools default; `--allow-ops` adds ensure/restart/snapshot/restore)               |
| `wtlane hook <claude-*\|cursor-before-shell\|codex-pre-tool\|gemini-before-tool\|antigravity-pre-tool>`                       | Deterministic fail-open agent hooks (`guard` default) and Claude `WorktreeCreate`/`WorktreeRemove` bridges                       |

## Documentation & Examples

- [Quickstart Guide](./docs/quickstart.md)
- [Configuration Reference (`wtlane.toml` v1, `[bootstrap]`, `[proxy]` TLS/Chain)](./docs/configuration.md)
- [Integrations Guide (7+ Agents, `guard` Hooks, Claude/Cursor Worktrees, `portless` Chain Mode, Docker Compose, MCP)](./docs/integrations.md)
- [Bundled Agent Skill (`skills/wtlane/SKILL.md`)](./skills/wtlane/SKILL.md)
- [Fullstack Demo (`examples/fullstack-demo/`)](./examples/fullstack-demo/)

## Local Development

Requires **Node.js 22.12+** and **pnpm** on **macOS, Linux, or WSL2** _(native Windows is on the roadmap)_:

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## License

[MIT](./LICENSE)
