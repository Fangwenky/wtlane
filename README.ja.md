<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_並列 Claude Code・Cursor・Codex などの AI コーディングエージェント向けランタイム隔離層——ポート、隔離 Postgres/Redis/SQLite、Docker Compose、メイン DB 誤爆ヒューズを一括管理。_

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | [简体中文](./README.zh-CN.md) | **日本語** | [한국어](./README.ko.md) | [Español](./README.es.md)

</div>

---

## プロンプト 1 つで AI エージェントに自動セットアップ

**macOS / Linux / WSL2** で Claude Code・Codex・Cursor・Gemini CLI・Antigravity・OpenCode・Windsurf をお使いなら、下のプロンプトを一度投げるだけで導入完了です：

```text
`npm i -g wtlane`（Node >= 22.12 が必要）でグローバルインストールし、`wtlane setup` を実行して `wtlane setup --status` で確認してください。
グローバル Skill・MCP サーバー・Hooks を反映するため、新しいセッションを開くかエージェント／エディタを再起動するよう案内してください。
```

> **`wtlane setup` の設定内容**：検出された 7 つのエージェントへ既存設定を上書きせずにグローバル Skill ＋ マルチリポジトリ MCP を登録し、Hook 対応エージェント（**Claude Code・Cursor**）には非ブロッキングな `advise` Hooks を既定で有効化します（残り 5 つは Skill ＋ MCP で動作。Hooks を省く場合は `--no-hooks`）。対応環境は **macOS / Linux / WSL2**（ネイティブ Windows はロードマップ予定）。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane コントロールタワー UI — 並列 worktree レーン、ポート死活監視、クリック可能な .localhost ルート、リアルタイムのプロキシトラフィック" width="100%" />
  </picture>
</p>

<p align="center"><em>内蔵ローカル Web コントロールタワー（<code>wtlane ui</code>）＆ ライブターミナルダッシュボード（<code>wtlane top</code>）——外部依存ゼロ、ゼロ設定ですぐに使えます。</em></p>

## なぜ `wtlane` なのか？

複数ブランチや AI コーディングエージェントを並列で走らせるのは最高です——ただし `git worktree` が隔離するのはコードファイルだけで、ローカル環境どうしは正面衝突します。毎回ぶつかるポート、データベース、Docker コンテナ、Cookie/ドメインを隔離するのが `wtlane` です。

| `wtlane` なし                                                                                                     | `wtlane` あり                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code / Codex / Antigravity を 3 ブランチ並列で起動 → `EADDRINUSE: address already in use :::3000`。        | リポジトリ横断の決定論的ポートスロット＋TCP 空き実測。すべての worktree に衝突しない専用レンジを割り当て。                           |
| Agent B が何気なく `migrate reset` やシードを実行 → 開発中のローカルメイン DB が跡形もなく消滅。                  | `TEMPLATE` 秒速クローン / WAL 安全な SQLite / 排他 Redis DB に加え、メイン DB への誤爆を止める **Primary-State Fuse** を内蔵。       |
| `localhost:3000` と `localhost:3001` が Cookie を共有 → タブを切り替えるたびに両側から強制ログアウト。            | worktree ごとの独立 `*.localhost` サブドメイン（`feat-billing.localhost`、`fix-auth.localhost`）でオリジン分離＆WebSocket/HMR 対応。 |
| 1 週間後に古い worktree を `rm -rf` → ゾンビ Postgres DB、汚れた Redis キー、孤児 Docker コンテナがマシンに蓄積。 | `wtlane gc` 一発で孤児 DB・コンテナ・ボリューム・ルートをゼロに掃除（`git worktree lock` も厳格に尊重）。                            |

**Zero-Config（ゼロ設定）**でそのまま使え、リポジトリに `wtlane.toml` をコミットして汚す必要はありません。linked worktree の `.env` がメイン DB や Redis を指してヒューズが作動したときは、**`wtlane init --global --auto-isolate`** を一度実行するだけで無汚染のグローバルサイドカー隔離設定を自動生成します（環境変数名のみ参照し、平文パスワードは一切保存しません）。チーム共有用のリポジトリ内 `wtlane.toml` も選択可能です。

## スタックの中での `wtlane` の立ち位置

`wtlane` は git worktree 管理ツールもローカル HTTPS プロキシも作り直しません。両者の間にぽっかり空いた**ステートフルなランタイム隔離層**だけを埋めます。

| ツール                                                                        | 担当領域                                       | スタックでの役割                                                              |
| ----------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | ブランチとディレクトリの管理                   | **コード隔離** — worktree の作成・切替・削除                                  |
| [`portless`](https://github.com/vercel-labs/portless)                         | ローカル `.localhost` HTTPS                    | **ルーティング＆TLS** — 名前付きローカルホスト名とリバースプロキシ            |
| **`wtlane`**                                                                  | **ポート・`.env`・DB・Compose・Fuse・GC・MCP** | **ステートフルなランタイム隔離層** — 並列ローカル環境を本当に衝突なしで動かす |

> **114 番目の worktree 切替ツールを作るつもりはありません。** いま使っている `wt`・`portless`・コーディングエージェントが、そのまま並列で気持ちよく動くための最後のピースです。

## 開発者が `wtlane` を手放せなくなる 7 つの理由

1. **メイン DB 誤爆ヒューズ（Primary-State Fuse）**
   `localhost` / `127.0.0.1` / `::1` / `0.0.0.0`、PostgreSQL の `search_path`、SQLite の相対パス／シンボリックリンク、`COMPOSE_PROJECT_NAME` を正規化して突合。linked worktree がメイン DB やメイン Compose スタックを指した瞬間にヒューズが落ちて強制停止します（明示的な `--unsafe-allow-primary-state` 指定時のみ強い警告付きで通過）。

2. **既存 `docker-compose.yml` に 1 行も触らない（`!override`）**
   リポジトリの `docker-compose.yml` は一切書き換えません。Compose v2.20+ の `!override` で `.wtlane/docker-compose.override.yml` を自動生成し、ハードコードされたホストポートを差し替え、独立したプロジェクト名と `com.wtlane.managed` ラベルを注入。`git status` はずっとクリーンなままです。

3. **4 つのステートドライバー内蔵・ネイティブアドオン 0**
   - **PostgreSQL**：`CREATE DATABASE ... WITH TEMPLATE` による秒速クローン（または schema 分離）、初回作成／`--reset-state` 時の `migrate_cmd`・`seed_cmd` 実行、PG 13+ `DROP DATABASE ... WITH (FORCE)` による確実な破棄。
   - **SQLite**：`VACUUM INTO` による WAL 安全なオンラインスナップショット、`migrate_cmd` 対応、worktree 外へのパス逸脱ガード。
   - **Redis**：リポジトリ横断の排他 `db-index` リース（DB 0 はメイン用に予約。`key-prefix` / `instance` は予約・未実装）＋単一 DB のみ `FLUSHDB`（`FLUSHALL` は絶対に使わない）。
   - **Docker Compose**：静的安全性スキャン＋`!override` ポート置換＋ラベル検証付きティアダウン。
   - **Node.js 22+ 純 JS/TS 100%（macOS / Linux / WSL2）** — ネイティブアドオン完全ゼロ、`node-gyp` とはお別れ。

4. **`portless` 優先、内蔵 `:1355` HTTP へのゼロ設定フォールバック**
   `mode = "auto"` で稼働中の `portless` プロキシを自動検出してポートレス HTTPS を利用できます（なお `portless` モードではコントロールタワーのライブトラフィック配信は現在利用不可と表示されます）。`portless` が未導入の場合は、内蔵の純 Node `:1355` ローカル **HTTP/1.1 + WebSocket (HMR)** リバースプロキシがリアルタイムトラフィック計測と IPv4 → IPv6 `[::1]` 自動フォールバック付きで自動起動します。

5. **徹底的な孤児回収 `wtlane gc` ＆ 一発診断 `wtlane doctor --fix`**
   worktree ディレクトリを `rm -rf` で消してしまっても、`wtlane gc` が残ったゾンビ DB・コンテナ・ボリューム・プロキシルートを残さず回収します（`git worktree lock` で保護された環境には手を出しません）。`wtlane doctor --fix` は `.gitignore` 項目を自動修復し、ハードコードポート・Compose の落とし穴・ドライバー・プロキシ・デュアルスタック loopback について実行可能な対処手順を提示します。

6. **AI コーディングエージェント前提の設計**
   全コマンドで一貫した `--json` 出力に対応。さらに副作用ゼロ・完全読み取り専用の `wtlane mcp` サーバーを内蔵し、`PGPASSWORD`・認証情報/Secret Webhook URL・libpq `password=...`・API トークンを自動マスク。エージェントが `localhost:3000` を当てずっぽうで叩くことはもうありません。

7. **内蔵 Web コントロールタワー（`wtlane ui`）＆ ライブターミナル監視（`wtlane top`）**
   `wtlane ui` で依存ゼロのマルチレーン Web コントロールタワー（`http://wtlane.localhost:1355`）を起動し、SSE によるポート死活監視・クリック可能な `.localhost` ルート・マスク済みプロキシトラフィック・読み取り専用 Doctor 診断・安全な停止／GC を一元管理できます。ターミナル上では `wtlane top` で全リポジトリのレーンをリアルタイム監視できます。

## 30 秒クイックスタート

### 1. インストール＆コーディングエージェントを 1 回だけグローバル連携

```sh
# グローバルインストール（macOS / Linux / WSL2・Node >= 22.12。HTTPS が欲しければ任意で npm i -g portless、未導入でも内蔵 :1355 HTTP が自動稼働）
npm i -g wtlane

# Claude Code / Codex / Cursor / Gemini CLI / Antigravity / OpenCode / Windsurf を自動検出：
# 7 エージェントへグローバル Skill ＋ マルチリポジトリ MCP を登録し、Claude Code と Cursor には非ブロッキング `advise` Hooks を既定で有効化
wtlane setup
```

### 2. ゼロ設定で並列エージェントレーンを作成

```sh
# wtlane.toml 不要で worktree を作成し、ポート・環境変数・*.localhost ルートを自動準備
wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth -- pnpm dev

# Worktrunk（`wt`）との併用もそのまま：
# wt switch --create feat-auth && wtlane up && wtlane exec -- pnpm dev
```

### 3. コントロールタワーまたはターミナルダッシュボードで全レーンをリアルタイム監視

```sh
# ローカル Web コントロールタワーを起動（並列レーン一覧・ポート死活グリーンライト・*.localhost ルート直結・マスク済みプロキシトラフィック・Doctor 診断）
wtlane ui

# ターミナル上で全リポジトリのレーンをライブ監視
wtlane top
```

Postgres・Redis・SQLite・Docker Compose の隔離が必要になったら、`.env` から自動生成してリポジトリを一切汚さない **`wtlane init --global --auto-isolate`**（平文シークレットは一切保存しません）、またはチーム共有の `wtlane init --auto-isolate --with-wt` ＋ `wtlane doctor --fix` を実行してください。

依存ゼロですぐ試したい方は [`examples/fullstack-demo/`](./examples/fullstack-demo/) をどうぞ。

## レーンの仕組み（アーキテクチャ）

```text
  Worktree A (feat/billing)             Worktree B (fix/auth)
  slot 0 · ports 14000..14009           slot 1 · ports 14010..14019
               \                                     /
                v                                   v
  +---------------------------------------------------------------+
  |                            wtlane                             |
  |   ポートプール   |   レイヤー .env   |   Primary-State Fuse    |
  +---------------------------------------------------------------+
          |                                               |
          v                                               v
  +---------------------------+       +-------------------------------+
  |  隔離ステートドライバー    |       |  ローカルプロキシ (auto)       |
  |  - Postgres (TEMPLATE)    |       |  portless HTTPS を優先再利用   |
  |  - SQLite (WAL バックアップ)|       |    または内蔵 :1355 (HTTP/WS) |
  |  - Redis (db_index リース) |       +-------------------------------+
  |  - Compose (!override)    |                       |
  +---------------------------+                       v
                                        feat-billing.localhost
                                        fix-auth.localhost
```

## 任意の宣言的 `wtlane.toml` の例

`wtlane` は既定で **Zero-Config（ゼロ設定）**のまま動作します。カスタム構成や Postgres・Redis・SQLite・Docker Compose の隔離を行いたい場合は、無汚染グローバルサイドカー設定（`wtlane init --global --auto-isolate`）またはリポジトリ内 `wtlane.toml` を利用できます。全フィールドが `version = 1` スキーマで厳格に検証されます（[設定リファレンス](./docs/configuration.md)）：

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

## CLI チートシート

| コマンド                                                                                                                                   | 説明                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--skills-only] [--mcp-only] [--no-hooks] [--dry-run] [--status] [--uninstall] [--json]`                   | 導入済みエージェントを検出し、7 種へ Skill ＋ MCP、Claude Code / Cursor へ既定 `advise` Hooks を設定（`--no-hooks` で除外可） |
| `wtlane init [--global] [--auto-isolate] [--with-wt] [--force] [--json]`                                                                   | `wtlane.toml`（または `--global` サイドカー）を生成。`--auto-isolate` で有効な `[state.*]` 隔離設定を自動出力                 |
| `wtlane config show [--worktree <path>] [--config <path>] [--json]`                                                                        | 有効な解決済み設定・設定レイヤー・アーティファクト保存モードを確認                                                            |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--json] \| remove <path> [--force] [--keep-state] [--json]`                                  | git worktree の作成・削除と `wtlane up` / `wtlane down` を自動連携                                                            |
| `wtlane up [--worktree <path>] [--config <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | ポート割当、ステートドライバー起動、ルート登録、隔離 `.env` 出力                                                              |
| `wtlane down [--worktree <path>] [--config <path>] [--keep-state] [--json]`                                                                | 隔離状態の破棄、ルート解除、ポート解放、生成 env のクリーンアップ                                                             |
| `wtlane status [--all] [--worktree <path>] [--config <path>] [--json]`                                                                     | ワークスペース、ポート、状態リソース、プロキシ種別、`.localhost` URL を表示                                                   |
| `wtlane top [--interval <ms>] [--once] [--repo] [--json]`                                                                                  | 稼働中レーン・ポート死活・プロキシトラフィックをリアルタイム監視する依存ゼロのターミナルダッシュボード                        |
| `wtlane ui [--port <n>] [--no-open] [--foreground] [--stop] [--json]`                                                                      | 内蔵マルチレーン Web コントロールタワー（`http://wtlane.localhost:1355`）を起動または停止                                     |
| `wtlane env [--worktree <path>] [--config <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--unsafe-allow-primary-state] [--json]`         | 隔離環境変数を出力（`eval "$(wtlane env)"`）                                                                                  |
| `wtlane exec [--worktree <path>] [--config <path>] [--no-auto-up] [--unsafe-allow-primary-state] -- <cmd...>`                              | 隔離環境変数をメモリ注入して任意のコマンドを実行                                                                              |
| `wtlane proxy start [--port <port>] [--json] \| stop [--json] \| status [--json] \| logs [--lines <count>]`                                | ローカル HTTP/WS リバースプロキシ（`portless` または内蔵 `:1355`）を管理                                                      |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                                         | 削除済み worktree が残した孤児 DB・Compose スタック・ポート・ルートを回収                                                     |
| `wtlane doctor [--worktree <path>] [--config <path>] [--fix] [--json]`                                                                     | `.gitignore`・Compose・ハードコードポート・ドライバー・プロキシ・loopback を診断（`--fix` は `.gitignore` を自動修復）        |
| `wtlane mcp [--worktree <path>] [--allow-up]`                                                                                              | マルチリポジトリ対応 JSON-RPC 2.0 MCP stdio サーバーを起動（`--allow-up` で ensure を有効化）                                 |
| `wtlane hook claude-session-start \| claude-pre-tool \| cursor-before-shell`                                                               | Claude Code / Cursor 向けの軽量・決定論的フックを実行（既定 `advise` / 任意 `enforce`）                                       |

## MCP 連携（Claude Code / Codex / Antigravity）

`wtlane mcp` はファイル書き込み・デーモン起動・レジストリ変更を一切行わない**完全読み取り専用**の 4 ツールを公開します：

- `wtlane_status` — 稼働中ワークスペース、割当ポート、マスク済み状態メタデータ、健全性を取得
- `wtlane_env` — 隔離環境変数をプレビュー（`PGPASSWORD`・機密 Webhook/認証付き URL・libpq パスワード・API トークンを自動マスク）
- `wtlane_routes` — 有効な `.localhost` URL と稼働中リバースプロキシのバックエンド一覧
- `wtlane_doctor` — 6 カテゴリの読み取り専用環境診断を実行

**Claude Code**（`.mcp.json` または `~/.claude.json`）：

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

## ドキュメント＆サンプル

- [クイックスタートガイド](./docs/quickstart.md)（英語）
- [設定リファレンス（`wtlane.toml` v1）](./docs/configuration.md)（英語）
- [連携ガイド（Worktrunk / `portless` / Docker Compose / MCP）](./docs/integrations.md)（英語）
- [フルスタックデモ（`examples/fullstack-demo/`）](./examples/fullstack-demo/)（英語）

## ローカル開発

**Node.js 22.12+** と **pnpm** が必要です（対応環境：**macOS / Linux / WSL2**、ネイティブ Windows はロードマップ予定）：

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## ライセンス

[MIT](./LICENSE)
