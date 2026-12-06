<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_并行 Agent，零冲突，零僵尸进程。_<br />
<sub>面向并行 AI Coding Agent 的运行时隔离层——隔离端口、Postgres/Redis/SQLite、真零配置 Docker Compose、PGID 进程组托管与主库防呆熔断。</sub>

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | **简体中文** | [日本語](./README.ja.md) | [한국어](./README.ko.md) | [Español](./README.es.md)

</div>

---

## 一句话让 AI Agent 自动配好

正在 **macOS / Linux / WSL2** 上使用 Claude Code、Codex CLI、Cursor、Gemini CLI、Antigravity、OpenCode 或 Windsurf？把下面这句发给 Agent，一次完成本机全局接入：

```text
请运行 `npm i -g wtlane` 全局安装（需 Node >= 22.12），执行 `wtlane setup` 完成本机接入，并用 `wtlane setup --status` 验证。
完成后提醒我新开会话或重启 Agent/编辑器，让全局 Skill、MCP 与 guard Hooks 生效。
```

> **`wtlane setup` 实际配置内容**：为本机探测到的 7 大 Agent 安装全局 Skill + 多仓库 MCP（绝不覆盖现有配置），并为 **Claude Code、Cursor、Codex CLI、Gemini CLI、Antigravity** 默认启用分级 **`guard`** Hooks（在 linked worktree 中硬拦截高危毁库/删卷命令，日常 `dev`/`test` 保持非阻断提醒；可传 `--no-hooks` 跳过或 `--hook-mode advise|guard|enforce` 切换）。当前支持 **macOS / Linux / WSL2**，原生 Windows 计划中。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane 控制塔界面 — 实时并行 worktree 车道、托管进程、脱敏 SSE 日志、可点击的 .localhost 路由与实时代理流量流" width="100%" />
  </picture>
</p>

<p align="center"><em>内置本地副屏作战室 Web 控制塔（<code>wtlane ui</code>）与交互式终端看板（<code>wtlane top</code>）——置顶 Error Spotlight、一键脱敏 Copy Error Pack、内存与静置雷达、数据库快照弹出层、一键打开 Cursor/VS Code、实时脱敏 SSE 日志与零僵尸停机。</em></p>

## 为什么需要 `wtlane`？

`git worktree` 只隔离了代码文件，不隔离运行时——一旦多个分支或 AI Agent 并行启动，端口、数据库、Docker 容器、Cookie 和后台僵尸进程立刻互相打架。`wtlane` 把真正会撞车的有状态运行时一次性隔离干净。

| 没有 `wtlane` 时                                                                           | 有了 `wtlane` 之后                                                                                                                                                   |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同时开 3 个分支并行干活 → `EADDRINUSE: address already in use :::3000`。                   | 跨仓库确定性端口槽位 + 双栈 TCP 探测（`127.0.0.1` + `::1`）+ 两阶段 Monorepo 探测（pnpm/npm/yarn/Nx/Turbo/Go/Rust，最多 6 服务）。                                   |
| Agent B 随手跑 `prisma migrate reset` 或 `dropdb` → 直接把本地主库清空。                   | 默认分级 **`guard`** 护栏硬拦截未包装高危命令，叠加隔离数据库（`TEMPLATE`/schema-dump/Prisma `?schema=`/SQLite/Redis）与 **主库防呆熔断**。                          |
| 关闭终端或停掉 Agent 后，子进程/孙进程继续占着端口变成僵尸进程。                           | PGID 进程组托管（`wtlane exec --daemon`、`wtlane ps`、`wtlane logs`）+ 跨平台四元组防 PID 复用核验，停机彻底零僵尸。                                                 |
| 新开一个 worktree 要花几分钟重装 `node_modules` 和手动拷回 `.worktreeinclude` 忽略文件。   | 冷启动 `[bootstrap]` 自动按 `.worktreeinclude` 拷贝（硬排除 `.env*`/`.venv`）并在 lockfile 哈希一致时 CoW 克隆依赖（`deps = "cow"`），配合 `wtlane trust` 信任门禁。 |
| `docker-compose.yml` 写了 `container_name` 与硬编码端口；`rm -rf` 后留下满地孤儿容器和卷。 | 真零配置 Compose（`!reset null` + `networks.aliases` + `ports_mode = "auto"` + 命名卷打标）+ 四重护栏标签 GC（`wtlane gc`）清回零。                                  |
| 一次失败的数据库迁移或 seed 脚本把隔离测试数据写坏，只能耗时重建。                         | 内置 **数据库时光机**（`wtlane snap save/restore/list/delete`），迁移前自动滚动快照 SQLite/Postgres（`<= 500 MB`，保留最近 3 份），恢复与重置前自动留存安全快照。    |

支持 **Zero-Config 零配置开箱即用**——无需提交 `wtlane.toml`。需要隔离 Postgres、SQLite、Redis 或 Docker Compose 且不污染 `git status`？运行一次 **`wtlane init --global --auto-isolate`**（仅引用环境变量名，绝不落盘明文密码），或按需开启项目级桥接 **`wtlane init --with-claude`** / **`wtlane init --with-cursor`**。

## `wtlane` 在工具链中的定位

| 工具                                                                          | 管什么                                                        | 在工作流里的分工                                      |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | 分支与目录生命周期                                            | **代码隔离** — 创建、切换、清理 worktree              |
| [`portless`](https://github.com/vercel-labs/portless)                         | 本地 `.localhost` HTTPS 路由                                  | **路由与 TLS** — 本地具名域名与 `:443` HTTPS          |
| **`wtlane`**                                                                  | **端口、`.env`、数据库、Compose、PGID 进程、熔断、GC 与 MCP** | **有状态运行时隔离层** — 让多套本地栈真正能并行跑起来 |

## 核心能力全景

1. **零摩擦日常工作流与极速启动引擎（`go`、`run`、`pr`、`shell-init`、`[bootstrap]`、`wtlane trust`）**
   - 极简 6 动词帮助页（`go`、`run`、`pr`、`snap`、`ui`、`down`，完整列表见 `wtlane --help --all`），子命令按需懒加载 + 独立快路径 Hook 入口（`dist/hook-fast.js`）。
   - `wtlane go <branch|-> [-x <cmd...>]` 一步完成创建/复用 worktree（`-` 切回上一车道、`-x` 在目标车道直接执行命令）、bootstrap 与环境拉起，并配合无 `eval` 指令文件模式的 `wtlane shell-init <zsh|bash|fish>` 自动切换目录（裸跑 `wtlane` 打开交互式车道选择器；`wtlane pr <number> [--open | --done]` 通过 `gh` 一键拉起、打开或回收隔离 PR 车道）。
   - `wtlane run -- <cmd>` 自动识别 Next.js/Vite/Nuxt/Astro/Remix/Uvicorn/Flask/Django/Rails 并透传端口参数（支持 `--no-port-inject` / `--service <name>` / `--no-auto-snap`），同时输出克制的单行实测微回执（零 emoji、`NO_COLOR` 兼容）。
   - 首次 `wtlane up` 自动拷贝 `.worktreeinclude`（强制排除 `.env*`/`.wtlane/`/`.venv`）并在 lockfile SHA-256 一致时 CoW 克隆 `node_modules`（`deps = "cow"`），仓库自定义脚本受 `wtlane trust` 保护。

2. **数据库时光机（`wtlane snap`）、真零配置 Compose 与数据库隔离（0 Native Addon）**
   - **数据库时光机（`wtlane snap save/restore/list/delete`）**：SQLite 事务读锁 + `FICLONE` / `VACUUM INTO` 快照与清理 `-wal`/`-shm`/`-journal` 的原子恢复；PostgreSQL 支持 `template` 两阶段临时库原子重命名与 `schema` `pg_dump`/`pg_restore`（密码仅走 `PGPASSWORD` 环境变量）。迁移/seed 前默认自动快照（滚动保留最近 3 份自动快照，绝不删手动快照；PG `> 500 MB` 自动跳过并提示）；`restore`/`reset` 前自动留存安全快照；硬禁主工作树（`PRIMARY_LANE_FORBIDDEN`）；`down`/`gc` 彻底清理孤儿 `wtlane_snap_*` 库（兼容 PG `< 13`）。
   - **Docker Compose & DB 隔离**：零修改 `docker-compose.yml`（`!reset null` + `networks.aliases` + `ports_mode = "auto"` + 命名卷标签 GC）；PostgreSQL 支持隐藏只读模板库 `hidden_template`（`wtlane_tpl_*`）、`on_template_busy`、`url_schema_style = "auto"`（Prisma `?schema=`）；Redis 独占 `db-index`；双栈 TCP（`127.0.0.1` + `::1`）端口探测。

3. **PGID 零僵尸进程托管与 Agent 闭环 MCP（`run`/`exec`、`ps`、`logs`、`mcp`）**
   - `wtlane run -- <cmd>` / `wtlane exec --daemon -- <cmd>` 以托管 PGID 进程组运行（`-i` 与交互 CLI 直通原生 TTY），停机前后执行四元组防 PID 复用核验，单进程 `2 MB × 2` 轮转日志走共享流式脱敏器。
   - **全局多仓库 MCP（`wtlane mcp`）**：默认严格只读 8 工具（`status`、`env`、`routes`、`doctor`、`ps`、`logs`、`traffic`、`recent_errors` 含 ±2000ms 5xx 与 stderr 堆栈关联）；`--allow-up` 解锁 `wtlane_ensure`；`--allow-ops` 解锁 `wtlane_ensure`、`wtlane_restart`、`wtlane_snapshot`、`wtlane_restore`（仅限非主车道、持 `ops.lock`、脱敏 `audit.jsonl` fail-closed 防 symlink、零任意命令参数）。

4. **副屏作战室控制塔（`wtlane ui`）与交互式终端看板（`wtlane top`）**
   - **`wtlane ui`**：零依赖（原始 `<= 45 KiB` / `gzip <= 16 KiB`、`Content-Encoding: gzip` + `Vary: Accept-Encoding`、零 `innerHTML`、零外部 CDN、四重 CSRF 护栏）本地 Web 作战室，提供置顶 **Error Spotlight**（全健康时完全移出 DOM、动态红点 favicon/标题、一键脱敏 **Copy Error Pack**）、4 项核心 KPI（`Lanes`、`Processes`、`Memory`、`Requests · 60s`）、RSS 内存与静置时长雷达、**Snap 弹出层**（保存、内联确认恢复、`> 500 MB` 提示、`Reset to fresh…` 主车道硬禁 `403`）、一键 **Open in Cursor / VS Code**（`cursor://file/` & `vscode://file/` 白名单）、**实时脱敏 SSE 日志抽屉**与页脚月度拦截统计（基于本地无隐私 `$WTLANE_STATE_DIR/stats.json`）。
   - **`wtlane top`**：终端实时监控面板（`↑/↓/j/k` 选择、`l`/`Enter` 看日志、`d` 停车道、`g` 触发 GC）。

5. **分级 `guard` 默认护栏、7+ Agent 适配与 Opt-in Worktree 桥接**
   - 全局默认 Hook 模式升级为 **`guard`**：在 linked worktree 下精确拦截 `prisma migrate reset`、`prisma db push --force-reset`、`drizzle-kit push`、`dropdb`、`rails db:reset/drop/purge`、`mix ecto.reset/drop`、`alembic downgrade`、`php artisan migrate:fresh/refresh/reset|db:wipe`、`sqlx database drop/reset`、`goose reset/down`、`docker compose down -v/--volumes`、`pnpm/npm/yarn/bun db:reset` 并返回精确 `wtlane exec -- <cmd>` 改写建议；普通 `dev`/`test` 保持非阻断提醒；主工作树与 submodule `< 5ms` 短路放行；异常一律 fail-open。
   - 支持 **Claude Code**、**Cursor**（含双触发去重）、**Codex CLI**（`~/.codex/hooks.json` + `/hooks` 信任提示）、**Gemini CLI**（`BeforeTool` 严格纯 JSON stdout）、**Antigravity**（兼容 `~/.gemini/config` 与 `~/.gemini/antigravity-cli` + `hooks.json`）、**OpenCode** 与 **Windsurf**。
   - Opt-in 桥接：`wtlane init --with-claude`（项目级 `.claude/settings.local.json` `WorktreeCreate`/`WorktreeRemove`，严格单行绝对路径 stdout）与 `wtlane init --with-cursor`（非破坏性合并 `.cursor/worktrees.json`）。

6. **两阶段 Monorepo 与多语言静态探测（`< 50ms`）**
   - 识别 `pnpm-workspace.yaml`（支持 `!` 否定）、`package.json#workspaces`、`nx.json`、`turbo.json`（`persistent: true` 任务）、`go.mod`（`gin`/`echo`/`fiber`/`chi`）与 `Cargo.toml`（`axum`/`actix-web`/`rocket`），严格过滤 `packages/utils`/`packages/ui` 等纯工具库，确定性上限 6 个服务（超出告警），并同步在 `wtlane doctor` 扫描全部可运行子包的硬编码端口。

7. **HTTPS + 实时流量遥测双轨方案（`portless` Chain Mode & 可选 `mkcert`/`custom` TLS）**
   - **`portless` 共存（`portless_telemetry = "chain"` 默认）**：在非冲突回环端口（优先 `:13558`，绝不抢 `:1355`）拉起极简 HTTP/WS 遥测中继，`https://<slug>.localhost` 经 `portless` → `wtlane` 中继 → 应用，兼得 `:443` HTTPS 与控制塔实时流量流（内置 `508 Loop Detected` 防环路、`X-Forwarded-Proto: https` 保真、`X-Forwarded-Host` 回退与故障自愈回退 `"direct"`）。
   - **内置代理可选 TLS（`tls = "off" | "mkcert" | "custom"`，默认 `"off"`）**：`wtlane proxy start --tls mkcert` 复用本机 `mkcert` 签发证书至 `$WTLANE_STATE_DIR/certs/`（`0o700`/`0o600`，绝不自造系统 Root CA），或 `--tls custom` 加载自定义证书，基于原生 `node:https` 提供 HTTPS + WSS + 全量遥测。

## 30 秒上手

```sh
# 1. 全局安装并一次性接入本机 7 大 Agent
npm i -g wtlane
wtlane setup

# 2. 一步进入隔离车道（创建/复用 worktree + bootstrap + 端口/路由）并运行开发服务
wtlane go feat-auth
wtlane run -- pnpm dev

# 3. 随时保存/回滚隔离数据库快照（迁移前也会自动快照）
wtlane snap save before-migration
wtlane snap restore before-migration

# 4. 需要隔离 Postgres/Redis/SQLite/Compose 且保持 git status 干净
wtlane init --global --auto-isolate

# 5. 打开副屏作战室控制塔或终端实时看板
wtlane ui
wtlane top
```

想零成本直接体验？查看 [`examples/fullstack-demo/`](./examples/fullstack-demo/)。

## CLI 速查表

| 命令                                                                                                                          | 说明                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `wtlane` / `wtlane --help --all`                                                                                              | 裸跑 `wtlane` 打开交互式车道选择器；`--help --all` 展示全部子命令                                          |
| `wtlane go <branch\|-> [-x <cmd...>] [--no-up] [--json]` / `wtlane shell-init <zsh\|bash\|fish>`                              | 一步进入或切回（`-`）隔离车道（创建/复用 + bootstrap + up + 无 `eval` 目录切换或 `-x` 直跑命令）           |
| `wtlane pr <number> [--open] [--done] [--no-up] [--json]`                                                                     | 通过 `gh` 将 GitHub PR 拉起到独立隔离车道，支持 `--open` 打开预览与 `--done` 一键清理回收                  |
| `wtlane run [--daemon \| -i] [--no-auto-snap] [--no-port-inject] [--service <name>] [--worktree <path>] -- <cmd...>` (`exec`) | 注入隔离环境、自动透传框架端口参数、迁移前自动快照并托管 PGID 进程                                         |
| `wtlane snap save [name] \| restore [name\|latest] \| list \| delete <name>`                                                  | SQLite / Postgres 数据库时光机（自动保留 3 份滚动快照、`> 500 MB` 保护、恢复前安全快照、硬禁主车道）       |
| `wtlane setup [--agents <list>] [--hook-mode advise\|guard\|enforce] [--no-hooks] [--dry-run] [--status] [--uninstall]`       | 配置全局 Skill、多仓库 MCP（7 大 Agent）与分级 `guard` Hooks（Claude、Cursor、Codex、Gemini、Antigravity） |
| `wtlane init [--global] [--auto-isolate] [--with-claude] [--with-cursor] [--with-wt] [--force] [--json]`                      | 生成 `wtlane.toml` 或零污染侧挂配置、自动隔离数据库/Compose，并按需接入 Claude/Cursor/Worktrunk 桥接       |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--skip-bootstrap] \| remove <path> [--force] [--keep-state]`                    | 创建或移除 git worktree 并自动串联 `up` / bootstrap / 零僵尸 `down`                                        |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--skip-bootstrap] [--non-interactive] [--json]`                  | 分配端口、执行冷启动 bootstrap、拉起隔离状态驱动、注册路由与环境                                           |
| `wtlane down [--worktree <path>] [--volumes] [--keep-state] [--stop-timeout <ms>] [--json]`                                   | 优雅停机 PGID 进程组、销毁隔离状态/快照/卷、注销路由并释放端口                                             |
| `wtlane ps [--all] [--json]` / `wtlane logs [--proc <id>] [--follow] [--tail <n>]`                                            | 查看各车道托管进程与实时追踪脱敏轮转日志                                                                   |
| `wtlane trust [--status] [--revoke] [--json]` / `wtlane bootstrap [--force] [--json]`                                         | 信任/撤销仓库脚本指纹与手动触发 worktree 冷启动 bootstrap                                                  |
| `wtlane status [--all] [--json]` / `wtlane config show [--json]` / `wtlane env [--shell ...]`                                 | 查看活跃车道、生效配置层与导出隔离环境变量                                                                 |
| `wtlane ui [--port <n>] [--no-open] [--stop]` / `wtlane top [--repo] [--once]`                                                | 打开副屏作战室 Web 控制塔或交互式终端实时看板                                                              |
| `wtlane proxy start [--port <p>] [--tls [mkcert\|custom]] \| stop \| status \| logs`                                          | 管理 `portless`（Chain Mode 遥测中继）或内置 `:1355` HTTP/HTTPS 反向代理                                   |
| `wtlane gc [--dry-run] [--all] [--force] [--json]` / `wtlane doctor [--fix] [--json]`                                         | 回收孤儿数据库、`wtlane_snap_*` 快照与带标签 Docker 容器/卷；体检子包硬编码端口、Compose 与驱动            |
| `wtlane mcp [--worktree <path>] [--allow-up \| --allow-ops]`                                                                  | 启动全局多仓库 MCP（默认严格 8 只读工具；`--allow-ops` 解锁 ensure/restart/snapshot/restore）              |
| `wtlane hook <claude-*\|cursor-before-shell\|codex-pre-tool\|gemini-before-tool\|antigravity-pre-tool>`                       | 确定性 fail-open Agent Hooks（默认 `guard`）与 Claude `WorktreeCreate`/`WorktreeRemove` 桥接               |

## 文档与示例

- [快速上手指南](./docs/quickstart.md)（英文）
- [配置参考（`wtlane.toml` v1、`[bootstrap]`、`[proxy]` TLS/Chain）](./docs/configuration.md)（英文）
- [生态集成指南（7+ Agent、`guard` Hooks、Claude/Cursor 桥接、`portless` Chain Mode、Compose、MCP）](./docs/integrations.md)（英文）
- [内置 Agent Skill（`skills/wtlane/SKILL.md`）](./skills/wtlane/SKILL.md)
- [零依赖全栈示例（`examples/fullstack-demo/`）](./examples/fullstack-demo/)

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
