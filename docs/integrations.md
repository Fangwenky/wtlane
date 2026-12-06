# Integrations Guide

`wtlane` is designed to compose cleanly with your coding agents, git worktree workflow, local reverse proxy, and Docker Compose stacks — with zero repo pollution by default.

## One-Command Global Agent Setup (`wtlane setup`)

`wtlane setup` detects which AI coding agents are actually installed on your machine and registers the global `wtlane` Skill, the global multi-repo `wtlane mcp` server, and tiered **`guard`** hooks for Claude Code, Cursor, Codex CLI, Gemini CLI, and Antigravity in one pass.

```sh
# Preview every planned change (zero writes, zero mutating CLI calls)
wtlane setup --dry-run

# Default: install global Skill + global MCP server + tiered guard hooks for detected agents
wtlane setup

# Set global hook mode in ~/.config/wtlane/config.toml (guard default | advise | enforce)
wtlane setup --hook-mode guard

# Skip hooks and install only global Skill + global MCP server (never touches settings.json / hooks.json)
wtlane setup --no-hooks

# Filter to specific agents
wtlane setup --agents claude,cursor

# Install only the Skill or only MCP (neither installs hooks)
wtlane setup --skills-only
wtlane setup --mcp-only

# Backward-compatible explicit flag (same as default; errors if combined with --no-hooks)
wtlane setup --with-hooks

# Inspect PATH reachability, canonical Skill sync, and per-agent Skill/MCP/Hook status
wtlane setup --status

# Cleanly undo everything wtlane setup registered (preserving all other user config)
wtlane setup --uninstall
```

> **Next step:** After `wtlane setup` installs or updates configuration, **start a new agent session or restart your editor/CLI** so your agent picks up the latest global Skill, MCP server, and Hooks.

### Safety Guarantees

- **Detect-Only**: Never creates `~/.cursor`, `~/.codeium`, `~/.codex`, etc. for agents that are not installed on your machine.
- **Tiered `guard` Hooks by Default (Easy Opt-Out)**: Default `wtlane setup` registers fast, fail-open hooks in **`guard`** mode (blocking destructive DB/volume wipes in linked worktrees while keeping regular `dev`/`test` runs non-blocking). Pass `--no-hooks` to skip hooks, or `--hook-mode advise|guard|enforce` to customize.
- **Automatic Backups & Atomic Writes**: Every modified existing file is backed up to `$WTLANE_STATE_DIR/backups/` (`0700` directory, `0600` backup files) before an atomic write.
- **Zero Clobber**: Refuses to overwrite invalid JSON, JSONC files containing comments, or user-authored `[mcp_servers.wtlane]` TOML sections — instead skips safely and prints a manual snippet.
- **Never Touches Global Git Hooks or Global `WorktreeCreate`**: Never modifies `git config --global core.hooksPath` and never writes `WorktreeCreate` into global `~/.claude/settings.json` (project-local opt-in is available via `wtlane init --with-claude` into `.claude/settings.local.json`).

### Supported Agents (7)

| Agent                | Detection Signal                                  | Global Skill Target (symlink to `~/.agents/skills/wtlane`) | MCP Registration Strategy                                                                | Default `guard` Hooks (`--no-hooks` to skip)                                                     |
| -------------------- | ------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Claude Code**      | `~/.claude` or `claude` in `PATH`                 | `~/.claude/skills/wtlane`                                  | `claude mcp add --scope user wtlane -- wtlane mcp` (fallback: `~/.claude.json`)          | `~/.claude/settings.json` (`SessionStart` + `PreToolUse` matcher `"Bash"`)                       |
| **OpenAI Codex CLI** | `~/.codex` or `codex` in `PATH`                   | `~/.codex/skills/wtlane`                                   | `codex mcp add wtlane -- wtlane mcp` (fallback: managed block in `~/.codex/config.toml`) | `~/.codex/hooks.json` (`PreToolUse` matcher `"Bash"`; run `/hooks` in Codex CLI to trust wtlane) |
| **Cursor**           | `~/.cursor`                                       | `~/.cursor/skills/wtlane`                                  | Atomic merge into `~/.cursor/mcp.json` (`mcpServers.wtlane`)                             | `~/.cursor/hooks.json` (`beforeShellExecution` with Claude double-trigger deduplication)         |
| **Gemini CLI**       | `~/.gemini/settings.json` or `gemini` in `PATH`   | `~/.gemini/skills/wtlane`                                  | `gemini mcp add --scope user wtlane wtlane mcp` (fallback: `~/.gemini/settings.json`)    | `~/.gemini/settings.json` (`BeforeTool` matcher `"run_shell_command"`, strict pure JSON stdout)  |
| **Antigravity**      | `~/.gemini/config` or `~/.gemini/antigravity-cli` | `<base>/skills/wtlane`                                     | Atomic merge into `<base>/mcp_config.json` (`mcpServers.wtlane`)                         | `<base>/hooks.json` (`PreToolUse` `wtlane` node)                                                 |
| **OpenCode**         | `~/.config/opencode` or `opencode` in `PATH`      | `~/.config/opencode/skills/wtlane`                         | Atomic merge into `~/.config/opencode/opencode.json` (`mcp.wtlane`)                      | —                                                                                                |
| **Windsurf**         | `~/.codeium/windsurf`                             | `~/.codeium/windsurf/skills/wtlane`                        | Atomic merge into `~/.codeium/windsurf/mcp_config.json` (`mcpServers.wtlane`)            | —                                                                                                |

### Installing Only the Bundled `agentskills.io` Skill

`wtlane` ships [`skills/wtlane/SKILL.md`](../skills/wtlane/SKILL.md) in the npm package and repository. Besides `wtlane setup --skills-only`, you can also install it via the `skills` ecosystem CLI:

```sh
npx skills add Fangwenky/wtlane -g
```

`wtlane setup` places the canonical source at `~/.agents/skills/wtlane/SKILL.md` and creates symlinks into each detected agent's skills directory (falling back to a physical copy recorded in `$WTLANE_STATE_DIR/setup-manifest.json` if symlinks are unavailable).

## Global Multi-Repo MCP Server (`wtlane mcp`)

`wtlane mcp` implements a zero-dependency JSON-RPC 2.0 MCP stdio server designed to be registered **once globally** and serve every Git repository and worktree on your machine. Every tool accepts an optional `cwd` argument pointing to any target repository or linked worktree (falling back to `--worktree <path>` or the server's startup `cwd`).

By default, `wtlane mcp` is **strictly read-only** (never runs `up`, never starts proxy daemons, never writes `.gitignore`, and never mutates `registry.json`).

### Exposed Tools

| Tool                   | Arguments                                                                                 | Default Mode                        | Purpose                                                                                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `wtlane_status`        | `{ cwd?: string, all?: boolean }`                                                         | Read-only (default)                 | Worktree ports, `config_source`, `artifact_storage`, sanitized state metadata, routes, and health.                                                                                                     |
| `wtlane_env`           | `{ cwd?: string }`                                                                        | Read-only (default)                 | Deterministic ports, route URLs, and rendered isolated env with all secrets, tokens, and credential URIs redacted.                                                                                     |
| `wtlane_routes`        | `{ cwd?: string, all?: boolean }`                                                         | Read-only (default)                 | Active `.localhost` route mappings and reverse proxy status (never starts a daemon).                                                                                                                   |
| `wtlane_doctor`        | `{ cwd?: string }`                                                                        | Read-only (default)                 | Read-only 6-category diagnostics (always runs with `fix: false`).                                                                                                                                      |
| `wtlane_ps`            | `{ cwd?: string, all?: boolean }`                                                         | Read-only (default)                 | Managed lane processes (PID/PGID/RSS/uptime), listening ports, and unmanaged external ports.                                                                                                           |
| `wtlane_logs`          | `{ cwd?: string, proc_id?: string, tail?: number, errors_only?: boolean, grep?: string }` | Read-only (default)                 | Redacted rotating stdout/stderr log tail for the lane.                                                                                                                                                 |
| `wtlane_traffic`       | `{ cwd?: string, status_gte?: number, limit?: number }`                                   | Read-only (default)                 | Recent proxy HTTP/WS status & latency telemetry (query strings and headers stripped).                                                                                                                  |
| `wtlane_recent_errors` | `{ cwd?: string, window_sec?: number, limit?: number }`                                   | Read-only (default)                 | Correlated proxy 5xx + process stderr stack traces within ±2000ms.                                                                                                                                     |
| `wtlane_ensure`        | `{ cwd?: string, no_proxy?: boolean }`                                                    | Opt-in (`--allow-up`/`--allow-ops`) | Idempotently provisions a lane (`wtlane up`). **Primary-State Fuse remains strictly enforced** (no bypass flag is exposed to MCP).                                                                     |
| `wtlane_restart`       | `{ cwd?: string, proc_id?: string }`                                                      | Opt-in (`--allow-ops`)              | Safely restarts a managed lane process strictly from stored `restart_spec` (`proc_id` optional when a single managed process exists; non-primary only; refuses arbitrary commands and inline secrets). |
| `wtlane_snapshot`      | `{ cwd?: string, name?: string, force?: boolean }`                                        | Opt-in (`--allow-ops`)              | Saves a SQLite or PostgreSQL snapshot for the linked worktree (non-primary only; `ops.lock` + redacted `audit.jsonl`).                                                                                 |
| `wtlane_restore`       | `{ cwd?: string, snapshot?: string }`                                                     | Opt-in (`--allow-ops`)              | Restores a lane snapshot (auto-saves a pre-restore safety snapshot first; non-primary only; `ops.lock` + redacted `audit.jsonl`).                                                                      |

Default `wtlane mcp` exposes strictly the 8 read-only tools. Launch with `wtlane mcp --allow-up` to add `wtlane_ensure`, or `wtlane mcp --allow-ops` to enable the full 12-tool operational loop (all write tools enforce `additionalProperties: false`, refuse primary lanes, serialize via `ops.lock`, and fail closed if `audit.jsonl` is a symlink).

### Redaction Guarantees for `wtlane_env`

- Credential-bearing URIs (`postgres://user:secret@localhost:5432/db`) are redacted to `postgres://***:***@localhost:5432/db` (preserving host, port, and isolated DB name without leaking credentials).
- Sensitive keys (`API_KEY`, `PGPASSWORD`, `DB_PASSWORD`, `JWT_SECRET`, `AUTH_TOKEN`, etc.) and secret patterns (`Basic ...`, `Bearer ...`, PEM private keys, `sk-...`, `ghp_...`, `xoxb-...`, libpq `password=...`) are replaced with `"[REDACTED]"`.

### Manual Client Configurations

If you prefer manual setup instead of `wtlane setup`:

**Claude Code** (`~/.claude.json` or `.mcp.json`):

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

**OpenAI Codex CLI** (`~/.codex/config.toml`):

```toml
[mcp_servers.wtlane]
command = "wtlane"
args = ["mcp"]
```

**Cursor** (`~/.cursor/mcp.json`), **Gemini CLI** (`~/.gemini/settings.json`), **Antigravity** (`~/.gemini/config/mcp_config.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`):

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

**OpenCode** (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "wtlane": {
      "type": "local",
      "command": ["wtlane", "mcp"]
    }
  }
}
```

## Tiered Deterministic Agent Hooks (`wtlane hook`)

Installed by default via `wtlane setup` (pass `--no-hooks` to skip), `wtlane` registers fast, deterministic, fail-open hooks across 5 agents:

- `wtlane hook claude-session-start` — emits a 3-line read-only context reminder on Claude Code `SessionStart` (never blocks).
- `wtlane hook claude-pre-tool` — inspects Claude Code `PreToolUse` (`Bash`) payloads.
- `wtlane hook cursor-before-shell` — inspects Cursor `beforeShellExecution` payloads (with context-marker deduplication when Cursor imports Claude hooks).
- `wtlane hook codex-pre-tool` — inspects Codex CLI `PreToolUse` (`Bash`) payloads (`~/.codex/hooks.json`; run `/hooks` in Codex CLI to trust `wtlane`).
- `wtlane hook gemini-before-tool` — inspects Gemini CLI `BeforeTool` payloads (`~/.gemini/settings.json`), outputting strictly pure JSON on stdout.
- `wtlane hook antigravity-pre-tool` — inspects Antigravity `PreToolUse` payloads (`<base>/hooks.json`).

### Performance, Safety & Modes

- **`< 5ms` Fast Short-Circuit**: Walks upward from `cwd` using local `lstat` + bounded `.git` file header inspection only (zero `git` subprocesses). Non-Git directories, primary worktrees, and Git submodules exit `0` immediately.
- **Tiered `guard` (Default) vs `advise` vs `enforce`**: Configured via `~/.config/wtlane/config.toml` under `[hooks].mode` (or `wtlane setup --hook-mode <mode>`):
  - **`guard` (default)**: Denies high-risk destructive commands (`prisma migrate reset`, `prisma db push --force-reset`, `drizzle-kit push`, `dropdb`, `rails db:reset/drop/purge`, `mix ecto.reset/drop`, `alembic downgrade`, `php artisan migrate:fresh/refresh/reset|db:wipe`, `sqlx database drop/reset`, `goose reset/down`, `docker compose down -v/--volumes`, `pnpm/npm/yarn/bun [run] db:reset`) in linked worktrees with an exact `wtlane exec -- <cmd>` rewrite, while keeping normal `dev`/`test`/`compose up` commands non-blocking (`advise`).
  - **`advise`**: Non-blocking recommendations for all matched commands.
  - **`enforce`**: Denies all unwrapped matched commands in linked worktrees.
- **Escape Hatch & Fail-Open**: Set `WTLANE_HOOK_DISABLE=1` or `WTLANE_BYPASS_HOOK=1` to bypass hooks silently (`exit 0`). Any malformed stdin or unexpected runtime error exits `0` immediately without stalling your agent session.

## Opt-in Native Worktree Bridges (Claude Code & Cursor)

- **Claude Code (`wtlane init --with-claude`)**: Non-destructively merges project-local `.claude/settings.local.json` (never global `~/.claude/settings.json`) with `WorktreeCreate` (`wtlane hook claude-worktree-create`) and `WorktreeRemove` (`wtlane hook claude-worktree-remove`). `claude-worktree-create` redirects all `git worktree add` and `wtlane up` diagnostics to `stderr`, emitting strictly a single normalized absolute path line on `stdout` on success (and empty `stdout` + non-zero exit on error).
- **Cursor (`wtlane init --with-cursor`)**: Non-destructively merges project-local `.cursor/worktrees.json`, idempotently appending `"wtlane up --worktree . --non-interactive"` to `setup-worktree-unix` while preserving all existing commands and keys (refuses to overwrite malformed JSON).

## Zero-`eval` Shell Integration (`wtlane shell-init`)

To allow `wtlane go <branch>` (and `wtlane go -`, `wtlane pr <num>`, and the bare `wtlane` interactive picker) to switch your terminal's working directory cleanly without `eval`-ing CLI stdout, add the static directive-file shell wrapper once:

```sh
# zsh (~/.zshrc)
source <(wtlane shell-init zsh)

# bash (~/.bashrc)
source <(wtlane shell-init bash)

# fish (~/.config/fish/config.fish)
wtlane shell-init fish | source
```

The wrapper creates a `0600` temp file under `$WTLANE_DIRECTIVE_FILE`, lets `wtlane go` write strictly the canonical target directory path, reads and removes the file, executes `builtin cd --` (or `cd --` in fish) inside the static shell wrapper, and never passes `WTLANE_DIRECTIVE_FILE` to child processes (`wtlane exec` / `wtlane run` / `pg_dump` / `pg_restore` strip it).

## Lightweight `wtlane wt` Wrapper

If you use plain `git worktree` without Worktrunk, `wtlane wt` wraps creation and removal with automatic lane lifecycle management (without ever modifying `git config --global core.hooksPath`):

```sh
# Runs `git worktree add` and then `wtlane up` inside the new worktree
wtlane wt add ../my-app-billing -b feat/billing

# Create the worktree without running `wtlane up`
wtlane wt add ../my-app-billing -b feat/billing --no-up

# Runs `wtlane down` (gently skipping if unregistered) and then `git worktree remove`
wtlane wt remove ../my-app-billing

# Keep isolated state resources or force git removal
wtlane wt remove ../my-app-billing --keep-state --force
```

If `wtlane wt add` triggers the **Primary-State Fuse** during automatic `wtlane up`, it reports the exact violation and **never deletes the newly created worktree**.

## Worktrunk (`.config/wt.toml`)

[Worktrunk](https://github.com/max-sixty/worktrunk) manages creating, switching, and removing git worktrees, while `wtlane` manages runtime isolation inside each worktree.

Generate the hook snippet with `wtlane init --with-wt`, or add directly to `.config/wt.toml`:

```toml
[hooks]
post-create = "wtlane up"
pre-remove = "wtlane down"
```

When you run `wt switch --create feat/search`, Worktrunk calls `wtlane up` inside the new worktree, allocating deterministic ports, cloning/isolating state, configuring isolated env, and registering `.localhost` routes. When you run `wt remove`, Worktrunk calls `wtlane down` to tear everything down cleanly.

## `portless` Chain Mode & Optional Built-in TLS (`:1355`)

In `[proxy].mode = "auto"` (the default):

1. `wtlane` probes `node_modules/.bin/portless` and `PATH` (without shell interpolation).
2. If `portless` is available, **`portless_telemetry = "chain"`** (default) starts a lightweight loopback HTTP/WS telemetry relay (preferring `:13558`, falling back to an ephemeral loopback port—never touching `portless`'s `:1355`) and registers `portless alias <sub.localhost> <relayPort> --force`. Traffic flows `https://<sub.localhost>` → `portless` → `wtlane` relay → app, delivering `:443` HTTPS **and** live Control Tower telemetry with `508 Loop Detected` protection (`X-Wtlane-Hop: 1`), `X-Forwarded-Proto: https` preservation, `X-Forwarded-Host` fallback, and automatic self-healing fallback to `"direct"` if the relay cannot start.
3. If `portless` is not installed, `wtlane` runs its built-in pure-Node HTTP/1.1 + WebSocket/HMR reverse proxy on `127.0.0.1:1355`. Enable optional HTTPS + WSS anytime with `wtlane proxy start --tls mkcert` (uses host `mkcert` into `$WTLANE_STATE_DIR/certs/` at `0o700`/`0o600`; never builds a custom OS Root CA) or `wtlane proxy start --tls custom --tls-cert <pem> --tls-key <key>`.

Inspect proxy status and fallback details anytime:

```sh
wtlane proxy start [--tls [mkcert|custom]]
wtlane proxy status
wtlane proxy logs --lines 50
wtlane proxy stop
```

## Built-in Control Tower (`wtlane ui`) & Live Terminal Monitor (`wtlane top`)

`wtlane` ships two zero-dependency observability surfaces for managing parallel lanes across repositories:

- **`wtlane ui`** — local single-page War Room Web Control Tower (`<= 45 KiB` raw / `<= 16 KiB` gzip with `Content-Encoding: gzip` + `Vary: Accept-Encoding`, zero `innerHTML`, zero external CDNs):
  - **Error Spotlight**: Absent from DOM when healthy; surfaces sticky error rows with dynamic red-dot favicon/title and one-click redacted **`Copy Error Pack`** (`GET /api/lanes/:id/error-pack`, `<= 6 KB` Markdown ready to paste into an agent).
  - **4 KPIs & Memory/Idle Radar**: `Lanes`, `Processes`, `Memory` (PGID RSS aggregation), `Requests · 60s`, plus per-lane RSS & idle-time radar (amber highlight at `>= 2 GB` or `>= 48h`).
  - **Snap Popover**: Save (`POST /api/lanes/:id/snapshots`), inline-confirm Restore (`POST /api/lanes/:id/snapshots/:snapId/restore`), Delete (`DELETE /api/lanes/:id/snapshots/:snapId`), `> 500 MB` PG notice, and `Reset to fresh…` (which auto-saves a safety snapshot first; hard `403` on primary).
  - **One-Click Editor Launch & Observability**: `Open in Cursor` / `Open in VS Code` (`cursor://file/...` / `vscode://file/...` strict whitelist), **Redacted SSE Log Drawer**, **Copy Non-Secret Env Snippet**, **Stop Lane** (zero-zombie PGID teardown), read-only Doctor drawer, GC preview/reclaim, and monthly protection footer powered by privacy-free local `$WTLANE_STATE_DIR/stats.json`.
- **`wtlane top`** — live interactive zero-dependency terminal dashboard (`↑/↓/j/k` navigate, `l`/`Enter` view logs, `d` stop lane, `g` trigger GC).

### `wtlane ui` Hosting Modes

| Proxy Mode / Flags                            | Control Tower URL                    | Lifecycle & Notes                                                                                                                                                                 |
| --------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtin` (HTTP or `--tls mkcert\|custom`)    | `http(s)://wtlane.localhost:1355/`   | Embedded inside the built-in proxy with zero extra process and real-time traffic telemetry (`wtlane ui --stop` preserves the proxy).                                              |
| `portless` (Chain Mode default)               | `http(s)://wtlane.localhost:<port>/` | Runs a detached loopback UI server + `portless alias wtlane <uiPort> --force`; receives live traffic telemetry via the `portless` Chain Mode relay (`direct` disables telemetry). |
| `--port <n>`, `--foreground`, or `mode="off"` | `http://127.0.0.1:<uiPort>/`         | Strictly binds loopback `127.0.0.1`; `--foreground` refuses to overwrite a running background UI daemon until `wtlane ui --stop`.                                                 |

### Security Guardrails

- Strictly loopback-only with a `Host` header whitelist (DNS-rebinding protection), per-request CSP script `nonce`, memory-only 256-bit CSRF token (`X-Wtlane-Token`), `Sec-Fetch-Site` + same-origin `Origin` checks, and zero external CDN dependencies.
- All snapshots, telemetry records, and Doctor results strip query strings, headers, cookies, and database/API credentials before reaching the browser.

## Docker Compose (`!override`)

`wtlane` never modifies your repository's `docker-compose.yml`. Instead, it:

1. Runs a static safety scan (reused by `wtlane doctor`) detecting hardcoded `container_name` (automatically cleared via `!reset null` on Docker Compose `>= 2.24.4`, or blocked with a clear upgrade/fix hint on older Compose versions) and warning on unmanaged host ports or external/fixed-name volumes.
2. Generates a `docker-compose.override.yml` (under `.wtlane/` in `repo` mode or `$WTLANE_STATE_DIR/workspaces/<workspaceId>/` in `sidecar`/`zero-config` mode) using Compose Spec v2.20+ `!override` to replace hardcoded host ports (such as `"6379:6379"`) with per-worktree allocated ports on `127.0.0.1`.
3. Injects `com.wtlane.managed=true`, `com.wtlane.project=<project_name>`, and `com.wtlane.workspace_id=<id>` labels onto every service so `wtlane down` and `wtlane gc` enforce triple guardrails before tearing down containers or volumes.

Verify Docker daemon connectivity and Compose version (`>= 2.20.0`) with:

```sh
wtlane doctor
```
