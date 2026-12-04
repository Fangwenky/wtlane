<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_병렬 Claude Code, Cursor, Codex 등 AI 코딩 에이전트를 위한 런타임 격리 계층 — 포트, 격리 Postgres/Redis/SQLite, Docker Compose 및 메인 DB 보호 퓨즈._

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | **한국어** | [Español](./README.es.md)

</div>

---

## 프롬프트 한 줄로 AI 에이전트 자동 설정

**macOS, Linux 또는 WSL2**에서 Claude Code, Codex, Cursor, Gemini CLI, Antigravity, OpenCode, Windsurf를 쓰고 계신가요? 아래 프롬프트를 한 번만 붙여 넣으세요:

```text
`npm i -g wtlane`(Node >= 22.12 필요)으로 전역 설치한 뒤 `wtlane setup`을 실행하고 `wtlane setup --status`로 검증해 주세요.
전역 Skill, MCP 서버, Hooks가 적용되도록 새 세션을 열거나 에이전트/에디터를 재시작하라고 안내해 주세요.
```

> **`wtlane setup` 구성 내용**: 감지된 7개 에이전트 모두에 기존 설정을 덮어쓰지 않고 전역 Skill + 멀티 저장소 MCP를 설치하며, Hook을 지원하는 에이전트(**Claude Code, Cursor**)에는 비차단 `advise` Hooks를 기본 활성화합니다(나머지 5개는 Skill + MCP로 동작, `--no-hooks`로 Hooks 생략 가능). 현재 **macOS / Linux / WSL2**를 지원하며 네이티브 Windows는 로드맵 예정입니다.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane 컨트롤 타워 UI — 병렬 worktree 레인, 실시간 포트 헬스 프로브, 클릭 가능한 .localhost 라우트 및 실시간 프록시 트래픽" width="100%" />
  </picture>
</p>

<p align="center"><em>내장 로컬 Web 컨트롤 타워(<code>wtlane ui</code>) &amp; 실시간 터미널 대시보드(<code>wtlane top</code>) — 외부 의존성 제로, 무설정으로 바로 시작하세요.</em></p>

## 왜 `wtlane`인가요?

브랜치 여러 개와 AI 코딩 에이전트를 병렬로 돌리는 건 멋져 보입니다—하지만 `git worktree`는 코드 파일만 격리할 뿐, 로컬 런타임끼리는 정면충돌합니다. 매번 부딪히는 포트, 데이터베이스, Docker 컨테이너, 쿠키/도메인까지 격리하는 것이 바로 `wtlane`입니다.

| `wtlane` 없이                                                                                                           | `wtlane`과 함께                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code / Codex / Antigravity 브랜치 3개를 동시에 띄움 → `EADDRINUSE: address already in use :::3000`.              | 저장소 간 결정론적 포트 슬롯 + 실시간 TCP 확인. 모든 worktree에 충돌 없는 전용 포트 대역을 할당합니다.                          |
| Agent B가 무심코 `migrate reset`이나 시드 스크립트를 실행 → 개발 중이던 메인 로컬 DB가 통째로 초기화됨.                 | 초고속 격리 DB(`TEMPLATE` 복제 / WAL 안전 SQLite / 독점 Redis DB) + 메인 DB 오염을 막는 **Primary-State Fuse**.                 |
| `localhost:3000`과 `localhost:3001`이 쿠키를 공유 → 탭만 바꿔도 양쪽에서 번갈아 로그아웃됨.                             | worktree별 독립 `*.localhost` 서브도메인(`feat-billing.localhost`, `fix-auth.localhost`)으로 Origin 분리 및 WebSocket/HMR 지원. |
| 일주일 뒤 옛 worktree 폴더를 `rm -rf`로 삭제 → 좀비 Postgres DB, 더러운 Redis 키, 고아 Docker 컨테이너가 호스트에 쌓임. | `wtlane gc` 한 번으로 고아 DB·컨테이너·볼륨·라우트를 깔끔하게 정리 (`git worktree lock`은 철저히 존중).                         |

**Zero-Config(무설정)**으로 바로 동작하므로 저장소에 `wtlane.toml`을 커밋해 오염시킬 필요가 없습니다. linked worktree의 `.env`가 메인 DB나 Redis를 가리켜 퓨즈가 작동할 때는 **`wtlane init --global --auto-isolate`**를 한 번 실행해 저장소 무오염 전역 사이드카 격리 설정을 자동 생성할 수 있으며(환경 변수 이름만 참조, 평문 비밀번호는 절대 기록하지 않음), 팀 공유용 `wtlane.toml`도 선택적으로 지원합니다.

## 스택에서 `wtlane`의 자리

`wtlane`은 worktree 스위처나 로컬 HTTPS 프록시를 다시 만들지 않습니다. 그 사이에 비어 있던 **상태 기반 런타임 격리 계층**만 정확히 채웁니다.

| 도구                                                                          | 담당 영역                                    | 스택에서의 역할                                                                  |
| ----------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------- |
| `git worktree` / [`Worktrunk`](https://github.com/max-sixty/worktrunk) (`wt`) | 브랜치와 디렉터리 생명주기                   | **코드 격리** — worktree 생성·전환·삭제                                          |
| [`portless`](https://github.com/vercel-labs/portless)                         | 로컬 `.localhost` HTTPS                      | **라우팅 & TLS** — 로컬 서브도메인과 리버스 프록시                               |
| **`wtlane`**                                                                  | **포트, `.env`, DB, Compose, 퓨즈, GC, MCP** | **상태 기반 런타임 격리 계층** — 병렬 로컬 스택이 충돌 없이 실제로 돌아가게 만듦 |

> **114번째 worktree 스위처를 만들려는 게 아닙니다.** 이미 쓰고 있는 `wt`, `portless`, 코딩 에이전트가 서로 발을 밟지 않고 병렬로 돌아가게 만드는 빠진 퍼즐 조각입니다.

## 개발자들이 `wtlane`을 계속 쓰는 7가지 이유

1. **메인 DB 보호 퓨즈 (Primary-State Fuse)**
   `localhost` / `127.0.0.1` / `::1` / `0.0.0.0`, PostgreSQL `search_path`, SQLite 상대·심볼릭 링크 경로, `COMPOSE_PROJECT_NAME`을 모두 정규화해 비교합니다. linked worktree가 메인 DB나 메인 Compose 스택을 가리키면 즉시 퓨즈를 내려 실행을 차단합니다 (`--unsafe-allow-primary-state` 명시 시에만 강한 경고와 함께 통과).

2. **기존 `docker-compose.yml` 무수정 인수 (`!override`)**
   저장소의 `docker-compose.yml`은 단 한 줄도 건드리지 않습니다. Compose v2.20+ `!override`로 `.wtlane/docker-compose.override.yml`을 생성해 하드코딩된 호스트 포트를 치환하고, 격리된 프로젝트 이름과 `com.wtlane.managed` 추적 라벨을 주입합니다. `git status`는 늘 깨끗합니다.

3. **4대 상태 드라이버 내장 · 네이티브 애드온 0개**
   - **PostgreSQL**: `CREATE DATABASE ... WITH TEMPLATE` 고속 복제(또는 스키마 격리), 최초 생성/`--reset-state` 시 `migrate_cmd`·`seed_cmd` 자동 실행 및 PG 13+ `DROP DATABASE ... WITH (FORCE)` 강제 정리.
   - **SQLite**: `VACUUM INTO` 기반 WAL 안전 온라인 스냅샷, `migrate_cmd` 지원 및 엄격한 worktree 경로 격리.
   - **Redis**: 저장소 간 독점 `db-index` 임대(DB 0은 항상 메인용 예약; `key-prefix` / `instance`는 예약·미구현) 및 단일 DB `FLUSHDB` 정리(`FLUSHALL` 절대 금지).
   - **Docker Compose**: 정적 안전 스캐너 + `!override` 포트 치환 + 라벨 3중 검증 정리.
   - **Node.js 22+ 100% 순수 JS/TS (macOS / Linux / WSL2)** — 네이티브 애드온 제로, `node-gyp` 지옥과 작별하세요.

4. **`portless` 우선 연동, 내장 `:1355` HTTP 무설정 폴백**
   `mode = "auto"`에서 이미 실행 중인 `portless` 프록시를 자동 감지해 포트 없는 HTTPS를 사용할 수 있습니다(참고: `portless` 모드에서는 컨트롤 타워의 실시간 프록시 트래픽 스트림이 현재 미지원으로 표시됩니다). `portless`가 없다면 내장 순수 Node `:1355` 로컬 **HTTP/1.1 + WebSocket (HMR)** 리버스 프록시가 실시간 컨트롤 타워 트래픽 텔레메트리 및 업스트림 IPv4 → IPv6 `[::1]` 자동 폴백과 함께 자동으로 동작합니다.

5. **결벽증 수준의 고아 정리 `wtlane gc` & 원커맨드 진단 `wtlane doctor --fix`**
   worktree 디렉터리를 `rm -rf`로 그냥 지워도 `wtlane gc`가 남은 좀비 DB·컨테이너·볼륨·라우트를 남김없이 회수하며, `git worktree lock`으로 잠긴 경로는 철저히 보호합니다. `wtlane doctor --fix`는 `.gitignore` 항목을 자동 수정하고, 하드코딩 포트·Compose 위험 요소·드라이버·프록시·듀얼스택 루프백에 대한 실행 가능한 해결 가이드를 제공합니다.

6. **AI 코딩 에이전트를 위해 처음부터 설계**
   모든 라이프사이클 명령이 일관된 `--json` 출력을 지원합니다. 부작용 없는 완전 읽기 전용 `wtlane mcp` 서버는 `PGPASSWORD`, 시크릿 웹훅/자격 증명 URL, libpq `password=...`, API 토큰을 자동 마스킹해 주므로, 에이전트가 `localhost:3000`을 찍지 않고 정확한 차선 포트와 URL을 읽습니다.

7. **내장 Web 컨트롤 타워 (`wtlane ui`) & 실시간 터미널 대시보드 (`wtlane top`)**
   `wtlane ui`를 실행하면 외부 의존성 없는 멀티 레인 Web 컨트롤 타워(`http://wtlane.localhost:1355`)가 열려 실시간 SSE 포트 프로브, 클릭 가능한 `.localhost` 라우트, 마스킹된 프록시 트래픽, 읽기 전용 Doctor 진단, 안전한 레인 종료/GC를 한눈에 관리할 수 있습니다. 터미널에서는 `wtlane top`으로 모든 저장소의 레인을 실시간 모니터링하세요.

## 30초 빠른 시작

### 1. 설치 및 코딩 에이전트 원타임 전역 연동

```sh
# 전역 설치 (macOS/Linux/WSL2, Node >= 22.12; 선택: HTTPS용 npm i -g portless, 없으면 내장 :1355 HTTP 자동 실행)
npm i -g wtlane

# Claude Code / Codex / Cursor / Gemini CLI / Antigravity / OpenCode / Windsurf 자동 감지:
# 7개 에이전트에 전역 Skill + 멀티 저장소 MCP 설치, Claude Code 및 Cursor에 비차단 `advise` Hooks 기본 활성화
wtlane setup
```

### 2. 무설정(Zero-Config)으로 병렬 에이전트 레인 생성

```sh
# wtlane.toml 없이도 worktree 생성과 동시에 포트·환경 변수·*.localhost 라우트를 자동 준비
wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth -- pnpm dev

# Worktrunk(`wt`)와도 바로 함께 사용 가능:
# wt switch --create feat-auth && wtlane up && wtlane exec -- pnpm dev
```

### 3. 실시간 Web 컨트롤 타워 또는 터미널 대시보드 열기

```sh
# 로컬 Web 컨트롤 타워 실행 (모든 병렬 레인, 포트 헬스 그린 라이트, 원클릭 *.localhost 라우트, 마스킹된 프록시 트래픽, Doctor 진단)
wtlane ui

# 또는 터미널에서 모든 저장소의 레인을 실시간 모니터링
wtlane top
```

Postgres·Redis·SQLite·Docker Compose 격리가 필요하면 `.env`에서 자동 감지해 저장소를 전혀 건드리지 않는 **`wtlane init --global --auto-isolate`**(평문 비밀번호 미기록)를 실행하거나, 팀 공유용 `wtlane.toml` 및 Worktrunk 훅을 위해 `wtlane init --auto-isolate --with-wt` + `wtlane doctor --fix`를 실행하세요.

외부 의존성 없이 바로 체험해 보려면 [`examples/fullstack-demo/`](./examples/fullstack-demo/)를 확인하세요.

## 차선(Lane) 아키텍처 한눈에 보기

```text
  Worktree A (feat/billing)             Worktree B (fix/auth)
  slot 0 · ports 14000..14009           slot 1 · ports 14010..14019
               \                                     /
                v                                   v
  +---------------------------------------------------------------+
  |                            wtlane                             |
  |   포트 풀    |    계층형 .env    |    Primary-State Fuse       |
  +---------------------------------------------------------------+
          |                                               |
          v                                               v
  +---------------------------+       +-------------------------------+
  |  격리 상태 드라이버        |       |  로컬 프록시 (mode = "auto")   |
  |  - Postgres (TEMPLATE)    |       |  portless HTTPS 우선 재사용    |
  |  - SQLite (WAL 백업)       |       |    또는 내장 :1355 (HTTP/WS)  |
  |  - Redis (db_index 임대)   |       +-------------------------------+
  |  - Compose (!override)    |                       |
  +---------------------------+                       v
                                        feat-billing.localhost
                                        fix-auth.localhost
```

## 선택적 선언적 `wtlane.toml` 예시

`wtlane`은 기본 **Zero-Config(무설정)**으로 바로 동작합니다. 커스텀 서비스 토폴로지나 Postgres·Redis·SQLite·Docker Compose 격리가 필요할 때는 저장소 무오염 전역 사이드카 설정(`wtlane init --global --auto-isolate`) 또는 저장소 내 `wtlane.toml`을 구성할 수 있으며, 모든 필드는 `version = 1` 스키마로 엄격하게 검증됩니다 ([전체 설정 레퍼런스](./docs/configuration.md)):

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

## CLI 치트시트

| 명령어                                                                                                                                     | 설명                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--skills-only] [--mcp-only] [--no-hooks] [--dry-run] [--status] [--uninstall] [--json]`                   | 감지된 7개 에이전트에 전역 Skill + MCP, Claude Code / Cursor에 기본 `advise` Hooks 설정 (`--no-hooks`로 건너뛰기 가능) |
| `wtlane init [--global] [--auto-isolate] [--with-wt] [--force] [--json]`                                                                   | `wtlane.toml` (또는 `--global` 사이드카) 생성; `--auto-isolate`로 활성 `[state.*]` 격리 블록 자동 작성                 |
| `wtlane config show [--worktree <path>] [--config <path>] [--json]`                                                                        | 최종 해석된 설정, 설정 출처 계층, 아티팩트 저장 모드 조회                                                              |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--json] \| remove <path> [--force] [--keep-state] [--json]`                                  | git worktree 생성·삭제 시 `wtlane up` / `wtlane down` 자동 실행                                                        |
| `wtlane up [--worktree <path>] [--config <path>] [--reset-state] [--no-proxy] [--force-terminate] [--unsafe-allow-primary-state] [--json]` | 포트 할당, 상태 드라이버 기동, 라우트 등록, 격리 env 생성                                                              |
| `wtlane down [--worktree <path>] [--config <path>] [--keep-state] [--json]`                                                                | 격리 상태 정리, 라우트 해제, 포트 반환, env 파일 정리                                                                  |
| `wtlane status [--all] [--worktree <path>] [--config <path>] [--json]`                                                                     | 워크스페이스, 포트, 상태 리소스, 프록시 백엔드, `.localhost` URL 조회                                                  |
| `wtlane top [--interval <ms>] [--once] [--repo] [--json]`                                                                                  | 활성 레인, 포트 헬스, 프록시 트래픽을 실시간 표시하는 무의존성 터미널 대시보드                                         |
| `wtlane ui [--port <n>] [--no-open] [--foreground] [--stop] [--json]`                                                                      | 내장 멀티 레인 Web 컨트롤 타워(`http://wtlane.localhost:1355`) 실행 또는 종료                                          |
| `wtlane env [--worktree <path>] [--config <path>] [--shell bash\|zsh\|fish\|dotenv\|json] [--unsafe-allow-primary-state] [--json]`         | 격리 환경 변수 출력 (`eval "$(wtlane env)"`)                                                                           |
| `wtlane exec [--worktree <path>] [--config <path>] [--no-auto-up] [--unsafe-allow-primary-state] -- <cmd...>`                              | 격리 환경 변수를 메모리에 주입해 임의의 명령 실행                                                                      |
| `wtlane proxy start [--port <port>] [--json] \| stop [--json] \| status [--json] \| logs [--lines <count>]`                                | 로컬 HTTP/WS 리버스 프록시(`portless` 또는 내장 `:1355`) 제어                                                          |
| `wtlane gc [--dry-run] [--all] [--force] [--json]`                                                                                         | 삭제된 worktree가 남긴 고아 DB·Compose 스택·포트·라우트 일괄 회수                                                      |
| `wtlane doctor [--worktree <path>] [--config <path>] [--fix] [--json]`                                                                     | `.gitignore`, Compose, 하드코딩 포트, 드라이버, 프록시, 루프백 진단 (`--fix`는 `.gitignore` 항목 자동 수정)            |
| `wtlane mcp [--worktree <path>] [--allow-up]`                                                                                              | 전역 멀티 저장소 JSON-RPC 2.0 MCP stdio 서버 실행 (`--allow-up` 시 ensure 노출)                                        |
| `wtlane hook claude-session-start \| claude-pre-tool \| cursor-before-shell`                                                               | Claude Code 및 Cursor용 경량 결정적 훅 실행 (기본 `advise` / 선택 `enforce`)                                           |

## MCP 연동 (Claude Code / Codex / Antigravity)

`wtlane mcp`는 파일 수정·데몬 기동·레지스트리 변경이 전혀 없는 **완전 읽기 전용** 도구 4개를 제공합니다:

- `wtlane_status` — 활성 워크스페이스, 할당 포트, 마스킹된 상태 메타데이터, 헬스 상태
- `wtlane_env` — 렌더링된 격리 환경 변수 (`PGPASSWORD`, 시크릿 웹훅/자격 증명 URL, libpq 비밀번호, API 토큰 자동 마스킹)
- `wtlane_routes` — 활성 `.localhost` URL과 동작 중인 리버스 프록시 백엔드
- `wtlane_doctor` — 6개 카테고리 읽기 전용 환경 진단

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

## 문서 & 예제

- [빠른 시작 가이드](./docs/quickstart.md) (영어)
- [설정 레퍼런스 (`wtlane.toml` v1)](./docs/configuration.md) (영어)
- [연동 가이드 (Worktrunk, `portless`, Docker Compose, MCP)](./docs/integrations.md) (영어)
- [풀스택 데모 (`examples/fullstack-demo/`)](./examples/fullstack-demo/) (영어)

## 로컬 개발

**Node.js 22.12+** 및 **pnpm**이 필요합니다 (**macOS / Linux / WSL2** 지원, 네이티브 Windows는 로드맵 예정):

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## 라이선스

[MIT](./LICENSE)
