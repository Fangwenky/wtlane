# Integrations Guide

`wtlane` is designed to compose cleanly with your coding agents, git worktree workflow, local reverse proxy, and Docker Compose stacks — with zero repo pollution by default.

## One-Command Global Agent Setup (`wtlane setup`)

`wtlane setup` detects which AI coding agents are actually installed on your machine and registers the global `wtlane` Skill, the global multi-repo `wtlane mcp` server, and lightweight non-blocking (`advise`) hooks for Claude Code and Cursor in one pass.

```sh
# Preview every planned change (zero writes, zero mutating CLI calls)
wtlane setup --dry-run

# Default: install global Skill + global MCP server + non-blocking (advise) hooks for detected agents
wtlane setup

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
- **Non-Blocking `advise` Hooks by Default (Easy Opt-Out)**: Default `wtlane setup` registers lightweight, fail-open, non-blocking (`advise`) hooks for Claude Code and Cursor. Prefer Skill + MCP only? Pass `--no-hooks` (or `--skills-only` / `--mcp-only`) and `wtlane setup` will never touch `settings.json` or `hooks.json`.
- **Automatic Backups & Atomic Writes**: Every modified existing file is backed up to `$WTLANE_STATE_DIR/backups/` (`0700` directory, `0600` backup files) before an atomic write.
- **Zero Clobber**: Refuses to overwrite invalid JSON, JSONC files containing comments, or user-authored `[mcp_servers.wtlane]` TOML sections — instead skips safely and prints a manual snippet.
- **Never Touches Global Git Hooks or `WorktreeCreate`**: Never modifies `git config --global core.hooksPath` and never registers Claude Code `WorktreeCreate`.

### Supported Agents (7)

| Agent                | Detection Signal                                  | Global Skill Target (symlink to `~/.agents/skills/wtlane`) | MCP Registration Strategy                                                                | Default `advise` Hooks (`--no-hooks` to skip)                              |
| -------------------- | ------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Claude Code**      | `~/.claude` or `claude` in `PATH`                 | `~/.claude/skills/wtlane`                                  | `claude mcp add --scope user wtlane -- wtlane mcp` (fallback: `~/.claude.json`)          | `~/.claude/settings.json` (`SessionStart` + `PreToolUse` matcher `"Bash"`) |
| **OpenAI Codex CLI** | `~/.codex` or `codex` in `PATH`                   | `~/.codex/skills/wtlane`                                   | `codex mcp add wtlane -- wtlane mcp` (fallback: managed block in `~/.codex/config.toml`) | —                                                                          |
| **Cursor**           | `~/.cursor`                                       | `~/.cursor/skills/wtlane`                                  | Atomic merge into `~/.cursor/mcp.json` (`mcpServers.wtlane`)                             | `~/.cursor/hooks.json` (`beforeShellExecution`)                            |
| **Gemini CLI**       | `~/.gemini/settings.json` or `gemini` in `PATH`   | `~/.gemini/skills/wtlane`                                  | `gemini mcp add --scope user wtlane wtlane mcp` (fallback: `~/.gemini/settings.json`)    | —                                                                          |
| **Antigravity**      | `~/.gemini/config` or `~/.gemini/antigravity-cli` | `~/.gemini/config/skills/wtlane`                           | Atomic merge into `~/.gemini/config/mcp_config.json` (`mcpServers.wtlane`)               | —                                                                          |
| **OpenCode**         | `~/.config/opencode` or `opencode` in `PATH`      | `~/.config/opencode/skills/wtlane`                         | Atomic merge into `~/.config/opencode/opencode.json` (`mcp.wtlane`)                      | —                                                                          |
| **Windsurf**         | `~/.codeium/windsurf`                             | `~/.codeium/windsurf/skills/wtlane`                        | Atomic merge into `~/.codeium/windsurf/mcp_config.json` (`mcpServers.wtlane`)            | —                                                                          |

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

| Tool            | Arguments                              | Default Mode          | Purpose                                                                                                                            |
| --------------- | -------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `wtlane_status` | `{ cwd?: string, all?: boolean }`      | Read-only             | Worktree ports, `config_source`, `artifact_storage`, sanitized state metadata, routes, and health.                                 |
| `wtlane_env`    | `{ cwd?: string }`                     | Read-only             | Deterministic ports, route URLs, and rendered isolated env with all secrets, tokens, and credential URIs redacted.                 |
| `wtlane_routes` | `{ cwd?: string, all?: boolean }`      | Read-only             | Active `.localhost` route mappings and reverse proxy status (never starts a daemon).                                               |
| `wtlane_doctor` | `{ cwd?: string }`                     | Read-only             | Read-only 6-category diagnostics (always runs with `fix: false`).                                                                  |
| `wtlane_ensure` | `{ cwd?: string, no_proxy?: boolean }` | Opt-in (`--allow-up`) | Idempotently provisions a lane (`wtlane up`). **Primary-State Fuse remains strictly enforced** (no bypass flag is exposed to MCP). |

To expose `wtlane_ensure`, launch the MCP server with `wtlane mcp --allow-up`.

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

## Lightweight Deterministic Agent Hooks (`wtlane hook`)

Installed by default via `wtlane setup` (pass `--no-hooks` to skip; `--with-hooks` remains accepted for backward compatibility), `wtlane` registers fast, deterministic, fail-open hooks that remind agents to wrap dev servers, database migrations, and Docker Compose startup with `wtlane exec -- <cmd>` inside linked git worktrees:

- `wtlane hook claude-session-start` — emits a 3-line read-only context reminder when a Claude Code session starts inside a linked git worktree (never blocks).
- `wtlane hook claude-pre-tool` — inspects Claude Code `PreToolUse` (`Bash`) payloads.
- `wtlane hook cursor-before-shell` — inspects Cursor `beforeShellExecution` payloads.

### Performance, Safety & Modes

- **`< 5ms` Fast Short-Circuit**: Walks upward from `cwd` using local `lstat` + bounded `.git` file header inspection only (zero `git` subprocesses). Non-Git directories, primary worktrees (`.git` directory), and Git submodules (`gitdir:` pointing to `.../modules/...`) exit `0` immediately; only real linked git worktrees (`gitdir:` pointing to `.../worktrees/<name>`) are evaluated.
- **High-Confidence Matching Only**: Matches unwrapped dev servers (`pnpm/npm/yarn/bun dev`, `next dev`, `vite`, `uvicorn`, `flask run`, `go run`, `air`, `cargo run`, `mvn spring-boot:run`, `gradle bootRun`, `php artisan serve`, `mix phx.server`, `turbo dev`, `nx serve`, `make dev`, `just dev`, `tsx watch`, `nodemon`), DB migrations (`prisma migrate`, `drizzle-kit`, `alembic upgrade`, `goose up/down/reset`, `sqlx migrate/database`, `php artisan migrate`, `mix ecto.migrate`), integration/E2E test runners (`vitest`, `jest`, `pytest`, `go test`, `cargo test`, `playwright test`), and `docker compose up`. Benign static/read-only commands (`git`, `ls`, `rg`, `tsc`, `eslint`, `biome`, `go fmt/vet`, `cargo check/clippy/fmt`) and commands already wrapped with `wtlane exec` pass through silently.
- **`advise` (Default) vs `enforce` (Opt-in)**: Configured via `~/.config/wtlane/config.toml` under `[hooks].mode`:

  ```toml
  [hooks]
  mode = "advise" # default (non-blocking); set "enforce" to deny unwrapped commands with rewrite hint
  ```
- **Escape Hatch**: Set `WTLANE_HOOK_DISABLE=1` or `WTLANE_BYPASS_HOOK=1` to bypass hooks silently (`exit 0`).
- **Fail-Open**: Any invalid JSON stdin or unexpected runtime error exits `0` immediately without stalling your agent session.
- **Cursor + Claude Code Note**: When both Claude Code and Cursor are installed and hooks are enabled (the default in `wtlane setup`), `wtlane setup` warns that Cursor's third-party Claude Code hook import may trigger hooks twice. Disable third-party hook import in Cursor settings if you see duplicate hook messages (or skip hooks with `--no-hooks`).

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

## `portless` & Built-in Proxy (`:1355`)

In `[proxy].mode = "auto"` (the default):

1. `wtlane` probes `node_modules/.bin/portless` and `PATH` (without shell interpolation).
2. If `portless` is **already running** (for example on HTTPS port `443` or HTTP port `1355`), `wtlane` reuses it without restarting it and renders `{{routes.<name>.url}}` using the active protocol and port.
3. If `portless` is installed and stopped, `wtlane` starts it non-privileged (`portless proxy start --port <port>`).
4. If `portless` is not installed or unavailable, `wtlane` seamlessly starts its built-in pure-Node HTTP/1.1 + WebSocket/HMR reverse proxy on `127.0.0.1:1355` (controlled over a `0600` Unix Domain Socket in `$WTLANE_STATE_DIR/proxy.sock`).

Inspect proxy status and fallback details anytime:

```sh
wtlane proxy status
wtlane proxy logs --lines 50
wtlane proxy stop
```

## Built-in Control Tower (`wtlane ui`) & Live Terminal Monitor (`wtlane top`)

`wtlane` ships two zero-dependency observability surfaces for managing parallel lanes across repositories:

- **`wtlane ui`** — local single-page Web Control Tower with live SSE port probes, clickable `.localhost` routes, sanitized proxy traffic stream, read-only Doctor drawer, controlled lane stop (`--keep-state`), and GC preview/reclaim.
- **`wtlane top`** — live zero-dependency terminal dashboard (`wtlane top [--repo] [--once] [--interval <ms>] [--json]`).

### `wtlane ui` Hosting Modes

| Proxy Mode / Flags                            | Control Tower URL                    | Lifecycle & Notes                                                                                                                                                    |
| --------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtin` (default fallback `:1355` HTTP)     | `http://wtlane.localhost:1355/`      | Embedded inside the built-in local HTTP proxy with zero extra process and real-time traffic telemetry (`wtlane ui --stop` preserves the proxy).                      |
| `portless` (portless HTTPS when enabled)      | `http(s)://wtlane.localhost:<port>/` | Runs a detached loopback UI server + `portless alias wtlane <uiPort> --force`; live Control Tower traffic stream is currently shown as unavailable under `portless`. |
| `--port <n>`, `--foreground`, or `mode="off"` | `http://127.0.0.1:<uiPort>/`         | Strictly binds loopback `127.0.0.1`; `--foreground` refuses to overwrite a running background UI daemon until `wtlane ui --stop`.                                    |

### Security Guardrails

- Strictly loopback-only with a `Host` header whitelist (DNS-rebinding protection), per-request CSP script `nonce`, memory-only 256-bit CSRF token (`X-Wtlane-Token`), `Sec-Fetch-Site` + same-origin `Origin` checks, and zero external CDN dependencies.
- All snapshots, telemetry records, and Doctor results strip query strings, headers, cookies, and database/API credentials before reaching the browser.

## Docker Compose (`!override`)

`wtlane` never modifies your repository's `docker-compose.yml`. Instead, it:

1. Runs a static safety scan (reused by `wtlane doctor`) blocking hardcoded `container_name` and warning on unmanaged host ports or external/fixed-name volumes.
2. Generates a `docker-compose.override.yml` (under `.wtlane/` in `repo` mode or `$WTLANE_STATE_DIR/workspaces/<workspaceId>/` in `sidecar`/`zero-config` mode) using Compose Spec v2.20+ `!override` to replace hardcoded host ports (such as `"6379:6379"`) with per-worktree allocated ports on `127.0.0.1`.
3. Injects `com.wtlane.managed=true`, `com.wtlane.project=<project_name>`, and `com.wtlane.workspace_id=<id>` labels onto every service so `wtlane down` and `wtlane gc` enforce triple guardrails before tearing down containers or volumes.

Verify Docker daemon connectivity and Compose version (`>= 2.20.0`) with:

```sh
wtlane doctor
```
