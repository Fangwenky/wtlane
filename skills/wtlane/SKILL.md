---
name: wtlane
description: "Isolate ports, .localhost URLs, databases (Postgres, Redis, SQLite), Docker Compose stacks, and managed background processes per git worktree using wtlane so parallel coding agents run conflict-free and clean up cleanly. Use whenever creating/removing parallel worktrees, running dev servers/tests/migrations, tailing logs, trusting repo hooks, or cleaning up orphaned worktree resources."
license: MIT
compatibility: Node.js >= 22.12 (macOS, Linux, WSL2), Git, wtlane CLI
---

# wtlane — Parallel Git Worktree Runtime Isolation

Use `wtlane` whenever creating, working in, or removing linked git worktrees—and whenever running dev servers, database migrations, test suites, or Docker Compose stacks across parallel agent sessions.

`wtlane` works **Zero-Config** (no `wtlane.toml` required) with two-stage static monorepo auto-detection (pnpm, npm/yarn workspaces, Nx, Turbo, Go, Rust), storing runtime artifacts in `$WTLANE_STATE_DIR` so `git status` stays clean.

## 1. Create & Provision Worktrees (`wt`, `up`, `bootstrap`, `trust`)

```sh
wtlane wt add ../<repo>-<branch> -b <branch>   # git worktree add + wtlane up + bootstrap
wtlane up                                      # idempotently allocate ports, state & .localhost routes
wtlane wt remove ../<repo>-<branch>            # stops PGID procs + wtlane down + git worktree remove
```

- **Cold-start bootstrap**: On first `up` in a linked worktree, `[bootstrap]` copies `.worktreeinclude` files (hard-excluding `.env*` and `.venv`) and CoW-clones `node_modules` when lockfile hashes match (`deps = "cow"` default; never copies `.venv`). Re-run manually with `wtlane bootstrap`, or skip with `--skip-bootstrap`.
- **Repo hook trust boundary**: Repo-defined `post_create`, `post_up`, `pre_down`, `migrate_cmd`, and `seed_cmd` require one-time user approval (`wtlane trust`) and are skipped in non-TTY agent sessions until approved.
- **Opt-in editor/agent bridges**:
  - `wtlane init --with-claude` wires project-local `.claude/settings.local.json` (`WorktreeCreate`/`WorktreeRemove`), never mutating `~/.claude/settings.json`.
  - `wtlane init --with-cursor` idempotently merges `.cursor/worktrees.json` (`setup-worktree-unix`).

## 2. Inspect First (Never Guess Ports or Hand-Edit `.env`)

Before starting servers or opening browser tabs, inspect the worktree lane:

- **MCP (preferred, read-only)**: always pass the target worktree directory as `cwd`:
  - `wtlane_status({ cwd })` — ports, routes, state metadata, `config_source`, health (`{ all: true }` across repos).
  - `wtlane_env({ cwd })` — deterministic ports, `.localhost` URLs, and strictly redacted env vars.
  - `wtlane_routes({ cwd })` — active `.localhost` routes, TLS/HTTP protocol, and proxy status.
  - `wtlane_doctor({ cwd })` — 6-category diagnostics (including monorepo sub-package hardcoded port warnings).
  - `wtlane_ps({ cwd })` — managed processes (PID/PGID/RSS/uptime), listening ports, and unmanaged ports.
  - `wtlane_logs({ cwd, tail, errors_only, grep })` — redacted rotating stdout/stderr log tail for the lane.
  - `wtlane_traffic({ cwd, status_gte, limit })` — recent proxy HTTP/WS status & latency telemetry (no query/headers).
  - `wtlane_recent_errors({ cwd, window_sec })` — ±2000ms correlated proxy 5xx + stderr stack traces.
  - `wtlane_ensure({ cwd })` — opt-in (`wtlane mcp --allow-up` / `--allow-ops`); idempotent `up` with Primary-State Fuse enforced.
  - `wtlane_restart({ cwd, proc_id })` — opt-in (`wtlane mcp --allow-ops`); safe PGID restart strictly from stored `restart_spec` (linked worktrees only, forbids primary & inline-secret commands).
- **CLI JSON fallback**:
  - `wtlane status --json`
  - `wtlane env --json`
  - `wtlane doctor --json`
  - `wtlane config show --json`

## 3. Run Managed Processes & Inspect Logs (`exec`, `ps`, `logs`)

Always wrap dev servers, test runners, migrations, and Compose commands with `wtlane exec --`:

```sh
wtlane exec -- pnpm dev                        # PGID-managed foreground (zero-zombie teardown)
wtlane exec --daemon -- pnpm dev               # Detached background daemon with redacted rotating logs
wtlane exec -i -- psql "$DATABASE_URL"         # Native TTY passthrough for interactive CLIs
wtlane ps --all                                # List managed processes across lanes (or --json)
wtlane logs --follow --tail 100                # Stream redacted rotating logs (2MB x 2, secrets masked)
```

- **Hardcoded ports**: check `wtlane doctor --json` first; when scripts hardcode ports, forward `$PORT` explicitly via `wtlane exec -- sh -c 'pnpm dev -- --port "$PORT"'`.
- **Tiered `guard` hooks (default)**:
  - High-risk destructive commands (`prisma migrate reset`, `prisma db push --force-reset`, `drizzle-kit push`, `dropdb`, `rails db:reset`, `mix ecto.reset`, `alembic downgrade`, `php artisan migrate:fresh`, `sqlx database drop`, `goose reset`, `docker compose down -v`, `pnpm db:reset`) are blocked when unwrapped in linked worktrees; re-run via `wtlane exec -- <cmd>`.
  - Standard commands (`dev`, `test`, `compose up`) advise without blocking.

## 4. Primary-State Fuse Red Line

If any command fails with `PRIMARY_DB_FUSE`:

1. **STOP immediately.** Never pass `--unsafe-allow-primary-state` without explicit user approval.
2. Inform the user that the linked worktree points to the primary database, Redis, SQLite, or Compose stack.
3. Recommend the safe zero-pollution fix: `wtlane init --global --auto-isolate` (generates a global sidecar config referencing env var names only—zero plaintext secrets, clean `git status`).

## 5. Observe, HTTPS/Telemetry & Clean Up (`ui`, `top`, `proxy`, `down`, `gc`)

```sh
wtlane ui                                      # Local Web Control Tower (Logs, Reset DB, Copy Env, Stop Lane)
wtlane top                                     # Live terminal dashboard (j/k navigate, l logs, d stop, g gc)
wtlane proxy start --tls mkcert                # Optional local HTTPS via user-installed mkcert (0o600 keys)
wtlane down --volumes                          # Stop PGID process groups + tear down state, volumes & routes
wtlane gc --dry-run                            # Preview orphaned DBs, labeled Compose stacks & routes
wtlane gc --all                                # Reclaim orphaned resources across all repositories
```

- **Control Tower telemetry**: Works seamlessly with both the built-in proxy and `portless` via default loopback Chain Mode (`portless_telemetry = "chain"`), auto-falling back to `"direct"` if the relay is unavailable.

## 6. Agent Setup & Guard Modes (`setup`)

- Run `wtlane setup` once to register MCP, skills, and default `guard` hooks across Claude Code, Cursor, Codex CLI, Gemini CLI, Antigravity, OpenCode, and Windsurf.
- Switch global hook policy anytime with `wtlane setup --hook-mode guard` (or `advise` / `enforce`), and uninstall cleanly with `wtlane setup --uninstall`.

## Quick Reference

| Goal                              | MCP Tool (preferred)               | CLI Equivalent                                        |
| --------------------------------- | ---------------------------------- | ----------------------------------------------------- |
| Create / remove isolated worktree | —                                  | `wtlane wt add <p> -b <br>` / `wtlane wt remove <p>`  |
| Provision / re-sync current lane  | `wtlane_ensure({ cwd })`           | `wtlane up`                                           |
| Check lane, ports & routes        | `wtlane_status({ cwd })`           | `wtlane status --json`                                |
| Preview redacted env & ports      | `wtlane_env({ cwd })`              | `wtlane env --json`                                   |
| Inspect active `.localhost` URLs  | `wtlane_routes({ cwd })`           | `wtlane proxy status --json`                          |
| Diagnose repo & sub-package ports | `wtlane_doctor({ cwd })`           | `wtlane doctor --json`                                |
| Run foreground / daemon / TTY     | —                                  | `wtlane exec -- <cmd>` / `wtlane exec --daemon -- <c>` |
| Inspect managed processes & logs  | `wtlane_ps` / `wtlane_logs`        | `wtlane ps` / `wtlane logs --follow`                  |
| Inspect 5xx traffic & stack traces | `wtlane_traffic` / `wtlane_recent_errors` | —                                                |
| Restart managed lane process      | `wtlane_restart({ cwd, proc_id })` | — (requires `wtlane mcp --allow-ops`)                 |
| Approve repo hooks / re-bootstrap | —                                  | `wtlane trust` / `wtlane bootstrap`                   |
| Auto-isolate DB/Compose (sidecar) | —                                  | `wtlane init --global --auto-isolate`                 |
| Opt-in Claude / Cursor bridges    | —                                  | `wtlane init --with-claude` / `wtlane init --with-cursor` |
| Control Tower / terminal monitor  | —                                  | `wtlane ui` / `wtlane top`                            |
| Teardown / orphan GC              | —                                  | `wtlane down` / `wtlane gc --dry-run`                 |
