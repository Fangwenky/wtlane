# wtlane

**English** | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | [한국어](./README.ko.md) | [Español](./README.es.md)

Declarative runtime resource, port, database & Docker Compose isolation orchestrator for parallel git worktrees and coding agents.

Zero native addons. Pure Node.js 22+. Works seamlessly with **Worktrunk** and **portless**.

## 30-Second Quickstart: Worktrunk + wtlane + portless

Pair [`Worktrunk`](https://github.com/max-sixty/worktrunk) (git worktree lifecycle), `wtlane` (ports, databases, Docker Compose & env isolation), and [`portless`](https://github.com/vercel-labs/portless) (or `wtlane`'s built-in `:1355` reverse proxy) to give every parallel branch or coding agent its own isolated runtime stack automatically:

```sh
# 1. Install wtlane (and optionally portless)
npm i -g wtlane
# Optional: npm i -g portless  (wtlane auto-detects portless or falls back to its built-in :1355 proxy)

# 2. Generate wtlane.toml and print Worktrunk hooks
wtlane init --with-wt

# 3. Add the hooks to .config/wt.toml in your repo:
#    [hooks]
#    post-create = "wtlane up"
#    pre-remove  = "wtlane down"

# 4. Verify your local toolchain & auto-ignore generated files
wtlane doctor --fix

# 5. Create parallel worktrees — every branch gets isolated ports, DB/Compose state, and .localhost URLs
wt switch --create feat/billing
wtlane status
wtlane exec -- npm run dev
```

Not using Worktrunk? Plain `git worktree add` works identically:

```sh
git worktree add ../my-app-feat feat/billing
cd ../my-app-feat
wtlane up
wtlane exec -- npm run dev
```

See the runnable zero-dependency [`examples/fullstack-demo/`](./examples/fullstack-demo/) and [Quickstart Guide](./docs/quickstart.md).

## Core Capabilities

- **Declarative Contract (`wtlane.toml`)**: Strictly validated `version = 1` TOML schema covering project metadata, deterministic port pools & slots, `.env` delivery rules, state drivers, proxy mode, and HTTP/WS routes. See [Configuration Reference](./docs/configuration.md).
- **Deterministic Cross-Repo Port Slots**: Maps each worktree to a collision-free slot under `registry.lock`, verifies live TCP availability on `127.0.0.1`, and eliminates port drift across repeated `wtlane up` runs.
- **Native Zero-Native-Addon State Drivers**:
  - **PostgreSQL (`pg`, pure JS)**: Per-worktree database (`template` strategy) or schema (`schema` strategy with URL-encoded `options=-csearch_path%3D<schema>`), safe template-in-use (`55006`) handling, PG >= 13 `DROP DATABASE ... WITH (FORCE)` (with 3-step fallback on PG < 13), and double drop guardrails.
  - **SQLite (`node:sqlite` + `sqlite3` CLI fallback)**: WAL-safe online backups (`VACUUM INTO` -> `.backup` -> safe static fallback refusing non-empty `-wal`), strict worktree path containment, and `-wal`/`-shm` sidecar cleanup.
  - **Redis (pure JS RESP2 TCP/TLS)**: Cross-repo exclusive logical DB leases (`db_range`, default `[1, 15]`, reserving DB 0 for primary) and strict `SELECT <db>` + `FLUSHDB` teardown (never `FLUSHALL`).
  - **Docker Compose (`yaml`, Compose v2.20+ `!override`)**: Static safety scanner (`container_name` error, unmanaged host port warnings, external/fixed volume policy), zero-touch `.wtlane/docker-compose.override.yml` generation using `!override`, `com.wtlane.managed` label enforcement, and triple teardown guardrails that work even after `rm -rf`.
- **Local Reverse Proxy (`portless` + Built-in `:1355` Proxy)**:
  - `auto` mode probes `portless` (`node_modules/.bin` & `PATH`), reuses any already-running `portless` proxy (preserving `https`/`443` or `http`/`1355`), or falls back seamlessly to `wtlane`'s pure-Node HTTP/1.1 + WebSocket/HMR daemon bound to `127.0.0.1:1355` with a `0600` Unix Domain Socket control plane.
- **Primary Database & Compose Safety Fuse**: Refuses to write env files or spawn commands if a linked worktree resolves to the primary worktree's PostgreSQL, Redis, SQLite, or Docker Compose project (`--unsafe-allow-primary-state` to override explicitly).
- **Environment Diagnostics (`wtlane doctor`)**: Checks 6 categories — Git `.gitignore` protection & orphan records (with safe atomic `--fix`), Docker Compose static isolation, hardcoded ports in `package.json`/`Makefile`/`pyproject.toml`, driver connectivity & permissions, proxy/`portless` readiness, and `.localhost` DNS + IPv4/IPv6 loopback binding.
- **Global Orphan Garbage Collector (`wtlane gc`)**: Reclaims PostgreSQL, SQLite, Redis, Docker Compose stacks, portless aliases, and built-in proxy routes left behind by deleted (`rm -rf`) worktrees.
- **Read-Only MCP Server (`wtlane mcp`)**: Native Node 22 JSON-RPC 2.0 stdio server with zero side effects and strict secret/URI redaction, built for Claude Code, Codex, and Antigravity.

## CLI Cheat Sheet

| Command                                                                                                                  | Description                                                                      |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `wtlane init [--with-wt] [--force] [--json]`                                                                             | Scan project and generate `wtlane.toml` (plus optional Worktrunk hooks)          |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | Provision ports, state drivers, proxy routes, and isolated env                   |
| `wtlane down [--worktree <path>] [--keep-state] [--json]`                                                                | Tear down isolated state, unregister routes, release ports, and clean env        |
| `wtlane status [--all] [--worktree <path>] [--json]`                                                                     | Inspect workspaces, ports, state resources, proxy backend, and `.localhost` URLs |
| `wtlane env [--worktree <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--json]`                                        | Emit isolated env vars (`eval "$(wtlane env)"`)                                  |
| `wtlane exec [--worktree <path>] [--no-auto-up] -- <cmd...>`                                                             | Run any command with isolated env injected in-memory                             |
| `wtlane proxy start\|stop\|status\|logs`                                                                                 | Manage the local HTTP/WS reverse proxy (`portless` or built-in `:1355`)          |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                       | Clean up orphaned resources and routes from deleted git worktrees                |
| `wtlane doctor [--worktree <path>] [--fix] [--json]`                                                                     | Diagnose git ignores, Compose, scripts, drivers, proxy, and loopback health      |
| `wtlane mcp [--worktree <path>]`                                                                                         | Start the read-only JSON-RPC 2.0 MCP stdio server                                |

## MCP Integration (Claude Code / Codex / Antigravity)

`wtlane mcp` runs a strictly read-only MCP server over stdio exposing 4 tools (`wtlane_status`, `wtlane_env`, `wtlane_routes`, `wtlane_doctor`). Sensitive keys (`API_KEY`, `DB_PASSWORD`, etc.), API tokens (`sk-`, `ghp_`, `xoxb-`, `Basic`, PEM), and credential-bearing URIs (`scheme://***:***@host/...`) are redacted automatically.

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

See [Integrations Guide](./docs/integrations.md) for detailed Worktrunk, `portless`, Docker Compose, and MCP recipes.

## Documentation

- [Quickstart Guide](./docs/quickstart.md)
- [Configuration Reference (`wtlane.toml` v1)](./docs/configuration.md)
- [Integrations (Worktrunk, portless, Docker Compose, MCP)](./docs/integrations.md)
- [Fullstack Demo (`examples/fullstack-demo/`)](./examples/fullstack-demo/README.md)

## Local Development

Requires **Node.js 22.12+** and **pnpm**.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
./dist/cli.js --version
./dist/cli.js --help
```

## License

[MIT](./LICENSE)
