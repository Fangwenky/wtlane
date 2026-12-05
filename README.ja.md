<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_並列エージェント。衝突ゼロ。ゾンビプロセスゼロ。_<br />
<sub>並列 AI コーディングエージェント向けのランタイム隔離層——ポート、隔離 Postgres/Redis/SQLite、ゼロ設定 Docker Compose、PGID プロセスグループ管理、メイン DB 誤爆ヒューズ。</sub>

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | [简体中文](./README.zh-CN.md) | **日本語** | [한국어](./README.ko.md) | [Español](./README.es.md)

</div>

---

## プロンプト 1 つで AI エージェントに自動セットアップ

**macOS / Linux / WSL2** で Claude Code・Codex CLI・Cursor・Gemini CLI・Antigravity・OpenCode・Windsurf をお使いなら、下のプロンプトを一度投げるだけで導入完了です：

```text
`npm i -g wtlane`（Node >= 22.12 が必要）でグローバルインストールし、`wtlane setup` を実行して `wtlane setup --status` で確認してください。
グローバル Skill・MCP サーバー・guard Hooks を反映するため、新しいセッションを開くかエージェント／エディタを再起動するよう案内してください。
```

> **`wtlane setup` の設定内容**：検出された 7 つのエージェントへ既存設定を上書きせずにグローバル Skill ＋ マルチリポジトリ MCP を登録し、**Claude Code・Cursor・Codex CLI・Gemini CLI・Antigravity** に階層型 **`guard`** Hooks を既定で有効化します（linked worktree で破壊的 DB/ボリュームコマンドをブロックし、通常の `dev`/`test` は非ブロッキング通知。`--no-hooks` や `--hook-mode advise|guard|enforce` で調整可能）。対応環境は **macOS / Linux / WSL2**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane コントロールタワー UI — 並列 worktree レーン、管理プロセス、マスク済み SSE ログ、クリック可能な .localhost ルート、リアルタイムのプロキシトラフィック" width="100%" />
  </picture>
</p>

<p align="center"><em>内蔵ローカル Web コントロールタワー（<code>wtlane ui</code>）＆ インタラクティブ端末ダッシュボード（<code>wtlane top</code>）——マスク済み SSE ログ、安全な DB リセット、ワンクリック環境コピー、ゾンビゼロ停止。</em></p>

## なぜ `wtlane` なのか？

`git worktree` はコードを隔離しますが、ランタイムまでは隔離しません。複数ブランチや AI エージェントを並列実行すると、ポート・データベース・Docker コンテナ・Cookie・孤児バックグラウンドプロセスが即座に衝突します。`wtlane` はローカルスタックのステートフルな部分をすべて隔離します。

| `wtlane` なし                                                                                    | `wtlane` あり                                                                                                                                               |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3 ブランチを並列起動 → `EADDRINUSE: address already in use :::3000`。                            | デュアルスタック TCP 実測（`127.0.0.1` + `::1`）＋2 段階 Monorepo 自動検出（pnpm/npm/yarn/Nx/Turbo/Go/Rust、最大 6 サービス）。                             |
| Agent B が `prisma migrate reset` や `dropdb` を実行 → 開発中のローカルメイン DB が消失。        | 既定の **`guard`** ガードが未ラップの破壊コマンドを強制ブロック＋隔離 DB（`TEMPLATE`/schema-dump/Prisma `?schema=`/SQLite/Redis）＋**Primary-State Fuse**。 |
| 終了後に子・孫サーバープロセスがゾンビとして残りポートを占有し続ける。                           | PGID プロセスグループ管理（`wtlane exec --daemon` / `ps` / `logs`）＋クロスプラットフォーム 4 要素 PID 再利用検証でゾンビを完全排除。                       |
| 新規 worktree のたびに `node_modules` 再インストールと無視ファイル再作成で数分待機。             | `[bootstrap]` が `.worktreeinclude` コピー（`.env*`/`.venv` 厳格除外）と lockfile ハッシュ一致時の CoW クローン（`deps = "cow"`）＋`wtlane trust` を提供。  |
| `docker-compose.yml` に `container_name` と固定ポートがあり、`rm -rf` で孤児コンテナ・巻が蓄積。 | ゼロ設定 Compose（`!reset null` + `networks.aliases` + `ports_mode = "auto"` + ラベル付き巻）と 4 重ガード付きラベル GC（`wtlane gc`）で完全回収。          |

**Zero-Config（ゼロ設定）**でそのまま使えます。`git status` を汚さずに Postgres/SQLite/Redis/Docker Compose を隔離したい場合は **`wtlane init --global --auto-isolate`** を、プロジェクト単位のネイティブ worktree 連携には **`wtlane init --with-claude`** / **`wtlane init --with-cursor`** を使用してください。

## 主な機能（v0.4.0）

1. **コールドスタート Bootstrap ＆ リポジトリ信頼ゲート（`[bootstrap]`、`wtlane trust`、`wtlane bootstrap`）**
   `.worktreeinclude` コピー（`.env*`・`.wtlane/`・Python `.venv` を厳格除外）と lockfile SHA-256 一致時の安全な CoW クローン（`deps = "cow"`：macOS 同一ボリューム `cp -cRP`、Linux `--reflink=always` 事前プローブ、`.venv` 絶対非コピー）。リポジトリ定義フックは `wtlane trust` のハッシュ承認を必須とし、非 TTY エージェントでの無断実行を防止します。

2. **真のゼロ設定 Docker Compose ＆ DB 隔離（ネイティブアドオン 0）**
   - **Docker Compose**：元ファイル無修正で Compose v2.24.4+ `!reset null` ＋ `networks.aliases` 保全、`ports_mode = "auto"` による無損失ポート再マッピング、名前付きボリュームへの `com.wtlane.managed=true` ラベル付与、`wtlane down --volumes`、4 重ガード付きラベル GC（`external: true` 巻は不触）。
   - **PostgreSQL / SQLite / Redis**：PG `on_template_busy = "error" | "schema-dump" | "terminate"` と `url_schema_style = "auto"`（Prisma `?schema=` 自動互換）、SQLite `VACUUM INTO`、Redis 排他 `db-index`（初回取得時 `flush_on_acquire = true`）、デュアルスタックポート検査。

3. **PGID プロセスグループ管理 ＆ マスク済みローテーションログ（`exec`、`ps`、`logs`）**
   `wtlane exec --daemon` / `-i`（対話 CLI はネイティブ TTY 直結）、`SIGTERM`・`SIGKILL` 各段階での 4 要素 PID 再利用検証（未管理外部プロセスは不殺）、`2 MB × 2` ローテーションログとマルチライン PEM 秘密鍵対応の共有ストリーミングマスク。

4. **クローズドループ Web コントロールタワー（`wtlane ui`）＆ ライブ端末モニター（`wtlane top`）**
   `< 35 KB`・外部 CDN ゼロ・`innerHTML` ゼロ・4 重 CSRF 保護の Web UI に **SSE マスク済みログドロワー**・**安全な DB リセット（Primary は `403` 拒否）**・**非機密 Env コピー**・**ゼロゾンビレーン停止** を搭載。`wtlane top` は `↑/↓/j/k`・`l`/`Enter`・`d`・`g` ショートカットに対応。

5. **階層型 `guard` Hooks・7+ エージェント対応 ＆ Opt-in Worktree ブリッジ**
   既定 **`guard`** モードが `prisma migrate reset`、`prisma db push --force-reset`、`drizzle-kit push`、`dropdb`、`rails db:reset/drop/purge`、`mix ecto.reset/drop`、`alembic downgrade`、`php artisan migrate:fresh/refresh/reset|db:wipe`、`sqlx database drop/reset`、`goose reset/down`、`docker compose down -v/--volumes`、`pnpm/npm/yarn/bun db:reset` を精密ブロック（主 worktree / submodule は `< 5ms` 短絡、エラー時は常に fail-open）。Claude Code・Cursor（二重発火抑止）・Codex CLI（`/hooks` 信頼案内）・Gemini CLI（純粋 JSON `BeforeTool`）・Antigravity（`~/.gemini/config` と `~/.gemini/antigravity-cli` 両対応 + `hooks.json`）・OpenCode・Windsurf に対応。

6. **2 段階 Monorepo ＆ 多言語静的検出（`< 50ms`）**
   `pnpm-workspace.yaml`（`!` 否定対応）、`package.json#workspaces`、`nx.json`、`turbo.json`（`persistent: true`）、`go.mod`（`gin`/`echo`/`fiber`/`chi`）、`Cargo.toml`（`axum`/`actix-web`/`rocket`）を解析し、純粋ライブラリを除外して最大 6 サービスを決定論的に割当。`wtlane doctor` は検出された全サブパッケージのハードコードポートもスキャンします。

7. **HTTPS ＋ ライブトラフィック計測デュアルトラック（`portless` Chain Mode ＆ 任意 `mkcert`/`custom` TLS）**
   `portless` 共存時は既定の **`portless_telemetry = "chain"`** が非衝突ループバックリレー（`:13558` 優先）経由で `:443` HTTPS とライブトラフィック計測を両立（`508 Loop Detected` 防止、`X-Forwarded-Proto: https` 透過、`X-Forwarded-Host` フォールバック、異常時は `"direct"` へ自動自己修復）。内蔵プロキシでは `wtlane proxy start --tls mkcert|custom` による軽量 `node:https` + WSS も利用可能です。

## 30 秒クイックスタート

```sh
npm i -g wtlane
wtlane setup

wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth --daemon -- pnpm dev
wtlane ps
wtlane logs --worktree ../feat-auth --follow

# ゼロ汚染サイドカーで Postgres / Redis / SQLite / Compose を自動隔離
wtlane init --global --auto-isolate

wtlane ui
wtlane top
```

ゼロ準備ですぐ試すには [`examples/fullstack-demo/`](./examples/fullstack-demo/) をご覧ください。

## CLI チートシート

| コマンド                                                                                                                | 説明                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--hook-mode advise\|guard\|enforce] [--no-hooks] [--dry-run] [--status] [--uninstall]` | グローバル Skill・MCP（7 エージェント）・階層型 `guard` Hooks（Claude/Cursor/Codex/Gemini/Antigravity）を一括設定 |
| `wtlane init [--global] [--auto-isolate] [--with-claude] [--with-cursor] [--with-wt] [--force] [--json]`                | `wtlane.toml` または無汚染サイドカーを生成し、DB/Compose 自動隔離や Claude/Cursor/Worktrunk 連携を設定            |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--skip-bootstrap] \| remove <path> [--force] [--keep-state]`              | worktree の作成・削除を `up` / bootstrap / ゼロゾンビ `down` と連携                                               |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--skip-bootstrap] [--non-interactive] [--json]`            | ポート確保・bootstrap・隔離状態ドライバー・プロキシルート・環境変数をプロビジョニング                             |
| `wtlane down [--worktree <path>] [--volumes] [--keep-state] [--stop-timeout <ms>] [--json]`                             | PGID プロセス群を安全停止し、隔離状態・ボリューム・ルート・ポートを解放                                           |
| `wtlane exec [--daemon \| -i] [--worktree <path>] -- <cmd...>`                                                          | 隔離環境でプロセスを実行（PGID 管理 / `--daemon` バックグラウンド / `-i` TTY 直結）                               |
| `wtlane ps [--all] [--json]` / `wtlane logs [--proc <id>] [--follow] [--lines <n>]`                                     | 管理プロセス一覧とマスク済みローテーションログの追跡                                                              |
| `wtlane trust [--status] [--revoke] [--json]` / `wtlane bootstrap [--force] [--json]`                                   | リポジトリフックスクリプトの承認・取消と worktree bootstrap の実行                                                |
| `wtlane ui [--port <n>] [--no-open] [--stop]` / `wtlane top [--repo] [--once]`                                          | ローカル Web コントロールタワーまたは対話型端末ダッシュボードを起動                                               |
| `wtlane proxy start [--port <p>] [--tls [mkcert\|custom]] \| stop \| status \| logs`                                    | `portless`（Chain Mode リレー）または内蔵 `:1355` HTTP/HTTPS リバースプロキシを管理                               |
| `wtlane gc [--dry-run] [--all] [--force] [--json]` / `wtlane doctor [--fix] [--json]`                                   | 孤児 DB・ラベル付き Docker コンテナ/巻を回収、サブパッケージ含む環境診断を実行                                    |
| `wtlane mcp [--worktree <path>] [--allow-up]` / `wtlane hook <event>`                                                   | 読み取り専用 MCP サーバーと fail-open エージェントフック／Claude Worktree ブリッジを実行                          |

## ドキュメント＆サンプル

- [クイックスタートガイド](./docs/quickstart.md)（英語）
- [設定リファレンス（`wtlane.toml` v1、`[bootstrap]`、`[proxy]` TLS/Chain）](./docs/configuration.md)（英語）
- [統合ガイド（7+ エージェント、`guard` Hooks、Claude/Cursor 連携、`portless` Chain Mode、Compose、MCP）](./docs/integrations.md)（英語）
- [同梱エージェント Skill（`skills/wtlane/SKILL.md`）](./skills/wtlane/SKILL.md)
- [フルスタックデモ（`examples/fullstack-demo/`）](./examples/fullstack-demo/)

## ローカル開発

**Node.js 22.12+** と **pnpm**（**macOS / Linux / WSL2** 対応）：

```sh
pnpm install && pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

## ライセンス

[MIT](./LICENSE)
