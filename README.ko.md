# wtlane

[English](./README.md) | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | **한국어** | [Español](./README.es.md)

병렬 git worktree와 코딩 에이전트를 위한 선언적 런타임 리소스·포트·데이터베이스·Docker Compose 격리 오케스트레이터.

네이티브 애드온 없음. 순수 Node.js 22+ 기반. **Worktrunk** 및 **portless**와 매끄럽게 연동됩니다.

## 30초 빠른 시작: Worktrunk + wtlane + portless

[`Worktrunk`](https://github.com/max-sixty/worktrunk)(git worktree 생명주기 관리), `wtlane`(포트·데이터베이스·Docker Compose·환경 변수 격리), [`portless`](https://github.com/vercel-labs/portless)(또는 `wtlane` 내장 `:1355` 리버스 프록시)를 함께 사용하면 모든 병렬 브랜치와 코딩 에이전트에 독립된 런타임 스택을 자동으로 구성할 수 있습니다.

```sh
# 1. wtlane 설치 (선택 사항으로 portless 설치)
npm i -g wtlane
# 선택: npm i -g portless (wtlane이 portless를 자동 감지하며, 없으면 내장 :1355 프록시로 폴백)

# 2. wtlane.toml 생성 및 Worktrunk hooks 출력
wtlane init --with-wt

# 3. 저장소의 .config/wt.toml에 아래 훅 추가:
#    [hooks]
#    post-create = "wtlane up"
#    pre-remove  = "wtlane down"

# 4. 로컬 툴체인 점검 및 생성 파일 자동 .gitignore 등록
wtlane doctor --fix

# 5. 병렬 worktree 생성 — 각 브랜치마다 격리된 포트, DB/Compose 상태, .localhost URL 자동 부여
wt switch --create feat/billing
wtlane status
wtlane exec -- npm run dev
```

Worktrunk를 사용하지 않아도 기본 `git worktree add`와 동일하게 동작합니다.

```sh
git worktree add ../my-app-feat feat/billing
cd ../my-app-feat
wtlane up
wtlane exec -- npm run dev
```

외부 의존성 없이 바로 실행할 수 있는 [`examples/fullstack-demo/`](./examples/fullstack-demo/)(영어)와 [빠른 시작 가이드](./docs/quickstart.md)(영어)를 참고하세요.

## 핵심 기능

- **선언적 설정 계약 (`wtlane.toml`)**: 프로젝트 메타데이터, 결정론적 포트 풀과 슬롯, `.env` 전달 규칙, 상태 드라이버, 프록시 모드, HTTP/WS 라우트를 엄격히 검증하는 `version = 1` TOML 스키마를 제공합니다. 자세한 내용은 [설정 레퍼런스](./docs/configuration.md)(영어)를 참고하세요.
- **저장소 간 결정론적 포트 슬롯**: `registry.lock` 아래에서 각 worktree를 충돌 없는 슬롯에 매핑하고 `127.0.0.1`의 실시간 TCP 가용성을 검증하여, `wtlane up`을 반복 실행해도 포트가 바뀌지 않습니다.
- **네이티브 애드온 없는 상태 드라이버**:
  - **PostgreSQL (`pg`, 순수 JS)**: worktree별 독립 데이터베이스(`template` 전략) 또는 독립 스키마(`schema` 전략, URL 인코딩된 `options=-csearch_path%3D<schema>` 적용)를 지원하며, 템플릿 사용 중 오류(`55006`)의 안전한 처리, PG >= 13의 `DROP DATABASE ... WITH (FORCE)`(PG < 13에서는 3단계 폴백), 이중 삭제 가드레일을 제공합니다.
  - **SQLite (`node:sqlite` + `sqlite3` CLI 폴백)**: WAL 안전한 온라인 백업(`VACUUM INTO` -> `.backup` -> 비어 있지 않은 `-wal`을 거부하는 안전한 정적 폴백), 엄격한 worktree 경로 경계 검증, `-wal`/`-shm` 사이드카 파일 정리를 지원합니다.
  - **Redis (순수 JS RESP2 TCP/TLS)**: 저장소 간 배타적 논리 DB 임대(`db_range`, 기본값 `[1, 15]`, DB 0은 기본 worktree용 예약)와 엄격한 `SELECT <db>` + `FLUSHDB` 정리(`FLUSHALL` 절대 미사용)를 수행합니다.
  - **Docker Compose (`yaml`, Compose v2.20+ `!override`)**: 정적 안전 스캐너(`container_name` 오류, 비관리 호스트 포트 경고, 외부/고정 볼륨 정책 검사), `!override`를 활용한 무수정 `.wtlane/docker-compose.override.yml` 자동 생성, `com.wtlane.managed` 레이블 강제 적용, 그리고 `rm -rf` 이후에도 동작하는 삼중 정리 가드레일을 제공합니다.
- **로컬 리버스 프록시 (`portless` + 내장 `:1355` 프록시)**:
  - `auto` 모드는 `portless`(`node_modules/.bin` 및 `PATH`)를 탐색하고 이미 실행 중인 `portless` 프록시를 재사용(`https`/`443` 또는 `http`/`1355` 유지)하며, 없을 경우 `127.0.0.1:1355`에 바인딩되고 `0600` 권한의 Unix 도메인 소켓 제어 평면을 갖춘 `wtlane` 순수 Node HTTP/1.1 + WebSocket/HMR 데몬으로 매끄럽게 폴백합니다.
- **기본 DB 및 Compose 안전 퓨즈**: 링크된 worktree가 기본 worktree의 PostgreSQL, Redis, SQLite 또는 Docker Compose 프로젝트를 가리키는 경우 env 파일 기록이나 명령 실행을 차단합니다(명시적 우회 시 `--unsafe-allow-primary-state` 사용).
- **환경 진단 (`wtlane doctor`)**: Git `.gitignore` 보호 및 고아 레코드(안전한 원자적 `--fix` 지원), Docker Compose 정적 격리, `package.json`/`Makefile`/`pyproject.toml`의 하드코딩된 포트, 드라이버 연결성과 권한, 프록시/`portless` 준비 상태, `.localhost` DNS 및 IPv4/IPv6 루프백 바인딩 등 6가지 항목을 진단합니다.
- **전역 고아 리소스 가비지 컬렉터 (`wtlane gc`)**: `rm -rf`로 삭제된 worktree가 남긴 PostgreSQL, SQLite, Redis, Docker Compose 스택, portless 별칭 및 내장 프록시 라우트를 회수합니다.
- **읽기 전용 MCP 서버 (`wtlane mcp`)**: Claude Code, Codex, Antigravity를 위해 설계된 네이티브 Node 22 JSON-RPC 2.0 stdio 서버로, 부작용이 없으며 엄격한 시크릿/URI 마스킹을 적용합니다.

## CLI 치트 시트

| 명령어                                                                                                                   | 설명                                                                     |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `wtlane init [--with-wt] [--force] [--json]`                                                                             | 프로젝트를 스캔하여 `wtlane.toml` 생성 (선택적으로 Worktrunk hooks 출력) |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | 포트 할당, 상태 드라이버 준비, 프록시 라우트 등록 및 격리 env 생성       |
| `wtlane down [--worktree <path>] [--keep-state] [--json]`                                                                | 격리 상태 해제, 라우트 등록 취소, 포트 반환 및 env 정리                  |
| `wtlane status [--all] [--worktree <path>] [--json]`                                                                     | 워크스페이스, 포트, 상태 리소스, 프록시 백엔드 및 `.localhost` URL 조회  |
| `wtlane env [--worktree <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--json]`                                        | 격리된 환경 변수 출력 (`eval "$(wtlane env)"`)                           |
| `wtlane exec [--worktree <path>] [--no-auto-up] -- <cmd...>`                                                             | 격리된 환경 변수를 메모리에 주입해 임의의 명령 실행                      |
| `wtlane proxy start\|stop\|status\|logs`                                                                                 | 로컬 HTTP/WS 리버스 프록시(`portless` 또는 내장 `:1355`) 관리            |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                       | 삭제된 git worktree의 고아 리소스 및 라우트 정리                         |
| `wtlane doctor [--worktree <path>] [--fix] [--json]`                                                                     | `.gitignore`, Compose, 스크립트, 드라이버, 프록시 및 루프백 상태 진단    |
| `wtlane mcp [--worktree <path>]`                                                                                         | 읽기 전용 JSON-RPC 2.0 MCP stdio 서버 시작                               |

## MCP 연동 (Claude Code / Codex / Antigravity)

`wtlane mcp`는 stdio를 통해 엄격히 읽기 전용인 MCP 서버를 실행하며 4개의 도구(`wtlane_status`, `wtlane_env`, `wtlane_routes`, `wtlane_doctor`)를 제공합니다. 민감한 키(`API_KEY`, `DB_PASSWORD` 등), API 토큰(`sk-`, `ghp_`, `xoxb-`, `Basic`, PEM), 자격 증명이 포함된 URI(`scheme://***:***@host/...`)는 자동으로 마스킹됩니다.

**Claude Code** (`.mcp.json` 또는 `~/.claude.json`):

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

Worktrunk, `portless`, Docker Compose, MCP의 상세한 연동 예제는 [연동 가이드](./docs/integrations.md)(영어)를 확인하세요.

## 문서

- [빠른 시작 가이드](./docs/quickstart.md) (영어)
- [설정 레퍼런스 (`wtlane.toml` v1)](./docs/configuration.md) (영어)
- [연동 가이드 (Worktrunk, portless, Docker Compose, MCP)](./docs/integrations.md) (영어)
- [풀스택 데모 (`examples/fullstack-demo/`)](./examples/fullstack-demo/README.md) (영어)

## 로컬 개발

요구 사항: **Node.js 22.12+** 및 **pnpm**.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
./dist/cli.js --version
./dist/cli.js --help
```

## 라이선스

[MIT](./LICENSE)
