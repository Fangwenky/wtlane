<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_面向并行 Claude Code、Cursor、Codex 等 AI Coding Agent 的运行时隔离层——端口、隔离 Postgres/Redis/SQLite、Docker Compose 与主库防呆熔断。_

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | **简体中文** | [日本語](./README.ja.md) | [한국어](./README.ko.md) | [Español](./README.es.md)

</div>

---

## 一句话让 AI Agent 自动配好

正在 **macOS / Linux / WSL2** 上使用 Claude Code、Codex、Cursor、Gemini CLI、Antigravity、OpenCode 或 Windsurf？把下面这句发给 Agent，一次完成本机全局接入：

```text
请运行 `npm i -g wtlane` 全局安装（需 Node >= 22.12），执行 `wtlane setup` 完成本机接入，并用 `wtlane setup --status` 验证。
完成后提醒我新开会话或重启 Agent/编辑器，让全局 Skill、MCP 与 Hooks 生效。
```

> **`wtlane setup` 实际配置内容**：为本机探测到的 7 大 Agent 安装全局 Skill + 多仓库 MCP（绝不覆盖现有配置），并为支持 Hook 的 Agent（**Claude Code、Cursor**）默认启用非阻断 `advise` Hooks（其余 5 家通过 Skill + MCP 工作；加 `--no-hooks` 可跳过 Hooks）。当前支持 **macOS / Linux / WSL2**，原生 Windows 计划中。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane 控制塔界面 — 实时并行 worktree 车道、端口探活健康状态、可点击的 .localhost 路由与实时代理流量流" width="100%" />
  </picture>
</p>

<p align="center"><em>内置本地 Web 控制塔（<code>wtlane ui</code>）与终端实时看板（<code>wtlane top</code>）——零外部依赖、零配置即开即用。</em></p>

## 为什么需要 `wtlane`？

同时开几个分支、让多个 AI Coding Agent 并行干活很爽——但 `git worktree` 只隔离了代码文件，你的本地栈很快就会自己打架。真正会撞车的端口、数据库、Docker 容器和 Cookie/域名，`wtlane` 来隔离。

| 没有 `wtlane` 时                                                                                        | 有了 `wtlane` 之后                                                                                                                    |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 同时开 3 个 Claude Code / Codex / Antigravity 分支干活 → `EADDRINUSE: address already in use :::3000`。 | 跨仓库确定性端口槽位 + 实时 TCP 探测，每个 worktree 稳稳拿到互不冲突的专属端口段。                                                    |
| Agent B 随手跑了个 `migrate reset` 或种子脚本 → 直接把你正在开发的本地主库清空。                        | 秒级克隆隔离库（`TEMPLATE` / WAL 安全 SQLite / 独占 Redis DB）+ **主库防呆熔断**，从根上拦住误操作。                                  |
| `localhost:3000` 和 `localhost:3001` 共享 Cookie → 切个标签页两边反复互相踢登。                         | 每个 worktree 独享 `*.localhost` 子域（`feat-billing.localhost`、`fix-auth.localhost`），天然隔离 Origin，自带 WebSocket / HMR 透传。 |
| 一周后顺手 `rm -rf` 删了旧分支目录 → 宿主机里堆满僵尸 Postgres 库、Redis 脏键和孤儿 Docker 容器。       | 一条 `wtlane gc` 把僵尸库、容器、卷和路由清回零，同时严格尊重 `git worktree lock`。                                                   |

支持 **Zero-Config 零配置开箱即用**——无需在仓库里提交 `wtlane.toml` 污染代码库；当 linked worktree 的 `.env` 指向主库或 Redis 触发熔断时，只需运行 **`wtlane init --global --auto-isolate`** 一键生成零污染全局侧挂隔离配置（仅引用环境变量名，绝不落盘明文密码），也可按需提交团队共享的仓库级 `wtlane.toml`。

## `wtlane` 在你的工具链里站哪一层？

`wtlane` 不重造 worktree 切换器，也不抢本地 HTTPS 代理的活——它专门补齐两者之间最痛的**有状态运行时隔离断层**。

| 工具                                                                          | 管什么                                             | 在工作流里的分工                                      |
| ----------------------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | 分支与目录生命周期                                 | **代码隔离** — 创建、切换、清理 worktree              |
| [`portless`](https://github.com/vercel-labs/portless)                         | 本地 `.localhost` HTTPS 路由                       | **路由与代理** — 本地具名域名与 TLS 转发              |
| **`wtlane`**                                                                  | **端口、`.env`、数据库、Compose、熔断、GC 与 MCP** | **有状态运行时隔离层** — 让多套本地栈真正能并行跑起来 |

> **不做第 114 个 worktree 切换器**——而是让你现有的 `wt`、`portless` 和 Coding Agent 真正能并行跑起来、互不踩脚。

## 为什么开发者用上就回不去？

1. **主库防呆熔断（Primary-State Fuse）**
   自动归一化识别 `localhost` / `127.0.0.1` / `::1` / `0.0.0.0`、PostgreSQL `search_path`、SQLite 相对/符号链接路径以及 `COMPOSE_PROJECT_NAME`。只要 linked worktree 误指主库或主 Compose 栈，直接熔断拦停——仅在显式传入 `--unsafe-allow-primary-state` 时带醒目警告放行。

2. **零修改接管 Docker Compose（`!override`）**
   绝不改动仓库里原始 `docker-compose.yml` 一行代码。利用 Compose v2.20+ 的 `!override` 自动生成 `.wtlane/docker-compose.override.yml`，覆盖硬编码宿主机端口并注入隔离项目名与 `com.wtlane.managed` 追踪标签，原文件 `git status` 永远干净。

3. **四大状态驱动内置、零原生编译依赖**
   - **PostgreSQL**：`CREATE DATABASE ... WITH TEMPLATE` 秒级克隆（或 schema 隔离），支持首次建库 / `--reset-state` 时自动执行 `migrate_cmd` / `seed_cmd`，清理时用 PG 13+ `DROP DATABASE ... WITH (FORCE)` 强力断连删库。
   - **SQLite**：基于 `VACUUM INTO` 的 WAL 安全在线快照，支持 `migrate_cmd`，严格限制路径不出当前 worktree。
   - **Redis**：跨仓库独占 `db-index` 租约（DB 0 永远留给主 worktree；`key-prefix` / `instance` 为预留未实现模式），清理时严格单库 `FLUSHDB`，绝不碰 `FLUSHALL`。
   - **Docker Compose**：静态安全扫描 + `!override` 端口重映射 + 标签三重校验清理。
   - **100% 纯 JS/TS（Node.js 22+，macOS / Linux / WSL2）**——零 native addon，彻底告别 `node-gyp`。

4. **优先联动 `portless`，内置 `:1355` HTTP 零配置兜底**
   `mode = "auto"` 自动探测并复用已在运行的 `portless` 代理以获得无端口 HTTPS（注意：`portless` 模式下控制塔的实时代理流量流暂显示为不可用）；未安装 `portless` 时，无缝启用内置纯 Node `:1355` 本地 **HTTP/1.1 + WebSocket (HMR)** 反向代理，自带控制塔实时流量遥测与上游 IPv4 → IPv6 `[::1]` 自动回退。

5. **强迫症级孤儿回收 `wtlane gc` & 一键体检 `wtlane doctor --fix`**
   就算你直接 `rm -rf` 删了旧 worktree 目录，`wtlane gc` 照样能把残留的僵尸库、容器、卷和代理路由扫得干干净净，同时严格尊重 `git worktree lock` 锁定目录。运行 `wtlane doctor --fix` 可自动修复 `.gitignore` 保护条目，并对硬编码端口、Compose 隐患、状态驱动、代理与双栈回环给出可执行修复建议。

6. **为 AI Coding Agent 原生设计**
   全部生命周期命令统一提供 `--json` 机器可读输出；内置零副作用、严格只读的 `wtlane mcp` 服务，默认自动脱敏 `PGPASSWORD`、带凭据/Secret Webhook URL、libpq `password=...` 以及各类 API Token——让 Agent 精准拿到当前车道的端口与域名，再也不瞎猜 `localhost:3000`。

7. **内置零依赖 Web 控制塔（`wtlane ui`）与终端实时看板（`wtlane top`）**
   运行 `wtlane ui` 即刻打开瑞士极简风多车道 Web 控制塔（`http://wtlane.localhost:1355`），支持实时 SSE 端口探活、`.localhost` 路由直达、脱敏代理流量流、只读 Doctor 体检以及受控停机与 GC 回收；也可在终端运行 `wtlane top` 零依赖实时总览全机所有仓库车道。

## 30 秒上手

### 1. 安装并一次性全局接入 Coding Agent

```sh
# 全局安装（需 macOS / Linux / WSL2 与 Node >= 22.12；可选 npm i -g portless 启用 HTTPS，不装则自动启用内置 :1355 HTTP 代理）
npm i -g wtlane

# 自动探测 Claude Code / Codex / Cursor / Gemini CLI / Antigravity / OpenCode / Windsurf：
# 为 7 大 Agent 安装全局 Skill + 多仓库 MCP，并为 Claude Code 与 Cursor 默认启用非阻断 `advise` Hooks
wtlane setup
```

### 2. 零配置创建并行 Agent 车道

```sh
# 无需 wtlane.toml，直接创建 worktree 并自动分配端口、环境变量与 *.localhost 路由
wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth -- pnpm dev

# 也可无缝配合 Worktrunk（`wt`）：
# wt switch --create feat-auth && wtlane up && wtlane exec -- pnpm dev
```

### 3. 打开实时可视化控制塔或终端看板

```sh
# 打开本地 Web 控制塔（实时查看所有并行车道、端口探活绿灯、一键直达 *.localhost 路由、脱敏代理流量流与 Doctor 诊断）
wtlane ui

# 或在终端实时总览全机所有仓库车道
wtlane top
```

需要隔离 Postgres、Redis、SQLite 或 Docker Compose？运行 **`wtlane init --global --auto-isolate`** 按 `.env` 自动生成零污染全局侧挂隔离配置（`git status` 彻底干净且绝不落盘明文密码），或运行 `wtlane init --auto-isolate --with-wt` + `wtlane doctor --fix` 生成团队共享的仓库级 `wtlane.toml` 与 Worktrunk 钩子。

想零成本直接跑一把？看开箱即用的 [`examples/fullstack-demo/`](./examples/fullstack-demo/)。

## 一张图看懂车道架构

```text
  Worktree A (feat/billing)             Worktree B (fix/auth)
  slot 0 · ports 14000..14009           slot 1 · ports 14010..14019
               \                                     /
                v                                   v
  +---------------------------------------------------------------+
  |                            wtlane                             |
  |   端口槽位池   |   分层 .env 注入   |   主库防呆熔断           |
  +---------------------------------------------------------------+
          |                                               |
          v                                               v
  +---------------------------+       +-------------------------------+
  |  四大隔离状态驱动          |       |  本地反向代理 (mode = "auto") |
  |  - Postgres (TEMPLATE)    |       |  优先复用 portless HTTPS      |
  |  - SQLite (WAL 在线备份)   |       |    或降级内置 :1355 (HTTP/WS) |
  |  - Redis (db_index 租约)   |       +-------------------------------+
  |  - Compose (!override)    |                       |
  +---------------------------+                       v
                                        feat-billing.localhost
                                        fix-auth.localhost
```

## 可选声明式 `wtlane.toml` 示例

`wtlane` 默认 **Zero-Config 零配置开箱即用**；当需要自定义服务拓扑或隔离 Postgres、Redis、SQLite、Docker Compose 时，可使用零污染全局侧挂配置（`wtlane init --global --auto-isolate`）或仓库级 `wtlane.toml`，所有字段均由 `version = 1` Schema 严格校验（[完整配置参考](./docs/configuration.md)）：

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

## CLI 速查表

| 命令                                                                                                                                       | 说明                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `wtlane setup [--agents <list>] [--skills-only] [--mcp-only] [--no-hooks] [--dry-run] [--status] [--uninstall] [--json]`                   | 探测已安装 Agent，为 7 大 Agent 配置全局 Skill + MCP，并为 Claude Code / Cursor 默认启用 `advise` Hooks（`--no-hooks` 可跳过） |
| `wtlane init [--global] [--auto-isolate] [--with-wt] [--force] [--json]`                                                                   | 生成 `wtlane.toml`（或 `--global` 零污染旁路配置），加 `--auto-isolate` 自动生成可用 `[state.*]` 隔离段                        |
| `wtlane config show [--worktree <path>] [--config <path>] [--json]`                                                                        | 查看当前生效的合并配置、配置来源层与产物存储模式                                                                               |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--json] \| remove <path> [--force] [--keep-state] [--json]`                                  | 创建或移除 git worktree 并自动串联 `wtlane up` / `wtlane down`                                                                 |
| `wtlane up [--worktree <path>] [--config <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | 分配端口、拉起隔离状态驱动、注册路由并输出环境变量                                                                             |
| `wtlane down [--worktree <path>] [--config <path>] [--keep-state] [--json]`                                                                | 销毁隔离状态、注销路由、释放端口并清理环境文件                                                                                 |
| `wtlane status [--all] [--worktree <path>] [--config <path>] [--json]`                                                                     | 查看活跃工作区、端口、状态资源、代理后端和 `.localhost` 域名                                                                   |
| `wtlane top [--interval <ms>] [--once] [--repo] [--json]`                                                                                  | 打开零依赖终端实时看板，监控多车道端口健康度与代理流量                                                                         |
| `wtlane ui [--port <n>] [--no-open] [--foreground] [--stop] [--json]`                                                                      | 启动或停止内置多车道 Web 控制塔（`http://wtlane.localhost:1355`）                                                              |
| `wtlane env [--worktree <path>] [--config <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--unsafe-allow-primary-state] [--json]`         | 导出隔离环境变量（`eval "$(wtlane env)"`）                                                                                     |
| `wtlane exec [--worktree <path>] [--config <path>] [--no-auto-up] [--unsafe-allow-primary-state] -- <cmd...>`                              | 在内存中注入隔离环境变量并执行任意命令                                                                                         |
| `wtlane proxy start [--port <port>] [--json] \| stop [--json] \| status [--json] \| logs [--lines <count>]`                                | 管理本地 HTTP/WS 反向代理（`portless` 或内置 `:1355`）                                                                         |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                                         | 回收已删除 worktree 遗留的僵尸库、Compose 栈、端口与路由                                                                       |
| `wtlane doctor [--worktree <path>] [--config <path>] [--fix] [--json]`                                                                     | 体检 `.gitignore`、Compose 安全、硬编码端口、驱动、代理与双栈回环（`--fix` 自动修复 `.gitignore` 条目）                        |
| `wtlane mcp [--worktree <path>] [--allow-up]`                                                                                              | 启动全局多仓库 JSON-RPC 2.0 MCP stdio 服务（可选 `--allow-up` 暴露 ensure）                                                    |
| `wtlane hook claude-session-start \| claude-pre-tool \| cursor-before-shell`                                                               | 运行面向 Claude Code 与 Cursor 的轻量确定性 Hooks（默认 `advise`）                                                             |

## MCP 接入（Claude Code / Codex / Antigravity）

`wtlane mcp` 提供 4 个**严格只读**工具——不写文件、不拉起守护进程、不改动全局注册表：

- `wtlane_status` — 查询活跃工作区、分配端口、脱敏后的状态元数据与健康度
- `wtlane_env` — 预览当前隔离环境变量，自动脱敏 `PGPASSWORD`、带凭据/Secret Webhook URL、libpq 密码与 API Token
- `wtlane_routes` — 列出活跃 `.localhost` 路由及当前反向代理后端状态
- `wtlane_doctor` — 执行 6 大类只读环境体检

**Claude Code**（`.mcp.json` 或 `~/.claude.json`）：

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

**Codex**（`~/.codex/config.toml`）：

```toml
[mcp_servers.wtlane]
command = "wtlane"
args = ["mcp"]
```

**Antigravity**（`mcp_config.json`）：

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

## 文档与示例

- [快速上手指南](./docs/quickstart.md)（英文）
- [配置参考（`wtlane.toml` v1）](./docs/configuration.md)（英文）
- [生态集成指南（Worktrunk、`portless`、Docker Compose、MCP）](./docs/integrations.md)（英文）
- [零依赖全栈示例（`examples/fullstack-demo/`）](./examples/fullstack-demo/)（英文）

## 本地开发

需要 **Node.js 22.12+** 和 **pnpm**（支持 **macOS / Linux / WSL2**，原生 Windows 计划中）：

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## 许可证

[MIT](./LICENSE)
