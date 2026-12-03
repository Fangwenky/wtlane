# wtlane

[English](./README.md) | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | [한국어](./README.ko.md) | **Español**

Orquestador declarativo de aislamiento de recursos de ejecución, puertos, bases de datos y Docker Compose para git worktrees en paralelo y agentes de programación.

Sin complementos nativos. Node.js 22+ puro. Funciona a la perfección con **Worktrunk** y **portless**.

## Inicio rápido en 30 segundos: Worktrunk + wtlane + portless

Combina [`Worktrunk`](https://github.com/max-sixty/worktrunk) (ciclo de vida de git worktrees), `wtlane` (aislamiento de puertos, bases de datos, Docker Compose y variables de entorno) y [`portless`](https://github.com/vercel-labs/portless) (o el proxy inverso integrado `:1355` de `wtlane`) para dotar automáticamente a cada rama en paralelo o agente de programación de su propio entorno de ejecución aislado:

```sh
# 1. Instala wtlane (y opcionalmente portless)
npm i -g wtlane
# Opcional: npm i -g portless (wtlane detecta portless automáticamente o recurre a su proxy integrado :1355)

# 2. Genera wtlane.toml e imprime los hooks de Worktrunk
wtlane init --with-wt

# 3. Añade los hooks a .config/wt.toml en tu repositorio:
#    [hooks]
#    post-create = "wtlane up"
#    pre-remove  = "wtlane down"

# 4. Verifica tus herramientas locales y añade automáticamente los archivos generados a .gitignore
wtlane doctor --fix

# 5. Crea worktrees en paralelo — cada rama obtiene puertos aislados, estado de BD/Compose y URLs .localhost
wt switch --create feat/billing
wtlane status
wtlane exec -- npm run dev
```

¿No usas Worktrunk? El comando estándar `git worktree add` funciona exactamente igual:

```sh
git worktree add ../my-app-feat feat/billing
cd ../my-app-feat
wtlane up
wtlane exec -- npm run dev
```

Consulta el ejemplo ejecutable sin dependencias [`examples/fullstack-demo/`](./examples/fullstack-demo/) (en inglés) y la [Guía de inicio rápido](./docs/quickstart.md) (en inglés).

## Capacidades principales

- **Contrato declarativo (`wtlane.toml`)**: Esquema TOML `version = 1` validado estrictamente que cubre metadatos del proyecto, grupos y ranuras deterministas de puertos, reglas de entrega de `.env`, controladores de estado, modo de proxy y rutas HTTP/WS. Consulta la [Referencia de configuración](./docs/configuration.md) (en inglés).
- **Ranuras de puertos deterministas entre repositorios**: Asigna cada worktree a una ranura sin colisiones bajo `registry.lock`, verifica la disponibilidad TCP en vivo en `127.0.0.1` y elimina la deriva de puertos en ejecuciones repetidas de `wtlane up`.
- **Controladores de estado nativos sin complementos nativos**:
  - **PostgreSQL (`pg`, JS puro)**: Base de datos por worktree (estrategia `template`) o esquema por worktree (estrategia `schema` con `options=-csearch_path%3D<schema>` codificado para URL), manejo seguro de plantilla en uso (`55006`), `DROP DATABASE ... WITH (FORCE)` en PG >= 13 (con alternativa en 3 pasos para PG < 13) y doble protección al eliminar.
  - **SQLite (`node:sqlite` + alternativa con CLI `sqlite3`)**: Copias de seguridad en línea seguras para WAL (`VACUUM INTO` -> `.backup` -> alternativa estática segura que rechaza `-wal` no vacíos), contención estricta de rutas dentro del worktree y limpieza de archivos auxiliares `-wal`/`-shm`.
  - **Redis (RESP2 TCP/TLS en JS puro)**: Asignaciones exclusivas de bases de datos lógicas entre repositorios (`db_range`, por defecto `[1, 15]`, reservando la BD 0 para el worktree principal) y limpieza estricta mediante `SELECT <db>` + `FLUSHDB` (nunca `FLUSHALL`).
  - **Docker Compose (`yaml`, Compose v2.20+ `!override`)**: Escáner estático de seguridad (error por `container_name`, advertencias por puertos del host no gestionados, política de volúmenes externos/fijos), generación sin modificaciones del archivo original de `.wtlane/docker-compose.override.yml` usando `!override`, etiquetado obligatorio `com.wtlane.managed` y triple protección de limpieza que funciona incluso tras `rm -rf`.
- **Proxy inverso local (`portless` + proxy integrado `:1355`)**:
  - El modo `auto` detecta `portless` (`node_modules/.bin` y `PATH`), reutiliza cualquier proxy `portless` ya en ejecución (conservando `https`/`443` o `http`/`1355`) o recurre de forma transparente al demonio HTTP/1.1 + WebSocket/HMR en Node puro de `wtlane`, enlazado a `127.0.0.1:1355` con un plano de control sobre Unix Domain Socket con permisos `0600`.
- **Fusible de seguridad para BD principal y Compose**: Impide escribir archivos de entorno o lanzar comandos si un worktree vinculado apunta al PostgreSQL, Redis, SQLite o proyecto de Docker Compose del worktree principal (usa `--unsafe-allow-primary-state` para anularlo explícitamente).
- **Diagnóstico del entorno (`wtlane doctor`)**: Revisa 6 categorías: protección `.gitignore` de Git y registros huérfanos (con `--fix` atómico y seguro), aislamiento estático de Docker Compose, puertos fijos en `package.json`/`Makefile`/`pyproject.toml`, conectividad y permisos de los controladores, disponibilidad del proxy/`portless`, y DNS `.localhost` junto con enlace loopback IPv4/IPv6.
- **Recolector global de recursos huérfanos (`wtlane gc`)**: Recupera instancias de PostgreSQL, SQLite, Redis, stacks de Docker Compose, alias de portless y rutas del proxy integrado abandonadas por worktrees eliminados (`rm -rf`).
- **Servidor MCP de solo lectura (`wtlane mcp`)**: Servidor stdio JSON-RPC 2.0 nativo en Node 22 sin efectos secundarios y con censura estricta de secretos y URIs, diseñado para Claude Code, Codex y Antigravity.

## Referencia rápida de CLI

| Comando                                                                                                                  | Descripción                                                                               |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `wtlane init [--with-wt] [--force] [--json]`                                                                             | Escanea el proyecto y genera `wtlane.toml` (y opcionalmente hooks de Worktrunk)           |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | Aprovisiona puertos, controladores de estado, rutas del proxy y entorno aislado           |
| `wtlane down [--worktree <path>] [--keep-state] [--json]`                                                                | Destruye el estado aislado, elimina rutas, libera puertos y limpia el entorno             |
| `wtlane status [--all] [--worktree <path>] [--json]`                                                                     | Inspecciona workspaces, puertos, recursos de estado, backend de proxy y URLs `.localhost` |
| `wtlane env [--worktree <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--json]`                                        | Emite variables de entorno aisladas (`eval "$(wtlane env)"`)                              |
| `wtlane exec [--worktree <path>] [--no-auto-up] -- <cmd...>`                                                             | Ejecuta cualquier comando inyectando en memoria el entorno aislado                        |
| `wtlane proxy start\|stop\|status\|logs`                                                                                 | Administra el proxy inverso local HTTP/WS (`portless` o integrado `:1355`)                |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                       | Limpia recursos y rutas huérfanas de git worktrees eliminados                             |
| `wtlane doctor [--worktree <path>] [--fix] [--json]`                                                                     | Diagnostica `.gitignore`, Compose, scripts, controladores, proxy y salud de loopback      |
| `wtlane mcp [--worktree <path>]`                                                                                         | Inicia el servidor MCP stdio JSON-RPC 2.0 de solo lectura                                 |

## Integración MCP (Claude Code / Codex / Antigravity)

`wtlane mcp` ejecuta un servidor MCP estrictamente de solo lectura sobre stdio que expone 4 herramientas (`wtlane_status`, `wtlane_env`, `wtlane_routes`, `wtlane_doctor`). Las claves sensibles (`API_KEY`, `DB_PASSWORD`, etc.), tokens de API (`sk-`, `ghp_`, `xoxb-`, `Basic`, PEM) y URIs con credenciales (`scheme://***:***@host/...`) se censuran automáticamente.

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

Consulta la [Guía de integraciones](./docs/integrations.md) (en inglés) para recetas detalladas de Worktrunk, `portless`, Docker Compose y MCP.

## Documentación

- [Guía de inicio rápido](./docs/quickstart.md) (en inglés)
- [Referencia de configuración (`wtlane.toml` v1)](./docs/configuration.md) (en inglés)
- [Integraciones (Worktrunk, portless, Docker Compose, MCP)](./docs/integrations.md) (en inglés)
- [Demo fullstack (`examples/fullstack-demo/`)](./examples/fullstack-demo/README.md) (en inglés)

## Desarrollo local

Requiere **Node.js 22.12+** y **pnpm**.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
./dist/cli.js --version
./dist/cli.js --help
```

## Licencia

[MIT](./LICENSE)
