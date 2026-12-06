---
name: wtlane
description: "Isolate ports, .localhost URLs, databases (Postgres, Redis, SQLite), snapshots, Docker Compose stacks, and managed background processes per git worktree using wtlane so parallel coding agents run conflict-free and clean up cleanly. Use whenever creating/switching/removing parallel worktrees, running dev servers/tests/migrations, saving/restoring DB snapshots, tailing logs, trusting repo hooks, or cleaning up orphaned worktree resources."
license: MIT
compatibility: Node.js >= 22.12 (macOS, Linux, WSL2), Git, wtlane CLI
---

# wtlane — Parallel Git Worktree Runtime Isolation

Use `wtlane` whenever creating, switching, working in, or removing linked git worktrees—and whenever running dev servers, database migrations, snapshots, test suites, or Docker Compose stacks across parallel agent sessions.

`wtlane` works **Zero-Config** (no `wtlane.toml` required) with two-stage static monorepo auto-detection (pnpm, npm/yarn workspaces, Nx, Turbo, Go, Rust), storing runtime artifacts in `$WTLANE_STATE_DIR` so `git status` stays clean.

## 1. Create, Switch & Provision Lanes (`go`, `pr`, `wt`, `up`, `bootstrap`, `trust`)

```sh
wtlane                                         # interactive lane picker (wtlane --help --all lists every subcommand)
wtlane go <branch|-> [-x <cmd...>]             # create/reuse worktree + bootstrap + up (or jump back / exec in lane)
wtlane pr <number> [--open | --done]           # checkout GitHub PR into an isolated worktree via gh (open or clean up)
wtlane wt add ../<repo>-<branch> -b <branch>   # explicit path: git worktree add + wtlane up + bootstrap
wtlane up                                      # idempotently allocate ports, state & .localhost routes
wtlane wt remove ../<repo>-<branch>            # stops PGID procs + wtlane down + git worktree remove
```

- **Cold-start bootstrap**: On first `up` in a linked worktree, `[bootstrap]` copies `.worktreeinclude` files (hard-excluding `.env*` and `.venv`) and CoW-clones `node_modules` when lockfile hashes match (`deps = "cow"` default; never copies `.venv`). Re-run with `wtlane bootstrap`, or skip with `--skip-bootstrap`.
- **Repo hook trust boundary**: Repo-defined `post_create`, `post_up`, `pre_down`, `migrate_cmd`, and `seed_cmd` require one-time user approval (`wtlane trust`) and are skipped in non-TTY agent sessions until approved.
- **Opt-in bridges**: `wtlane init --with-claude` (project-local `.claude/settings.local.json`), `wtlane init --with-cursor` (`.cursor/worktrees.json`), `wtlane shell-init <zsh|bash|fish>` (zero-`eval` directive-file `cd` for `wtlane go`).

## 2. Inspect First (Never Guess Ports or Hand-Edit `.env`)

Before starting servers or opening browser tabs, inspect the worktree lane:

- **MCP (preferred, 8 read-only tools by default)**: always pass the target worktree directory as `cwd`:
  - `wtlane_status({ cwd })` — ports, routes, state metadata, `config_source`, health (`{ all: true }` across repos).
  - `wtlane_env({ cwd })` — deterministic ports, `.localhost` URLs, and strictly redacted env vars.
  - `wtlane_routes({ cwd })` — active `.localhost` routes, TLS/HTTP protocol, and proxy status.
  - `wtlane_doctor({ cwd })` — 6-category diagnostics (including monorepo sub-package hardcoded port warnings).
  - `wtlane_ps({ cwd })` — managed processes (PID/PGID/RSS/uptime), listening ports, and unmanaged ports.
  - `wtlane_logs({ cwd, tail, errors_only, grep })` — redacted rotating stdout/stderr log tail for the lane.
  - `wtlane_traffic({ cwd, status_gte, limit })` — recent proxy HTTP/WS status & latency telemetry (no query/headers).
  - `wtlane_recent_errors({ cwd, window_sec })` — ±2000ms correlated proxy 5xx + stderr stack traces.
- **Opt-in MCP operational tools** (disabled by default; require `wtlane mcp --allow-up` or `--allow-ops`; non-primary only, `ops.lock` + redacted `audit.jsonl`, zero arbitrary commands):
  - `wtlane_ensure({ cwd })` (`--allow-up` / `--allow-ops`) — idempotent `up` with Primary-State Fuse enforced.
  - `wtlane_restart({ cwd, proc_id? })` (`--allow-ops`) — safe PGID restart strictly from stored `restart_spec` (`proc_id` optional when only one managed process exists).
  - `wtlane_snapshot({ cwd, name? })` (`--allow-ops`) — save SQLite/Postgres lane snapshot.
  - `wtlane_restore({ cwd, snapshot? })` (`--allow-ops`) — restore lane snapshot (saves a pre-restore safety snapshot first).
- **CLI JSON fallback**: `wtlane status --json`, `wtlane env --json`, `wtlane doctor --json`, `wtlane snap list --json`.

## 3. Run Managed Processes & Database Time Machine (`run`/`exec`, `snap`, `ps`, `logs`)

Always wrap dev servers, test runners, migrations, and Compose commands with `wtlane run --` (or `wtlane exec --`):

```sh
wtlane run [--no-auto-snap] [--no-port-inject] [--service <name>] -- pnpm dev # PGID-managed + port auto-injection
wtlane exec --daemon -- pnpm dev               # Detached background daemon with redacted rotating logs
wtlane exec -i -- psql "$DATABASE_URL"         # Native TTY passthrough for interactive CLIs
wtlane snap save [name]                        # Save SQLite / Postgres snapshot (non-primary only)
wtlane snap list                               # List auto & manual snapshots
wtlane snap restore [name|latest]              # Atomic restore (auto-saves a safety snapshot first)
wtlane ps --all                                # List managed processes across lanes (or --json)
wtlane logs --follow --tail 100                # Stream redacted rotating logs (2MB x 2, secrets masked)
```

- **Hardcoded ports**: check `wtlane doctor --json` first; when scripts hardcode ports, pass `--port "$PORT"` (or rely on `wtlane run` framework auto-injection).
- **Auto pre-migrate snapshots**: Enabled by default (`[snapshots].auto_snapshot_before_migrate = true`); keeps the latest 3 rolling auto snapshots without deleting manual ones, and skips PG DBs `> 500 MB` automatically.
- **Tiered `guard` hooks (default)**: High-risk destructive commands (`prisma migrate reset`, `drizzle-kit push`, `dropdb`, `rails db:reset`, `alembic downgrade`, `docker compose down -v`, etc.) are blocked when unwrapped in linked worktrees; re-run via `wtlane run -- <cmd>`. Standard `dev`/`test` runs advise without blocking.

## 4. Primary-State Fuse Red Line

If any command fails with `PRIMARY_DB_FUSE` or `PRIMARY_LANE_FORBIDDEN`:

1. **STOP immediately.** Never pass `--unsafe-allow-primary-state` without explicit user approval.
2. Inform the user that the linked worktree points to the primary database/stack (or `snap` was invoked on primary).
3. Recommend the safe zero-pollution fix: `wtlane init --global --auto-isolate` (env var names only—zero plaintext secrets, clean `git status`).

## 5. Observe, HTTPS/Telemetry & Clean Up (`ui`, `top`, `proxy`, `down`, `gc`)

```sh
wtlane ui                                      # War Room Control Tower (Error Spotlight, Error Pack, Snap, Logs)
wtlane top                                     # Live terminal dashboard (j/k navigate, l logs, d stop, g gc)
wtlane proxy start --tls mkcert                # Optional local HTTPS via host mkcert (0o600 keys)
wtlane down --volumes                          # Stop PGID process groups + tear down state, snapshots & routes
wtlane gc --dry-run && wtlane gc --all         # Preview & reclaim orphaned DBs, snapshots, Compose stacks & routes
```

- Run `wtlane setup` once to register Skill, 8-tool read-only MCP, and default `guard` hooks across Claude Code, Cursor, Codex CLI, Gemini CLI, Antigravity, OpenCode, and Windsurf (`wtlane setup --uninstall` to remove).

## Quick Reference

| Goal                              | MCP Tool (preferred)                      | CLI Equivalent                                           |
| --------------------------------- | ----------------------------------------- | -------------------------------------------------------- |
| Create / switch isolated lane     | —                                         | `wtlane` / `wtlane go <branch\|-> [-x]` / `wtlane pr <num> [--open\|--done]` |
| Provision / re-sync current lane  | `wtlane_ensure({ cwd })` (`--allow-up`)   | `wtlane up`                                              |
| Check lane, ports & routes        | `wtlane_status` / `wtlane_routes`         | `wtlane status --json` / `wtlane proxy status --json`    |
| Preview redacted env & diagnostics | `wtlane_env` / `wtlane_doctor`           | `wtlane env --json` / `wtlane doctor --json`             |
| Run foreground / daemon / TTY     | —                                         | `wtlane run -- <cmd>` / `wtlane exec --daemon -- <cmd>`  |
| Save / restore DB snapshot        | `wtlane_snapshot` / `wtlane_restore` (`--allow-ops`) | `wtlane snap save` / `wtlane snap restore [name]` |
| Inspect processes, logs & 5xx     | `wtlane_ps` / `wtlane_logs` / `wtlane_recent_errors` | `wtlane ps` / `wtlane logs --follow`             |
| Restart managed lane process      | `wtlane_restart({ cwd, proc_id? })` (`--allow-ops`) | —                                               |
| Auto-isolate DB/Compose (sidecar) | —                                         | `wtlane init --global --auto-isolate`                    |
| War Room UI / terminal monitor    | —                                         | `wtlane ui` / `wtlane top`                               |
| Teardown / orphan GC              | —                                         | `wtlane down` / `wtlane gc --dry-run`                    |
