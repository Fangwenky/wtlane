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

<p align="center"><em>Built-in local Control Tower (<code>wtlane ui</code>) &amp; interactive terminal monitor (<code>wtlane top</code>) — redacted SSE logs, safe DB reset, one-click env copy, and zero-zombie lane stop.</em></p>

## Why `wtlane`?

`git worktree` isolates your code, not your runtime—running multiple branches or AI coding agents in parallel breaks down as soon as ports, databases, Docker containers, cookies, and orphaned background processes collide. `wtlane` isolates every stateful piece of your local stack.

| Without `wtlane`                                                                                                   | With `wtlane`                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spin up 3 parallel branches in Claude Code, Codex, or Antigravity → `EADDRINUSE: address already in use :::3000`.  | Deterministic cross-repo port slots verified against live dual-stack TCP (`127.0.0.1` + `::1`) + two-stage Monorepo auto-detection (pnpm/npm/yarn/Nx/Turbo/Go/Rust, up to 6 svcs).          |
| Agent B runs `prisma migrate reset` or `dropdb` → wipes your main dev database mid-feature.                        | Tiered **`guard`** hooks block destructive commands unwrapped in linked worktrees, backed by isolated DBs (`TEMPLATE`/schema-dump/Prisma `?schema=`/SQLite/Redis) + **Primary-State Fuse**. |
| `wtlane down` or closing an agent leaves orphaned child/grandchild dev servers clinging to ports.                  | PGID process-group management (`wtlane exec --daemon`, `wtlane ps`, `wtlane logs`) with cross-platform quad-tuple anti-PID-reuse verification eliminates zombie processes.                  |
| Every fresh worktree stalls minutes reinstalling `node_modules` and recreating ignored files.                      | Cold-start `[bootstrap]` copies `.worktreeinclude` (hard-excluding `.env*`/`.venv`) and CoW-clones `node_modules` (`deps = "cow"`) when lockfile hashes match, gated by `wtlane trust`.     |
| `docker-compose.yml` has `container_name` and hardcoded ports; `rm -rf` leaves orphan containers & volumes behind. | Zero-touch Compose (`!reset null` + `networks.aliases` + `ports_mode = "auto"` + labeled named volumes) and 4-guardrail Docker label GC (`wtlane gc`) sweep everything back to zero.        |

Works **Zero-Config** out of the box—no `wtlane.toml` required in your repo. Need Postgres, SQLite, Redis, or Docker Compose isolation without touching `git status`? Run **`wtlane init --global --auto-isolate`** once (env var names only, never plaintext secrets), or opt into native worktree bridges with **`wtlane init --with-claude`** / **`wtlane init --with-cursor`**.

## Where `wtlane` Fits

`wtlane` does not reinvent git worktree management or local HTTPS routing—it fills the stateful runtime gap between them.

| Tool                                                                          | Owns                                                        | Role in Your Stack                                                                          |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | Branches & directories                                      | **Code isolation** — create, switch, and remove worktrees                                   |
| [`portless`](https://github.com/vercel-labs/portless)                         | Local `.localhost` HTTPS                                    | **Routing & TLS** — named local hostnames and `:443` HTTPS                                  |
| **`wtlane`**                                                                  | **Ports, `.env`, DBs, Compose, PGID Procs, Fuse, GC & MCP** | **Stateful runtime isolation** — makes parallel stacks actually runnable without collisions |

## Core Capabilities

1. **Cold-Start Bootstrap & Repo Script Trust (`[bootstrap]`, `wtlane trust`, `wtlane bootstrap`)**
   First `wtlane up` in a linked worktree copies `.worktreeinclude` files (strictly excluding `.env*`, `.wtlane/`, and Python `.venv`) and CoW-clones `node_modules` (`deps = "cow"` default: lockfile SHA-256 pre-check + macOS same-volume `cp -cRP` / Linux `--reflink=always` probe, zero physical-copy surprises, `.venv` never copied). Repo-defined hooks (`post_create`/`post_up`/`pre_down`/`migrate_cmd`/`seed_cmd`) require one-time approval via `wtlane trust` so untrusted repos never execute silently in agent sessions.

2. **True Zero-Config Docker Compose & Database Isolation (0 Native Addons)**
   - **Docker Compose**: Never edits your `docker-compose.yml`. Auto-resets `container_name` via Compose v2.24.4+ `!reset null` (preserving cross-container hostnames with `networks.aliases`), losslessly remaps short/long/range port mappings (`ports_mode = "auto"`), tags named volumes with `com.wtlane.managed=true`, supports `wtlane down --volumes`, and sweeps orphaned containers + volumes via 4-guardrail label GC (`wtlane gc`, never touching `external: true` volumes).
   - **PostgreSQL**: `TEMPLATE` clones with `on_template_busy = "error" | "schema-dump" | "terminate"` fallback, `url_schema_style = "auto"` (automatic Prisma `?schema=` compatibility + Primary-State Fuse normalization), `migrate_cmd`/`seed_cmd`, and PG 13+ `WITH (FORCE)` teardown.
   - **SQLite & Redis**: WAL-safe `VACUUM INTO` snapshots; cross-repo exclusive Redis `db-index` leases (DB 0 reserved for primary, `flush_on_acquire = true` on newly acquired slots only).
   - **Dual-Stack Port Probing**: Verifies port availability across both `127.0.0.1` and `::1`.

3. **Zero-Zombie PGID Process Management & Redacted Rotating Logs (`exec`, `ps`, `logs`)**
   - `wtlane exec -- <cmd>` runs in a managed PGID process group (or `--daemon` for detached background servers; `-i` / auto-detected interactive CLIs like `psql`/`vim`/`bash` pass straight through to the native TTY).
   - Graceful `SIGTERM` → `SIGKILL` teardown performs **dual quad-tuple PID verification** (Linux `boot_id + /proc/stat` start ticks; macOS `LC_ALL=C TZ=UTC ps`) before signaling, preventing PID-reuse misfires and never killing unmanaged external processes.
   - Rotating logs (`2 MB × 2` per process) and CLI/SSE streams run through a shared streaming redactor scrubbing URIs, tokens, and multi-line PEM private keys.

4. **Closed-Loop Control Tower (`wtlane ui`) & Interactive Terminal Monitor (`wtlane top`)**
   - **`wtlane ui`**: Zero-dependency (`< 35 KB`, zero `innerHTML`, zero external CDNs, 4-layer CSRF protection) local Web Control Tower with live SSE port probes, managed process pills, **Redacted SSE Log Drawer**, **Reset DB** (hard `403` blocked on primary lanes), **Copy Non-Secret Env Snippet**, and **Stop Lane** (zero-zombie PGID teardown).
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
# Create a linked worktree + bootstrap + provision ports/routes (no wtlane.toml needed)
wtlane wt add ../feat-auth -b feat-auth

# Run as a managed background daemon and tail redacted logs
wtlane exec --worktree ../feat-auth --daemon -- pnpm dev
wtlane ps
wtlane logs --worktree ../feat-auth --follow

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

| Command                                                                                                                 | Description                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--hook-mode advise\|guard\|enforce] [--no-hooks] [--dry-run] [--status] [--uninstall]` | Configure global Skill, multi-repo MCP (7 agents), and tiered `guard` hooks (Claude, Cursor, Codex, Gemini, Antigravity)  |
| `wtlane init [--global] [--auto-isolate] [--with-claude] [--with-cursor] [--with-wt] [--force] [--json]`                | Generate `wtlane.toml` (or zero-pollution sidecar), auto-isolate DB/Compose, and opt into Claude/Cursor/Worktrunk bridges |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--skip-bootstrap] \| remove <path> [--force] [--keep-state]`              | Create or remove git worktrees with automatic `wtlane up` / bootstrap / zero-zombie `wtlane down`                         |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--skip-bootstrap] [--non-interactive] [--json]`            | Provision ports, bootstrap files/CoW deps, isolated state drivers, proxy routes, and env                                  |
| `wtlane down [--worktree <path>] [--volumes] [--keep-state] [--stop-timeout <ms>] [--json]`                             | Gracefully stop PGID process groups, tear down state/routes/volumes, and release ports                                    |
| `wtlane exec [--daemon \| -i] [--worktree <path>] -- <cmd...>`                                                          | Run a command with isolated env under PGID tracking (foreground, `--daemon`, or native TTY `-i`)                          |
| `wtlane ps [--all] [--json]` / `wtlane logs [--proc <id>] [--follow] [--lines <n>]`                                     | List managed lane processes and inspect/tail redacted rotating logs                                                       |
| `wtlane trust [--status] [--revoke] [--json]` / `wtlane bootstrap [--force] [--json]`                                   | Approve/revoke repository hook fingerprints and run/re-run worktree bootstrap                                             |
| `wtlane status [--all] [--json]` / `wtlane config show [--json]` / `wtlane env [--shell ...]`                           | Inspect active lanes, effective config layers, and export isolated env vars                                               |
| `wtlane ui [--port <n>] [--no-open] [--stop]` / `wtlane top [--repo] [--once]`                                          | Launch the closed-loop Web Control Tower or interactive terminal dashboard                                                |
| `wtlane proxy start [--port <p>] [--tls [mkcert\|custom]] \| stop \| status \| logs`                                    | Manage `portless` (with Chain Mode telemetry relay) or built-in `:1355` HTTP/HTTPS proxy                                  |
| `wtlane gc [--dry-run] [--all] [--force] [--json]` / `wtlane doctor [--fix] [--json]`                                   | Reclaim orphaned DBs + labeled Docker containers/volumes; audit scripts (incl. monorepo sub-packages), Compose & drivers  |
| `wtlane mcp [--worktree <path>] [--allow-up]`                                                                           | Start the global multi-repo read-only JSON-RPC 2.0 MCP stdio server                                                       |
| `wtlane hook <claude-*\|cursor-before-shell\|codex-pre-tool\|gemini-before-tool\|antigravity-pre-tool>`                 | Deterministic fail-open agent hooks (`guard` default) and Claude `WorktreeCreate`/`WorktreeRemove` bridges                |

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
