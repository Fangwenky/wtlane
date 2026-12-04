---
name: wtlane
description: "Isolate ports, .localhost URLs, databases (Postgres, Redis, SQLite), and Docker Compose stacks per git worktree using wtlane. Use whenever working in a linked git worktree, running parallel dev servers, tests, or DB migrations, resolving port or database conflicts, inspecting isolated routes, or cleaning up worktree state resources."
license: MIT
compatibility: Node.js >= 22.12, Git, wtlane CLI
---

# wtlane — Parallel Git Worktree Isolation

Use `wtlane` whenever you run local services, tests, database migrations, or Docker Compose
stacks inside a git worktree—especially any linked worktree or multi-agent session.

`wtlane` works **even when a repository has no `wtlane.toml`**. Zero-Config automatically
detects services, allocates deterministic ports and `.localhost` routes, and stores runtime
artifacts under `$WTLANE_STATE_DIR` (`artifact_storage: "state-dir"`) so `git status` stays
completely clean.

## 1. Inspect Before Running (Never Guess Ports or Edit `.env`)

Always discover the worktree's real allocated ports, URLs, and health before starting a
server, running tests, or opening a browser URL.

- **If the global `wtlane` MCP server is available**, pass the target worktree path as `cwd`:
  - `wtlane_status({ cwd })` — check registered lane status, ports, routes, `config_source`, and `artifact_storage` (use `{ all: true }` to inspect all repos on this machine).
  - `wtlane_routes({ cwd })` — list active `.localhost` routes and reverse proxy status (read-only; never starts a proxy daemon).
  - `wtlane_env({ cwd })` — preview deterministic ports, route URLs, and strictly redacted environment variables (read-only; zero disk writes).
  - `wtlane_doctor({ cwd })` — run read-only diagnostics for `.gitignore`, Docker Compose, hardcoded ports, state drivers, proxy, and loopback health.
  - `wtlane_ensure({ cwd })` — only exposed when the MCP server is started with `wtlane mcp --allow-up`; idempotently provisions the lane with Primary-State Fuse enforced.
- **If MCP is unavailable**, inspect via CLI JSON output:

  ```sh
  wtlane status --json
  wtlane env --json
  wtlane doctor --json
  wtlane config show --json
  ```
- **Never** assume default ports such as `localhost:3000` or `5432`, and **never** hand-edit
  `.env` or `.env.local` to patch around port collisions.

## 2. Run Dev Servers, Tests, and Migrations via `wtlane exec`

Always launch commands through `wtlane exec -- <cmd>` so the child process inherits this
worktree's isolated `PORT`, route URLs, `DATABASE_URL`, `REDIS_URL`, and `COMPOSE_PROJECT_NAME`:

```sh
wtlane exec -- pnpm dev
wtlane exec -- pnpm test
wtlane exec -- pnpm db:migrate
```

- `wtlane exec` automatically provisions the lane (`wtlane up`) if it is not yet active.
- To provision explicitly without executing a command, run `wtlane up` (or `wtlane up --no-proxy`
  to bind direct `http://127.0.0.1:<port>` URLs without starting the reverse proxy).
- Check proxy status or logs with `wtlane proxy status` / `wtlane proxy logs` when debugging
  `.localhost` routing.

## 3. Primary-State Fuse Red Line (Strict Safety Rule)

If `wtlane exec`, `wtlane up`, `wtlane env`, or `wtlane_ensure` fails with `PRIMARY_DB_FUSE`:

1. **STOP immediately.** Do **NOT** pass `--unsafe-allow-primary-state` on your own.
2. Explain to the user that this linked worktree's environment currently points at the primary
   worktree's database, Redis DB, SQLite file, or Docker Compose project, risking data loss or
   migration corruption on the main workspace.
3. Recommend the safe fix:
   - Run `wtlane init --global` to create a zero-pollution sidecar config
     (`config_source: "sidecar"`, `artifact_storage: "state-dir"`) outside the repo, then
     uncomment the needed `[state.*]` driver (`postgres`, `redis`, `sqlite`, or `docker-compose`).
   - Or, if the repository explicitly maintains a shared config, add isolated `[state.*]`
     entries in `wtlane.toml` via `wtlane init`.

Only proceed with shared primary state if the user explicitly confirms the risk and runs or
approves the override themselves.

## 4. Lifecycle Cleanup

- **Before removing a git worktree**, tear down its isolated resources and release its ports:

  ```sh
  wtlane down
  ```

  Use `wtlane down --keep-state` to release ports and routes while keeping isolated database
  data for later reuse.
- **After deleting worktrees directly with `git worktree remove`**, preview and clean orphaned
  databases, Compose projects, and routes:

  ```sh
  wtlane gc --dry-run
  wtlane gc
  ```

  Add `--all` (`wtlane gc --all`) to sweep orphans across all repositories on the machine.

## Quick Reference

| Goal                                 | MCP Tool (preferred)                               | CLI Equivalent                                 |
| ------------------------------------ | -------------------------------------------------- | ---------------------------------------------- |
| Check lane, ports & config layer     | `wtlane_status({ cwd })`                           | `wtlane status --json`                         |
| Inspect `.localhost` routes          | `wtlane_routes({ cwd })`                           | `wtlane status --json` / `wtlane proxy status` |
| Preview redacted env & ports         | `wtlane_env({ cwd })`                              | `wtlane env --json`                            |
| Diagnose repo & runtime health       | `wtlane_doctor({ cwd })`                           | `wtlane doctor --json`                         |
| Ensure lane is provisioned           | `wtlane_ensure({ cwd })` _(requires `--allow-up`)_ | `wtlane up`                                    |
| Run dev server / tests / scripts     | —                                                  | `wtlane exec -- <cmd>`                         |
| Create zero-pollution sidecar config | —                                                  | `wtlane init --global`                         |
| Tear down worktree resources         | —                                                  | `wtlane down`                                  |
| Garbage-collect deleted worktrees    | —                                                  | `wtlane gc --dry-run` / `wtlane gc`            |
