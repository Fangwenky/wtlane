# Quickstart Guide

_Isolated runtime lanes for every Git worktree — dedicated ports, databases, Docker stacks, and .localhost URLs in one command._

Get parallel git worktrees running with isolated ports, databases, Docker Compose stacks, and `.localhost` URLs in under a minute.

## Prerequisites

- **Node.js >= 22.12.0**
- **Git** with worktree support
- Optional: **Docker Desktop / Docker Engine** with Docker Compose `>= 2.20.0` (required for `[state.*]` `docker-compose` `!override` support)
- Optional: [**Worktrunk**](https://github.com/max-sixty/worktrunk) (`wt`) and [**portless**](https://github.com/vercel-labs/portless)

## 1. Install `wtlane`

From npm (requires **Node.js >= 22.12.0**):

```sh
npm i -g wtlane
wtlane --version
```

Or install from GitHub source (requires **Node.js >= 22.12.0** and **pnpm**, e.g. before an npm release or to track `main`):

```sh
git clone https://github.com/Fangwenky/wtlane.git
cd wtlane
pnpm install
pnpm build
npm link
wtlane --version
```

## 2. Initialize Your Repository

Run `wtlane init` in the root of your repository. Pass `--with-wt` to also print recommended Worktrunk lifecycle hooks:

```sh
wtlane init --with-wt
```

This creates `wtlane.toml` and suggests `.gitignore` entries (`.wtlane/`, `.env.wtlane`).

## 3. Run Diagnostics & Auto-Fix `.gitignore`

Before provisioning worktrees, run `wtlane doctor --fix` to verify `.gitignore` protection, Compose files, hardcoded ports in scripts, state drivers, proxy readiness, and `.localhost` loopback networking:

```sh
wtlane doctor --fix
```

`--fix` safely appends missing `.wtlane/` and `env.target` entries to `.gitignore` atomically without altering existing rules.

## 4. Provision & Run in Parallel Worktrees

### With Worktrunk (Recommended)

Add the hooks printed by `wtlane init --with-wt` to `.config/wt.toml`:

```toml
[hooks]
post-create = "wtlane up"
pre-remove = "wtlane down"
```

Now every new worktree is provisioned automatically:

```sh
wt switch --create feat/checkout
wtlane status
wtlane exec -- npm run dev
```

### With Plain `git worktree`

```sh
git worktree add ../my-app-feat-a -b feat/a
git worktree add ../my-app-feat-b -b feat/b

# Provision both worktrees independently
wtlane up --worktree ../my-app-feat-a
wtlane up --worktree ../my-app-feat-b

# Inspect allocated ports, isolated state, and .localhost URLs
wtlane status

# Launch services with isolated env injected in-memory
wtlane exec --worktree ../my-app-feat-a -- npm run dev
wtlane exec --worktree ../my-app-feat-b -- npm run dev
```

Alternatively, export isolated variables into your current shell:

```sh
eval "$(wtlane env)"
```

## 5. Try the Zero-Dependency Fullstack Demo

Clone or copy [`examples/fullstack-demo/`](../examples/fullstack-demo/) into a git repository and run:

```sh
wtlane doctor --fix
wtlane up
wtlane exec -- node api.mjs &
wtlane exec -- node web.mjs &
wtlane status
```

Each worktree receives its own isolated Redis container (overriding `"6379:6379"` via `!override`), distinct `WEB_PORT` / `API_PORT`, matching `CORS_ORIGINS` (`{{routes.web.url}}`), and live `.localhost` routes.

## 6. Teardown & Orphan Cleanup

When finished with a worktree:

```sh
wtlane down
```

Keep isolated state resources intact across restarts with `wtlane down --keep-state`, or recreate a clean database/stack with `wtlane up --reset-state`.

If you deleted a worktree directory manually (`rm -rf`), reclaim all orphaned databases, Docker Compose stacks, ports, and proxy routes with:

```sh
wtlane gc --dry-run
wtlane gc
```

## Further Reading

- [Configuration Reference (`wtlane.toml` v1)](./configuration.md)
- [Integrations Guide (Worktrunk, `portless`, Docker Compose, and `wtlane mcp`)](./integrations.md)
