import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram, EXIT_ERROR, EXIT_OK } from "../../src/cli/program.js";
import {
  ANSI_ENTER_ALT_SCREEN,
  ANSI_HIDE_CURSOR,
  ANSI_LEAVE_ALT_SCREEN,
  ANSI_SHOW_CURSOR,
  parseTopIntervalMs,
  renderTopFrame,
  runTopInteractive,
  type TopStdinLike,
  type TopStdoutLike,
} from "../../src/cli/top.js";
import { computeWorkspaceId, type Registry, writeRegistry } from "../../src/core/index.js";
import {
  BuiltinProxyBackend,
  ProxyManager,
  type ProxyTelemetrySnapshot,
} from "../../src/proxy/index.js";
import {
  buildSanitizedStateSummary,
  type ControlTowerSnapshot,
  collectControlTowerSnapshot,
} from "../../src/ui/snapshot.js";

const execFileAsync = promisify(execFile);

function makeSampleSnapshot(overrides: Partial<ControlTowerSnapshot> = {}): ControlTowerSnapshot {
  return {
    collected_at: "2026-12-04T07:30:00.000Z",
    scope: "all",
    current_repo_common_dir: "/repos/demo/.git",
    current_repo_name: "demo",
    summary: {
      active_lanes: 1,
      stopped_lanes: 1,
      orphaned_lanes: 1,
      listening_ports: 1,
      total_requests_60s: 12,
    },
    proxy: {
      backend: "builtin",
      running: true,
      port: 1355,
      uptime_ms: 125_000,
      telemetry_available: true,
    },
    repos: [
      {
        repo_name: "demo",
        repo_common_dir: "/repos/demo/.git",
        repo_root: "/repos/demo",
        lanes: [
          {
            workspace_id: "a".repeat(64),
            slug: "feat-top",
            worktree_path: "/repos/demo-wt-top",
            repo_name: "demo",
            repo_common_dir: "/repos/demo/.git",
            status: "active",
            slot: 0,
            is_current: true,
            is_primary: false,
            branch: "feat/top",
            config_source: "repo",
            artifact_storage: "worktree",
            ports: [
              { service: "web", port: 14000, listening: true, latency_ms: 0.4 },
              { service: "api", port: 14001, listening: false, latency_ms: null },
            ],
            routes: [
              {
                name: "web",
                service: "web",
                hostname: "feat-top.localhost",
                path: "/",
                port: 14000,
                proxy_mode: "builtin",
                url: "http://feat-top.localhost:1355",
              },
            ],
            states: [
              {
                name: "db",
                driver: "postgres",
                database: "wtlane_demo_top",
                summary: "pg:wtlane_demo_top",
              },
              {
                name: "cache",
                driver: "redis",
                db: 2,
                summary: "redis:db2",
              },
            ],
            requests_60s: 12,
            primary_fuse_protected: true,
            updated_at: "2026-12-04T07:30:00.000Z",
          },
          {
            workspace_id: "b".repeat(64),
            slug: "paused-branch",
            worktree_path: "/repos/demo-wt-paused",
            repo_name: "demo",
            repo_common_dir: "/repos/demo/.git",
            status: "stopped",
            slot: 1,
            is_current: false,
            is_primary: false,
            branch: "paused",
            config_source: "sidecar",
            artifact_storage: "state-dir",
            ports: [],
            routes: [],
            states: [],
            requests_60s: 0,
            primary_fuse_protected: true,
            updated_at: "2026-12-04T07:20:00.000Z",
          },
          {
            workspace_id: "c".repeat(64),
            slug: "deleted-wt",
            worktree_path: "/repos/demo-wt-gone",
            repo_name: "demo",
            repo_common_dir: "/repos/demo/.git",
            status: "orphaned",
            slot: 2,
            is_current: false,
            is_primary: false,
            branch: null,
            config_source: "zero-config",
            artifact_storage: "state-dir",
            ports: [],
            routes: [],
            states: [],
            requests_60s: 0,
            primary_fuse_protected: true,
            updated_at: "2026-12-04T07:10:00.000Z",
          },
        ],
      },
    ],
    lanes: [],
    recent_requests: [
      {
        ts: "2026-12-04T07:29:59.000Z",
        workspace_id: "a".repeat(64),
        slug: "feat-top",
        service: "web",
        method: "GET",
        pathname: "/api/v1/projects",
        status: 200,
        duration_ms: 8,
        protocol: "http",
      },
      {
        ts: "2026-12-04T07:29:58.000Z",
        workspace_id: "a".repeat(64),
        slug: "feat-top",
        service: "web",
        method: "GET",
        pathname: "/ws/live",
        status: 101,
        duration_ms: 2,
        protocol: "ws",
      },
    ],
    ...overrides,
  };
}

class MockTtyStdin extends EventEmitter implements TopStdinLike {
  readonly isTTY = true;
  isRaw = false;
  rawModeHistory: boolean[] = [];

  setRawMode(mode: boolean): void {
    this.isRaw = mode;
    this.rawModeHistory.push(mode);
  }

  resume(): void {}
  pause(): void {}
}

class MockTtyStdout extends EventEmitter implements TopStdoutLike {
  readonly isTTY = true;
  columns = 120;
  rows = 30;
}

describe("buildSanitizedStateSummary", () => {
  it("projects safe postgres, redis, sqlite, and docker-compose summaries without credentials", () => {
    expect(
      buildSanitizedStateSummary("db", {
        driver: "postgres",
        database: "wtlane_app_a1",
        schema: "s1",
        host: "127.0.0.1",
        port: 5432,
      }),
    ).toEqual({
      name: "db",
      driver: "postgres",
      database: "wtlane_app_a1",
      schema: "s1",
      summary: "pg:wtlane_app_a1/s1",
    });

    expect(
      buildSanitizedStateSummary("cache", {
        driver: "redis",
        db: 4,
        host: "127.0.0.1",
        port: 6379,
      }),
    ).toEqual({
      name: "cache",
      driver: "redis",
      db: 4,
      summary: "redis:db4",
    });

    expect(
      buildSanitizedStateSummary("local", {
        driver: "sqlite",
        path: "/tmp/wt/data/dev.sqlite",
      }),
    ).toEqual({
      name: "local",
      driver: "sqlite",
      path: "/tmp/wt/data/dev.sqlite",
      summary: "sqlite:dev.sqlite",
    });

    expect(
      buildSanitizedStateSummary("stack", {
        driver: "docker-compose",
        project_name: "wtlane_demo_a1",
      }),
    ).toEqual({
      name: "stack",
      driver: "docker-compose",
      project_name: "wtlane_demo_a1",
      summary: "compose:wtlane_demo_a1",
    });
  });
});

describe("parseTopIntervalMs", () => {
  it("defaults to 1500ms and accepts integers >= 500", () => {
    expect(parseTopIntervalMs(undefined)).toBe(1500);
    expect(parseTopIntervalMs("500")).toBe(500);
    expect(parseTopIntervalMs("2500")).toBe(2500);
  });

  it("rejects values below 500ms or non-positive integers", () => {
    for (const bad of ["499", "0", "-100", "abc", "12.5", ""]) {
      expect(() => parseTopIntervalMs(bad)).toThrow();
    }
  });
});

describe("renderTopFrame", () => {
  it("renders summary bar, multi-lane table with port dots, and last 5 requests without alt-screen codes", () => {
    const base = makeSampleSnapshot();
    const snapshot: ControlTowerSnapshot = {
      ...base,
      lanes: base.repos.flatMap((r) => r.lanes),
      recent_requests: Array.from({ length: 7 }, (_, i) => ({
        ts: `2026-12-04T07:29:5${i}.000Z`,
        workspace_id: "a".repeat(64),
        slug: "feat-top",
        service: "web",
        method: "GET",
        pathname: `/req-${i + 1}`,
        status: i === 1 ? 101 : 200,
        duration_ms: i + 1,
        protocol: i === 1 ? "ws" : "http",
      })),
    };

    const output = renderTopFrame(snapshot, { color: false, width: 140, live: false });

    expect(output).not.toContain(ANSI_ENTER_ALT_SCREEN);
    expect(output).not.toContain(ANSI_HIDE_CURSOR);
    expect(output).toContain("wtlane top");
    expect(output).toContain("1 active · 1 stopped · 1 orphaned");
    expect(output).toContain("Ports: 1 listening");
    expect(output).toContain("Req/60s: 12");
    expect(output).toContain("ST");
    expect(output).toContain("LANE");
    expect(output).toContain("SLOT");
    expect(output).toContain("PROCS");
    expect(output).toContain("PORTS");
    expect(output).toContain("REQ/60s");
    expect(output).toContain("* ●  demo/feat-top");
    expect(output).toContain("web:14000");
    expect(output).toContain("api:14001○");
    // Only the first 5 of 7 recent requests are shown.
    expect(output).toContain("/req-1");
    expect(output).toContain("/req-5");
    expect(output).not.toContain("/req-6");
    expect(output).not.toContain("/req-7");
  });

  it("uses strictly standard ANSI 16-color SGR with zero background fills, fixed 10-line log pane, and in-place confirm bar", () => {
    const base = makeSampleSnapshot();
    const lanes = base.repos.flatMap((r) => r.lanes);
    const activeLane = lanes[0];
    if (!activeLane) {
      throw new Error("Expected active lane");
    }
    const laneWithExt = {
      ...activeLane,
      ports: [
        ...activeLane.ports,
        { service: "ext", port: 14099, listening: true, latency_ms: 1, unmanaged: true },
      ],
    };
    const snapshot: ControlTowerSnapshot = {
      ...base,
      lanes: [laneWithExt, ...lanes.slice(1)],
    };

    const forbiddenAnsiRe = new RegExp(
      `${String.fromCharCode(0x1b)}\\[(?:4[0-7]|48|38;5|38;2|10[0-7]|7)[;m]`,
    );

    const baseLive = renderTopFrame(snapshot, {
      color: true,
      width: 110,
      live: true,
      selectedIndex: 0,
    });
    // Selected cursor › in bold yellow + lane name bold; zero background fills or 256-color codes
    expect(baseLive).toContain("\x1b[1;33m›\x1b[0m");
    expect(baseLive).toContain("◌:14099 ext");
    expect(baseLive).not.toMatch(forbiddenAnsiRe);

    // In-place confirmation replaces the bottom legend row without changing total line count
    const confirmLive = renderTopFrame(snapshot, {
      color: true,
      width: 110,
      live: true,
      selectedIndex: 0,
      pendingConfirm: { kind: "down", lane: laneWithExt },
    });
    expect(confirmLive.split("\n").length).toBe(baseLive.split("\n").length);
    expect(confirmLive).toContain("Stop");
    expect(confirmLive).toContain(":14099 external, not touched");
    expect(confirmLive).toContain("[y/");
    expect(confirmLive).not.toMatch(forbiddenAnsiRe);

    // NO_COLOR mode emits zero ANSI escapes while preserving › cursor and alignment
    const noColorLive = renderTopFrame(snapshot, {
      color: false,
      width: 110,
      live: true,
      selectedIndex: 0,
    });
    expect(noColorLive).not.toContain("\x1b");
    expect(noColorLive).toContain(" › ●  demo/feat-top");

    // Fixed 10-line log pane: 0 lines, 3 lines, and 12 lines all render identical total row count
    // and never shift table row positions above the log pane
    const baseLaneRowIndex = baseLive.split("\n").findIndex((l) => l.includes("demo/deleted-wt"));
    const logs0 = renderTopFrame(snapshot, {
      color: true,
      width: 110,
      live: true,
      selectedIndex: 0,
      expandedLogs: { workspaceId: laneWithExt.workspace_id, slug: laneWithExt.slug, lines: [] },
    });
    const logs3 = renderTopFrame(snapshot, {
      color: true,
      width: 110,
      live: true,
      selectedIndex: 0,
      expandedLogs: {
        workspaceId: laneWithExt.workspace_id,
        slug: laneWithExt.slug,
        commandDisplay: "pnpm dev",
        lines: ["\x1b[32mok\x1b[0m", "\x1b[48;5;196m\x1b[31merr\x1b[0m", "plain"],
      },
    });
    const logs12 = renderTopFrame(snapshot, {
      color: true,
      width: 110,
      live: true,
      selectedIndex: 0,
      expandedLogs: {
        workspaceId: laneWithExt.workspace_id,
        slug: laneWithExt.slug,
        commandDisplay: "pnpm dev",
        lines: Array.from({ length: 12 }, (_, idx) => `line-${idx + 1}`),
      },
    });

    expect(logs0.split("\n").length).toBe(logs3.split("\n").length);
    expect(logs3.split("\n").length).toBe(logs12.split("\n").length);
    expect(logs3.split("\n").findIndex((l) => l.includes("demo/deleted-wt"))).toBe(
      baseLaneRowIndex,
    );
    expect(logs3).toContain("── logs · feat-top · pnpm dev ");
    expect(logs3).toContain("10 lines · live ──");
    // Background 48;5;196 stripped from log output too
    expect(logs3).not.toMatch(forbiddenAnsiRe);
  });

  it("strips non-CSI escapes (RIS, charset, unclosed OSC) and C1 8-bit controls in logs and notices under both color and NO_COLOR", () => {
    const base = makeSampleSnapshot();
    const lanes = base.repos.flatMap((r) => r.lanes);
    const activeLane = lanes[0];
    if (!activeLane) {
      throw new Error("Expected active lane");
    }
    const snapshot: ControlTowerSnapshot = { ...base, lanes };
    const c1ControlRe = new RegExp(`[${String.fromCharCode(0x80)}-${String.fromCharCode(0x9f)}]`);
    const evilLines = [
      "\x1bc\x1b(0alpha\x1b]52;c;abc",
      "before\x9b2Jafter\x85mid",
      "\x1b[32mok\x1b[0m-\x1bc\x1b(0\x9b2Jclean\x1b]8;;http://evil",
    ];

    const noColorFrame = renderTopFrame(snapshot, {
      color: false,
      width: 110,
      live: true,
      selectedIndex: 0,
      notice: "Stopped \x1bc\x1b(0\x9b2Jfeat-top\x1b]52;c;leak",
      expandedLogs: {
        workspaceId: activeLane.workspace_id,
        slug: activeLane.slug,
        lines: evilLines,
      },
    });
    expect(noColorFrame).not.toContain("\x1b");
    expect(noColorFrame).not.toMatch(c1ControlRe);
    expect(noColorFrame).toContain("alpha");
    expect(noColorFrame).toContain("beforeaftermid");
    expect(noColorFrame).toContain("ok-clean");
    expect(noColorFrame).toContain("Stopped feat-top");
    expect(noColorFrame).not.toContain("52;c;");
    expect(noColorFrame).not.toContain("2J");

    const colorFrame = renderTopFrame(snapshot, {
      color: true,
      width: 110,
      live: true,
      selectedIndex: 0,
      notice: "Stopped \x1bc\x1b(0\x9b2Jfeat-top\x1b]52;c;leak",
      expandedLogs: {
        workspaceId: activeLane.workspace_id,
        slug: activeLane.slug,
        lines: evilLines,
      },
    });
    expect(colorFrame).not.toMatch(c1ControlRe);
    expect(colorFrame).not.toContain("\x1bc");
    expect(colorFrame).not.toContain("\x1b(0");
    expect(colorFrame).not.toContain("52;c;");
    expect(colorFrame).not.toContain("2J");
    expect(colorFrame).not.toContain("http://evil");
    // Valid 16-color SGR is preserved in color mode and terminated with reset
    expect(colorFrame).toContain("\x1b[32mok\x1b[0m-clean\x1b[0m");
    expect(colorFrame).toContain("Stopped feat-top");
  });

  it("shows concise hint when telemetry_available is false", () => {
    const base = makeSampleSnapshot({
      proxy: {
        backend: "portless",
        running: true,
        port: 1355,
        uptime_ms: null,
        telemetry_available: false,
      },
      recent_requests: [],
    });
    const output = renderTopFrame({ ...base, lanes: base.repos.flatMap((r) => r.lanes) });
    expect(output).toContain("Telemetry unavailable (portless backend");
  });

  it("neutralizes malicious ANSI escape sequences in dynamic repo/slug/path/state fields", () => {
    const base = makeSampleSnapshot();
    const firstRepo = base.repos[0];
    const firstLane = firstRepo?.lanes[0];
    if (!firstRepo || !firstLane) {
      throw new Error("Expected sample repo and lane");
    }
    const evilLane = {
      ...firstLane,
      repo_name: "evil\x1b[31mrepo\x1b[0m",
      slug: "branch\x1b]0;pwned\x07slug",
      states: [
        {
          name: "db",
          driver: "postgres" as const,
          summary: "pg:ok\x1b[2Jclear",
        },
      ],
    };
    const snapshot: ControlTowerSnapshot = {
      ...base,
      repos: [{ ...firstRepo, repo_name: evilLane.repo_name, lanes: [evilLane] }],
      lanes: [evilLane],
      recent_requests: [
        {
          ts: "2026-12-04T07:29:59.000Z",
          workspace_id: evilLane.workspace_id,
          slug: evilLane.slug,
          service: "web",
          method: "GET",
          pathname: "/safe/\x1b[31mred\x1b[0m",
          status: 200,
          duration_ms: 4,
          protocol: "http",
        },
      ],
    };

    const output = renderTopFrame(snapshot, { color: false, width: 120 });
    expect(output).not.toContain("\x1b");
    expect(output).toContain("evilrepo/branchslug");
    expect(output).toContain("/safe/red");
  });
});

describe("runTopInteractive", () => {
  it("enters alt screen, handles r/a/q keys, and unconditionally restores terminal state", async () => {
    const stdin = new MockTtyStdin();
    const stdout = new MockTtyStdout();
    const chunks: string[] = [];
    const scopeCalls: boolean[] = [];

    const base = makeSampleSnapshot();
    const baseWithLanes: ControlTowerSnapshot = {
      ...base,
      lanes: base.repos.flatMap((r) => r.lanes),
    };

    const runPromise = runTopInteractive({
      intervalMs: 60_000,
      initialRepoOnly: false,
      color: true,
      writeStdout: (c) => chunks.push(c),
      stdin,
      stdout,
      registerSignals: false,
      collectSnapshot: async (repoOnly) => {
        scopeCalls.push(repoOnly);
        return { ...baseWithLanes, scope: repoOnly ? "repo" : "all" };
      },
    });

    // Wait a tick for initial frame paint
    await new Promise((r) => setTimeout(r, 20));
    expect(stdin.isRaw).toBe(true);
    expect(chunks[0]).toBe(`${ANSI_ENTER_ALT_SCREEN}${ANSI_HIDE_CURSOR}`);

    // Trigger immediate refresh (`r`) and scope toggle (`a`)
    stdin.emit("data", "r");
    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "a");
    await new Promise((r) => setTimeout(r, 20));

    // Quit with `q`
    stdin.emit("data", "q");
    await runPromise;

    expect(scopeCalls).toEqual([false, false, true]);
    expect(stdin.isRaw).toBe(false);
    expect(stdin.rawModeHistory).toEqual([true, false]);
    expect(chunks[chunks.length - 1]).toBe(`${ANSI_SHOW_CURSOR}${ANSI_LEAVE_ALT_SCREEN}`);
  });

  it("restores terminal state on Ctrl+C (\\x03) as well", async () => {
    const stdin = new MockTtyStdin();
    const stdout = new MockTtyStdout();
    const chunks: string[] = [];
    const base = makeSampleSnapshot();

    const runPromise = runTopInteractive({
      intervalMs: 60_000,
      initialRepoOnly: false,
      color: false,
      writeStdout: (c) => chunks.push(c),
      stdin,
      stdout,
      registerSignals: false,
      collectSnapshot: async () => ({ ...base, lanes: [] }),
    });

    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "\x03");
    await runPromise;

    expect(stdin.isRaw).toBe(false);
    expect(chunks[0]).toBe(`${ANSI_ENTER_ALT_SCREEN}${ANSI_HIDE_CURSOR}`);
    expect(chunks[chunks.length - 1]).toBe(`${ANSI_SHOW_CURSOR}${ANSI_LEAVE_ALT_SCREEN}`);
  });

  it("ignores ANSI arrow and function key escape sequences (\\x1b[A, \\x1bOQ, \\x1bOR) while honoring standalone a/r/q", async () => {
    const stdin = new MockTtyStdin();
    const stdout = new MockTtyStdout();
    const chunks: string[] = [];
    const scopeCalls: boolean[] = [];
    const base = makeSampleSnapshot();
    let settled = false;

    const runPromise = runTopInteractive({
      intervalMs: 60_000,
      initialRepoOnly: false,
      color: false,
      writeStdout: (c) => chunks.push(c),
      stdin,
      stdout,
      registerSignals: false,
      collectSnapshot: async (repoOnly) => {
        scopeCalls.push(repoOnly);
        return { ...base, scope: repoOnly ? "repo" : "all", lanes: [] };
      },
    }).finally(() => {
      settled = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(scopeCalls).toEqual([false]);

    // Arrow Up (\x1b[A), F2 (\x1bOQ), F3 (\x1bOR), modified arrow (\x1b[1;5A), Alt+q (\x1bq)
    stdin.emit("data", "\x1b[A");
    stdin.emit("data", "\x1bOQ");
    stdin.emit("data", "\x1bOR");
    stdin.emit("data", "\x1b[1;5A");
    stdin.emit("data", "\x1bq");
    await new Promise((r) => setTimeout(r, 30));

    // None of the escape sequences should have toggled scope, refreshed, or exited.
    expect(settled).toBe(false);
    expect(scopeCalls).toEqual([false]);

    // Standalone hotkeys still work normally.
    stdin.emit("data", "r");
    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "a");
    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "q");
    await runPromise;

    expect(settled).toBe(true);
    expect(scopeCalls).toEqual([false, false, true]);
    expect(stdin.isRaw).toBe(false);
    expect(chunks[chunks.length - 1]).toBe(`${ANSI_SHOW_CURSOR}${ANSI_LEAVE_ALT_SCREEN}`);
  });

  it("supports v0.4 hotkeys: ↑/↓/j/k selection, l/Enter redacted log expansion, and d/g y/N confirmations", async () => {
    const stdin = new MockTtyStdin();
    const stdout = new MockTtyStdout();
    const chunks: string[] = [];
    const stoppedSlugs: string[] = [];
    const gcScopes: boolean[] = [];
    const readLogSlugs: string[] = [];

    const base = makeSampleSnapshot();
    const baseWithLanes: ControlTowerSnapshot = {
      ...base,
      lanes: base.repos.flatMap((r) => r.lanes),
    };

    const runPromise = runTopInteractive({
      intervalMs: 60_000,
      initialRepoOnly: false,
      color: false,
      writeStdout: (c) => chunks.push(c),
      stdin,
      stdout,
      registerSignals: false,
      collectSnapshot: async (repoOnly) => ({ ...baseWithLanes, scope: repoOnly ? "repo" : "all" }),
      readLaneLogs: async (lane) => {
        readLogSlugs.push(lane.slug);
        return {
          procId: "proc-12345678",
          lines: [
            "boot ok",
            "DATABASE_URL=postgres://user:TopSecretPass@db.local:5432/app",
            "token sk-proj-TopLogSecret123456789",
            "safe-prefix\x1b]52;c;cHduZWQ=\x07\x1b[2J-safe-suffix",
          ],
        };
      },
      stopLane: async (lane) => {
        stoppedSlugs.push(lane.slug);
        return { message: `Stopped lane "${lane.slug}"` };
      },
      runGcAction: async (repoOnly) => {
        gcScopes.push(repoOnly);
        return { message: "GC reclaimed 1 orphan(s)" };
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    // Initial selection is lane 0 (`feat-top`). Move down via Arrow Down (`\x1b[B`) -> lane 1 (`paused-branch`).
    stdin.emit("data", "\x1b[B");
    await new Promise((r) => setTimeout(r, 20));
    expect(chunks[chunks.length - 1]).toContain(" › ○  demo/paused-branch");

    // Move down via `j` -> lane 2 (`deleted-wt`), then up via `k` -> lane 1 (`paused-branch`).
    stdin.emit("data", "j");
    await new Promise((r) => setTimeout(r, 20));
    expect(chunks[chunks.length - 1]).toContain(" › ✕  demo/deleted-wt");
    stdin.emit("data", "k");
    await new Promise((r) => setTimeout(r, 20));
    expect(chunks[chunks.length - 1]).toContain(" › ○  demo/paused-branch");

    // Toggle log expansion with `l` -> expands fixed 10-line redacted log pane for `paused-branch`.
    stdin.emit("data", "l");
    await new Promise((r) => setTimeout(r, 20));
    const logExpandedFrame = chunks[chunks.length - 1] ?? "";
    expect(readLogSlugs).toEqual(["paused-branch"]);
    expect(logExpandedFrame).toContain("── logs · paused-branch · proc-123");
    expect(logExpandedFrame).toContain("postgres://***:***@db.local:5432/app");
    expect(logExpandedFrame).not.toContain("TopSecretPass");
    expect(logExpandedFrame).not.toContain("sk-proj-TopLogSecret123456789");
    // P2-1: OSC 52 & non-SGR CSI control sequences must be stripped completely from expanded logs.
    expect(logExpandedFrame).toContain("safe-prefix-safe-suffix");
    expect(logExpandedFrame).not.toContain("52;c;");
    expect(logExpandedFrame).not.toContain("cHduZWQ=");

    // Collapse logs via Enter (`\r`).
    stdin.emit("data", "\r");
    await new Promise((r) => setTimeout(r, 20));
    expect(chunks[chunks.length - 1]).not.toContain("── logs · paused-branch");

    // `d` replaces bottom legend bar in-place with confirmation prompt; `n` cancels without stopping.
    const preConfirmLines = (chunks[chunks.length - 1] ?? "").split("\n").length;
    stdin.emit("data", "d");
    await new Promise((r) => setTimeout(r, 20));
    const confirmDownFrame = chunks[chunks.length - 1] ?? "";
    expect(confirmDownFrame.split("\n").length).toBe(preConfirmLines);
    expect(confirmDownFrame).toContain("Stop paused-branch?");
    expect(confirmDownFrame).toContain("[y/N]");
    stdin.emit("data", "n");
    await new Promise((r) => setTimeout(r, 20));
    expect(stoppedSlugs).toEqual([]);

    // `d` then `y` executes zero-zombie stopLane for selected lane.
    stdin.emit("data", "d");
    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "y");
    await new Promise((r) => setTimeout(r, 30));
    expect(stoppedSlugs).toEqual(["paused-branch"]);

    // `g` shows in-place GC confirmation; `n` cancels; `g` then `y` executes GC.
    stdin.emit("data", "g");
    await new Promise((r) => setTimeout(r, 20));
    expect(chunks[chunks.length - 1]).toContain("Reclaim 1 orphan (all repos)?");
    expect(chunks[chunks.length - 1]).toContain("[y/N]");
    stdin.emit("data", "n");
    await new Promise((r) => setTimeout(r, 20));
    expect(gcScopes).toEqual([]);

    stdin.emit("data", "g");
    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "y");
    await new Promise((r) => setTimeout(r, 30));
    expect(gcScopes).toEqual([false]);

    stdin.emit("data", "q");
    await runPromise;
    expect(stdin.isRaw).toBe(false);
    expect(chunks[chunks.length - 1]).toBe(`${ANSI_SHOW_CURSOR}${ANSI_LEAVE_ALT_SCREEN}`);
  });

  it("displays (primary: databases preserved) in the stop confirmation bar when selected lane is primary", async () => {
    const stdin = new MockTtyStdin();
    const stdout = new MockTtyStdout();
    const chunks: string[] = [];
    const base = makeSampleSnapshot();
    const primaryLane = base.repos[0]?.lanes[0];
    if (!primaryLane) {
      throw new Error("Expected primary sample lane");
    }
    const primarySnapshot: ControlTowerSnapshot = {
      ...base,
      lanes: [{ ...primaryLane, is_primary: true }],
    };

    const runPromise = runTopInteractive({
      intervalMs: 60_000,
      initialRepoOnly: false,
      color: false,
      writeStdout: (c) => chunks.push(c),
      stdin,
      stdout,
      registerSignals: false,
      collectSnapshot: async () => primarySnapshot,
    });

    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "d");
    await new Promise((r) => setTimeout(r, 20));
    expect(chunks[chunks.length - 1]).toContain(`Stop ${primaryLane.slug}?`);
    expect(chunks[chunks.length - 1]).toContain("(primary: databases preserved)");
    expect(chunks[chunks.length - 1]).toContain("[y/N]");

    stdin.emit("data", "n");
    await new Promise((r) => setTimeout(r, 20));
    stdin.emit("data", "q");
    await runPromise;
  });
});

describe("collectControlTowerSnapshot & wtlane top CLI validation", () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("is strictly read-only when stateDir does not exist and handles empty registry", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wtlane-top-ro-"));
    tmpDirs.push(tmpRoot);
    const nonExistentStateDir = path.join(tmpRoot, "does-not-exist-state");
    const nonExistentConfigDir = path.join(tmpRoot, "does-not-exist-config");

    const snapshot = await collectControlTowerSnapshot({
      cwd: tmpRoot,
      stateDir: nonExistentStateDir,
      configDir: nonExistentConfigDir,
      env: { PATH: process.env.PATH ?? "" },
    });

    expect(snapshot.lanes).toEqual([]);
    expect(snapshot.repos).toEqual([]);
    expect(snapshot.summary).toEqual({
      active_lanes: 0,
      stopped_lanes: 0,
      orphaned_lanes: 0,
      listening_ports: 0,
      total_requests_60s: 0,
    });
    expect(snapshot.proxy.telemetry_available).toBe(false);
    expect(snapshot.recent_requests).toEqual([]);

    // Confirm stateDir was NOT created by the read-only snapshot call.
    await expect(access(nonExistentStateDir)).rejects.toThrow();
  });

  it("rejects --interval < 500 in both plain and --json modes with non-zero exit code", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wtlane-top-cli-"));
    tmpDirs.push(tmpRoot);

    let stderr = "";
    let exitCode = -1;
    const prog1 = createProgram({
      cwd: tmpRoot,
      stateDir: path.join(tmpRoot, "state"),
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
      onExitCode: (c) => {
        exitCode = c;
      },
    });
    await prog1.parseAsync(["node", "wtlane", "top", "--interval", "250", "--once"]);
    expect(exitCode).toBe(EXIT_ERROR);
    expect(stderr).toContain("500");

    let jsonOut = "";
    exitCode = -1;
    const prog2 = createProgram({
      cwd: tmpRoot,
      stateDir: path.join(tmpRoot, "state"),
      stdout: (s) => {
        jsonOut += s;
      },
      stderr: () => {},
      onExitCode: (c) => {
        exitCode = c;
      },
    });
    await prog2.parseAsync(["node", "wtlane", "top", "--interval", "100", "--json"]);
    expect(exitCode).toBe(EXIT_ERROR);
    const envelope = JSON.parse(jsonOut) as {
      ok: boolean;
      command: string;
      error: { code: string };
    };
    expect(envelope.ok).toBe(false);
    expect(envelope.command).toBe("top");
    expect(envelope.error.code).toBe("INVALID_ARGUMENT");
  });

  it("errors cleanly when --repo is passed outside a git repository", async () => {
    const nonGitDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-top-nongit-"));
    tmpDirs.push(nonGitDir);

    let stderr = "";
    let exitCode = -1;
    const program = createProgram({
      cwd: nonGitDir,
      stateDir: path.join(nonGitDir, "state"),
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
      onExitCode: (c) => {
        exitCode = c;
      },
    });
    await program.parseAsync(["node", "wtlane", "top", "--repo", "--once"]);
    expect(exitCode).toBe(EXIT_ERROR);
    expect(stderr).toMatch(/not inside a git repository/i);
  });

  it("degrades to single-shot snapshot in non-TTY / --once / --json with standard JSON envelope", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wtlane-top-deg-"));
    tmpDirs.push(tmpRoot);
    const stateDir = path.join(tmpRoot, "state");

    const fakeRegistry: Registry = {
      version: 1,
      updated_at: "2026-12-04T07:00:00.000Z",
      workspaces: {
        ["d".repeat(64)]: {
          workspace_id: "d".repeat(64),
          repo_common_dir: path.join(tmpRoot, "missing-repo", ".git"),
          worktree_path: path.join(tmpRoot, "missing-repo-wt"),
          slug: "gone-lane",
          state: "active",
          slot: 0,
          ports: { web: 14999 },
          resources: {},
          routes: {},
          config_source: "zero-config",
          artifact_storage: "state-dir",
          updated_at: "2026-12-04T07:00:00.000Z",
        },
      },
    };
    await writeRegistry(fakeRegistry, { stateDir });

    let plainOut = "";
    let exitCode = -1;
    const progPlain = createProgram({
      cwd: tmpRoot,
      stateDir,
      env: { PATH: process.env.PATH ?? "" },
      stdout: (s) => {
        plainOut += s;
      },
      stderr: () => {},
      onExitCode: (c) => {
        exitCode = c;
      },
    });
    await progPlain.parseAsync(["node", "wtlane", "top"]);
    expect(exitCode).toBe(EXIT_OK);
    expect(plainOut).not.toContain(ANSI_ENTER_ALT_SCREEN);
    expect(plainOut).toContain("gone-lane");
    expect(plainOut).toContain("orphaned");

    let jsonOut = "";
    exitCode = -1;
    const progJson = createProgram({
      cwd: tmpRoot,
      stateDir,
      env: { PATH: process.env.PATH ?? "" },
      stdout: (s) => {
        jsonOut += s;
      },
      stderr: () => {},
      onExitCode: (c) => {
        exitCode = c;
      },
    });
    await progJson.parseAsync(["node", "wtlane", "top", "--json"]);
    expect(exitCode).toBe(EXIT_OK);
    const envelope = JSON.parse(jsonOut) as {
      ok: boolean;
      command: string;
      data: ControlTowerSnapshot;
      error: null;
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("top");
    expect(envelope.error).toBeNull();
    expect(envelope.data.summary.orphaned_lanes).toBe(1);
    expect(envelope.data.lanes[0]?.slug).toBe("gone-lane");
    expect(envelope.data.lanes[0]?.status).toBe("orphaned");
  });

  it("reflects primary_fuse_protected: false when worktree wtlane.toml disables protect_main_db", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wtlane-top-fuse-"));
    tmpDirs.push(tmpRoot);
    const stateDir = path.join(tmpRoot, "state");
    const wtDir = path.join(tmpRoot, "wt-unprotected");
    await mkdtemp(path.join(tmpRoot, "dummy-"));
    await writeFile(
      path.join(tmpRoot, "wtlane.toml"),
      `version = 1\n[project]\nname = "demo"\n[env]\nprotect_main_db = false\n`,
      "utf8",
    );

    const fakeRegistry: Registry = {
      version: 1,
      updated_at: "2026-12-04T07:00:00.000Z",
      workspaces: {
        ["e".repeat(64)]: {
          workspace_id: "e".repeat(64),
          repo_common_dir: path.join(tmpRoot, ".git"),
          worktree_path: tmpRoot,
          slug: "unprotected",
          state: "active",
          slot: 0,
          ports: {},
          resources: {},
          routes: {},
          config_source: "repo",
          artifact_storage: "worktree",
          updated_at: "2026-12-04T07:00:00.000Z",
        },
      },
    };
    await writeRegistry(fakeRegistry, { stateDir });
    void wtDir;

    const snap = await collectControlTowerSnapshot({
      cwd: tmpRoot,
      stateDir,
      probePorts: false,
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(snap.lanes).toHaveLength(1);
    expect(snap.lanes[0]?.primary_fuse_protected).toBe(false);
  });

  it("does not leak recent_requests from another repo sharing the same slug when repoOnly is true", async () => {
    const tmpRootRaw = await mkdtemp(path.join(os.tmpdir(), "wtlane-top-slug-iso-"));
    const tmpRoot = await realpath(tmpRootRaw);
    tmpDirs.push(tmpRoot);

    const stateDir = path.join(tmpRoot, "state");
    const repoA = path.join(tmpRoot, "repo-a");
    const repoB = path.join(tmpRoot, "repo-b");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoA });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoB });

    const commonA = await realpath(path.join(repoA, ".git"));
    const commonB = await realpath(path.join(repoB, ".git"));
    const wsIdA = computeWorkspaceId(commonA, repoA);
    const wsIdB = computeWorkspaceId(commonB, repoB);

    const now = "2026-12-04T07:50:00.000Z";
    const registry: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        [wsIdA]: {
          workspace_id: wsIdA,
          repo_common_dir: commonA,
          worktree_path: repoA,
          slug: "shared-slug",
          state: "active",
          slot: 0,
          ports: {},
          resources: {},
          routes: {},
          config_source: "zero-config",
          artifact_storage: "state-dir",
          updated_at: now,
        },
        [wsIdB]: {
          workspace_id: wsIdB,
          repo_common_dir: commonB,
          worktree_path: repoB,
          slug: "shared-slug",
          state: "active",
          slot: 1,
          ports: {},
          resources: {},
          routes: {},
          config_source: "zero-config",
          artifact_storage: "state-dir",
          updated_at: now,
        },
      },
    };
    await writeRegistry(registry, { stateDir });

    const mockTelemetry: ProxyTelemetrySnapshot = {
      started_at: now,
      total_requests_60s: 2,
      per_lane_counts_60s: {
        [wsIdA]: 1,
        [wsIdB]: 1,
      },
      recent: [
        {
          ts: "2026-12-04T07:50:02.000Z",
          workspace_id: wsIdB,
          slug: "shared-slug",
          service: "web",
          method: "GET",
          pathname: "/from-repo-b",
          status: 200,
          duration_ms: 4,
          protocol: "http",
        },
        {
          ts: "2026-12-04T07:50:01.000Z",
          workspace_id: wsIdA,
          slug: "shared-slug",
          service: "web",
          method: "GET",
          pathname: "/from-repo-a",
          status: 200,
          duration_ms: 3,
          protocol: "http",
        },
      ],
    };

    class StubBuiltinBackend extends BuiltinProxyBackend {
      override async status() {
        return {
          kind: "builtin" as const,
          running: true,
          protocol: "http" as const,
          port: 1355,
          activeRoutes: 2,
          uptimeMs: 1000,
        };
      }
      override async getTelemetry() {
        return mockTelemetry;
      }
    }

    const proxyManager = new ProxyManager({ builtin: new StubBuiltinBackend() });

    const snap = await collectControlTowerSnapshot({
      cwd: repoA,
      repoOnly: true,
      probePorts: false,
      stateDir,
      env: { PATH: process.env.PATH ?? "" },
      proxyManager,
    });

    expect(snap.lanes).toHaveLength(1);
    expect(snap.lanes[0]?.workspace_id).toBe(wsIdA);
    expect(snap.recent_requests).toHaveLength(1);
    expect(snap.recent_requests[0]?.workspace_id).toBe(wsIdA);
    expect(snap.recent_requests[0]?.pathname).toBe("/from-repo-a");
    expect(snap.summary.total_requests_60s).toBe(1);
  });
});
