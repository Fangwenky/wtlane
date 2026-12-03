# wtlane Fullstack Demo

A zero-dependency Node.js 22 + Docker Compose fullstack example showing how `wtlane` isolates ports, `.env.wtlane`, Docker Compose Redis containers (via Compose v2.20+ `!override` without modifying `docker-compose.yml`), CORS origins, and `.localhost` routes across parallel git worktrees.

## What's Inside

- [`wtlane.toml`](./wtlane.toml) — Declarative port pool, env templates (`{{routes.api.url}}`, `{{routes.web.url}}`, `{{state.infra.ports.redis}}`), Docker Compose driver, proxy mode (`auto`), and `.localhost` routes.
- [`docker-compose.yml`](./docker-compose.yml) — Declares `redis:7-alpine` with a hardcoded `"6379:6379"` binding to demonstrate zero-touch `!override` isolation.
- [`api.mjs`](./api.mjs) — Native `node:http` + pure TCP RESP2 API exposing `/health` and `/kv` with `Access-Control-Allow-Origin` dynamically bound to `CORS_ORIGINS`.
- [`web.mjs`](./web.mjs) — Native `node:http` frontend displaying the active worktree slug, port, and `API_URL`.

## Quick Run

```sh
# 1. Verify environment & auto-fix .gitignore if needed
wtlane doctor --fix

# 2. Provision isolated ports, Docker Compose Redis, .env.wtlane, and .localhost routes
wtlane up

# 3. Start the API and Web servers with isolated environment variables injected
wtlane exec -- node api.mjs &
wtlane exec -- node web.mjs &

# 4. Inspect routes and test isolation
wtlane status
curl -i http://<slug>.localhost:1355/health
curl -i -X POST http://api-<slug>.localhost:1355/kv \
  -H 'Content-Type: application/json' \
  -d '{"key":"hello","value":"from-worktree"}'
curl -i http://api-<slug>.localhost:1355/kv?key=hello

# 5. Tear down when done (or run `wtlane gc` after removing a worktree directory)
wtlane down
```
