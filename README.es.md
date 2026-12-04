<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_Puertos, Postgres/Redis/SQLite aislados, Docker Compose y Primary-DB Fuse para agentes de IA en paralelo como Claude Code, Cursor y Codex._

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | [한국어](./README.ko.md) | **Español**

</div>

---

## Configúralo en un solo prompt

¿Usas Claude Code, Codex, Cursor, Gemini CLI, Antigravity, OpenCode o Windsurf en **macOS, Linux o WSL2**? Pega esto una vez en tu agente:

```text
Instala wtlane globalmente (`npm i -g wtlane`, requiere Node >= 22.12), ejecuta `wtlane setup` y verifícalo con `wtlane setup --status`.
Recuérdame abrir una nueva sesión o reiniciar mi agente/editor para que el Skill global, el servidor MCP y los Hooks surtan efecto.
```

> **Qué configura `wtlane setup`:** Instala el Skill global + servidor MCP multi-repositorio para los 7 agentes detectados sin sobrescribir configuraciones existentes, y activa por defecto los hooks no bloqueantes `advise` en los agentes compatibles con Hooks (**Claude Code y Cursor**; los otros 5 trabajan mediante Skill + MCP). Añade `--no-hooks` para omitirlos. Compatible con **macOS / Linux / WSL2** (Windows nativo está en el roadmap).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="Interfaz de Torre de Control de wtlane — carriles worktree en paralelo en vivo, sondas de salud de puertos, rutas .localhost clicables y tráfico de proxy en tiempo real" width="100%" />
  </picture>
</p>

<p align="center"><em>Torre de Control Web local integrada (<code>wtlane ui</code>) y panel en vivo de terminal (<code>wtlane top</code>): cero dependencias externas y listo para usar sin configuración.</em></p>

## ¿Por qué `wtlane`?

Trabajar con varias ramas o agentes de programación en paralelo suena genial—pero `git worktree` solo aísla los archivos de código, y tu entorno local pronto choca consigo mismo. `wtlane` aísla lo que de verdad se rompe: puertos, bases de datos, contenedores Docker y cookies/dominios.

| Sin `wtlane`                                                                                                                                | Con `wtlane`                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Abres 3 ramas en paralelo en Claude Code, Codex o Antigravity → `EADDRINUSE: address already in use :::3000`.                               | Ranuras deterministas de puertos entre repositorios con comprobación TCP real: cada worktree recibe su propio rango sin colisiones.                                                          |
| El Agente B ejecuta `migrate reset` o un seed → borra tu base de datos principal de desarrollo en mitad de una feature.                     | Bases de datos aisladas al instante (clonado `TEMPLATE`, SQLite seguro con WAL, Redis exclusivo) + **Fusible de Estado Principal (Primary-State Fuse)** que bloquea escrituras accidentales. |
| `localhost:3000` y `localhost:3001` comparten cookies → cambiar de pestaña te cierra la sesión en ambas apps.                               | Subdominios limpios `*.localhost` por worktree (`feat-billing.localhost`, `fix-auth.localhost`) con orígenes aislados y soporte WebSocket/HMR.                                               |
| A la semana borras viejas carpetas con `rm -rf` → se acumulan bases Postgres zombi, claves sucias de Redis y contenedores Docker huérfanos. | Un solo `wtlane gc` barre bases de datos, contenedores, volúmenes y rutas huérfanas hasta dejarlo en cero—respetando siempre `git worktree lock`.                                            |

Funciona con **Zero-Config** nada más instalarlo—sin necesidad de añadir un `wtlane.toml` a tu repositorio. Si un worktree enlazado apunta a tu base principal o Redis y dispara el fusible, ejecuta **`wtlane init --global --auto-isolate`** una vez para generar una configuración sidecar global sin contaminación con bloques activos de Postgres, SQLite o Redis (solo referencia nombres de variables de entorno, nunca secretos en texto plano)—o usa un `wtlane.toml` opcional en el repo.

## Dónde encaja `wtlane` en tu stack

`wtlane` no reinventa la gestión de git worktrees ni el enrutamiento HTTPS local: cubre exactamente la **capa de aislamiento de runtime con estado** que faltaba entre ambos.

| Herramienta                                                                   | Qué controla                                         | Rol en tu flujo                                                                                         |
| ----------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | Ramas y directorios                                  | **Aislamiento de código** — crear, cambiar y eliminar worktrees                                         |
| [`portless`](https://github.com/vercel-labs/portless)                         | HTTPS local `.localhost`                             | **Enrutamiento y TLS** — dominios locales con nombre y proxy inverso                                    |
| **`wtlane`**                                                                  | **Puertos, `.env`, BDs, Compose, Fusible, GC y MCP** | **Aislamiento de runtime con estado** — hace que tus stacks en paralelo funcionen de verdad sin pisarse |

> **No es el 114.º gestor de worktrees**: es la capa que faltaba para que tus `wt`, `portless` y agentes de programación puedan correr en paralelo de verdad.

## 7 razones por las que los devs se quedan con `wtlane`

1. **Fusible de Estado Principal (Primary-State Fuse)**
   Normaliza `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `search_path` de PostgreSQL, rutas relativas/symlinks de SQLite y `COMPOSE_PROJECT_NAME`. Si un worktree enlazado apunta por error a tu base principal o a tu stack Compose principal, `wtlane` dispara el fusible y detiene la ejecución (solo `--unsafe-allow-primary-state` permite saltarlo, siempre con advertencias explícitas).

2. **Docker Compose sin tocar tu archivo original (`!override`)**
   Jamás edita una sola línea de tu `docker-compose.yml`. Genera `.wtlane/docker-compose.override.yml` usando `!override` de Compose v2.20+ para reemplazar puertos de host hardcodeados e inyectar un `COMPOSE_PROJECT_NAME` aislado junto con etiquetas `com.wtlane.managed`—tu `git status` permanece impecable.

3. **4 controladores de estado integrados, 0 addons nativos**
   - **PostgreSQL**: clonado instantáneo `CREATE DATABASE ... WITH TEMPLATE` (o aislamiento por schema), ejecución opcional de `migrate_cmd`/`seed_cmd` al crear o resetear y borrado limpio con `DROP DATABASE ... WITH (FORCE)` en PG 13+.
   - **SQLite**: copias en caliente seguras con WAL (`VACUUM INTO`), soporte de `migrate_cmd` y contención estricta dentro del worktree.
   - **Redis**: concesión exclusiva de `db-index` entre repositorios (DB 0 siempre reservada para el primario; `key-prefix` e `instance` están reservados/no implementados aún) y limpieza con `FLUSHDB` de una sola DB—nunca `FLUSHALL`.
   - **Docker Compose**: escáner estático de seguridad + remapeo con `!override` + triple validación al desmontar.
   - **100% JS/TS puro sobre Node.js 22+ (macOS / Linux / WSL2)** — cero dependencias nativas, adiós `node-gyp`.

4. **`portless` primero, fallback HTTP `:1355` sin configuración**
   En `mode = "auto"`, detecta y reutiliza automáticamente un proxy `portless` para HTTPS sin puerto (nota: bajo `portless`, el flujo de tráfico en tiempo real de la Torre de Control figura actualmente como no disponible). ¿No tienes `portless` instalado? Arranca de forma transparente el proxy inverso integrado en Node puro en `:1355` sobre **HTTP/1.1 + WebSocket (HMR)** local con telemetría de tráfico en vivo y fallback automático IPv4 → IPv6 `[::1]`.

5. **Limpieza obsesiva de huérfanos (`wtlane gc`) y diagnóstico en un comando (`wtlane doctor --fix`)**
   Aunque borres un worktree directamente con `rm -rf`, `wtlane gc` encuentra y elimina bases de datos, contenedores, volúmenes y rutas huérfanas respetando `git worktree lock`. Con `wtlane doctor --fix` corriges automáticamente las entradas de `.gitignore` y obtienes pasos concretos para puertos hardcodeados, riesgos de Compose, drivers, proxy y conectividad loopback dual-stack.

6. **Diseñado de serie para agentes de programación con IA**
   Todos los comandos ofrecen salida `--json` uniforme y `wtlane mcp` levanta un servidor MCP stdio estrictamente de solo lectura que redacta automáticamente `PGPASSWORD`, URLs con credenciales o webhooks secretos, contraseñas libpq (`password=...`) y tokens de API—para que el agente lea el puerto y la URL exactos de su carril en lugar de adivinar `localhost:3000`.

7. **Torre de Control Web integrada (`wtlane ui`) y monitor en terminal (`wtlane top`)**
   Ejecuta `wtlane ui` para abrir la Torre de Control Web multi-carril sin dependencias (`http://wtlane.localhost:1355`) con sondas de puertos en vivo vía SSE, enlaces directos `.localhost`, tráfico de proxy saneado, diagnósticos Doctor de solo lectura y parada/GC seguros—o usa `wtlane top` para ver todos los carriles en tiempo real desde la terminal.

## Inicio rápido en 30 segundos

### 1. Instala y conecta tus agentes de programación una sola vez

```sh
# Instalación global (macOS/Linux/WSL2, Node >= 22.12; opcional: npm i -g portless para HTTPS, si no el proxy HTTP :1355 arranca solo)
npm i -g wtlane

# Detecta Claude Code, Codex, Cursor, Gemini CLI, Antigravity, OpenCode y Windsurf:
# instala Skill global + MCP multi-repo para los 7, y hooks no bloqueantes `advise` para Claude Code y Cursor
wtlane setup
```

### 2. Crea un carril paralelo para agentes con Zero-Config

```sh
# Crea un worktree y aprovisiona puertos, env y rutas *.localhost automáticamente — sin wtlane.toml
wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth -- pnpm dev

# O combínalo con Worktrunk (`wt`):
# wt switch --create feat-auth && wtlane up && wtlane exec -- pnpm dev
```

### 3. Supervisa todos los carriles en vivo (`wtlane ui` / `wtlane top`)

```sh
# Abre la Torre de Control Web local (carriles en paralelo, sondas de salud de puertos, rutas *.localhost clicables, tráfico de proxy saneado y diagnóstico Doctor)
wtlane ui

# O supervisa todos los repositorios directamente desde tu terminal
wtlane top
```

¿Necesitas aislar Postgres, Redis, SQLite o Docker Compose? Ejecuta **`wtlane init --global --auto-isolate`** para autogenerar una configuración sidecar global sin contaminación desde tu `.env` (`git status` intacto y cero credenciales en texto plano), o `wtlane init --auto-isolate --with-wt` + `wtlane doctor --fix` para un `wtlane.toml` compartido en el repo y hooks de Worktrunk.

¿Quieres probarlo ya mismo sin instalar nada extra? Mira [`examples/fullstack-demo/`](./examples/fullstack-demo/).

## Cómo funciona un carril (Lane)

```text
  Worktree A (feat/billing)             Worktree B (fix/auth)
  slot 0 · ports 14000..14009           slot 1 · ports 14010..14019
               \                                     /
                v                                   v
  +---------------------------------------------------------------+
  |                            wtlane                             |
  |   pool de puertos  |  .env en capas  |  Primary-State Fuse    |
  +---------------------------------------------------------------+
          |                                               |
          v                                               v
  +---------------------------+       +-------------------------------+
  |  Drivers de Estado        |       |  Proxy Local (mode = "auto")  |
  |  - Postgres (TEMPLATE)    |       |  portless HTTPS               |
  |  - SQLite (backup WAL)    |       |    o integrado :1355 (HTTP/WS)|
  |  - Redis (db_index)       |       +-------------------------------+
  |  - Compose (!override)    |                       |
  +---------------------------+                       v
                                        feat-billing.localhost
                                        fix-auth.localhost
```

## Ejemplo opcional de `wtlane.toml` declarativo

`wtlane` funciona con **Zero-Config** desde el primer instante. Si necesitas una topología de servicios personalizada o aislar Postgres, Redis, SQLite o Docker Compose, puedes usar una configuración sidecar global sin contaminación (`wtlane init --global --auto-isolate`) o un `wtlane.toml` en el repositorio; cada campo se valida estrictamente contra el esquema `version = 1` ([referencia completa](./docs/configuration.md)):

```toml
version = 1

[project]
name = "acme-app"

[ports]
pool = [14000, 19999]
slot_size = 10

[ports.services]
web = 0
api = 1
redis = 2

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.local"
protect_main_db = true

[env.vars]
PORT = "{{ports.web}}"
API_PORT = "{{ports.api}}"
API_URL = "{{routes.api.url}}"
CORS_ORIGINS = "{{routes.web.url}}"

[state.db]
driver = "postgres"
strategy = "template"
prefix = "wtlane_acme_"
template = "acme_template"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_acme_"

[[state.infra.services.redis.ports]]
container = 6379
port_ref = "redis"

[proxy]
mode = "auto"
port = 1355

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"

[routes.api]
subdomain = "api-{{worktree.slug}}"
port_ref = "api"
```

## Referencia rápida de CLI

| Comando                                                                                                                                    | Descripción                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--skills-only] [--mcp-only] [--no-hooks] [--dry-run] [--status] [--uninstall] [--json]`                   | Detecta agentes instalados: Skill global + MCP (7 agentes) y hooks `advise` (Claude Code y Cursor; `--no-hooks` para omitir) |
| `wtlane init [--global] [--auto-isolate] [--with-wt] [--force] [--json]`                                                                   | Genera `wtlane.toml` (o sidecar con `--global`) y autodetecta bloques `[state.*]` activos con `--auto-isolate`               |
| `wtlane config show [--worktree <path>] [--config <path>] [--json]`                                                                        | Inspecciona la configuración efectiva, su capa de origen y el modo de almacenamiento                                         |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--json] \| remove <path> [--force] [--keep-state] [--json]`                                  | Crea o elimina un git worktree ejecutando `wtlane up` / `wtlane down` automáticamente                                        |
| `wtlane up [--worktree <path>] [--config <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | Asigna puertos, levanta drivers de estado, registra rutas y genera env aislado                                               |
| `wtlane down [--worktree <path>] [--config <path>] [--keep-state] [--json]`                                                                | Desmonta estado aislado, elimina rutas, libera puertos y limpia env                                                          |
| `wtlane status [--all] [--worktree <path>] [--config <path>] [--json]`                                                                     | Muestra workspaces, puertos, recursos de estado, proxy activo y URLs `.localhost`                                            |
| `wtlane top [--interval <ms>] [--once] [--repo] [--json]`                                                                                  | Abre el panel en vivo de terminal sin dependencias para carriles activos, puertos y tráfico del proxy                        |
| `wtlane ui [--port <n>] [--no-open] [--foreground] [--stop] [--json]`                                                                      | Inicia o detiene la Torre de Control Web multi-carril integrada (`http://wtlane.localhost:1355`)                             |
| `wtlane env [--worktree <path>] [--config <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--unsafe-allow-primary-state] [--json]`         | Emite variables de entorno aisladas (`eval "$(wtlane env)"`)                                                                 |
| `wtlane exec [--worktree <path>] [--config <path>] [--no-auto-up] [--unsafe-allow-primary-state] -- <cmd...>`                              | Ejecuta cualquier comando con el entorno aislado inyectado en memoria                                                        |
| `wtlane proxy start [--port <port>] [--json] \| stop [--json] \| status [--json] \| logs [--lines <count>]`                                | Gestiona el proxy inverso local HTTP/WS (`portless` o integrado `:1355`)                                                     |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                                         | Limpia BDs, stacks Compose, puertos y rutas huérfanas de worktrees borrados                                                  |
| `wtlane doctor [--worktree <path>] [--config <path>] [--fix] [--json]`                                                                     | Audita `.gitignore`, Compose, puertos hardcodeados, drivers, proxy y loopback (`--fix` corrige automáticamente `.gitignore`) |
| `wtlane mcp [--worktree <path>] [--allow-up]`                                                                                              | Inicia el servidor MCP stdio multi-repo JSON-RPC 2.0 (`--allow-up` opcional para ensure)                                     |
| `wtlane hook claude-session-start \| claude-pre-tool \| cursor-before-shell`                                                               | Ejecuta hooks ligeros y deterministas para Claude Code y Cursor (`advise` por defecto)                                       |

## Integración MCP (Claude Code / Codex / Antigravity)

`wtlane mcp` expone 4 herramientas **estrictamente de solo lectura**—sin escribir archivos, sin arrancar daemons y sin mutar el registro:

- `wtlane_status` — workspaces activos, puertos asignados, metadatos de estado saneados y salud
- `wtlane_env` — variables de entorno aisladas con `PGPASSWORD`, URLs con credenciales o webhooks secretos, contraseñas libpq y tokens de API redactados automáticamente
- `wtlane_routes` — URLs `.localhost` activas y estado del proxy inverso
- `wtlane_doctor` — diagnóstico de solo lectura en 6 categorías

**Claude Code** (`.mcp.json` o `~/.claude.json`):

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

## Documentación y ejemplos

- [Guía de inicio rápido](./docs/quickstart.md) (en inglés)
- [Referencia de configuración (`wtlane.toml` v1)](./docs/configuration.md) (en inglés)
- [Guía de integraciones (Worktrunk, `portless`, Docker Compose, MCP)](./docs/integrations.md) (en inglés)
- [Demo fullstack (`examples/fullstack-demo/`)](./examples/fullstack-demo/) (en inglés)

## Desarrollo local

Requiere **Node.js 22.12+** y **pnpm** en **macOS, Linux o WSL2** _(Windows nativo está en el roadmap)_:

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## Licencia

[MIT](./LICENSE)
