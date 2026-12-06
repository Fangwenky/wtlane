# Configuration Reference (`wtlane.toml` v1, Global Config & Sidecars)

`wtlane` supports **zero-config** operation out of the box, zero-pollution global sidecar configs (`wtlane init --global`), global user defaults (`~/.config/wtlane/config.toml`), and repository-local `wtlane.toml` files. All configuration files are strictly validated against schema `version = 1`.

## Configuration Resolution Layers

When you run any command in a git worktree, `wtlane` resolves effective configuration in strict priority order:

1. **Explicit `--config <path>`** — fails immediately if the file does not exist.
2. **Repository-local `wtlane.toml`** (`<worktree>/wtlane.toml` → `<primaryWorktree>/wtlane.toml`) — `config_source: "repo"`, `artifact_storage: "worktree"`.
3. **Global Sidecar Config** (`$WTLANE_CONFIG_DIR/repos/<repoKey>.toml`, created with `wtlane init --global`) — `config_source: "sidecar"`, `artifact_storage: "state-dir"` (zero files written inside the repository).
4. **Runtime Zero-Config Auto-Detection** (when `zero_config.enabled = true`, the default) — `config_source: "zero-config"`, `artifact_storage: "state-dir"`. Automatically infers services, ports, `.localhost` routes, and safe in-memory env delivery (`output_mode = "none"`).

Undeclared `[ports]` and `[proxy]` defaults from `~/.config/wtlane/config.toml` are merged into layers 2–4 without ever overwriting explicit repository or sidecar fields.

Inspect the active layer, paths, and merged settings at any time:

```sh
wtlane config show
wtlane config show --json
```

## XDG Directories & Environment Variables

| Directory      | Precedence Order                                                         | Contents                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Config dir** | `$WTLANE_CONFIG_DIR` → `$XDG_CONFIG_HOME/wtlane` → `~/.config/wtlane`    | `config.toml` (global defaults), `repos/<repoKey>.toml` (sidecar configs)                                                                                                 |
| **State dir**  | `$WTLANE_STATE_DIR` → `$XDG_STATE_HOME/wtlane` → `~/.local/state/wtlane` | `registry.json`, `stats.json` (privacy-free local counters), `setup-manifest.json`, `backups/`, `proxy.*`, `workspaces/<workspaceId>/` (runtime artifacts & `snapshots/`) |

### Global Defaults (`~/.config/wtlane/config.toml`)

Optional machine-wide configuration file:

```toml
version = 1

[ports]
pool = [14000, 19999]
slot_size = 10

[proxy]
mode = "auto"
port = 1355
domain = "localhost"

[zero_config]
enabled = true
auto_compose = false

[hooks]
mode = "guard" # "guard" (default, blocks destructive commands & advises standard) | "advise" | "enforce"

[lanes]
dir_template = "{{repo}}-{{slug}}" # optional relative path template under repo parent dir (no "."/"..", must contain "{{slug}}")

[exec]
auto_inject_port = true # auto-inject framework port flags (Next.js/Vite/Nuxt/Astro/Remix/Uvicorn/Flask/Django/Rails) when omitted
```

| Section / Field            | Type                                         | Default          | Description                                                                                                                                                                                                                        |
| -------------------------- | -------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ports.pool`               | `[int, int]`                                 | `[14000, 19999]` | Default port pool used when a repo/sidecar omits `[ports].pool`.                                                                                                                                                                   |
| `ports.slot_size`          | `int` (`1..1000`)                            | `10`             | Default ports reserved per worktree slot.                                                                                                                                                                                          |
| `proxy.mode`               | `"auto" \| "portless" \| "builtin" \| "off"` | `"auto"`         | Default reverse proxy mode.                                                                                                                                                                                                        |
| `proxy.port`               | `int`                                        | `1355`           | Default built-in / portless proxy port.                                                                                                                                                                                            |
| `proxy.domain`             | `string`                                     | `"localhost"`    | Default DNS routing suffix.                                                                                                                                                                                                        |
| `zero_config.enabled`      | `boolean`                                    | `true`           | Enable automatic runtime Zero-Config (including two-stage Monorepo & Go/Rust detection, up to 6 services) when no `wtlane.toml` or sidecar exists.                                                                                 |
| `zero_config.auto_compose` | `boolean`                                    | `false`          | Opt-in flag to enable the `[state.infra]` Docker Compose driver in Zero-Config mode (`ports_mode = "auto"`).                                                                                                                       |
| `hooks.mode`               | `"advise" \| "guard" \| "enforce"`           | `"guard"`        | Controls `wtlane hook` behavior in linked worktrees (`guard` blocks destructive DB/volume commands while keeping standard `dev`/`test` runs non-blocking; set via `wtlane setup --hook-mode <mode>`).                              |
| `lanes.dir_template`       | `string`                                     | Sibling dir      | Optional relative worktree directory template under the repository's parent directory for `wtlane go <branch>` and `wtlane pr <number>` (forbids absolute paths, `.`, and `..` segments; must contain the `{{slug}}` placeholder). |
| `exec.auto_inject_port`    | `boolean`                                    | `true`           | Transparently inject framework port flags/env for Next.js, Vite, Nuxt, Astro, Remix, Uvicorn, Flask, Django, and Rails when the user command does not already specify a port flag (disable per-run with `--no-port-inject`).       |

### Zero-Pollution Sidecar Config (`wtlane init --global [--auto-isolate]`)

Run `wtlane init --global --auto-isolate` inside any repository to auto-detect Postgres, SQLite, and Redis signals from `.env`/`.env.local` or project files and scaffold `$WTLANE_CONFIG_DIR/repos/<repoKey>.toml` with active `[state.*]` isolation blocks (referencing env var names only — never writing plaintext credentials), `env.output_mode = "none"`, and `artifact_storage: "state-dir"`. Omit `--auto-isolate` to generate commented templates instead. All generated SQLite copies and Compose override files live strictly under `$WTLANE_STATE_DIR/workspaces/<workspaceId>/`, keeping `git status` clean without modifying `.gitignore`.

> **Primary worktree preservation:** Running `wtlane up`, `wtlane exec`, or `wtlane down` in the **primary** worktree always preserves primary databases, primary SQLite files, Redis DB 0, and primary Docker Compose state untouched (only linked worktrees are isolated or torn down).

---

## Repository / Sidecar Schema (`wtlane.toml` v1)

```toml
version = 1

[project]
name = "acme-app"
description = "Optional project description"

[ports]
pool = [14000, 19999]
slot_size = 10

[ports.services]
web = 0
api = { offset = 1, env = "API_PORT", protocol = "http" }
redis = 2

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.local"
protect_main_db = true

[env.vars]
PORT = "{{ports.web}}"
API_URL = "{{routes.api.url}}"
CORS_ORIGINS = "{{routes.web.url}}"

[state.db]
driver = "postgres"
strategy = "template"
prefix = "wtlane_acme_"
template = "acme_template"

[proxy]
mode = "auto"
port = 1355
domain = "localhost"

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"

[routes.api]
subdomain = "api-{{worktree.slug}}"
port_ref = "api"
path = "/"
websocket = true

[snapshots]
auto_snapshot_before_migrate = true
snapshot_max_mb = 500
max_auto_snapshots = 3
```

## `[project]`

| Field         | Type     | Required | Description                                                                                 |
| ------------- | -------- | -------- | ------------------------------------------------------------------------------------------- |
| `name`        | `string` | Yes      | Project identifier (`/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`) used for database and Compose naming. |
| `description` | `string` | No       | Optional human-readable description.                                                        |

## `[ports]`

| Field             | Type                                   | Default          | Description                                                                                                                        |
| ----------------- | -------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `pool`            | `[int, int]`                           | `[14000, 19999]` | Inclusive TCP port range for deterministic slot allocation.                                                                        |
| `slot_size`       | `int` (`1..1000`)                      | `10`             | Number of consecutive ports reserved per worktree slot.                                                                            |
| `services.<name>` | `int` or `{ offset, env?, protocol? }` | `{}`             | Port offset (`0 .. slot_size - 1`). Optional `env` auto-exports the allocated port; `protocol` is `"http"`, `"https"`, or `"tcp"`. |

## `[env]`

| Field             | Type                                  | Default        | Description                                                                                                                                                                                                                                            |
| ----------------- | ------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `base_files`      | `string[]`                            | `[".env"]`     | Base dotenv files loaded sequentially from the **primary** worktree root.                                                                                                                                                                              |
| `output_mode`     | `"file" \| "managed-block" \| "none"` | `"file"`       | `file`: atomic write guarded by `# Generated by wtlane`. `managed-block`: updates `# >>> wtlane managed` / `# <<< wtlane managed` in-place. `none`: in-memory only (`wtlane env` / `wtlane exec`, default for Zero-Config and `wtlane init --global`). |
| `target`          | `string`                              | `".env.local"` | Relative output path inside the worktree root (symlink escapes rejected). Note: `wtlane init` explicitly sets `".env.wtlane"` to avoid colliding with hand-edited `.env.local` files in `file` mode.                                                   |
| `protect_main_db` | `boolean`                             | `true`         | Enables the primary DB/Redis/SQLite/Compose safety fuse for linked worktrees.                                                                                                                                                                          |
| `vars`            | `Record<string, string>`              | `{}`           | Template expressions rendered in declared order.                                                                                                                                                                                                       |

### Template Variables

| Expression                                                              | Value                                                                                                                                                           |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{{worktree.slug}}`                                                     | DNS-safe worktree slug (`<= 40` chars, collision-free).                                                                                                         |
| `{{worktree.workspace_id}}`                                             | Stable SHA-256 workspace identifier.                                                                                                                            |
| `{{worktree.path}}` / `{{worktree.primary_path}}`                       | Canonical worktree / primary worktree paths.                                                                                                                    |
| `{{worktree.branch}}` / `{{worktree.is_primary}}` / `{{worktree.slot}}` | Git branch (or short HEAD), `"true"`/`"false"`, allocated slot index.                                                                                           |
| `{{ports.<service>}}`                                                   | Allocated TCP port for `[ports.services.<service>]`.                                                                                                            |
| `{{routes.<name>.url}}`                                                 | Full route URL (omits standard `:80`/`:443`; degrades to `http://127.0.0.1:<port>` when proxy is `off`).                                                        |
| `{{routes.<name>.{host,hostname,protocol,subdomain,port}}}`             | Individual route components.                                                                                                                                    |
| `{{state.<name>.*}}`                                                    | Driver-specific outputs (`url`, `database`, `schema`, `path`, `db`, `host`, `port`, `project_name`, `override_file`, `ports.<svc>`, `ports.<svc>_<container>`). |
| `${VAR}` / `${VAR:-default}`                                            | References earlier `[env.vars]`, base `.env` vars, or host `process.env` without dumping host env into output.                                                  |

## `[bootstrap]`

Optional cold-start worktree hydration (always skipped on primary worktrees; runs once per linked worktree on first `wtlane up` unless re-run via `wtlane bootstrap --force` or skipped via `--skip-bootstrap`):

| Field                     | Type                       | Default | Description                                                                                                                                                                                                                                                                                                             |
| ------------------------- | -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `respect_worktreeinclude` | `boolean`                  | `true`  | Copies git-ignored files listed in the primary worktree's `.worktreeinclude` (hard-excluding `.env*`, `.wtlane/`, `.git`, and Python `.venv`/`venv` so Primary-State Fuse is never bypassed).                                                                                                                           |
| `copy_files`              | `string[]`                 | `[]`    | Additional explicit relative file paths to copy from the primary worktree (same `.env*`/`.venv` and symlink-escape red lines apply).                                                                                                                                                                                    |
| `deps`                    | `"off" \| "cow" \| "auto"` | `"cow"` | `cow`: verifies lockfile SHA-256 match, then CoW-clones `node_modules` via same-volume `cp -cRP` (macOS APFS) or `--reflink=always` probe (Linux Btrfs/XFS), skipping silently on unsupported filesystems. `auto`: falls back to offline package-manager install (`pnpm`/`yarn`/`npm`). Python `.venv` is never copied. |
| `post_create`             | `string`                   | —       | Optional shell command executed once after initial bootstrap. Repo-defined commands require one-time approval via `wtlane trust`.                                                                                                                                                                                       |
| `post_up`                 | `string`                   | —       | Optional shell command executed after `wtlane up`. Repo-defined commands require `wtlane trust`.                                                                                                                                                                                                                        |
| `pre_down`                | `string`                   | —       | Optional shell command executed before `wtlane down`. Repo-defined commands require `wtlane trust`.                                                                                                                                                                                                                     |

## `[state.<name>]`

Each `[state.<name>]` block selects a `driver`:

### `driver = "postgres"`

| Field                            | Default                                 | Description                                                                                                                                                                                                                                                               |
| -------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strategy` / `mode`              | `"template"`                            | `"template"` (`CREATE DATABASE ... WITH TEMPLATE`) or `"schema"` (`CREATE SCHEMA` + `options=-csearch_path%3D<schema>`).                                                                                                                                                  |
| `admin_url_env`                  | `"WTLANE_PG_ADMIN_URL"`                 | Env var name providing admin PostgreSQL URL (falls back to `url_env`).                                                                                                                                                                                                    |
| `url_env`                        | `"DATABASE_URL"`                        | Env var name for app URL and automatic output binding.                                                                                                                                                                                                                    |
| `prefix`                         | `"wtlane_"`                             | Managed DB/schema prefix (must start with `wtlane_`).                                                                                                                                                                                                                     |
| `template` / `template_db`       | Derived from `url_env` or `"template1"` | Template database name for `template` strategy.                                                                                                                                                                                                                           |
| `maintenance_db`                 | `"postgres"` / `"template1"`            | Maintenance database used for `CREATE`/`DROP DATABASE`.                                                                                                                                                                                                                   |
| `terminate_template_connections` | `false`                                 | Allow terminating active connections on the template DB on PG error `55006`.                                                                                                                                                                                              |
| `on_template_busy`               | `"error"`                               | `"error" \| "schema-dump" \| "terminate"`. In `"schema-dump"` mode, PG `55006` automatically falls back to `pg_dump --schema-only` (password via `PGPASSWORD` env only) into a fresh `wtlane_*` DB followed by `seed_cmd`.                                                |
| `hidden_template`                | `false` (opt-in)                        | Opt-in zero-connection hidden template copy (`wtlane_tpl_*`, `ALLOW_CONNECTIONS = false`) for lock-free fast `CREATE DATABASE ... WITH TEMPLATE` cloning.                                                                                                                 |
| `auto_snapshot_before_migrate`   | Inherited from `[snapshots]` (`true`)   | Override per-state automatic pre-migrate snapshot creation before `migrate_cmd` / `seed_cmd` (skips DBs `> 500 MB`).                                                                                                                                                      |
| `url_schema_style`               | `"auto"`                                | `"auto" \| "search_path" \| "query-schema"`. `"auto"` emits `?schema=<wtlane_schema>` when `DATABASE_URL` uses `?schema=` or `prisma/schema.prisma` exists (Prisma compatible), else `options=-csearch_path%3D<schema>`.                                                  |
| `migrate_cmd`                    | —                                       | Optional shell command executed inside the worktree with isolated DB env (`url_env` / `PGDATABASE` / `PGOPTIONS`, never primary) on initial creation (`created = true`) and `--reset-state`; skipped on idempotent re-`up`. Repo-defined commands require `wtlane trust`. |
| `seed_cmd`                       | —                                       | Optional shell command executed immediately after `migrate_cmd` succeeds with isolated DB env on initial creation and `--reset-state`; skipped if `migrate_cmd` fails or on idempotent re-`up`.                                                                           |
| `host` / `port`                  | From URL                                | Optional host/port override.                                                                                                                                                                                                                                              |

### `driver = "sqlite"`

| Field                          | Default                                                                                                                         | Description                                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strategy` / `mode`            | `"copy"`                                                                                                                        | `"copy"` (WAL-safe online snapshot from primary `source`) or `"empty"`.                                                                                                                                                                       |
| `source`                       | —                                                                                                                               | Relative path to source DB inside primary worktree (required for `"copy"`).                                                                                                                                                                   |
| `target`                       | Required in `repo` mode; optional in `sidecar`/`zero-config` (`state-dir`) mode (`<workspaceArtifactDir>/sqlite/<name>.sqlite`) | Relative target DB path (placed inside worktree in `repo` mode or `$WTLANE_STATE_DIR/workspaces/<id>/` in `sidecar`/`zero-config` mode).                                                                                                      |
| `url_env`                      | —                                                                                                                               | Optional env var name auto-bound to `file:<targetPath>`.                                                                                                                                                                                      |
| `migrate_cmd`                  | —                                                                                                                               | Optional shell command executed inside the worktree with isolated SQLite env (`url_env`, `WTLANE_SQLITE_PATH`, `WTLANE_SQLITE_URL`, never primary) on initial creation (`created = true`) and `--reset-state`; skipped on idempotent re-`up`. |
| `auto_snapshot_before_migrate` | Inherited from `[snapshots]` (`true`)                                                                                           | Override per-state automatic pre-migrate SQLite snapshot creation before `migrate_cmd`.                                                                                                                                                       |

### `driver = "redis"`

| Field               | Default                     | Description                                                                                                                                                                     |
| ------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strategy` / `mode` | `"db-index"`                | Exclusive logical DB index allocation (`"db-index"` / `"db_index"` is currently implemented; `"key-prefix"` and `"instance"` are reserved and return `DRIVER_NOT_IMPLEMENTED`). |
| `url_env`           | `"REDIS_URL"`               | App Redis URL env var name and automatic output binding.                                                                                                                        |
| `admin_url_env`     | —                           | Optional admin Redis URL env var name.                                                                                                                                          |
| `db_range`          | `[1, 15]`                   | Inclusive `[min, max]` logical DB range (DB 0 is always reserved for primary).                                                                                                  |
| `flush_on_acquire`  | `true`                      | Runs single-DB `SELECT <db>` + `FLUSHDB` only on newly acquired non-DB-0 slots (reused leases are never flushed).                                                               |
| `host` / `port`     | From URL / `127.0.0.1:6379` | Optional host/port override.                                                                                                                                                    |

### `driver = "docker-compose"`

| Field                     | Default                                 | Description                                                                                                                                                                                                                                                                                                     |
| ------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose_files`           | `["docker-compose.yml"]`                | One or more relative Compose files (never modified in-place).                                                                                                                                                                                                                                                   |
| `project_name_prefix`     | `"wtlane_"`                             | Managed `COMPOSE_PROJECT_NAME` prefix (must start with `wtlane_`).                                                                                                                                                                                                                                              |
| `override_file`           | `".wtlane/docker-compose.override.yml"` | Generated override file path (must be distinct across multiple Compose states; relocated under `$WTLANE_STATE_DIR/workspaces/<id>/` when `artifact_storage = "state-dir"`).                                                                                                                                     |
| `up_args`                 | `[]`                                    | Allowlisted `docker compose up` flags (e.g. `["--wait", "--remove-orphans"]`).                                                                                                                                                                                                                                  |
| `profiles`                | `[]`                                    | Compose profiles passed via `--profile`.                                                                                                                                                                                                                                                                        |
| `volumes.strategy`        | `"project_scoped"`                      | Keeps named volumes scoped to `COMPOSE_PROJECT_NAME`.                                                                                                                                                                                                                                                           |
| `volumes.external_policy` | `"warn"`                                | Static scanner policy for external/fixed-name volumes: `"warn"`, `"error"`, or `"allow"`.                                                                                                                                                                                                                       |
| `volumes.down_volumes`    | `false`                                 | Pass `-v` during `docker compose down` teardown (can also be toggled per-run with `wtlane down --volumes`; `wtlane gc` always cleans orphaned project-scoped named volumes while never touching `external: true` volumes).                                                                                      |
| `ports_mode`              | `"auto"`                                | `"auto" \| "manual"`. `"auto"` losslessly remaps short, long, protocol, IP, and range host port mappings from `compose_files` via `!override` (hand-written `services.<svc>.ports` always take precedence) and resets `container_name` via Compose v2.24.4+ `!reset null` with `networks.aliases` preservation. |
| `services.<svc>.ports`    | `[]`                                    | Array of `{ container, port_ref, bind_host? }` overridden via Compose v2.20+ `!override`.                                                                                                                                                                                                                       |

## `[snapshots]`

Repository/sidecar database snapshot defaults for linked worktrees (`wtlane snap` and automatic pre-migrate snapshots):

| Field                          | Type      | Default | Description                                                                                                                                                                                            |
| ------------------------------ | --------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auto_snapshot_before_migrate` | `boolean` | `true`  | Automatically save a rolling database snapshot before `migrate_cmd` / `seed_cmd` and recognized migration commands in linked worktrees (can be overridden per state or skipped with `--no-auto-snap`). |
| `snapshot_max_mb`              | `int`     | `500`   | Maximum database size in MB (`1..100000`) eligible for automatic snapshots (`> limit` skips auto-snapshot cleanly; manual `wtlane snap save` requires `--force`).                                      |
| `max_auto_snapshots`           | `int`     | `3`     | Maximum rolling auto snapshots retained per lane (`1..50`); oldest non-protected auto snapshots are pruned automatically while manual snapshots are never deleted.                                     |

## `[proxy]` & `[routes.<name>]`

| Field                      | Default       | Description                                                                                                                                                                                                                                          |
| -------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proxy.mode`               | `"auto"`      | `"auto"` (prefer `portless`, fallback to built-in `:1355`), `"portless"`, `"builtin"`, or `"off"`.                                                                                                                                                   |
| `proxy.port`               | `1355`        | Proxy listen port on `127.0.0.1`.                                                                                                                                                                                                                    |
| `proxy.domain`             | `"localhost"` | Base routing domain.                                                                                                                                                                                                                                 |
| `proxy.portless_telemetry` | `"chain"`     | `"chain" \| "direct"`. Under `portless`, `"chain"` starts a loopback HTTP/WS telemetry relay (preferring `:13558`) so Control Tower gets live traffic telemetry alongside `:443` HTTPS (with `508` loop protection and auto-fallback to `"direct"`). |
| `proxy.tls`                | `"off"`       | `"off" \| "mkcert" \| "custom"`. Optional TLS for the built-in proxy using host `mkcert` (`$WTLANE_STATE_DIR/certs/`, `0o700`/`0o600`, never creates a custom OS Root CA) or user-supplied PEM files.                                                |
| `proxy.tls_cert`           | —             | Path to PEM certificate file (required when `proxy.tls = "custom"`).                                                                                                                                                                                 |
| `proxy.tls_key`            | —             | Path to PEM private key file (required when `proxy.tls = "custom"`).                                                                                                                                                                                 |
| `routes.<name>.subdomain`  | Required      | Subdomain template (e.g. `"{{worktree.slug}}"` or `"api-{{worktree.slug}}"`).                                                                                                                                                                        |
| `routes.<name>.port_ref`   | Required      | Service name defined under `[ports.services]`.                                                                                                                                                                                                       |
| `routes.<name>.path`       | `"/"`         | Optional route path prefix (must start with `"/"`).                                                                                                                                                                                                  |
| `routes.<name>.websocket`  | `true`        | Enable WebSocket / HMR upgrade forwarding.                                                                                                                                                                                                           |
