import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram, EXIT_OK } from "../../src/cli/program.js";
import { ANSI_ENTER_ALT_SCREEN } from "../../src/cli/top.js";
import { runUp } from "../../src/core/orchestrator.js";
import {
  BuiltinProxyBackend,
  type RunningProxyDaemon,
  startProxyDaemon,
} from "../../src/proxy/index.js";
import type { ControlTowerSnapshot } from "../../src/ui/snapshot.js";

const execFileAsync = promisify(execFile);

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd, encoding: "utf8" });
  return stdout.trim();
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen({ host: "127.0.0.1", port: 0 }, () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function startHttpServerOnPort(port: number): Promise<{ close(): Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, () => resolve());
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sendProxiedHttpRequest(options: {
  readonly proxyPort: number;
  readonly hostHeader: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.proxyPort,
        method: "GET",
        path: options.path,
        headers: {
          Host: options.hostHeader,
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("wtlane top end-to-end integration", () => {
  const tempDirs: string[] = [];
  const servers: Array<{ close(): Promise<void> }> = [];
  const daemons: RunningProxyDaemon[] = [];
  const stateDirsToStop: string[] = [];
  const backend = new BuiltinProxyBackend();

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
      await daemon.shutdown("test cleanup").catch(() => {});
    }
    for (const stateDir of stateDirsToStop.splice(0)) {
      await backend.stop({ stateDir }).catch(() => {});
    }
    for (const srv of servers.splice(0)) {
      await srv.close().catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("probes real listening worktree ports, aggregates live sanitized proxy telemetry, and renders wtlane top --once / --json", async () => {
    const rootRaw = await mkdtemp(path.join("/tmp", "wtl-top-"));
    const rootDir = await realpath(rootRaw);
    tempDirs.push(rootDir);

    const stateDir = path.join(rootDir, "st");
    const configDir = path.join(rootDir, "cfg");
    const repoDir = path.join(rootDir, "demo-app");
    const linkedWtDir = path.join(rootDir, "demo-app-feat");
    await mkdir(repoDir, { recursive: true });
    await mkdir(configDir, { recursive: true });

    await git(["init", "-b", "main"], repoDir);
    await git(["config", "user.name", "Test User"], repoDir);
    await git(["config", "user.email", "test@example.com"], repoDir);

    const proxyPort = await allocateFreePort();

    await writeFile(
      path.join(repoDir, ".env"),
      "DATABASE_URL=postgres://admin:super_secret_db_pw@127.0.0.1:5432/demo_main\n",
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      [
        "version = 1",
        "",
        "[project]",
        'name = "demo-app"',
        "",
        "[ports]",
        "pool = [17100, 17199]",
        "slot_size = 10",
        "",
        "[ports.services]",
        "web = 0",
        "api = 1",
        "",
        "[proxy]",
        'mode = "builtin"',
        `port = ${proxyPort}`,
        'domain = "localhost"',
        "",
        "[routes.web]",
        'port_ref = "web"',
        'subdomain = "{{slug}}"',
        'path = "/"',
        "",
        "[state.localdb]",
        'driver = "sqlite"',
        'mode = "empty"',
        'target = ".wtlane/local.sqlite"',
        "",
        "[env]",
        'output_mode = "file"',
        'target = ".env.local"',
        "protect_main_db = true",
        "",
        "[env.vars]",
        'DATABASE_URL = "sqlite://{{state.localdb.path}}"',
        'WEB_PORT = "{{ports.web}}"',
        "",
      ].join("\n"),
      "utf8",
    );

    await git(["add", "wtlane.toml"], repoDir);
    await git(["commit", "-m", "init"], repoDir);
    await git(["worktree", "add", "-b", "feat/dashboard", linkedWtDir], repoDir);

    const testEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
    };

    // Start built-in proxy daemon in-process so we control cleanup deterministically
    const daemon = await startProxyDaemon({
      stateDir,
      port: proxyPort,
      registerSignalHandlers: false,
    });
    daemons.push(daemon);
    stateDirsToStop.push(stateDir);

    const upResult = await runUp({
      worktreePath: linkedWtDir,
      registry: { stateDir, env: testEnv },
      env: testEnv,
    });
    const webPort = upResult.ports.web;
    const apiPort = upResult.ports.api;
    expect(typeof webPort).toBe("number");
    expect(typeof apiPort).toBe("number");

    if (webPort === undefined || apiPort === undefined) {
      throw new Error("Expected web and api ports to be allocated");
    }

    // Start a real HTTP listener ONLY on `webPort` (leaving `apiPort` closed)
    const webServer = await startHttpServerOnPort(webPort);
    servers.push(webServer);

    // Send a proxied request carrying secrets through the built-in proxy
    const proxiedStatus = await sendProxiedHttpRequest({
      proxyPort: daemon.port,
      hostHeader: `${upResult.slug}.localhost:${daemon.port}`,
      path: "/health?token=secret_top_token&password=secret_top_pw",
      headers: {
        Authorization: "Bearer super_secret_bearer",
        Cookie: "session=secret_cookie_val",
      },
    });
    expect(proxiedStatus).toBe(200);

    // 1. Run `wtlane top --once --json`
    let jsonStdout = "";
    let jsonStderr = "";
    let exitCode = -1;
    const progJson = createProgram({
      cwd: linkedWtDir,
      stateDir,
      env: testEnv,
      stdout: (m) => {
        jsonStdout += m;
      },
      stderr: (m) => {
        jsonStderr += m;
      },
      onExitCode: (c) => {
        exitCode = c;
      },
    });
    await progJson.parseAsync(["node", "wtlane", "top", "--once", "--json"]);
    expect(exitCode).toBe(EXIT_OK);
    expect(jsonStderr).toBe("");

    // Ensure zero credential leakage anywhere in JSON output
    for (const secret of [
      "super_secret_db_pw",
      "secret_top_token",
      "secret_top_pw",
      "super_secret_bearer",
      "secret_cookie_val",
    ]) {
      expect(jsonStdout).not.toContain(secret);
    }

    const envelope = JSON.parse(jsonStdout) as {
      ok: boolean;
      command: string;
      workspace: { slug: string } | null;
      data: ControlTowerSnapshot;
      error: null;
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("top");
    expect(envelope.error).toBeNull();
    expect(envelope.workspace?.slug).toBe(upResult.slug);

    const snap = envelope.data;
    expect(snap.summary.active_lanes).toBe(1);
    expect(snap.summary.stopped_lanes).toBe(0);
    expect(snap.summary.orphaned_lanes).toBe(0);
    expect(snap.summary.listening_ports).toBe(1);
    expect(snap.summary.total_requests_60s).toBeGreaterThanOrEqual(1);
    expect(snap.proxy.backend).toBe("builtin");
    expect(snap.proxy.running).toBe(true);
    expect(snap.proxy.telemetry_available).toBe(true);

    expect(snap.lanes).toHaveLength(1);
    const lane = snap.lanes[0];
    if (!lane) {
      throw new Error("Expected one lane in snapshot");
    }
    expect(lane.slug).toBe(upResult.slug);
    expect(lane.status).toBe("active");
    expect(lane.primary_fuse_protected).toBe(true);
    expect(lane.requests_60s).toBeGreaterThanOrEqual(1);
    expect(lane.states).toHaveLength(1);
    expect(lane.states[0]?.driver).toBe("sqlite");

    const webPortInfo = lane.ports.find((p) => p.service === "web");
    const apiPortInfo = lane.ports.find((p) => p.service === "api");
    expect(webPortInfo?.listening).toBe(true);
    expect(typeof webPortInfo?.latency_ms).toBe("number");
    expect(apiPortInfo?.listening).toBe(false);
    expect(apiPortInfo?.latency_ms).toBeNull();

    expect(snap.recent_requests.length).toBeGreaterThanOrEqual(1);
    expect(snap.recent_requests[0]?.pathname).toBe("/health");
    expect(snap.recent_requests[0]?.protocol).toBe("http");
    expect(snap.recent_requests[0]?.status).toBe(200);

    // 2. Run `wtlane top --once --repo` in human-readable mode
    let plainStdout = "";
    exitCode = -1;
    const progPlain = createProgram({
      cwd: linkedWtDir,
      stateDir,
      env: testEnv,
      stdout: (m) => {
        plainStdout += m;
      },
      stderr: () => {},
      onExitCode: (c) => {
        exitCode = c;
      },
    });
    await progPlain.parseAsync(["node", "wtlane", "top", "--once", "--repo"]);
    expect(exitCode).toBe(EXIT_OK);
    expect(plainStdout).not.toContain(ANSI_ENTER_ALT_SCREEN);
    expect(plainStdout).toContain("scope: repo: demo-app");
    expect(plainStdout).toContain(`◌web:${webPort} ext`);
    expect(plainStdout).toContain(`api:${apiPort}○`);
    expect(plainStdout).toContain("/health");
    expect(plainStdout).not.toContain("secret_top_token");
    expect(plainStdout).not.toContain("super_secret_db_pw");
  });
});
