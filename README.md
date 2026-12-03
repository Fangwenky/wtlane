# wtlane

Declarative runtime resource, port, database & Docker Compose isolation orchestrator for parallel git worktrees and coding agents.

## Why wtlane?

Running multiple git worktrees (or parallel coding agents) on the same machine quickly runs into port collisions, shared local databases, conflicting `.env` files, and tangled Docker Compose stacks. `wtlane` provides a single declarative `wtlane.toml` contract and a lightweight, zero-native-addon Node.js CLI to isolate every worktree cleanly.

## Core Capabilities

- **Declarative Configuration (`wtlane.toml`)**: Strictly validated `version = 1` TOML schema covering project metadata, deterministic port pools & slots, `.env` generation rules, state drivers, proxy mode, and HTTP/WS routes.
- **Git Worktree Detection & DNS-Safe Slugs**: Resolves primary vs. linked worktrees via `git worktree list --porcelain` with `realpath` normalization, computes stable SHA-256 `workspace_id` values, and generates collision-free DNS-safe slugs (`<= 40` chars) with deterministic hash disambiguation.
- **Cross-Repo Deterministic Port Slot Allocator**: Maps each worktree to a deterministic port slot under `registry.lock`, avoids collisions across all active repositories, probes `127.0.0.1` with live TCP listeners, and keeps ports drift-free across repeated `wtlane up` runs.
- **Env Template Renderer & 3 Delivery Modes**: Loads primary `env.base_files`, renders `{{worktree.*}}`, `{{ports.*}}`, `{{routes.<name>.{url,host,hostname,protocol,subdomain,port}}}`, `{{state.*}}`, and `${VAR}` references without dumping host `process.env`, and delivers via `file` (atomic `.env.wtlane`), `managed-block` (idempotent `# >>> wtlane managed` / `# <<< wtlane managed` preserving user lines), or `none` (in-memory only). Standard ports (`:80` / `:443`) are automatically omitted from `{{routes.<name>.url}}` and `{{routes.<name>.host}}`.
- **Native Zero-Native-Addon State Drivers**:
  - **PostgreSQL (`pg`, pure JS)**: Isolates per-worktree databases (`template` strategy: `wtlane_<proj>_<slug>_<hash4>`, `<= 63` bytes) or schemas (`schema` strategy with URL-encoded `options=-csearch_path%3D<schema>` preserving existing query params). Handles template-in-use (`55006`) without killing connections unless `--force-terminate` / `terminate_template_connections = true` is set, uses `DROP DATABASE ... WITH (FORCE)` on PG >= 13 (with 3-step `REVOKE`/`pg_terminate_backend`/`DROP` + 200/500/1000ms backoff fallback on PG < 13), and enforces double guardrails on all drops.
  - **SQLite (`node:sqlite` + `sqlite3` CLI fallback)**: Performs WAL-safe online backups (`VACUUM INTO` -> `.backup` -> safe static fallback refusing non-empty `-wal`), enforces strict worktree containment against path traversal & symlink escapes, and cleans up `-wal`/`-shm` sidecars on teardown.
  - **Redis (pure JS RESP2 TCP/TLS)**: Allocates cross-repo exclusive logical DB indices (`db_range`, default `[1, 15]`, reserving DB 0 for primary) under `registry.lock`, tears down strictly via `SELECT <db>` + `FLUSHDB` (never `FLUSHALL`), and hints `wtlane gc` when slots are exhausted.
  - **Docker Compose (`yaml`, pure JS, Compose v2.20+ `!override`)**:
    - **Static Safety Scanner**: Parses single or multi-file Compose stacks before startup, blocking hardcoded `container_name` (error), warning on unmanaged host ports (short & long syntax, without false positives on container-only ports) with pasteable `wtlane.toml` snippets, and enforcing `volumes.external_policy` (`"warn"` / `"error"` / `"allow"`) on `external` and fixed-name top-level volumes.
    - **Zero-Touch Override Generation**: Never modifies original `docker-compose.yml` files; atomically writes `.wtlane/docker-compose.override.yml` (guarded by `# Managed by wtlane — DO NOT EDIT`) using Compose Spec v2.20+ `!override` port replacement and injects `com.wtlane.managed`, `com.wtlane.project`, and `com.wtlane.workspace_id` labels onto every service.
    - **Hardened Execution & Triple Teardown Guardrails**: Validates `docker compose version --short >= 2.20.0`, enforces strict allowlists on `up_args` and `profiles`, invokes `docker` strictly via `execFile` array args (zero shell concatenation), auto-injects `COMPOSE_PROJECT_NAME` and exposes `{{state.<name>.project_name}}`, `{{state.<name>.override_file}}`, `{{state.<name>.ports.<svc>_<container>}}`, and single-port `{{state.<name>.ports.<svc>}}`. Teardown enforces 3 guardrails (`wtlane_` prefix, registry `project_name` match, and verifying every container carries `com.wtlane.managed=true` + `com.wtlane.project=<project_name>`) and works even after a worktree directory has been deleted (`rm -rf`).
- **Local Reverse Proxy (`portless` Integration + Built-in `1355` Proxy)**:
  - **4 Proxy Modes (`[proxy].mode`)**:
    - `auto` (default): Probes `node_modules/.bin/portless` and `PATH` (`1500ms` timeout, zero shell concatenation). Reuses any already-running `portless` proxy (preserving active `https`/`http` protocol and port such as `443` or `1355` without restarting it), starts non-privileged `portless proxy start --port <n>` if installed and stopped (never `sudo`), or seamlessly falls back to the built-in proxy while recording the fallback reason for `wtlane status` and `wtlane proxy status`.
    - `portless`: Forces `portless` (`alias <subdomain> <port> --force` / `alias --remove <subdomain>` with strict DNS label validation); errors clearly if unavailable.
    - `builtin`: Forces the built-in singleton daemon on `127.0.0.1:<port>` (default `1355`), refusing to clobber a port held by a non-`wtlane` process.
    - `off` (or `wtlane up --no-proxy`): Skips proxy startup/registration and gracefully degrades `{{routes.<name>.url}}` to `http://127.0.0.1:<port>`.
  - **Built-in HTTP/1.1 & WebSocket/HMR Daemon**: Pure Node 22 (`node:http` / `node:net`, zero native addons). Data plane binds strictly to `127.0.0.1:<port>`; control plane (`GET /health`, `GET /routes`, `POST /reload`, `POST /shutdown`) binds strictly to Unix Domain Socket `$WTLANE_STATE_DIR/proxy.sock` (`chmod 0o600`, state dir `0o700`, PID/token ownership-verified cleanup). Features automatic IPv4 `127.0.0.1` → IPv6 `[::1]` upstream fallback for HTTP and WebSocket/HMR traffic, `X-Forwarded-*` injection, XSS-escaped HTML & JSON 404/502 diagnostic pages, and millisecond hot-reload without restarting the daemon.
- **Global Orphan Garbage Collector (`wtlane gc`)**:
  - Scans `registry.json` (current repo by default, or `--all` across every repository on the machine) against live filesystem directories and `git worktree list --porcelain` (`realpath`-normalized) to identify orphaned `active` and `stopped` workspaces.
  - Supports `--dry-run` (zero side effects), tears down PostgreSQL, SQLite, Redis, and Docker Compose resources even after a worktree directory was deleted via `rm -rf`, removes `portless` aliases, reloads the built-in proxy, and retains failed entries in `registry.json` by default (non-zero exit) or continues under `--force` with full failure reporting.
- **Primary Database & Compose Safety Fuse**: Blocks linked worktrees from accidentally targeting the primary worktree's PostgreSQL (`host`/`port`/`database`/`search_path`), Redis (`host`/`port`/`db`), SQLite (canonical/symlink-resolved path), or Docker Compose (`COMPOSE_PROJECT_NAME`) before writing env files or spawning commands. Override explicitly with `--unsafe-allow-primary-state`.
- **Crash-Safe XDG State Registry**:
  - State directory resolution order: `$WTLANE_STATE_DIR` → `$XDG_STATE_HOME/wtlane` → `~/.local/state/wtlane`.
  - Cross-process file locking (`registry.lock`) with atomic lock publication, serialized stale-lock reaping, and atomic `registry.json` writes.
  - Strict metadata-only storage: plaintext passwords, tokens, PEM keys, and credential-bearing URIs are never written to `registry.json`.

## Configuration Overview (`wtlane.toml`)

```toml
version = 1

[project]
name = "acme-app"

[ports]
pool = [40000, 59999]
slot_size = 10

[ports.services]
web = 0
api = 1
redis = 2

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
protect_main_db = true

[env.vars]
PORT = "{{ports.web}}"
API_PORT = "{{ports.api}}"
APP_URL = "{{routes.web.url}}"
REDIS_PORT = "{{state.infra.ports.cache}}"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_acme_"
override_file = ".wtlane/docker-compose.override.yml"
up_args = ["--wait", "--remove-orphans"]

[state.infra.volumes]
strategy = "project_scoped"
external_policy = "warn"
down_volumes = true

[[state.infra.services.cache.ports]]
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
path = "/api"
```

## CLI Commands

### Available (M1 – M4)

```sh
# Scan project and generate a wtlane.toml draft (optionally print Worktrunk hooks)
wtlane init [--with-wt] [--force] [--json]

# Provision deterministic ports, isolated PG/SQLite/Redis/Docker Compose state, proxy routes, and env
wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]

# Tear down isolated state resources, unregister proxy routes, release ports, and clean managed env output
wtlane down [--worktree <path>] [--keep-state] [--json]

# Show active/stopped/orphaned workspaces, ports, state resources, proxy backend, fallback notes, and route URLs
wtlane status [--all] [--worktree <path>] [--json]

# Emit isolated environment variables (bash, zsh, fish, dotenv, json)
eval "$(wtlane env)"
wtlane env [--worktree <path>] [--shell bash|zsh|fish|dotenv|json] [--unsafe-allow-primary-state] [--json]

# Run a command with isolated environment variables injected in-memory
wtlane exec [--worktree <path>] [--no-auto-up] [--unsafe-allow-primary-state] -- <cmd...>

# Manage the local HTTP/WS reverse proxy (portless or built-in on 127.0.0.1:1355)
wtlane proxy start [--port <port>] [--json]
wtlane proxy stop [--json]
wtlane proxy status [--json]
wtlane proxy logs [--lines <count>]

# Reclaim orphaned resources and routes from deleted git worktrees
wtlane gc [--dry-run] [--all] [--force] [--json]
```

### Upcoming Milestones

Subcommand registered in the CLI skeleton (returning exit code `2` until M5): `doctor`.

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
