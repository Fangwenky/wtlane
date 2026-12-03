# wtlane

[English](./README.md) | **简体中文** | [日本語](./README.ja.md) | [한국어](./README.ko.md) | [Español](./README.es.md)

面向并行 git worktree 与编程智能体（coding agents）的声明式运行时资源、端口、数据库与 Docker Compose 隔离编排工具。

零原生扩展（Zero native addons），纯 Node.js 22+ 实现，与 **Worktrunk** 和 **portless** 无缝协作。

## 30 秒快速上手：Worktrunk + wtlane + portless

将 [`Worktrunk`](https://github.com/max-sixty/worktrunk)（git worktree 生命周期管理）、`wtlane`（端口、数据库、Docker Compose 与环境变量隔离）以及 [`portless`](https://github.com/vercel-labs/portless)（或 `wtlane` 内置的 `:1355` 反向代理）组合使用，自动为每个并行分支或编程智能体分配独立隔离的运行时环境：

```sh
# 1. 安装 wtlane（按需安装 portless）
npm i -g wtlane
# 可选：npm i -g portless（wtlane 会自动探测 portless，未安装时回退至内置 :1355 代理）

# 2. 生成 wtlane.toml 并输出 Worktrunk hooks 配置
wtlane init --with-wt

# 3. 将 hooks 添加到仓库的 .config/wt.toml 中：
#    [hooks]
#    post-create = "wtlane up"
#    pre-remove  = "wtlane down"

# 4. 检查本地工具链，并自动将生成文件加入 .gitignore
wtlane doctor --fix

# 5. 创建并行 worktree —— 每个分支都会自动获得隔离端口、数据库/Compose 状态以及 .localhost URL
wt switch --create feat/billing
wtlane status
wtlane exec -- npm run dev
```

没有使用 Worktrunk？原生的 `git worktree add` 同样完全适用：

```sh
git worktree add ../my-app-feat feat/billing
cd ../my-app-feat
wtlane up
wtlane exec -- npm run dev
```

可查看开箱即用、零依赖的 [`examples/fullstack-demo/`](./examples/fullstack-demo/)（英文）以及 [快速上手指南](./docs/quickstart.md)（英文）。

## 核心特性

- **声明式配置契约（`wtlane.toml`）**：严格校验的 `version = 1` TOML Schema，涵盖项目元信息、确定性端口池与槽位、`.env` 注入规则、状态驱动、代理模式以及 HTTP/WS 路由配置。详见 [配置参考](./docs/configuration.md)（英文）。
- **跨仓库确定性端口槽位**：在 `registry.lock` 保护下将每个 worktree 映射至无冲突槽位，实时校验 `127.0.0.1` 的 TCP 端口可用性，避免重复执行 `wtlane up` 时产生端口漂移。
- **零原生扩展的状态驱动（Native State Drivers）**：
  - **PostgreSQL（`pg`，纯 JS）**：支持按 worktree 隔离独立数据库（`template` 策略）或独立 Schema（`schema` 策略，自动注入 URL 编码的 `options=-csearch_path%3D<schema>`），安全处理模板库占用错误（`55006`），PG >= 13 使用 `DROP DATABASE ... WITH (FORCE)`（PG < 13 自动降级为三步安全清理），并具备双重删库护栏。
  - **SQLite（`node:sqlite` + `sqlite3` CLI 回退）**：支持 WAL 安全的在线备份（`VACUUM INTO` -> `.backup` -> 安全静态拷贝回退，拒绝拷贝非空 `-wal`），严格校验 worktree 目录边界，并在销毁时清理 `-wal`/`-shm` 伴生文件。
  - **Redis（纯 JS RESP2 TCP/TLS）**：跨仓库独占的逻辑 DB 租约（`db_range` 默认 `[1, 15]`，保留 DB 0 给主 worktree），清理时严格执行 `SELECT <db>` + `FLUSHDB`（绝不使用 `FLUSHALL`）。
  - **Docker Compose（`yaml`，Compose v2.20+ `!override`）**：内置静态安全扫描器（`container_name` 直接报错、未托管宿主机端口发出告警、检查外部/固定卷策略），无侵入自动生成使用 `!override` 的 `.wtlane/docker-compose.override.yml`，强制附加 `com.wtlane.managed` 标签，并具备三重销毁护栏（即使 worktree 目录已被 `rm -rf` 仍可安全回收）。
- **本地反向代理（`portless` + 内置 `:1355` 代理）**：
  - `auto` 模式会自动探测 `portless`（检查 `node_modules/.bin` 与 `PATH`），复用已运行的 `portless` 代理（完整保留 `https`/`443` 或 `http`/`1355` 配置）；若未启用则无缝回退至 `wtlane` 内置的纯 Node HTTP/1.1 + WebSocket/HMR 守护进程，监听 `127.0.0.1:1355` 并采用 `0600` 权限的 Unix Domain Socket 控制面。
- **主库与 Compose 安全熔断**：当非主 worktree 解析到与主 worktree 相同的 PostgreSQL、Redis、SQLite 或 Docker Compose 项目时，直接拒绝写入 `.env` 或启动子进程（如需显式放行，可传入 `--unsafe-allow-primary-state`）。
- **环境诊断（`wtlane doctor`）**：覆盖 6 大类检查 —— Git `.gitignore` 保护与孤儿记录（支持安全原子化的 `--fix`）、Docker Compose 静态隔离检查、`package.json`/`Makefile`/`pyproject.toml` 中的硬编码端口检测、驱动连通性与权限检查、代理/`portless` 就绪状态以及 `.localhost` DNS 与 IPv4/IPv6 回环绑定检测。
- **全局孤儿资源回收（`wtlane gc`）**：自动回收因 worktree 被直接删除（`rm -rf`）而残留的 PostgreSQL、SQLite、Redis、Docker Compose 实例、portless 别名及内置代理路由。
- **只读 MCP 服务器（`wtlane mcp`）**：基于 Node 22 原生实现的 JSON-RPC 2.0 stdio 服务器，零副作用且内置严格的密钥与 URI 脱敏，专为 Claude Code、Codex 与 Antigravity 打造。

## CLI 命令速查表

| 命令                                                                                                                     | 说明                                                                   |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `wtlane init [--with-wt] [--force] [--json]`                                                                             | 扫描项目并生成 `wtlane.toml`（可选输出 Worktrunk hooks）               |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | 分配端口、初始化状态驱动、注册代理路由并生成隔离环境变量               |
| `wtlane down [--worktree <path>] [--keep-state] [--json]`                                                                | 销毁隔离状态、注销路由、释放端口并清理环境变量文件                     |
| `wtlane status [--all] [--worktree <path>] [--json]`                                                                     | 查看 worktree 列表、端口、状态资源、代理后端及 `.localhost` URL        |
| `wtlane env [--worktree <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--json]`                                        | 输出隔离环境变量（支持 `eval "$(wtlane env)"`）                        |
| `wtlane exec [--worktree <path>] [--no-auto-up] -- <cmd...>`                                                             | 在内存中注入隔离环境变量并运行任意命令                                 |
| `wtlane proxy start\|stop\|status\|logs`                                                                                 | 管理本地 HTTP/WS 反向代理（`portless` 或内置 `:1355`）                 |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                       | 回收已删除 git worktree 遗留的孤儿资源与代理路由                       |
| `wtlane doctor [--worktree <path>] [--fix] [--json]`                                                                     | 诊断 `.gitignore`、Compose、脚本硬编码端口、驱动、代理与本地回环健康度 |
| `wtlane mcp [--worktree <path>]`                                                                                         | 启动只读 JSON-RPC 2.0 MCP stdio 服务器                                 |

## MCP 接入（Claude Code / Codex / Antigravity）

`wtlane mcp` 通过 stdio 运行严格只读的 MCP 服务器，暴露 4 个工具：`wtlane_status`、`wtlane_env`、`wtlane_routes`、`wtlane_doctor`。系统会自动对敏感键名（如 `API_KEY`、`DB_PASSWORD` 等）、API 令牌（`sk-`、`ghp_`、`xoxb-`、`Basic`、PEM）以及包含凭据的 URI（`scheme://***:***@host/...`）进行脱敏处理。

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

关于 Worktrunk、`portless`、Docker Compose 与 MCP 的详细集成方案，请参阅 [集成指南](./docs/integrations.md)（英文）。

## 文档

- [快速上手指南](./docs/quickstart.md)（英文）
- [配置参考（`wtlane.toml` v1）](./docs/configuration.md)（英文）
- [生态集成（Worktrunk、portless、Docker Compose、MCP）](./docs/integrations.md)（英文）
- [全栈示例（`examples/fullstack-demo/`）](./examples/fullstack-demo/README.md)（英文）

## 本地开发

环境要求：**Node.js 22.12+** 与 **pnpm**。

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
./dist/cli.js --version
./dist/cli.js --help
```

## 许可证

[MIT](./LICENSE)
