<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_Agentes en paralelo. Cero colisiones. Cero procesos zombi._<br />
<sub>Puertos aislados, Postgres/Redis/SQLite, Docker Compose sin configuración, grupos de procesos PGID y Fusible de Estado Principal para agentes de IA en paralelo.</sub>

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | [한국어](./README.ko.md) | **Español**

</div>

---

## Configúralo en un solo prompt

¿Usas Claude Code, Codex CLI, Cursor, Gemini CLI, Antigravity, OpenCode o Windsurf en **macOS, Linux o WSL2**? Pega esto una vez en tu agente:

```text
Instala wtlane globalmente (`npm i -g wtlane`, requiere Node >= 22.12), ejecuta `wtlane setup` y verifícalo con `wtlane setup --status`.
Recuérdame abrir una nueva sesión o reiniciar mi agente/editor para que el Skill global, el servidor MCP y los Hooks guard surtan efecto.
```

> **Qué configura `wtlane setup`:** Instala el Skill global + servidor MCP multi-repositorio para los 7 agentes detectados sin sobrescribir configuraciones existentes, y activa por defecto los hooks escalonados **`guard`** para **Claude Code, Cursor, Codex CLI, Gemini CLI y Antigravity** (bloquea borrados destructivos de BD/volúmenes en worktrees enlazados mientras mantiene `dev`/`test` sin bloqueos; usa `--no-hooks` o `--hook-mode advise|guard|enforce` para personalizar). Compatible con **macOS / Linux / WSL2**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="Interfaz de Torre de Control de wtlane — carriles worktree en paralelo, procesos gestionados, logs SSE redactados, rutas .localhost clicables y tráfico en tiempo real" width="100%" />
  </picture>
</p>

<p align="center"><em>Torre de Control War Room local integrada (<code>wtlane ui</code>) y panel interactivo de terminal (<code>wtlane top</code>): Error Spotlight, Copy Error Pack redactado en un clic, radar de memoria/inactividad, popover Snap, apertura en Cursor/VS Code, logs SSE redactados y parada sin zombis.</em></p>

## ¿Por qué `wtlane`?

`git worktree` aísla el código, no el entorno de ejecución: en cuanto ejecutas varias ramas o agentes en paralelo, chocan puertos, bases de datos, contenedores Docker, cookies y procesos huérfanos en segundo plano. `wtlane` aísla cada pieza con estado de tu stack local.

| Sin `wtlane`                                                                                               | Con `wtlane`                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3 ramas en paralelo → `EADDRINUSE: address already in use :::3000`.                                        | Ranuras deterministas verificadas en dual-stack TCP (`127.0.0.1` + `::1`) + autodetección Monorepo en 2 fases (pnpm/npm/yarn/Nx/Turbo/Go/Rust, hasta 6 servicios).                              |
| El Agente B ejecuta `prisma migrate reset` o `dropdb` → borra tu base principal de desarrollo.             | Los hooks **`guard`** bloquean comandos destructivos sin envolver, respaldados por BDs aisladas (`TEMPLATE`/schema-dump/Prisma `?schema=`/SQLite/Redis) + **Primary-State Fuse**.               |
| Cerrar el agente o detener un carril deja servidores hijos/nietos zombi ocupando puertos.                  | Gestión por grupo de procesos PGID (`wtlane exec --daemon`, `ps`, `logs`) con verificación cuádruple anti-reutilización de PID elimina los procesos zombi.                                      |
| Cada nuevo worktree pierde minutos reinstalando `node_modules` y copiando archivos ignorados.              | `[bootstrap]` copia `.worktreeinclude` (excluyendo `.env*`/`.venv`) y clona `node_modules` por CoW (`deps = "cow"`) si el lockfile coincide, protegido por `wtlane trust`.                      |
| `docker-compose.yml` fija `container_name` y puertos; `rm -rf` acumula contenedores y volúmenes huérfanos. | Compose sin tocar tu archivo (`!reset null` + `networks.aliases` + `ports_mode = "auto"` + volúmenes etiquetados) y GC por etiquetas con 4 salvaguardas (`wtlane gc`).                          |
| Una migración o seed fallido arruina tus datos aislados y obliga a reconstruir todo desde cero.            | **Máquina del tiempo de BD** (`wtlane snap save/restore/list/delete`): snapshot automático antes de migrar (mantiene 3, omite PG > 500 MB) y snapshot de seguridad antes de restaurar/resetear. |

Funciona **Zero-Config** al instante. ¿Necesitas aislar Postgres, SQLite, Redis o Docker Compose sin ensuciar `git status`? Ejecuta **`wtlane init --global --auto-isolate`** una sola vez, o activa puentes nativos con **`wtlane init --with-claude`** / **`wtlane init --with-cursor`**.

## Capacidades principales

1. **Flujo diario sin fricción y motor rápido (`go`, `run`, `pr`, `shell-init`, `[bootstrap]`, `wtlane trust`)**
   Ayuda minimalista de 6 verbos (`go`, `run`, `pr`, `snap`, `ui`, `down`; usa `wtlane --help --all` para la lista completa), carga diferida y punto de entrada rápido `dist/hook-fast.js`. `wtlane go <branch|-> [-x <cmd...>]` crea/reutiliza el worktree (o vuelve al carril anterior con `-`, o ejecuta un comando dentro con `-x`), ejecuta bootstrap + `up` y cambia tu directorio con `wtlane shell-init <zsh|bash|fish>` sin `eval` (ejecuta `wtlane` sin argumentos para el selector interactivo; `wtlane pr <num> [--open | --done]` abre, previsualiza o limpia un PR de GitHub vía `gh`). `wtlane run -- <cmd>` inyecta banderas de puerto para Next.js/Vite/Nuxt/Astro/Remix/Uvicorn/Flask/Django/Rails (`--no-port-inject` / `--service <name>` / `--no-auto-snap`) y emite micro-recibos de 1 línea con tiempos medidos (sin emojis, compatible con `NO_COLOR`). `.worktreeinclude` (excluyendo `.env*`/`.venv`) y CoW `node_modules` protegidos con `wtlane trust`.

2. **Máquina del tiempo de BD (`wtlane snap`), Compose sin configuración y aislamiento de BDs (0 addons nativos)**
   - **Máquina del tiempo (`wtlane snap save/restore/list/delete`)**: SQLite (`FICLONE` + WAL checkpoint con bloqueo de lectura → `VACUUM INTO` + restauración atómica limpiando sidecars) y PostgreSQL (`template` intercambio atómico en 2 fases + `schema` `pg_dump`/`pg_restore` solo con `PGPASSWORD` en env). Auto-snapshot antes de migrar (conserva 3 rotativos, nunca borra manuales, omite PG `> 500 MB`), snapshot de seguridad antes de `restore`/`reset`, prohibido en carril primario (`PRIMARY_LANE_FORBIDDEN`), limpieza total de `wtlane_snap_*` en `down`/`gc` (compatible con PG `< 13`).
   - **Docker Compose / PG / SQLite / Redis**: Compose sin editar archivos (`!reset null` + `networks.aliases` + `ports_mode = "auto"` + GC por etiquetas), PG `hidden_template` (`wtlane_tpl_*`), `on_template_busy`, `url_schema_style = "auto"` (Prisma `?schema=`), Redis `db-index` exclusivo y sondeo dual-stack.

3. **Gestión PGID cero zombis y bucle cerrado MCP (`run`/`exec`, `ps`, `logs`, `mcp`)**
   `wtlane run -- <cmd>` / `wtlane exec --daemon` / `-i` (TTY nativo), verificación cuádruple de PID y logs rotativos redactados (`2 MB × 2`). **`wtlane mcp`** expone por defecto 8 herramientas estrictamente de solo lectura (`status`, `env`, `routes`, `doctor`, `ps`, `logs`, `traffic`, `recent_errors` con correlación ±2000ms); `--allow-ops` añade `wtlane_ensure`, `wtlane_restart`, `wtlane_snapshot` y `wtlane_restore` (solo carriles enlazados, `ops.lock`, `audit.jsonl` redactado).

4. **Torre de Control War Room (`wtlane ui`) y monitor en terminal (`wtlane top`)**
   Web UI `<= 45 KiB` (`gzip <= 16 KiB`, `Vary: Accept-Encoding`) sin CDNs ni `innerHTML` y con protección CSRF cuádruple: **Error Spotlight** (ausente del DOM cuando todo está sano, favicon/título con punto rojo, **Copy Error Pack** redactado en un clic), 4 KPIs (`Lanes`, `Processes`, `Memory`, `Requests · 60s`), radar RSS/inactividad, **popover Snap** (guardar, restaurar con confirmación en línea, `Reset to fresh…`), **Open in Cursor / VS Code**, **Logs SSE redactados** y pie de estadísticas mensuales locales sin datos sensibles (`$WTLANE_STATE_DIR/stats.json`).

5. **Hooks `guard` por defecto, 7+ agentes y puentes opt-in de Worktree**
   El modo **`guard`** bloquea comandos destructivos (`prisma migrate reset`, `prisma db push --force-reset`, `drizzle-kit push`, `dropdb`, `rails db:reset/drop/purge`, `mix ecto.reset/drop`, `alembic downgrade`, `php artisan migrate:fresh/refresh/reset|db:wipe`, `sqlx database drop/reset`, `goose reset/down`, `docker compose down -v/--volumes`, `pnpm/npm/yarn/bun db:reset`) en worktrees enlazados con reescritura `wtlane exec -- <cmd>` (cortocircuito `< 5ms` en worktree primario/submódulos y siempre fail-open). Compatible con Claude Code, Cursor (deduplicación de doble disparo), Codex CLI (aviso `/hooks`), Gemini CLI (`BeforeTool` JSON puro), Antigravity (`~/.gemini/config` y `~/.gemini/antigravity-cli` + `hooks.json`), OpenCode y Windsurf.

6. **Detección estática de Monorepo en 2 fases (`< 50ms`)**
   Detecta `pnpm-workspace.yaml` (con negaciones `!`), `package.json#workspaces`, `nx.json`, `turbo.json` (`persistent: true`), `go.mod` (`gin`/`echo`/`fiber`/`chi`) y `Cargo.toml` (`axum`/`actix-web`/`rocket`), filtra librerías puras (`packages/utils`, `packages/ui`, etc.) hasta un límite determinista de 6 servicios y escanea puertos fijos en todos los subpaquetes con `wtlane doctor`.

7. **HTTPS + telemetría en vivo en doble vía (`portless` Chain Mode y TLS opcional `mkcert`/`custom`)**
   Con `portless`, **`portless_telemetry = "chain"`** (por defecto) arranca un relé loopback ligero (`:13558`) para combinar `:443` HTTPS y telemetría en vivo en la Torre de Control (protección `508 Loop Detected`, fidelidad de `X-Forwarded-Proto: https`, respaldo `X-Forwarded-Host` y recuperación automática a `"direct"`). Sin `portless`, usa `wtlane proxy start --tls mkcert|custom` para `node:https` + WSS nativo.

## Inicio rápido en 30 segundos

```sh
npm i -g wtlane
wtlane setup

wtlane go feat-auth
wtlane run -- pnpm dev
wtlane snap save before-migration
wtlane snap restore before-migration

# Aislamiento sidecar sin ensuciar el repo para Postgres / Redis / SQLite / Compose
wtlane init --global --auto-isolate

wtlane ui
wtlane top
```

¿Quieres probarlo ya sin configurar nada? Revisa [`examples/fullstack-demo/`](./examples/fullstack-demo/).

## Chuleta de CLI

| Comando                                                                                                                   | Descripción                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `wtlane` / `wtlane --help --all` / `wtlane go <branch\|-> [-x <cmd...>]` / `wtlane pr <num> [--open\|--done]`             | Selector interactivo (`wtlane`), ayuda completa y cambio de carril en 1 paso (`cd` sin `eval`, `-x`, PR vía `gh`)       |
| `wtlane run [--daemon \| -i] [--no-auto-snap] [--no-port-inject] [--service <name>] -- <cmd...>` (`exec`) / `wtlane snap` | Ejecución PGID con inyección de puerto + máquina del tiempo SQLite/PG (auto 3, guardia >500 MB, seguridad al restaurar) |
| `wtlane setup [--agents <list>] [--hook-mode advise\|guard\|enforce] [--no-hooks] [--dry-run] [--status] [--uninstall]`   | Configura Skill global, MCP multi-repo (7 agentes) y hooks `guard` (Claude, Cursor, Codex, Gemini, Antigravity)         |
| `wtlane init [--global] [--auto-isolate] [--with-claude] [--with-cursor] [--with-wt] [--force] [--json]`                  | Genera `wtlane.toml` o sidecar global, auto-aísla BDs/Compose y añade puentes opt-in para Claude, Cursor y Worktrunk    |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--skip-bootstrap] \| remove <path> [--force] [--keep-state]`                | Crea o elimina worktrees enlazando `up` / bootstrap / `down` sin procesos zombi                                         |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--skip-bootstrap] [--non-interactive] [--json]`              | Aprovisiona puertos, bootstrap, drivers de estado aislados, rutas de proxy y entorno                                    |
| `wtlane down [--worktree <path>] [--volumes] [--keep-state] [--stop-timeout <ms>] [--json]`                               | Detiene grupos PGID con gracia, desmonta estado/snapshots/volúmenes/rutas y libera puertos                              |
| `wtlane ps [--all] [--json]` / `wtlane logs [--proc <id>] [--follow] [--tail <n>]`                                        | Lista procesos gestionados y transmite logs rotativos redactados                                                        |
| `wtlane trust [--status] [--revoke] [--json]` / `wtlane bootstrap [--force] [--json]`                                     | Aprueba/revoca huellas de scripts del repositorio y ejecuta bootstrap del worktree                                      |
| `wtlane ui [--port <n>] [--no-open] [--stop]` / `wtlane top [--repo] [--once]`                                            | Abre la Torre de Control War Room o el monitor interactivo de terminal                                                  |
| `wtlane proxy start [--port <p>] [--tls [mkcert\|custom]] \| stop \| status \| logs`                                      | Gestiona `portless` (Chain Mode) o el proxy inverso integrado `:1355` HTTP/HTTPS                                        |
| `wtlane gc [--dry-run] [--all] [--force] [--json]` / `wtlane doctor [--fix] [--json]`                                     | Recoge BDs, snapshots `wtlane_snap_*` y contenedores/volúmenes huérfanos; audita Monorepo, Compose y drivers            |
| `wtlane mcp [--worktree <path>] [--allow-up \| --allow-ops]` / `wtlane hook <event>`                                      | Servidor MCP (8 solo lectura por defecto; `--allow-ops` añade ensure/restart/snapshot/restore) y hooks fail-open        |

## Documentación y ejemplos

- [Guía de inicio rápido](./docs/quickstart.md) (en inglés)
- [Referencia de configuración (`wtlane.toml` v1, `[bootstrap]`, `[proxy]` TLS/Chain)](./docs/configuration.md) (en inglés)
- [Guía de integraciones (7+ agentes, hooks `guard`, puentes Claude/Cursor, `portless` Chain Mode, Compose, MCP)](./docs/integrations.md) (en inglés)
- [Agent Skill incluido (`skills/wtlane/SKILL.md`)](./skills/wtlane/SKILL.md)
- [Demo fullstack (`examples/fullstack-demo/`)](./examples/fullstack-demo/)

## Desarrollo local

Requiere **Node.js 22.12+** y **pnpm** en **macOS, Linux o WSL2**:

```sh
pnpm install && pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

## Licencia

[MIT](./LICENSE)
