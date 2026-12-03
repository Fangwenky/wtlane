# wtlane

Declarative runtime resource, port, database & Docker Compose isolation orchestrator for parallel git worktrees and coding agents.

## Why wtlane?

Running multiple git worktrees (or parallel coding agents) on the same machine quickly runs into port collisions, shared local databases, conflicting `.env` files, and tangled Docker Compose stacks. `wtlane` provides a single declarative `wtlane.toml` contract and a lightweight, zero-native-addon Node.js CLI to isolate every worktree cleanly.

## Core Capabilities (Roadmap & M0 Foundation)

- **Declarative Configuration (`wtlane.toml`)**: Strictly validated `version = 1` TOML schema covering project metadata, deterministic port pools & slots, `.env` generation rules, state drivers, proxy mode, and HTTP/WS routes.
- **State Drivers**: Schema and contracts for `postgres`, `sqlite`, `redis`, and `docker-compose`, enforcing the `wtlane_` safety prefix for managed databases, key namespaces, and Docker Compose project names.
- **Local Reverse Proxy**: Supports `mode = "auto" | "portless" | "builtin" | "off"` (default `"auto"` — integrates with `portless` when available, falling back to a built-in proxy on port `1355`).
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
pool = [14000, 19999]
slot_size = 10

[ports.services]
web = 0
api = 1
minio = 2

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.local"
protect_main_db = true

[state.db]
driver = "postgres"
mode = "database"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
prefix = "wtlane_"

[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_acme_"
override_file = ".wtlane/docker-compose.override.yml"
profiles = ["dev"]

[state.infra.volumes]
strategy = "project_scoped"
external_policy = "warn"
down_volumes = false

[state.infra.services.minio]
ports = [{ container = 9000, port_ref = "minio", bind_host = "127.0.0.1" }]

[proxy]
mode = "auto"
port = 1355

[routes.web]
subdomain = "{slug}"
port_ref = "web"

[routes.api]
subdomain = "api-{slug}"
port_ref = "api"
path = "/api"
```

## CLI Commands

```sh
wtlane --version
wtlane --help
```

Planned subcommands registered in the CLI skeleton: `init`, `up`, `down`, `status`, `env`, `exec`, `proxy`, `gc`, `doctor`.

## Local Development

Requires **Node.js 22.12+** and **pnpm**.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
./dist/cli.js --help
```

## License

[MIT](./LICENSE)
