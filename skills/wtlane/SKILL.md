---
name: wtlane
description: "Isolate ports, .localhost URLs, databases (Postgres, Redis, SQLite), and Docker Compose stacks per git worktree using wtlane. Use whenever creating or removing parallel git worktrees, running parallel dev servers, tests, or DB migrations, troubleshooting port/database conflicts or hardcoded ports, inspecting isolated routes, or cleaning up worktree state resources."
license: MIT
compatibility: Node.js >= 22.12 (macOS, Linux, WSL2), Git, wtlane CLI
---

# wtlane — Parallel Git Worktree Isolation

Use `wtlane` whenever you create, work in, or clean up a git worktree—especially linked
worktrees or multi-agent parallel sessions—and whenever you run local servers, tests, DB
migrations, or Docker Compose stacks.

`wtlane` works **even when a repository has no `wtlane.toml`**. Zero-Config automatically
detects services, allocates deterministic ports and `.localhost` routes, and stores runtime
artifacts under `$WTLANE_STATE_DIR` (`artifact_storage: "state-dir"`) so `git status` stays
completely clean.

## 1. Create and Remove Parallel Worktrees (`wtlane wt`)

- **Prefer `wtlane wt` when creating or removing parallel worktrees** so git worktree
  lifecycle and lane isolation happen in one step:

  ```sh
  wtlane wt add ../<repo>-<branch> -b <branch>
  wtlane wt remove ../<repo>-<branch>
  ```

  - `wtlane wt add` runs `git worktree add` followed by `wtlane up` (use `--no-up` to defer
    provisioning; if Primary-State Fuse trips, the new worktree is preserved on disk).
  - `wtlane wt remove` runs `wtlane down` before `git worktree remove` (add `--keep-state` to
    preserve isolated DB data or `--force` for dirty trees).
- **Already inside a manually created linked worktree** (via `git worktree add` or `wt`)?
  `wtlane` detects it automatically—proceed directly with Inspect and `wtlane exec`.

## 2. Inspect Before Running (Never Guess Ports or Edit `.env`)

Always discover the worktree's real allocated ports, URLs, and health before starting a
server, running tests, or opening a browser URL.

- **If the global `wtlane` MCP server is available**, pass the target worktree path as `cwd`:
  - `wtlane_status({ cwd })` — check lane status, ports, routes, `config_source`, and `artifact_storage` (or `{ all: true }` across all repos on this machine).
  - `wtlane_routes({ cwd })` — list active `.localhost` routes and proxy status (read-only; never starts a proxy daemon).
  - `wtlane_env({ cwd })` — preview deterministic ports, route URLs, and strictly redacted env vars (read-only; zero disk writes).
  - `wtlane_doctor({ cwd })` — run read-only diagnostics for `.gitignore`, Docker Compose, hardcoded ports, state drivers, proxy, and loopback health.
  - `wtlane_ensure({ cwd })` — only exposed under `wtlane mcp --allow-up`; idempotently provisions the lane with Primary-State Fuse enforced.
- **If MCP is unavailable**, inspect via CLI JSON output:

  ```sh
  wtlane status --json
  wtlane env --json
  wtlane doctor --json
  wtlane config show --json
  ```
- **Never** assume default ports (`localhost:3000`, `5432`) and **never** hand-edit `.env` or
  `.env.local` to patch around port collisions.

## 3. Run Servers, Tests, and Migrations via `wtlane exec`

Always launch commands through `wtlane exec -- <cmd>` so the child process inherits this
worktree's isolated `PORT`, route URLs, `DATABASE_URL`, `REDIS_URL`, and `COMPOSE_PROJECT_NAME`:

```sh
wtlane exec -- pnpm dev
wtlane exec -- pnpm test
wtlane exec -- pnpm db:migrate
```

- `wtlane exec` automatically provisions the lane (`wtlane up`) if not yet active. To
  provision explicitly without running a command, run `wtlane up` (or `wtlane up --no-proxy`
  for direct `http://127.0.0.1:<port>` URLs). Debug routing with `wtlane proxy status` /
  `wtlane proxy logs`.
- **Hardcoded ports in `package.json` scripts**: if a script hardcodes a port (e.g.
  `next dev -p 3000` or `vite --port 5173`), injecting `PORT` alone may not override it.
  Detect hardcoded ports ahead of time with `wtlane doctor --json` (or `wtlane_doctor({ cwd })`),
  then forward the allocated port via the framework's flag (wrap in `sh -c '...'` so the outer
  shell does not expand `$PORT` early, or pass the port inspected from `wtlane_env`):

  ```sh
  wtlane exec -- sh -c 'pnpm dev -- --port "$PORT"'
  ```

## 4. Primary-State Fuse Red Line (Strict Safety Rule)

If `wtlane exec`, `wtlane up`, `wtlane env`, `wtlane wt add`, or `wtlane_ensure` fails with
`PRIMARY_DB_FUSE`:

1. **STOP immediately.** Do **NOT** pass `--unsafe-allow-primary-state` on your own.
2. Explain to the user that this linked worktree currently points at the primary worktree's
   database, Redis DB, SQLite file, or Docker Compose project, risking data loss or migration
   corruption on the main workspace.
3. Recommend the safe one-command fix:
   - Run `wtlane init --global --auto-isolate` to automatically generate a zero-pollution
     sidecar config (`config_source: "sidecar"`, `artifact_storage: "state-dir"`) with active
     Postgres, SQLite, or Redis `[state.*]` drivers (env var names only, never plaintext secrets)
     while leaving `git status` untouched, then re-run your command.
   - Or, if the repository maintains shared config, run `wtlane init --auto-isolate` (or edit
     `[state.*]` in `wtlane.toml`).

Only proceed with shared primary state if the user explicitly confirms the risk and approves
the override themselves.

## 5. Lifecycle Cleanup

- **Preferred one-step removal**: `wtlane wt remove <path>` tears down isolated state and
  removes the git worktree together.
- **Manual teardown inside a worktree**: run `wtlane down` before removing the worktree (use
  `wtlane down --keep-state` to release ports/routes while retaining isolated DB data).
- **After direct `git worktree remove` or `rm -rf`**: preview and sweep orphaned DBs, Compose
  stacks, ports, and routes (`--all` sweeps across all repos on the machine):

  ```sh
  wtlane gc --dry-run
  wtlane gc
  wtlane gc --all
  ```

## Quick Reference

| Goal                                 | MCP Tool (preferred)                               | CLI Equivalent                                 |
| ------------------------------------ | -------------------------------------------------- | ---------------------------------------------- |
| Create / remove isolated worktree    | —                                                  | `wtlane wt add <path> -b <br>` / `wtlane wt remove <path>` |
| Check lane, ports & config layer     | `wtlane_status({ cwd })`                           | `wtlane status --json`                         |
| Live terminal monitor (all repos)    | —                                                  | `wtlane top` / `wtlane top --once --json`      |
| Open local Web Control Tower         | —                                                  | `wtlane ui` / `wtlane ui --no-open --json`     |
| Inspect `.localhost` routes          | `wtlane_routes({ cwd })`                           | `wtlane status --json` / `wtlane proxy status` |
| Preview redacted env & ports         | `wtlane_env({ cwd })`                              | `wtlane env --json`                            |
| Diagnose repo & hardcoded ports      | `wtlane_doctor({ cwd })`                           | `wtlane doctor --json`                         |
| Ensure lane is provisioned           | `wtlane_ensure({ cwd })` _(requires `--allow-up`)_ | `wtlane up`                                    |
| Run dev server / tests / scripts     | —                                                  | `wtlane exec -- <cmd>`                         |
| Auto-isolate DB/cache (sidecar)      | —                                                  | `wtlane init --global --auto-isolate`          |
| Tear down worktree resources         | —                                                  | `wtlane down`                                  |
| Garbage-collect deleted worktrees    | —                                                  | `wtlane gc --dry-run` / `wtlane gc`            |
