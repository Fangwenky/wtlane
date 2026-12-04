<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_Ports, isolated Postgres/Redis/SQLite, Docker Compose &amp; Primary-DB Fuse for parallel Claude Code, Cursor, Codex &amp; other AI coding agents._

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

**English** | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | [한국어](./README.ko.md) | [Español](./README.es.md)

</div>

---

## Set It Up in One Prompt

Using Claude Code, Codex, Cursor, Gemini CLI, Antigravity, OpenCode, or Windsurf on **macOS, Linux, or WSL2**? Paste this once into your agent:

```text
Install wtlane globally (`npm i -g wtlane`, requires Node >= 22.12), run `wtlane setup`, and verify with `wtlane setup --status`.
Remind me to start a new session or restart my agent/editor so the global Skill, MCP server, and Hooks take effect.
```

> **What `wtlane setup` configures:** Installs the global Skill + multi-repo MCP server for all 7 detected agents without overwriting existing configs, and enables non-blocking `advise` hooks by default for Hook-capable agents (**Claude Code & Cursor**; the other 5 agents work via Skill + MCP). Pass `--no-hooks` to skip hooks. Native Windows support is on the roadmap (use WSL2 on Windows today).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane Control Tower UI — live parallel worktree lanes, port health probes, clickable .localhost routes, and real-time proxy traffic" width="100%" />
  </picture>
</p>

<p align="center"><em>Built-in local Control Tower (<code>wtlane ui</code>) &amp; live terminal dashboard (<code>wtlane top</code>) — zero external dependencies, zero-config ready out of the box.</em></p>

## Why `wtlane`?

`git worktree` isolates your code, not your runtime—running multiple branches or AI coding agents in parallel sounds great until ports, databases, Docker containers, and cookies collide. `wtlane` isolates everything that actually breaks.

| Without `wtlane`                                                                                                           | With `wtlane`                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spin up 3 parallel branches in Claude Code, Codex, or Antigravity → `EADDRINUSE: address already in use :::3000`.          | Deterministic cross-repo port slots verified against live TCP availability—every worktree gets its own collision-free range.                              |
| Agent B runs `migrate reset` or a seed script → wipes your main dev database mid-feature.                                  | Instant isolated databases (`TEMPLATE` clone / WAL-safe SQLite / exclusive Redis DB) plus a **Primary-State Fuse** that blocks accidental writes to main. |
| `localhost:3000` and `localhost:3001` share cookies → switching tabs logs you out of both apps.                            | Clean per-worktree `*.localhost` subdomains (`feat-billing.localhost`, `fix-auth.localhost`) with separate origins and WebSocket/HMR support.             |
| Next week you `rm -rf` old branch folders → zombie Postgres DBs, dirty Redis keys, and orphaned Docker containers pile up. | One command (`wtlane gc`) sweeps orphaned databases, containers, volumes, and routes back to zero—while respecting `git worktree lock`.                   |

Works **Zero-Config** out of the box—no `wtlane.toml` required in your repo. If a linked worktree `.env` points to your primary database or Redis, run **`wtlane init --global --auto-isolate`** once to generate a zero-pollution global sidecar config with active Postgres, SQLite, or Redis isolation blocks (referencing env var names only, never plaintext secrets)—or check in an optional team-shared `wtlane.toml`.

## Where `wtlane` Fits

`wtlane` does not reinvent git worktree management or local HTTPS routing—it fills the stateful runtime gap between them.

| Tool                                                                          | Owns                                            | Role in Your Stack                                                                          |
| ----------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | Branches & directories                          | **Code isolation** — create, switch, and remove worktrees                                   |
| [`portless`](https://github.com/vercel-labs/portless)                         | Local `.localhost` HTTPS                        | **Routing & TLS** — named local hostnames and reverse proxy                                 |
| **`wtlane`**                                                                  | **Ports, `.env`, DBs, Compose, Fuse, GC & MCP** | **Stateful runtime isolation** — makes parallel stacks actually runnable without collisions |

> **Not the 114th worktree switcher** — `wtlane` is the missing runtime layer that lets your existing `wt`, `portless`, and coding agents run side by side without stepping on each other.

## Why Developers Stick With `wtlane`

1. **Primary-State Fuse (Zero Accidental Main-DB Wipes)**
   Normalizes `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, PostgreSQL `search_path`, SQLite relative/symlink paths, and `COMPOSE_PROJECT_NAME`. If a linked worktree resolves to your primary database or Compose stack, `wtlane` trips the fuse and halts immediately (override explicitly with `--unsafe-allow-primary-state`, always with loud warnings).

2. **Zero-Touch Docker Compose (`!override`)**
   Never edits a single line of your repository's `docker-compose.yml`. Generates `.wtlane/docker-compose.override.yml` using Compose v2.20+ `!override` to replace hardcoded host ports and inject isolated project names plus `com.wtlane.managed` tracking labels—keeping `git status` completely clean.

3. **4 Built-in State Drivers, 0 Native Addons**
   - **PostgreSQL**: instant `CREATE DATABASE ... WITH TEMPLATE` clones (or isolated schemas), optional `migrate_cmd`/`seed_cmd` hooks on creation/reset, and PG 13+ `DROP DATABASE ... WITH (FORCE)` teardown.
   - **SQLite**: WAL-safe online snapshots (`VACUUM INTO`), optional `migrate_cmd`, and strict worktree path containment.
   - **Redis**: cross-repo exclusive `db-index` leases (DB 0 stays reserved for primary; `key-prefix`/`instance` are reserved/unimplemented) and single-DB `FLUSHDB` teardown—never `FLUSHALL`.
   - **Docker Compose**: static safety scanner + `!override` port remapping + labeled teardown guardrails.
   - **100% pure JS/TS on Node.js 22+ (macOS / Linux / WSL2)**—zero native addons, goodbye `node-gyp`.

4. **`portless`-First, Zero-Config Built-in HTTP Fallback**
   In `mode = "auto"`, `wtlane` detects and reuses an already-running `portless` proxy for portless HTTPS (note: live proxy traffic streaming in Control Tower is currently shown as unavailable under `portless`). No `portless` installed? It seamlessly runs its built-in pure-Node `:1355` local **HTTP/1.1 + WebSocket (HMR)** reverse proxy with live Control Tower traffic telemetry and automatic IPv4 → IPv6 `[::1]` upstream fallback.

5. **Obsessive Orphan GC & One-Command Diagnostics**
   Deleted a worktree with `rm -rf`? `wtlane gc` tracks down and removes orphaned databases, containers, volumes, and proxy routes while strictly honoring `git worktree lock`. Run `wtlane doctor --fix` to auto-fix `.gitignore` entries and get actionable remediation steps for hardcoded ports, Compose hazards, state drivers, proxy, and dual-stack loopback health.

6. **Built for AI Coding Agents from Day One**
   Every lifecycle command speaks consistent `--json`, and `wtlane mcp` runs a strictly read-only MCP stdio server that auto-redacts `PGPASSWORD`, secret webhook/credential URLs, libpq `password=...` strings, and API tokens—so agents read exact lane ports and URLs instead of guessing `localhost:3000`.

7. **Built-in Control Tower (`wtlane ui`) & Live Terminal Monitor (`wtlane top`)**
   Run `wtlane ui` to open a zero-dependency Swiss-minimalist Web Control Tower (`http://wtlane.localhost:1355`) with live SSE port probes, clickable `.localhost` routes, sanitized proxy traffic, read-only Doctor diagnostics, and safe lane teardown/GC—or run `wtlane top` for an instant zero-dependency terminal dashboard across all repos.

## 30-Second Quickstart

### 1. Install & Connect Your Coding Agents Once

```sh
# Install globally (Node >= 22.12 on macOS/Linux/WSL2; optional: npm i -g portless for HTTPS, otherwise built-in :1355 HTTP runs automatically)
npm i -g wtlane

# Auto-detect Claude Code, Codex, Cursor, Gemini CLI, Antigravity, OpenCode, and Windsurf:
# installs global Skill + multi-repo MCP for all 7, and non-blocking `advise` hooks for Claude Code & Cursor
wtlane setup
```

### 2. Spin Up a Parallel Agent Lane (Zero-Config)

```sh
# Create a linked worktree and auto-provision ports, env, and *.localhost routes — no wtlane.toml required
wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth -- pnpm dev

# Or pair with Worktrunk (`wt`):
# wt switch --create feat-auth && wtlane up && wtlane exec -- pnpm dev
```

### 3. Monitor Every Lane Live (`wtlane ui` / `wtlane top`)

```sh
# Open the local Web Control Tower (live port health probes, clickable *.localhost routes, sanitized proxy traffic, Doctor)
wtlane ui

# Or monitor all repos right in your terminal
wtlane top
```

Need isolated Postgres, Redis, SQLite, or Docker Compose? Run **`wtlane init --global --auto-isolate`** to auto-generate a zero-pollution global sidecar config from your `.env` (leaves `git status` untouched, never writes plaintext secrets), or `wtlane init --auto-isolate --with-wt` + `wtlane doctor --fix` for a team-shared `wtlane.toml` and Worktrunk hooks.

Want to try it right now with zero setup? Check out [`examples/fullstack-demo/`](./examples/fullstack-demo/).

## How a Lane Works

```text
  Worktree A (feat/billing)             Worktree B (fix/auth)
  slot 0 · ports 14000..14009           slot 1 · ports 14010..14019
               \                                     /
                v                                   v
  +---------------------------------------------------------------+
  |                            wtlane                             |
  |   port pool   |   layered .env   |   Primary-State Fuse       |
  +---------------------------------------------------------------+
          |                                               |
          v                                               v
  +---------------------------+       +-------------------------------+
  |  Isolated State Drivers   |       |  Local Proxy (mode = "auto")  |
  |  - Postgres (TEMPLATE)    |       |  portless HTTPS               |
  |  - SQLite (WAL backup)    |       |    or built-in :1355 (HTTP/WS)|
  |  - Redis (db_index lease) |       +-------------------------------+
  |  - Compose (!override)    |                       |
  +---------------------------+                       v
                                        feat-billing.localhost
                                        fix-auth.localhost
```

## Optional Declarative `wtlane.toml`

`wtlane` runs **Zero-Config** out of the box. When you want custom service topology or isolated Postgres, Redis, SQLite, or Docker Compose state, configure either a zero-pollution global sidecar (`wtlane init --global --auto-isolate`) or a repo-level `wtlane.toml`—every field is strictly validated against the `version = 1` schema ([full reference](./docs/configuration.md)):

```toml
version = 1

[project]
name = "acme-app"

[ports]
pool = [14000, 19999]
slot_size = 10

[ports.services]
web = 0
api = 1
redis = 2

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.local"
protect_main_db = true

[env.vars]
PORT = "{{ports.web}}"
API_PORT = "{{ports.api}}"
API_URL = "{{routes.api.url}}"
CORS_ORIGINS = "{{routes.web.url}}"

[state.db]
driver = "postgres"
strategy = "template"
prefix = "wtlane_acme_"
template = "acme_template"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_acme_"

[[state.infra.services.redis.ports]]
container = 6379
port_ref = "redis"

[proxy]
mode = "auto"
port = 1355

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"

[routes.api]
subdomain = "api-{{worktree.slug}}"
port_ref = "api"
```

## CLI Cheat Sheet

| Command                                                                                                                                    | Description                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--skills-only] [--mcp-only] [--no-hooks] [--dry-run] [--status] [--uninstall] [--json]`                   | Detect installed agents and configure global Skill + MCP (7 agents) and default `advise` hooks (Claude Code & Cursor; `--no-hooks` to skip) |
| `wtlane init [--global] [--auto-isolate] [--with-wt] [--force] [--json]`                                                                   | Generate `wtlane.toml` (or zero-pollution sidecar with `--global`), auto-detecting active `[state.*]` drivers with `--auto-isolate`         |
| `wtlane config show [--worktree <path>] [--config <path>] [--json]`                                                                        | Inspect effective resolved configuration, source layer, and artifact storage mode                                                           |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--json] \| remove <path> [--force] [--keep-state] [--json]`                                  | Create or remove a git worktree with automatic `wtlane up` / `wtlane down` lifecycle                                                        |
| `wtlane up [--worktree <path>] [--config <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | Provision ports, state drivers, proxy routes, and isolated env                                                                              |
| `wtlane down [--worktree <path>] [--config <path>] [--keep-state] [--json]`                                                                | Tear down isolated state, unregister routes, release ports, and clean env                                                                   |
| `wtlane status [--all] [--worktree <path>] [--config <path>] [--json]`                                                                     | Inspect workspaces, ports, state resources, proxy backend, and `.localhost` URLs                                                            |
| `wtlane top [--interval <ms>] [--once] [--repo] [--json]`                                                                                  | Open the zero-dependency live terminal dashboard for active lanes, port probes, and proxy traffic                                           |
| `wtlane ui [--port <n>] [--no-open] [--foreground] [--stop] [--json]`                                                                      | Launch or stop the built-in multi-lane Web Control Tower (`http://wtlane.localhost:1355`)                                                   |
| `wtlane env [--worktree <path>] [--config <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--unsafe-allow-primary-state] [--json]`         | Emit isolated env vars (`eval "$(wtlane env)"`)                                                                                             |
| `wtlane exec [--worktree <path>] [--config <path>] [--no-auto-up] [--unsafe-allow-primary-state] -- <cmd...>`                              | Run any command with isolated env injected in-memory                                                                                        |
| `wtlane proxy start [--port <port>] [--json] \| stop [--json] \| status [--json] \| logs [--lines <count>]`                                | Manage the local HTTP/WS reverse proxy (`portless` or built-in `:1355`)                                                                     |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                                         | Reclaim orphaned DBs, Compose stacks, ports, and routes from deleted worktrees                                                              |
| `wtlane doctor [--worktree <path>] [--config <path>] [--fix] [--json]`                                                                     | Audit `.gitignore`, Compose safety, hardcoded ports, drivers, proxy, and loopback (`--fix` auto-fixes `.gitignore` entries)                 |
| `wtlane mcp [--worktree <path>] [--allow-up]`                                                                                              | Start the global multi-repo JSON-RPC 2.0 MCP stdio server (opt-in `--allow-up` for ensure)                                                  |
| `wtlane hook claude-session-start \| claude-pre-tool \| cursor-before-shell`                                                               | Run lightweight deterministic hooks for Claude Code and Cursor (`advise` default / `enforce`)                                               |

## MCP Integration (Claude Code / Codex / Antigravity)

`wtlane mcp` exposes 4 strictly read-only tools—zero file writes, zero daemon starts, zero registry mutations:

- `wtlane_status` — active workspaces, allocated ports, sanitized state metadata, and health
- `wtlane_env` — rendered isolated env with `PGPASSWORD`, secret webhook/credential URLs, libpq passwords, and API tokens automatically redacted
- `wtlane_routes` — live `.localhost` URLs and active reverse proxy backend
- `wtlane_doctor` — read-only 6-category environment diagnostics

**Claude Code** (`.mcp.json` or `~/.claude.json`):

```json
{
  "mcpServers": {
    "wtlane": {
      "command": "wtlane",
      "args": ["mcp"]
    }
  }
}
```

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.wtlane]
command = "wtlane"
args = ["mcp"]
```

**Antigravity** (`mcp_config.json`):

```json
{
  "mcpServers": {
    "wtlane": {
      "command": "wtlane",
      "args": ["mcp"]
    }
  }
}
```

## Documentation & Examples

- [Quickstart Guide](./docs/quickstart.md)
- [Configuration Reference (`wtlane.toml` v1)](./docs/configuration.md)
- [Integrations Guide (Worktrunk, `portless`, Docker Compose, MCP)](./docs/integrations.md)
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
