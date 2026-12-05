<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo.svg" />
  <img src="./assets/logo.svg" alt="wtlane" width="112" height="74" />
</picture>

<h1>wtlane</h1>

**Git for humans, wtlane for Agents.**<br />
_병렬 에이전트. 충돌 제로. 좀비 프로세스 제로._<br />
<sub>병렬 AI 코딩 에이전트를 위한 런타임 격리 계층 — 포트, 격리 Postgres/Redis/SQLite, 무설정 Docker Compose, PGID 프로세스 그룹 관리 및 메인 DB 보호 퓨즈.</sub>

[![CI](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml/badge.svg)](https://github.com/Fangwenky/wtlane/actions/workflows/ci.yml)
![Node >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)
![Platforms: macOS · Linux · WSL2](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20WSL2-4B5563)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![0 Native Addons](https://img.shields.io/badge/native%20addons-0-06B6D4)

[English](./README.md) | [简体中文](./README.zh-CN.md) | [日本語](./README.ja.md) | **한국어** | [Español](./README.es.md)

</div>

---

## 프롬프트 한 줄로 AI 에이전트 자동 설정

**macOS, Linux 또는 WSL2**에서 Claude Code, Codex CLI, Cursor, Gemini CLI, Antigravity, OpenCode, Windsurf를 사용 중이라면 아래 프롬프트를 한 번만 붙여 넣으세요:

```text
`npm i -g wtlane`(Node >= 22.12 필요)으로 전역 설치한 뒤 `wtlane setup`을 실행하고 `wtlane setup --status`로 검증해 주세요.
전역 Skill, MCP 서버, guard Hooks가 적용되도록 새 세션을 열거나 에이전트/에디터를 재시작하라고 안내해 주세요.
```

> **`wtlane setup` 구성 내용**: 감지된 7개 에이전트 모두에 기존 설정을 덮어쓰지 않고 전역 Skill + 멀티 저장소 MCP를 설치하며, **Claude Code, Cursor, Codex CLI, Gemini CLI, Antigravity**에 계층형 **`guard`** Hooks를 기본 활성화합니다(linked worktree에서 파괴적 DB/볼륨 명령을 차단하고 일반 `dev`/`test`는 비차단 안내; `--no-hooks` 또는 `--hook-mode advise|guard|enforce` 지원). 현재 **macOS / Linux / WSL2**를 지원합니다.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/control-tower-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/control-tower-light.png" />
    <img src="./assets/control-tower-light.png" alt="wtlane 컨트롤 타워 UI — 병렬 worktree 레인, 관리 프로세스, 마스킹된 SSE 로그, 클릭 가능한 .localhost 라우트 및 실시간 프록시 트래픽" width="100%" />
  </picture>
</p>

<p align="center"><em>내장 로컬 Web 컨트롤 타워(<code>wtlane ui</code>) &amp; 대화형 터미널 대시보드(<code>wtlane top</code>) — 실시간 마스킹 SSE 로그, 안전한 DB 초기화, 원클릭 환경 복사, 좀비 제로 레인 종료.</em></p>

## 왜 `wtlane`인가요?

`git worktree`는 코드 파일만 격리할 뿐 런타임은 격리하지 않습니다. 여러 브랜치와 AI 에이전트를 병렬 실행하면 포트, 데이터베이스, Docker 컨테이너, 쿠키, 고아 백그라운드 프로세스가 즉시 충돌합니다. `wtlane`은 로컬 스택의 모든 상태 자원을 격리합니다.

| `wtlane` 없이                                                                                   | `wtlane`과 함께                                                                                                                                           |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3개 브랜치를 동시에 실행 → `EADDRINUSE: address already in use :::3000`.                        | 듀얼스택 TCP 검증(`127.0.0.1` + `::1`) + 2단계 모노레포 자동 탐지(pnpm/npm/yarn/Nx/Turbo/Go/Rust, 최대 6개 서비스).                                       |
| Agent B가 `prisma migrate reset` 또는 `dropdb` 실행 → 메인 개발 DB가 통째로 삭제됨.             | 기본 **`guard`** 훅이 미래핑 파괴 명령을 차단하고 격리 DB(`TEMPLATE`/schema-dump/Prisma `?schema=`/SQLite/Redis) + **Primary-State Fuse**로 보호합니다.   |
| 종료 후 자식/손자 개발 서버가 좀비 프로세스로 남아 포트를 계속 점유함.                          | PGID 프로세스 그룹 관리(`wtlane exec --daemon` / `ps` / `logs`) + 크로스플랫폼 4중 튜플 PID 재사용 검증으로 좀비 프로세스를 원천 차단합니다.              |
| 새 worktree마다 `node_modules` 재설치와 무시 파일 복사에 몇 분씩 소요됨.                        | `[bootstrap]`이 `.worktreeinclude` 복사(`.env*`/`.venv` 엄격 제외) 및 lockfile 해시 일치 시 CoW 복제(`deps = "cow"`) + `wtlane trust` 승인 게이트를 제공. |
| `docker-compose.yml`에 `container_name`과 고정 포트가 있고 `rm -rf` 후 고아 컨테이너/볼륨 누적. | 무수정 Compose(`!reset null` + `networks.aliases` + `ports_mode = "auto"` + 라벨링 볼륨)와 4중 가드레일 라벨 GC(`wtlane gc`)로 깔끔하게 정리.             |

**Zero-Config(무설정)**으로 바로 동작합니다. `git status`를 건드리지 않고 Postgres/SQLite/Redis/Docker Compose를 격리하려면 **`wtlane init --global --auto-isolate`**를, 프로젝트 단위 네이티브 브리지에는 **`wtlane init --with-claude`** / **`wtlane init --with-cursor`**를 사용하세요.

## 핵심 기능 (v0.4.0)

1. **콜드스타트 Bootstrap & 저장소 스크립트 신뢰 게이트 (`[bootstrap]`, `wtlane trust`, `wtlane bootstrap`)**
   `.worktreeinclude` 복사(`.env*`, `.wtlane/`, Python `.venv` 엄격 차단) 및 lockfile SHA-256 일치 시 안전한 CoW 복제(`deps = "cow"` 기본: macOS 동일 볼륨 `cp -cRP`, Linux `--reflink=always` 사전 점검, `.venv` 절대 복사 금지). 저장소 내 훅 스크립트는 `wtlane trust` 해시 승인이 필요해 비대화형 에이전트에서 무단 실행되지 않습니다.

2. **진정한 무설정 Docker Compose & DB 격리 (네이티브 애드온 0개)**
   - **Docker Compose**: 원본 `docker-compose.yml` 무수정, Compose v2.24.4+ `!reset null` + `networks.aliases` 유지, `ports_mode = "auto"` 무손실 포트 재매핑, 네임드 볼륨 `com.wtlane.managed=true` 라벨링, `wtlane down --volumes`, 4중 가드레일 라벨 GC(`external: true` 볼륨 보호).
   - **PostgreSQL / SQLite / Redis**: PG `on_template_busy = "error" | "schema-dump" | "terminate"` 및 `url_schema_style = "auto"`(Prisma `?schema=` 자동 호환), SQLite `VACUUM INTO`, Redis 독점 `db-index`(최초 할당 시 `flush_on_acquire = true`), 듀얼스택 포트 탐지.

3. **PGID 프로세스 그룹 관리 & 마스킹 로테이션 로그 (`exec`, `ps`, `logs`)**
   `wtlane exec --daemon` / `-i`(대화형 CLI는 네이티브 TTY 패스스루), `SIGTERM`/`SIGKILL` 전 각각 4중 튜플 PID 재사용 검증(비관리 외부 프로세스 보호), 프로세스당 `2 MB × 2` 로테이션 로그 및 멀티라인 PEM 개인키까지 가리는 공유 스트리밍 마스킹.

4. **폐쇄 루프 Web 컨트롤 타워 (`wtlane ui`) & 대화형 터미널 모니터 (`wtlane top`)**
   `< 35 KB`·외부 CDN 제로·`innerHTML` 제로·4중 CSRF 보호 Web UI에서 **실시간 마스킹 SSE 로그 드로어**, **안전 DB 초기화(Primary는 `403` 차단)**, **비민감 Env 복사**, **좀비 제로 레인 종료** 제공. `wtlane top`은 `↑/↓/j/k`, `l`/`Enter`, `d`, `g` 단축키를 지원합니다.

5. **계층형 `guard` 기본 훅 · 7+ 에이전트 어댑터 & Opt-in Worktree 브리지**
   기본 **`guard`** 모드가 `prisma migrate reset`, `prisma db push --force-reset`, `drizzle-kit push`, `dropdb`, `rails db:reset/drop/purge`, `mix ecto.reset/drop`, `alembic downgrade`, `php artisan migrate:fresh/refresh/reset|db:wipe`, `sqlx database drop/reset`, `goose reset/down`, `docker compose down -v/--volumes`, `pnpm/npm/yarn/bun db:reset`을 정밀 차단하며(메인 worktree/서브모듈 `< 5ms` 단락, 오류 시 항상 fail-open), Claude Code, Cursor(중복 트리거 방지), Codex CLI(`/hooks` 신뢰 안내), Gemini CLI(순수 JSON `BeforeTool`), Antigravity(`~/.gemini/config` & `~/.gemini/antigravity-cli` + `hooks.json`), OpenCode, Windsurf를 지원합니다.

6. **2단계 모노레포 & 다국어 정적 탐지 (`< 50ms`)**
   `pnpm-workspace.yaml`(`!` 부정 패턴 지원), `package.json#workspaces`, `nx.json`, `turbo.json`(`persistent: true`), `go.mod`(`gin`/`echo`/`fiber`/`chi`), `Cargo.toml`(`axum`/`actix-web`/`rocket`)를 탐지하고 순수 유틸리티 라이브러리를 제외한 최대 6개 서비스를 결정론적으로 배정하며 `wtlane doctor`가 모든 하위 패키지의 하드코딩 포트를 검사합니다.

7. **HTTPS + 실시간 트래픽 텔레메트리 듀얼 트랙 (`portless` Chain Mode & 선택형 `mkcert`/`custom` TLS)**
   `portless` 사용 시 기본 **`portless_telemetry = "chain"`**이 비충돌 루프백 릴레이(`:13558` 우선)를 통해 `:443` HTTPS와 컨트롤 타워 실시간 트래픽을 동시에 제공합니다(`508 Loop Detected` 루프 방지, `X-Forwarded-Proto: https` 보존, `X-Forwarded-Host` 폴백, 장애 시 `"direct"` 자동 복구). 내장 프록시에서는 `wtlane proxy start --tls mkcert|custom`으로 경량 `node:https` + WSS를 사용할 수 있습니다.

## 30초 빠른 시작

```sh
npm i -g wtlane
wtlane setup

wtlane wt add ../feat-auth -b feat-auth
wtlane exec --worktree ../feat-auth --daemon -- pnpm dev
wtlane ps
wtlane logs --worktree ../feat-auth --follow

# 저장소 무오염 사이드카로 Postgres / Redis / SQLite / Compose 자동 격리
wtlane init --global --auto-isolate

wtlane ui
wtlane top
```

설정 없이 바로 체험하려면 [`examples/fullstack-demo/`](./examples/fullstack-demo/)를 확인하세요.

## CLI 요약표

| 명령어                                                                                                                  | 설명                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `wtlane setup [--agents <list>] [--hook-mode advise\|guard\|enforce] [--no-hooks] [--dry-run] [--status] [--uninstall]` | 전역 Skill, 멀티 저장소 MCP(7개 에이전트), 계층형 `guard` 훅(Claude/Cursor/Codex/Gemini/Antigravity) 자동 설정 |
| `wtlane init [--global] [--auto-isolate] [--with-claude] [--with-cursor] [--with-wt] [--force] [--json]`                | `wtlane.toml` 또는 무오염 사이드카 생성, DB/Compose 자동 격리, Claude/Cursor/Worktrunk 브리지 선택 통합        |
| `wtlane wt add <path> [gitArgs...] [--no-up] [--skip-bootstrap] \| remove <path> [--force] [--keep-state]`              | worktree 생성/삭제와 `up` / bootstrap / 좀비 제로 `down` 자동 연동                                             |
| `wtlane up [--worktree <path>] [--reset-state] [--no-proxy] [--skip-bootstrap] [--non-interactive] [--json]`            | 포트 할당, bootstrap, 격리 상태 드라이버, 프록시 라우트 및 환경 프로비저닝                                     |
| `wtlane down [--worktree <path>] [--volumes] [--keep-state] [--stop-timeout <ms>] [--json]`                             | PGID 프로세스 그룹 안전 종료, 격리 상태/볼륨/라우트 정리 및 포트 해제                                          |
| `wtlane exec [--daemon \| -i] [--worktree <path>] -- <cmd...>`                                                          | 격리 환경으로 명령 실행(PGID 관리 / `--daemon` 백그라운드 / `-i` 네이티브 TTY)                                 |
| `wtlane ps [--all] [--json]` / `wtlane logs [--proc <id>] [--follow] [--lines <n>]`                                     | 관리 프로세스 목록 조회 및 마스킹 로테이션 로그 실시간 스트리밍                                                |
| `wtlane trust [--status] [--revoke] [--json]` / `wtlane bootstrap [--force] [--json]`                                   | 저장소 훅 지문 승인/철회 및 worktree bootstrap 실행                                                            |
| `wtlane ui [--port <n>] [--no-open] [--stop]` / `wtlane top [--repo] [--once]`                                          | 내장 Web 컨트롤 타워 또는 대화형 터미널 대시보드 실행                                                          |
| `wtlane proxy start [--port <p>] [--tls [mkcert\|custom]] \| stop \| status \| logs`                                    | `portless`(Chain Mode 릴레이) 또는 내장 `:1355` HTTP/HTTPS 리버스 프록시 관리                                  |
| `wtlane gc [--dry-run] [--all] [--force] [--json]` / `wtlane doctor [--fix] [--json]`                                   | 고아 DB 및 라벨링 Docker 컨테이너/볼륨 회수, 모노레포 하위 패키지 포함 진단                                    |
| `wtlane mcp [--worktree <path>] [--allow-up]` / `wtlane hook <event>`                                                   | 읽기 전용 MCP 서버 및 fail-open 에이전트 훅 / Claude Worktree 브리지 실행                                      |

## 문서 및 예제

- [빠른 시작 가이드](./docs/quickstart.md) (영문)
- [설정 레퍼런스 (`wtlane.toml` v1, `[bootstrap]`, `[proxy]` TLS/Chain)](./docs/configuration.md) (영문)
- [통합 가이드 (7+ 에이전트, `guard` Hooks, Claude/Cursor 브리지, `portless` Chain Mode, Compose, MCP)](./docs/integrations.md) (영문)
- [내장 에이전트 Skill (`skills/wtlane/SKILL.md`)](./skills/wtlane/SKILL.md)
- [풀스택 데모 (`examples/fullstack-demo/`)](./examples/fullstack-demo/)

## 로컬 개발

**Node.js 22.12+** 및 **pnpm** (**macOS / Linux / WSL2** 지원):

```sh
pnpm install && pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

## 라이선스

[MIT](./LICENSE)
