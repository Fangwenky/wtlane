# Integrations Guide

`wtlane` is designed to compose cleanly with your existing git worktree manager, local reverse proxy, Docker Compose stacks, and AI coding agents.

## Worktrunk (`.config/wt.toml`)

[Worktrunk](https://github.com/max-sixty/worktrunk) manages creating, switching, and removing git worktrees, while `wtlane` manages runtime isolation inside each worktree.

Generate the hook snippet with `wtlane init --with-wt`, or add directly to `.config/wt.toml`:

```toml
[hooks]
post-create = "wtlane up"
pre-remove = "wtlane down"
```

When you run `wt switch --create feat/search`, Worktrunk calls `wtlane up` inside the new worktree, allocating deterministic ports, cloning/isolating state, writing `.env.wtlane`, and registering `.localhost` routes. When you run `wt remove`, Worktrunk calls `wtlane down` to tear everything down cleanly.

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

## Docker Compose (`!override`)

`wtlane` never modifies your repository's `docker-compose.yml`. Instead, it:

1. Runs a static safety scan (reused by `wtlane doctor`) blocking hardcoded `container_name` and warning on unmanaged host ports or external/fixed-name volumes.
2. Generates `.wtlane/docker-compose.override.yml` using Compose Spec v2.20+ `!override` to replace hardcoded host ports (such as `"6379:6379"`) with per-worktree allocated ports on `127.0.0.1`.
3. Injects `com.wtlane.managed=true`, `com.wtlane.project=<project_name>`, and `com.wtlane.workspace_id=<id>` labels onto every service so `wtlane down` and `wtlane gc` enforce triple guardrails before tearing down containers or volumes.

Verify Docker daemon connectivity and Compose version (`>= 2.20.0`) with:

```sh
wtlane doctor
```

## AI Coding Agents (MCP Server)

`wtlane mcp` implements a zero-dependency JSON-RPC 2.0 MCP server over stdio. It is **strictly read-only** (never runs `up`, never starts proxy daemons, never writes `.gitignore`, and never mutates `registry.json`).

### Exposed Tools

| Tool            | Arguments           | Purpose                                                                       |
| --------------- | ------------------- | ----------------------------------------------------------------------------- |
| `wtlane_status` | `{ all?: boolean }` | Worktree ports, sanitized state metadata, routes, and health.                 |
| `wtlane_env`    | `{}`                | Rendered isolated env with all secrets, tokens, and credential URIs redacted. |
| `wtlane_routes` | `{ all?: boolean }` | Active `.localhost` route mappings and reverse proxy status.                  |
| `wtlane_doctor` | `{}`                | Read-only 6-category diagnostics (always runs with `fix: false`).             |

### Redaction Guarantees for `wtlane_env`

- Credential-bearing URIs (`postgres://user:secret@localhost:5432/db`) are redacted to `postgres://***:***@localhost:5432/db` (preserving host, port, and isolated DB name without leaking credentials).
- Sensitive keys (`API_KEY`, `DB_PASSWORD`, `JWT_SECRET`, `AUTH_TOKEN`, etc.) and secret patterns (`Basic ...`, `Bearer ...`, PEM private keys, `sk-...`, `ghp_...`, `xoxb-...`) are replaced with `"[REDACTED]"`.

### Client Configurations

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
