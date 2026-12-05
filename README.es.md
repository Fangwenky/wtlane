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

<p align="center"><em>Torre de Control Web local integrada (<code>wtlane ui</code>) y panel interactivo de terminal (<code>wtlane top</code>): logs SSE redactados, reset seguro de BD, copia de entorno en un clic y parada sin procesos zombi.</em></p>

## ¿Por qué `wtlane`?

`git worktree` aísla el código, no el entorno de ejecución: en cuanto ejecutas varias ramas o agentes en paralelo, chocan puertos, bases de datos, contenedores Docker, cookies y procesos huérfanos en segundo plano. `wtlane` aísla cada pieza con estado de tu stack local.

| Sin `wtlane`                                                                                               | Con `wtlane`                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3 ramas en paralelo → `EADDRINUSE: address already in use :::3000`.                                        | Ranuras deterministas verificadas en dual-stack TCP (`127.0.0.1` + `::1`) + autodetección Monorepo en 2 fases (pnpm/npm/yarn/Nx/Turbo/Go/Rust, hasta 6 servicios).                |
| El Agente B ejecuta `prisma migrate reset` o `dropdb` → borra tu base principal de desarrollo.             | Los hooks **`guard`** bloquean comandos destructivos sin envolver, respaldados por BDs aisladas (`TEMPLATE`/schema-dump/Prisma `?schema=`/SQLite/Redis) + **Primary-State Fuse**. |
| Cerrar el agente o detener un carril deja servidores hijos/nietos zombi ocupando puertos.                  | Gestión por grupo de procesos PGID (`wtlane exec --daemon`, `ps`, `logs`) con verificación cuádruple anti-reutilización de PID elimina los procesos zombi.                        |
| Cada nuevo worktree pierde minutos reinstalando `node_modules` y copiando archivos ignorados.              | `[bootstrap]` copia `.worktreeinclude` (excluyendo `.env*`/`.venv`) y clona `node_modules` por CoW (`deps = "cow"`) si el lockfile coincide, protegido por `wtlane trust`.        |
| `docker-compose.yml` fija `container_name` y puertos; `rm -rf` acumula contenedores y volúmenes huérfanos. | Compose sin tocar tu archivo (`!reset null` + `networks.aliases` + `ports_mode = "auto"` + volúmenes etiquetados) y GC por etiquetas con 4 salvaguardas (`wtlane gc`).            |

Funciona **Zero-Config** al instante. ¿Necesitas aislar Postgres, SQLite, Redis o Docker Compose sin ensuciar `git status`? Ejecuta **`wtlane init --global --auto-isolate`** una sola vez, o activa puentes nativos con **`wtlane init --with-claude`** / **`wtlane init --with-cursor`**.

## Capacidades principales (v0.4.0)

1. **Bootstrap en frío y confianza de scripts (`[bootstrap]`, `wtlane trust`, `wtlane bootstrap`)**
   Copia `.worktreeinclude` (excluyendo estrictamente `.env*`, `.wtlane/` y `.venv` de Python) y clona `node_modules` vía CoW (`deps = "cow"` por defecto: verificación SHA-256 del lockfile, `cp -cRP` en el mismo volumen en macOS, sonda `--reflink=always` en Linux, nunca copia `.venv`). Los hooks definidos en el repo requieren aprobación con `wtlane trust`.

2. **Docker Compose verdaderamente sin configuración y aislamiento de BDs (0 addons nativos)**
   - **Docker Compose**: Nunca edita `docker-compose.yml`; reinicia `container_name` con `!reset null` (Compose v2.24.4+) preservando `networks.aliases`, remapea puertos sin pérdida (`ports_mode = "auto"`), etiqueta volúmenes con `com.wtlane.managed=true`, soporta `wtlane down --volumes` y ejecuta GC con 4 salvaguardas sin tocar volúmenes `external: true`.
   - **PostgreSQL / SQLite / Redis**: `on_template_busy = "error" | "schema-dump" | "terminate"` y `url_schema_style = "auto"` (compatible con Prisma `?schema=`), snapshots SQLite `VACUUM INTO`, arrendamiento exclusivo `db-index` en Redis (`flush_on_acquire = true` solo en nuevos slots) y sondeo de puertos dual-stack.

3. **Gestión PGID cero zombis y logs rotativos redactados (`exec`, `ps`, `logs`)**
   `wtlane exec --daemon` / `-i` (paso directo a TTY para CLIs interactivas), verificación cuádruple de PID antes de `SIGTERM` y `SIGKILL` (nunca mata procesos externos no gestionados) y rotación `2 MB × 2` con redacción en streaming de URIs, tokens y claves PEM multilínea.

4. **Torre de Control cerrada (`wtlane ui`) y monitor interactivo en terminal (`wtlane top`)**
   Web UI `< 35 KB` sin CDNs ni `innerHTML` y con protección CSRF cuádruple: **Logs SSE redactados**, **Reset DB** (bloqueado con `403` en carriles primarios), **Copiar Env no secreto** y **Detener carril**. `wtlane top` incluye atajos `↑/↓/j/k`, `l`/`Enter`, `d` y `g`.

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

wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth --daemon -- pnpm dev
wtlane ps
wtlane logs --worktree ../feat-auth --follow

# Aislamiento sidecar sin ensuciar el repo para Postgres / Redis / SQLite / Compose
wtlane init --global --auto-isolate

wtlane ui
wtlane top
```

¿Quieres probarlo ya sin configurar nada? Revisa [`examples/fullstack-demo/`](./examples/fullstack-demo/).

## Chuleta de CLI

| Comando                                                                                                                 | Descripción                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--hook-mode advise\|guard\|enforce] [--no-hooks] [--dry-run] [--status] [--uninstall]` | Configura Skill global, MCP multi-repo (7 agentes) y hooks `guard` (Claude, Cursor, Codex, Gemini, Antigravity)      |
| `wtlane init [--global] [--auto-isolate] [--with-claude] [--with-cursor] [--with-wt] [--force] [--json]`                | Genera `wtlane.toml` o sidecar global, auto-aísla BDs/Compose y añade puentes opt-in para Claude, Cursor y Worktrunk |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--skip-bootstrap] \| remove <path> [--force] [--keep-state]`              | Crea o elimina worktrees enlazando `up` / bootstrap / `down` sin procesos zombi                                      |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--skip-bootstrap] [--non-interactive] [--json]`            | Aprovisiona puertos, bootstrap, drivers de estado aislados, rutas de proxy y entorno                                 |
| `wtlane down [--worktree <path>] [--volumes] [--keep-state] [--stop-timeout <ms>] [--json]`                             | Detiene grupos PGID con gracia, desmonta estado/volúmenes/rutas y libera puertos                                     |
| `wtlane exec [--daemon \| -i] [--worktree <path>] -- <cmd...>`                                                          | Ejecuta comandos con entorno aislado (PGID gestionado, `--daemon` en segundo plano o `-i` TTY nativo)                |
| `wtlane ps [--all] [--json]` / `wtlane logs [--proc <id>] [--follow] [--lines <n>]`                                     | Lista procesos gestionados y transmite logs rotativos redactados                                                     |
| `wtlane trust [--status] [--revoke] [--json]` / `wtlane bootstrap [--force] [--json]`                                   | Aprueba/revoca huellas de scripts del repositorio y ejecuta bootstrap del worktree                                   |
| `wtlane ui [--port <n>] [--no-open] [--stop]` / `wtlane top [--repo] [--once]`                                          | Abre la Torre de Control Web o el monitor interactivo de terminal                                                    |
| `wtlane proxy start [--port <p>] [--tls [mkcert\|custom]] \| stop \| status \| logs`                                    | Gestiona `portless` (Chain Mode) o el proxy inverso integrado `:1355` HTTP/HTTPS                                     |
| `wtlane gc [--dry-run] [--all] [--force] [--json]` / `wtlane doctor [--fix] [--json]`                                   | Recoge BDs y contenedores/volúmenes Docker huérfanos; audita subpaquetes Monorepo, Compose y drivers                 |
| `wtlane mcp [--worktree <path>] [--allow-up]` / `wtlane hook <event>`                                                   | Servidor MCP de solo lectura y hooks fail-open / puentes `WorktreeCreate` y `WorktreeRemove` de Claude Code          |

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
