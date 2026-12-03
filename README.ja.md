# wtlane

[English](./README.md) | [简体中文](./README.zh-CN.md) | **日本語** | [한국어](./README.ko.md) | [Español](./README.es.md)

並列 git worktree とコーディングエージェント向けの、宣言的ランタイムリソース・ポート・データベース・Docker Compose 隔離オーケストレーター。

ネイティブアドオン不要。純粋な Node.js 22+ 実装。**Worktrunk** および **portless** とシームレスに連携します。

## 30 秒クイックスタート：Worktrunk + wtlane + portless

[`Worktrunk`](https://github.com/max-sixty/worktrunk)（git worktree のライフサイクル管理）、`wtlane`（ポート・データベース・Docker Compose・環境変数の隔離）、[`portless`](https://github.com/vercel-labs/portless)（または `wtlane` 内蔵の `:1355` リバースプロキシ）を組み合わせることで、すべての並列ブランチやコーディングエージェントに独立したランタイムスタックを自動構築できます。

```sh
# 1. wtlane をインストール（任意で portless もインストール）
npm i -g wtlane
# 任意: npm i -g portless（wtlane が portless を自動検出し、未導入時は内蔵 :1355 プロキシへフォールバック）

# 2. wtlane.toml を生成し、Worktrunk hooks を出力
wtlane init --with-wt

# 3. リポジトリの .config/wt.toml にフックを追加:
#    [hooks]
#    post-create = "wtlane up"
#    pre-remove  = "wtlane down"

# 4. ローカルツールチェーンを診断し、生成ファイルを自動で .gitignore に追加
wtlane doctor --fix

# 5. 並列 worktree を作成 — 各ブランチに隔離ポート・DB/Compose 状態・.localhost URL を自動付与
wt switch --create feat/billing
wtlane status
wtlane exec -- npm run dev
```

Worktrunk を使っていない場合でも、標準の `git worktree add` で同じように動作します。

```sh
git worktree add ../my-app-feat feat/billing
cd ../my-app-feat
wtlane up
wtlane exec -- npm run dev
```

依存ゼロでそのまま動かせる [`examples/fullstack-demo/`](./examples/fullstack-demo/)（英語）と [クイックスタートガイド](./docs/quickstart.md)（英語）もご覧ください。

## 主な機能

- **宣言的コントラクト（`wtlane.toml`）**：厳格に検証される `version = 1` TOML スキーマで、プロジェクトメタデータ、決定論的ポートプール／スロット、`.env` 出力ルール、ステートドライバー、プロキシモード、HTTP/WS ルートを定義できます。詳細は [設定リファレンス](./docs/configuration.md)（英語）を参照してください。
- **リポジトリ横断の決定論的ポートスロット**：`registry.lock` の排他制御のもとで各 worktree を衝突しないスロットへ割り当て、`127.0.0.1` 上の TCP ポート空き状況を実測確認することで、`wtlane up` を繰り返し実行してもポート番号がぶれません。
- **ネイティブアドオン不要のステートドライバー**：
  - **PostgreSQL（`pg`、純 JS）**：worktree ごとの独立データベース（`template` 戦略）または独立スキーマ（`schema` 戦略、URL エンコード済み `options=-csearch_path%3D<schema>` を付与）に対応。テンプレート使用中エラー（`55006`）の安全なハンドリング、PG >= 13 での `DROP DATABASE ... WITH (FORCE)`（PG < 13 では 3 段階フォールバック）、二重の削除ガードレールを備えています。
  - **SQLite（`node:sqlite` + `sqlite3` CLI フォールバック）**：WAL 対応のオンラインバックアップ（`VACUUM INTO` -> `.backup` -> 非空の `-wal` を拒否する安全な静的フォールバック）、厳格な worktree パス境界検証、`-wal`/`-shm` サイドカーファイルのクリーンアップを行います。
  - **Redis（純 JS RESP2 TCP/TLS）**：リポジトリ横断の排他的な論理 DB リース（`db_range`、デフォルト `[1, 15]`、DB 0 はプライマリ用に予約）を行い、終了時は厳格に `SELECT <db>` + `FLUSHDB` のみを実行します（`FLUSHALL` は一切使用しません）。
  - **Docker Compose（`yaml`、Compose v2.20+ `!override`）**：静的安全性スキャナー（`container_name` エラー、未管理ホストポートの警告、外部／固定ボリュームポリシー検証）、`!override` を用いた非破壊な `.wtlane/docker-compose.override.yml` 自動生成、`com.wtlane.managed` ラベルの強制付与、`rm -rf` 後でも機能する三重の破棄ガードレールを備えています。
- **ローカルリバースプロキシ（`portless` + 内蔵 `:1355` プロキシ）**：
  - `auto` モードでは `portless`（`node_modules/.bin` および `PATH`）を自動検出し、すでに稼働中の `portless` プロキシを再利用（`https`/`443` または `http`/`1355` を維持）します。見つからない場合は `127.0.0.1:1355` にバインドし `0600` パーミッションの Unix ドメインソケット制御プレーンを持つ、純 Node 製 HTTP/1.1 + WebSocket/HMR デーモンへシームレスにフォールバックします。
- **プライマリ DB & Compose 安全ヒューズ**：リンクされた worktree がプライマリ worktree の PostgreSQL・Redis・SQLite・Docker Compose プロジェクトを参照している場合、環境ファイル書き込みやコマンド実行を拒否します（明示的に許可する場合は `--unsafe-allow-primary-state` を指定）。
- **環境診断（`wtlane doctor`）**：Git の `.gitignore` 保護と孤立レコード（安全かつアトミックな `--fix` 対応）、Docker Compose 静的隔離チェック、`package.json`/`Makefile`/`pyproject.toml` 内のハードコードポート検出、ドライバー接続性・権限チェック、プロキシ／`portless` 準備状態、`.localhost` DNS と IPv4/IPv6 ループバックバインドの 6 カテゴリを診断します。
- **グローバル孤立リソース GC（`wtlane gc`）**：`rm -rf` などで直接削除された worktree に取り残された PostgreSQL・SQLite・Redis・Docker Compose スタック・portless エイリアス・内蔵プロキシルートをまとめて回収します。
- **読み取り専用 MCP サーバー（`wtlane mcp`）**：Node 22 ネイティブの JSON-RPC 2.0 stdio サーバー。副作用ゼロで厳格なシークレット／URI マスキングを備え、Claude Code・Codex・Antigravity 向けに設計されています。

## CLI クイックリファレンス

| コマンド                                                                                                                 | 説明                                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `wtlane init [--with-wt] [--force] [--json]`                                                                             | プロジェクトをスキャンし `wtlane.toml` を生成（任意で Worktrunk hooks を出力）  |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | ポート確保、ステートドライバー構築、プロキシルート登録、隔離環境変数の生成      |
| `wtlane down [--worktree <path>] [--keep-state] [--json]`                                                                | 隔離状態の破棄、ルート解除、ポート解放、環境変数ファイルの削除                  |
| `wtlane status [--all] [--worktree <path>] [--json]`                                                                     | ワークスペース、ポート、ステートリソース、プロキシ構成、`.localhost` URL を表示 |
| `wtlane env [--worktree <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--json]`                                        | 隔離環境変数を出力（`eval "$(wtlane env)"` に対応）                             |
| `wtlane exec [--worktree <path>] [--no-auto-up] -- <cmd...>`                                                             | 隔離環境変数をメモリ上に注入して任意のコマンドを実行                            |
| `wtlane proxy start\|stop\|status\|logs`                                                                                 | ローカル HTTP/WS リバースプロキシ（`portless` または内蔵 `:1355`）を管理        |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                       | 削除済み git worktree に残された孤立リソースとルートをクリーンアップ            |
| `wtlane doctor [--worktree <path>] [--fix] [--json]`                                                                     | `.gitignore`、Compose、スクリプト、ドライバー、プロキシ、ループバック状態を診断 |
| `wtlane mcp [--worktree <path>]`                                                                                         | 読み取り専用 JSON-RPC 2.0 MCP stdio サーバーを起動                              |

## MCP 連携（Claude Code / Codex / Antigravity）

`wtlane mcp` は stdio 上で厳格に読み取り専用の MCP サーバーを起動し、4 つのツール（`wtlane_status`、`wtlane_env`、`wtlane_routes`、`wtlane_doctor`）を公開します。機密キー（`API_KEY`、`DB_PASSWORD` など）、API トークン（`sk-`、`ghp_`、`xoxb-`、`Basic`、PEM）、認証情報を含む URI（`scheme://***:***@host/...`）は自動的にマスクされます。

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

Worktrunk、`portless`、Docker Compose、MCP の詳細な連携レシピは [インテグレーションガイド](./docs/integrations.md)（英語）を参照してください。

## ドキュメント

- [クイックスタートガイド](./docs/quickstart.md)（英語）
- [設定リファレンス（`wtlane.toml` v1）](./docs/configuration.md)（英語）
- [インテグレーション（Worktrunk・portless・Docker Compose・MCP）](./docs/integrations.md)（英語）
- [フルスタックデモ（`examples/fullstack-demo/`）](./examples/fullstack-demo/README.md)（英語）

## ローカル開発

動作要件：**Node.js 22.12+** および **pnpm**。

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
./dist/cli.js --version
./dist/cli.js --help
```

## ライセンス

[MIT](./LICENSE)
