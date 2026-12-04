import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram, EXIT_OK } from "../../src/cli/program.js";
import { isProcessAlive, readRegistry, runUp, writeRegistry } from "../../src/core/index.js";
import {
  BuiltinProxyBackend,
  BuiltinProxyServer,
  buildRouteTableFromRegistry,
  queryBuiltinProxyHealth,
} from "../../src/proxy/index.js";
import {
  type RunningStandaloneUiServer,
  readUiPidMetadata,
  startStandaloneUiServer,
  stopStandaloneUiServer,
} from "../../src/ui/index.js";
import { resolveProxySockPath, resolveUiPidPath } from "../../src/utils/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function allocateFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen({ host, port: 0 }, () => {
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

function sendHttp(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers ?? {},
        setHost: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function extractCsrfTokenFromHtml(html: string): string {
  const match = /<meta name="wtlane-csrf" content="([a-f0-9]{64})">/i.exec(html);
  if (!match?.[1]) {
    throw new Error("Could not find <meta name='wtlane-csrf'> in Control Tower HTML");
  }
  return match[1];
}

async function runCliJson(
  args: string[],
  options: {
    readonly cwd: string;
    readonly stateDir: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<{
  readonly exitCode: number;
  readonly envelope: Record<string, unknown>;
  readonly stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  let exitCode = -1;
  const program = createProgram({
    cwd: options.cwd,
    stateDir: options.stateDir,
    env: options.env ?? process.env,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    onExitCode: (code) => {
      exitCode = code;
    },
  });
  await program.parseAsync(["node", "wtlane", ...args]);
  return {
    exitCode,
    envelope: JSON.parse(stdout) as Record<string, unknown>,
    stderr,
  };
}

async function createMockPortlessShim(options: {
  readonly binDir: string;
  readonly logFile: string;
  readonly proxyPort: number;
  readonly failAlias?: boolean;
}): Promise<string> {
  const shimPath = path.join(options.binDir, "portless");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(options.logFile)}, JSON.stringify(args) + "\\n");

if (args[0] === "--help") {
  console.log("portless mock\\nCommands:\\n  proxy  manage proxy\\n  alias  manage aliases\\n");
  process.exit(0);
}
if (args[0] === "proxy" && args[1] === "status") {
  console.log(JSON.stringify({ running: true, protocol: "http", port: ${options.proxyPort}, pid: process.pid }));
  process.exit(0);
}
if (args[0] === "proxy" && args[1] === "start") {
  console.log(JSON.stringify({ running: true, protocol: "http", port: ${options.proxyPort}, pid: process.pid }));
  process.exit(0);
}
if (args[0] === "alias" && args[1] === "--remove") {
  console.log("removed " + (args[2] || ""));
  process.exit(0);
}
if (args[0] === "alias") {
  if (${options.failAlias ? "true" : "false"}) {
    console.error("mock portless alias failure: daemon rejected alias");
    process.exit(1);
  }
  console.log("aliased " + args.join(" "));
  process.exit(0);
}
process.exit(0);
`;
  await writeFile(shimPath, script, { mode: 0o755 });
  await chmod(shimPath, 0o755);
  return shimPath;
}

describe("Control Tower integration: reserved host, authenticated APIs, and 3 hosting modes", () => {
  const tempDirs: string[] = [];
  const stateDirsToStop: string[] = [];
  const standaloneServers: RunningStandaloneUiServer[] = [];
  const builtinServers: BuiltinProxyServer[] = [];
  const upstreamServers: http.Server[] = [];

  afterEach(async () => {
    for (const srv of standaloneServers.splice(0)) {
      await srv.shutdown("test-cleanup");
    }
    for (const srv of builtinServers.splice(0)) {
      await srv.closeGracefully(500);
    }
    for (const srv of upstreamServers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    const builtinBackend = new BuiltinProxyBackend();
    for (const stateDir of stateDirsToStop.splice(0)) {
      await stopStandaloneUiServer({ stateDir }).catch(() => {});
      await builtinBackend.stop({ stateDir }).catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeShortTempDir(prefix: string): Promise<string> {
    // Keep path under /tmp so macOS Unix socket sun_path stays well under 103 bytes.
    const dir = await mkdtemp(path.join("/tmp", prefix));
    tempDirs.push(dir);
    return realpath(dir);
  }

  it("protects wtlane.localhost by rewriting colliding business routes to wtlane-<hash4>.localhost and routing wtlane.localhost directly to the embedded Control Tower", async () => {
    const root = await makeShortTempDir("wtl-resv-");
    const stateDir = path.join(root, "st");
    const repoDir = path.join(root, "wtlane");
    stateDirsToStop.push(stateDir);
    await mkdir(repoDir, { recursive: true });

    await git(repoDir, ["init", "-b", "wtlane"]);
    await writeFile(path.join(repoDir, "README.md"), "# wtlane self-dev\n", "utf8");
    const proxyPort = await allocateFreePort();

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1

[project]
name = "wtlane"

[ports]
pool = [18000, 18999]
slot_size = 10

[ports.services]
web = 0

[env]
output_mode = "file"
target = ".env.wtlane"

[proxy]
mode = "builtin"
port = ${proxyPort}
domain = "localhost"

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`,
      "utf8",
    );
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.wtlane\n", "utf8");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    const upRes = await runUp({
      worktreePath: repoDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });

    const expectedHash4 = upRes.worktree.workspaceId.slice(0, 4);
    const expectedSubdomain = `wtlane-${expectedHash4}`;
    const expectedHostname = `${expectedSubdomain}.localhost`;

    expect(upRes.slug).toBe("wtlane");
    expect(upRes.routes.web?.subdomain).toBe(expectedSubdomain);
    expect(upRes.routes.web?.hostname).toBe(expectedHostname);
    expect(
      upRes.warnings.some((w) => w.includes("wtlane.localhost") && w.includes(expectedHostname)),
    ).toBe(true);

    // Start a real upstream server on the allocated web port.
    const webPort = upRes.ports.web;
    expect(webPort).toBeDefined();
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("business-wtlane-upstream");
    });
    upstreamServers.push(upstream);
    await new Promise<void>((resolve) =>
      upstream.listen({ host: "127.0.0.1", port: webPort }, resolve),
    );

    // Business traffic reaches the rewritten hostname `wtlane-<hash4>.localhost:<proxyPort>`.
    const bizRes = await sendHttp({
      port: proxyPort,
      method: "GET",
      path: "/hello?secret=do-not-log",
      headers: { Host: `${expectedHostname}:${proxyPort}` },
    });
    expect(bizRes.statusCode).toBe(200);
    expect(bizRes.body).toBe("business-wtlane-upstream");

    // `Host: wtlane.localhost:<proxyPort>` reaches the embedded Control Tower directly!
    const ctRoot = await sendHttp({
      port: proxyPort,
      method: "GET",
      path: "/",
      headers: { Host: `wtlane.localhost:${proxyPort}` },
    });
    expect(ctRoot.statusCode).toBe(200);
    expect(ctRoot.headers["content-type"]).toContain("text/html");
    expect(ctRoot.headers["x-frame-options"]).toBe("DENY");
    expect(ctRoot.headers["access-control-allow-origin"]).toBeUndefined();
    const csrfToken = extractCsrfTokenFromHtml(ctRoot.body);
    expect(csrfToken).toMatch(/^[a-f0-9]{64}$/);

    // Embedded Control Tower snapshot includes zero-IPC telemetry from the business request above
    // (and does NOT record the Control Tower's own requests as lane telemetry or leak query strings).
    const ctSnap = await sendHttp({
      port: proxyPort,
      method: "GET",
      path: "/api/snapshot",
      headers: { Host: `wtlane.localhost:${proxyPort}` },
    });
    expect(ctSnap.statusCode).toBe(200);
    expect(ctSnap.body).not.toContain("do-not-log");
    const snapJson = JSON.parse(ctSnap.body) as {
      proxy: { backend: string; running: boolean; telemetry_available: boolean };
      lanes: Array<{
        workspace_id: string;
        requests_60s: number;
        routes: Array<{ hostname: string }>;
      }>;
      recent_requests: Array<{ pathname: string }>;
    };
    expect(snapJson.proxy.backend).toBe("builtin");
    expect(snapJson.proxy.running).toBe(true);
    expect(snapJson.proxy.telemetry_available).toBe(true);
    const lane = snapJson.lanes.find((l) => l.workspace_id === upRes.worktree.workspaceId);
    expect(lane?.requests_60s).toBeGreaterThanOrEqual(1);
    expect(lane?.routes[0]?.hostname).toBe(expectedHostname);
    expect(snapJson.recent_requests.some((r) => r.pathname === "/hello")).toBe(true);

    // Defense-in-depth: even if registry.json is tampered with `host: "wtlane.localhost"`,
    // `buildRouteTableFromRegistry` strictly refuses to register it.
    const currentReg = await readRegistry({ stateDir });
    const tamperedReg = structuredClone(currentReg);
    const targetEntry = tamperedReg.workspaces[upRes.worktree.workspaceId];
    if (targetEntry?.routes.web) {
      targetEntry.routes.web.host = "wtlane.localhost";
    }
    const routeTable = buildRouteTableFromRegistry(tamperedReg);
    expect(routeTable.has("wtlane.localhost")).toBe(false);
  });

  it("executes authenticated doctor (read-only + 5s cache), down, gc/preview, and gc end-to-end with zero credential leakage", async () => {
    const root = await makeShortTempDir("wtl-e2e-");
    const stateDir = path.join(root, "st");
    const repoDir = path.join(root, "demo-app");
    const linkedDir = path.join(root, "wt-feature");
    const orphanDir = path.join(root, "wt-orphan");
    await mkdir(repoDir, { recursive: true });

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, ".env"),
      "DATABASE_URL=postgres://admin:TopSecretDbPass999@127.0.0.1:5432/prod_db\nAPI_SECRET=UltraSecretToken777\n",
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1

[project]
name = "demo-app"

[ports]
pool = [19000, 19499]
slot_size = 10

[ports.services]
web = 0

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"

[env.vars]
PORT = "{{ports.web}}"
DATABASE_URL = "sqlite://{{worktree.path}}/.wtlane/dev.sqlite"

[proxy]
mode = "off"
port = 1355
domain = "localhost"

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`,
      "utf8",
    );
    // Intentionally omit `.gitignore` to prove `POST /doctor` runs with `fix: false` (read-only).
    await git(repoDir, ["add", "wtlane.toml"]);
    await git(repoDir, ["commit", "-m", "init"]);

    await git(repoDir, ["worktree", "add", "-b", "feat/live", linkedDir]);
    await git(repoDir, ["worktree", "add", "-b", "feat/orphan", orphanDir]);

    const upLive = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });
    const upOrphan = await runUp({
      worktreePath: orphanDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });

    // Delete orphan worktree directory from disk to make it a genuine GC orphan.
    await rm(orphanDir, { recursive: true, force: true });

    const server = await startStandaloneUiServer({
      stateDir,
      port: 0,
      cwd: repoDir,
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
      registerSignalHandlers: false,
      handlerOverrides: {
        doctorCacheTtlMs: 5_000,
      },
    });
    standaloneServers.push(server);

    const hostHeader = `127.0.0.1:${server.port}`;
    const rootRes = await sendHttp({
      port: server.port,
      method: "GET",
      path: "/",
      headers: { Host: hostHeader },
    });
    expect(rootRes.statusCode).toBe(200);
    const csrfToken = extractCsrfTokenFromHtml(rootRes.body);
    const authHeaders = {
      Host: hostHeader,
      "Content-Type": "application/json",
      "Sec-Fetch-Site": "same-origin",
      Origin: `http://${hostHeader}`,
      "X-Wtlane-Token": csrfToken,
    };

    // 1. Snapshot + repo filter check & zero secret leakage
    const snapRes = await sendHttp({
      port: server.port,
      method: "GET",
      path: `/api/snapshot?repo=${encodeURIComponent(upLive.worktree.gitCommonDir)}`,
      headers: { Host: hostHeader },
    });
    expect(snapRes.statusCode).toBe(200);
    expect(snapRes.body).not.toContain("TopSecretDbPass999");
    expect(snapRes.body).not.toContain("UltraSecretToken777");
    const snapData = JSON.parse(snapRes.body) as {
      scope: string;
      lanes: Array<{ workspace_id: string }>;
    };
    expect(snapData.scope).toBe("repo");
    expect(snapData.lanes.map((l) => l.workspace_id)).toContain(upLive.worktree.workspaceId);

    // 2. POST /api/lanes/:workspaceId/doctor (strictly read-only + 5s cache)
    const doc1 = await sendHttp({
      port: server.port,
      method: "POST",
      path: `/api/lanes/${upLive.worktree.workspaceId}/doctor`,
      headers: authHeaders,
      body: "{}",
    });
    expect(doc1.statusCode).toBe(200);
    expect(doc1.body).not.toContain("TopSecretDbPass999");
    expect(doc1.body).not.toContain("UltraSecretToken777");
    const doc1Json = JSON.parse(doc1.body) as {
      ok: boolean;
      cached: boolean;
      checks: Array<{ id: string; fixed?: boolean }>;
    };
    expect(doc1Json.ok).toBe(true);
    expect(doc1Json.cached).toBe(false);
    expect(doc1Json.checks.every((c) => c.fixed !== true)).toBe(true);

    // Second doctor call within 5s hits in-memory cache.
    const doc2 = await sendHttp({
      port: server.port,
      method: "POST",
      path: `/api/lanes/${upLive.worktree.workspaceId}/doctor`,
      headers: authHeaders,
      body: "{}",
    });
    expect(doc2.statusCode).toBe(200);
    expect((JSON.parse(doc2.body) as { cached: boolean }).cached).toBe(true);

    // 3. POST /api/lanes/:workspaceId/down
    const downRes = await sendHttp({
      port: server.port,
      method: "POST",
      path: `/api/lanes/${upLive.worktree.workspaceId}/down`,
      headers: authHeaders,
      body: JSON.stringify({ keep_state: false }),
    });
    expect(downRes.statusCode).toBe(200);
    expect(downRes.body).not.toContain("TopSecretDbPass999");
    expect(downRes.body).not.toContain("UltraSecretToken777");
    const downJson = JSON.parse(downRes.body) as {
      ok: boolean;
      removed: boolean;
      workspace_state: string;
    };
    expect(downJson.ok).toBe(true);
    expect(downJson.removed).toBe(true);
    expect(downJson.workspace_state).toBe("removed");

    const regAfterDown = await readRegistry({ stateDir });
    expect(regAfterDown.workspaces[upLive.worktree.workspaceId]).toBeUndefined();

    // 4. GET /api/gc/preview -> lists orphan
    const gcPreview = await sendHttp({
      port: server.port,
      method: "GET",
      path: "/api/gc/preview",
      headers: { Host: hostHeader },
    });
    expect(gcPreview.statusCode).toBe(200);
    expect(gcPreview.body).not.toContain("TopSecretDbPass999");
    const previewJson = JSON.parse(gcPreview.body) as {
      ok: boolean;
      dry_run: boolean;
      orphan_count: number;
      orphans: Array<{ workspace_id: string }>;
    };
    expect(previewJson.ok).toBe(true);
    expect(previewJson.dry_run).toBe(true);
    expect(previewJson.orphan_count).toBe(1);
    expect(previewJson.orphans[0]?.workspace_id).toBe(upOrphan.worktree.workspaceId);

    // 5. POST /api/gc -> reclaims orphan
    const gcExec = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/api/gc",
      headers: authHeaders,
      body: "{}",
    });
    expect(gcExec.statusCode).toBe(200);
    expect(gcExec.body).not.toContain("TopSecretDbPass999");
    const gcJson = JSON.parse(gcExec.body) as {
      ok: boolean;
      dry_run: boolean;
      cleaned_count: number;
      cleaned_workspaces: Array<{ workspace_id: string }>;
    };
    expect(gcJson.ok).toBe(true);
    expect(gcJson.dry_run).toBe(false);
    expect(gcJson.cleaned_count).toBe(1);
    expect(gcJson.cleaned_workspaces[0]?.workspace_id).toBe(upOrphan.worktree.workspaceId);

    const regAfterGc = await readRegistry({ stateDir });
    expect(regAfterGc.workspaces[upOrphan.worktree.workspaceId]).toBeUndefined();
  });

  it("supports builtin hosting mode via `wtlane ui --no-open --json` and preserves the builtin proxy on `wtlane ui --stop --json`", async () => {
    const root = await makeShortTempDir("wtl-ui-bi-");
    const stateDir = path.join(root, "st");
    const repoDir = path.join(root, "app");
    stateDirsToStop.push(stateDir);
    await mkdir(repoDir, { recursive: true });

    const proxyPort = await allocateFreePort();
    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "bi-app"
[ports.services]
web = 0
[proxy]
mode = "builtin"
port = ${proxyPort}
domain = "localhost"
`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    const env = { ...process.env, WTLANE_STATE_DIR: stateDir };
    const startRes = await runCliJson(["ui", "--no-open", "--json"], {
      cwd: repoDir,
      stateDir,
      env,
    });
    expect(startRes.exitCode).toBe(EXIT_OK);
    expect(startRes.envelope.ok).toBe(true);
    const data = startRes.envelope.data as {
      url: string;
      host: string;
      port: number;
      hosting_mode: string;
      opened: boolean;
      pid: number;
    };
    expect(data.hosting_mode).toBe("builtin");
    expect(data.host).toBe("wtlane.localhost");
    expect(data.port).toBe(proxyPort);
    expect(data.url).toBe(`http://wtlane.localhost:${proxyPort}/`);
    expect(data.opened).toBe(false);
    expect(data.pid).toBeGreaterThan(0);

    // Control Tower is live on `wtlane.localhost:<proxyPort>`.
    const rootRes = await sendHttp({
      port: proxyPort,
      method: "GET",
      path: "/",
      headers: { Host: `wtlane.localhost:${proxyPort}` },
    });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.body).toContain('meta name="wtlane-csrf"');

    // `wtlane ui --stop --json` MUST NOT kill the built-in proxy daemon!
    const stopRes = await runCliJson(["ui", "--stop", "--json"], {
      cwd: repoDir,
      stateDir,
      env,
    });
    expect(stopRes.exitCode).toBe(EXIT_OK);
    expect(stopRes.envelope.ok).toBe(true);
    const stopData = stopRes.envelope.data as {
      stopped: boolean;
      builtin_proxy_preserved: boolean;
    };
    expect(stopData.stopped).toBe(false);
    expect(stopData.builtin_proxy_preserved).toBe(true);

    // Built-in proxy daemon is still alive and healthy!
    const health = await queryBuiltinProxyHealth(resolveProxySockPath({ stateDir }));
    expect(health).not.toBeNull();
    expect(health?.pid).toBe(data.pid);
    expect(isProcessAlive(data.pid)).toBe(true);
  });

  it("supports portless hosting mode (alias + --stop cleanup) and degrades gracefully to 127.0.0.1:<uiPort> when portless alias fails", async () => {
    const root = await makeShortTempDir("wtl-ui-pl-");
    const stateDir1 = path.join(root, "st1");
    const stateDir2 = path.join(root, "st2");
    const binDirOk = path.join(root, "bin-ok");
    const binDirFail = path.join(root, "bin-fail");
    const repoDir = path.join(root, "app");
    stateDirsToStop.push(stateDir1, stateDir2);

    await mkdir(binDirOk, { recursive: true });
    await mkdir(binDirFail, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const mockProxyPort = 1355;
    const okLog = path.join(root, "portless-ok.log");
    const failLog = path.join(root, "portless-fail.log");
    await createMockPortlessShim({
      binDir: binDirOk,
      logFile: okLog,
      proxyPort: mockProxyPort,
      failAlias: false,
    });
    await createMockPortlessShim({
      binDir: binDirFail,
      logFile: failLog,
      proxyPort: mockProxyPort,
      failAlias: true,
    });

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "pl-app"
[ports.services]
web = 0
[proxy]
mode = "portless"
port = ${mockProxyPort}
domain = "localhost"
`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    // Case A: portless alias succeeds
    const envOk = {
      ...process.env,
      PATH: `${binDirOk}${path.delimiter}${process.env.PATH ?? ""}`,
      WTLANE_STATE_DIR: stateDir1,
    };
    const startOk = await runCliJson(["ui", "--no-open", "--json"], {
      cwd: repoDir,
      stateDir: stateDir1,
      env: envOk,
    });
    expect(startOk.exitCode).toBe(EXIT_OK);
    expect(startOk.envelope.ok).toBe(true);
    const dataOk = startOk.envelope.data as {
      url: string;
      host: string;
      port: number;
      ui_port: number;
      hosting_mode: string;
      opened: boolean;
      pid: number;
    };
    expect(dataOk.hosting_mode).toBe("portless");
    expect(dataOk.host).toBe("wtlane.localhost");
    expect(dataOk.port).toBe(mockProxyPort);
    expect(dataOk.url).toBe(`http://wtlane.localhost:${mockProxyPort}/`);
    expect(dataOk.ui_port).toBeGreaterThan(0);
    expect(dataOk.pid).toBeGreaterThan(0);
    expect(isProcessAlive(dataOk.pid)).toBe(true);

    // Standalone UI server behind portless accepts both `wtlane.localhost:1355` and `127.0.0.1:<ui_port>`.
    const proxiedRes = await sendHttp({
      port: dataOk.ui_port,
      method: "GET",
      path: "/",
      headers: { Host: `wtlane.localhost:${mockProxyPort}` },
    });
    expect(proxiedRes.statusCode).toBe(200);
    const csrfToken = extractCsrfTokenFromHtml(proxiedRes.body);
    const pidRaw = await readFile(resolveUiPidPath({ stateDir: stateDir1 }), "utf8");
    expect(pidRaw).not.toContain(csrfToken);

    const okCalls = (await readFile(okLog, "utf8")).trim().split("\n");
    expect(
      okCalls.some(
        (line) => line === JSON.stringify(["alias", "wtlane", String(dataOk.ui_port), "--force"]),
      ),
    ).toBe(true);

    // Stop cleans up UI process, ui.pid, and removes portless alias `wtlane`.
    const stopOk = await runCliJson(["ui", "--stop", "--json"], {
      cwd: repoDir,
      stateDir: stateDir1,
      env: envOk,
    });
    expect(stopOk.exitCode).toBe(EXIT_OK);
    const stopOkData = stopOk.envelope.data as {
      stopped: boolean;
      removed_alias: string | null;
    };
    expect(stopOkData.stopped).toBe(true);
    expect(stopOkData.removed_alias).toBe("wtlane");
    expect(isProcessAlive(dataOk.pid)).toBe(false);
    expect(await readUiPidMetadata(resolveUiPidPath({ stateDir: stateDir1 }))).toBeNull();
    const okCallsAfterStop = (await readFile(okLog, "utf8")).trim().split("\n");
    expect(
      okCallsAfterStop.some((line) => line === JSON.stringify(["alias", "--remove", "wtlane"])),
    ).toBe(true);

    // Case B: portless alias fails -> graceful degradation to `http://127.0.0.1:<uiPort>/` + warning
    const envFail = {
      ...process.env,
      PATH: `${binDirFail}${path.delimiter}${process.env.PATH ?? ""}`,
      WTLANE_STATE_DIR: stateDir2,
    };
    const startFail = await runCliJson(["ui", "--no-open", "--json"], {
      cwd: repoDir,
      stateDir: stateDir2,
      env: envFail,
    });
    expect(startFail.exitCode).toBe(EXIT_OK);
    expect(startFail.envelope.ok).toBe(true);
    const dataFail = startFail.envelope.data as {
      url: string;
      host: string;
      port: number;
      hosting_mode: string;
      pid: number;
    };
    const warningsFail = startFail.envelope.warnings as string[];
    expect(dataFail.hosting_mode).toBe("standalone");
    expect(dataFail.host).toBe("127.0.0.1");
    expect(dataFail.url).toBe(`http://127.0.0.1:${dataFail.port}/`);
    expect(warningsFail.some((w) => w.includes("portless alias") && w.includes(dataFail.url))).toBe(
      true,
    );

    const directRes = await sendHttp({
      port: dataFail.port,
      method: "GET",
      path: "/",
      headers: { Host: `127.0.0.1:${dataFail.port}` },
    });
    expect(directRes.statusCode).toBe(200);

    const stopFail = await runCliJson(["ui", "--stop", "--json"], {
      cwd: repoDir,
      stateDir: stateDir2,
      env: envFail,
    });
    expect(stopFail.exitCode).toBe(EXIT_OK);
    expect((stopFail.envelope.data as { stopped: boolean }).stopped).toBe(true);
    expect(isProcessAlive(dataFail.pid)).toBe(false);
  });

  it("supports proxy.mode='off' and explicit `--port <n>` standalone hosting + `--stop` cleanup", async () => {
    const root = await makeShortTempDir("wtl-ui-off-");
    const stateDir1 = path.join(root, "st1");
    const stateDir2 = path.join(root, "st2");
    const repoDir = path.join(root, "app");
    stateDirsToStop.push(stateDir1, stateDir2);
    await mkdir(repoDir, { recursive: true });

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "off-app"
[ports.services]
web = 0
[proxy]
mode = "off"
port = 1355
domain = "localhost"
`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    // 1. Explicit `--port <n>`
    const customPort = await allocateFreePort();
    const env1 = { ...process.env, WTLANE_STATE_DIR: stateDir1 };
    const startPort = await runCliJson(
      ["ui", "--port", String(customPort), "--no-open", "--json"],
      {
        cwd: repoDir,
        stateDir: stateDir1,
        env: env1,
      },
    );
    expect(startPort.exitCode).toBe(EXIT_OK);
    const dataPort = startPort.envelope.data as {
      url: string;
      host: string;
      port: number;
      hosting_mode: string;
      opened: boolean;
      pid: number;
    };
    expect(dataPort.hosting_mode).toBe("standalone");
    expect(dataPort.host).toBe("127.0.0.1");
    expect(dataPort.port).toBe(customPort);
    expect(dataPort.url).toBe(`http://127.0.0.1:${customPort}/`);
    expect(dataPort.opened).toBe(false);

    const checkRes = await sendHttp({
      port: customPort,
      method: "GET",
      path: "/api/snapshot",
      headers: { Host: `127.0.0.1:${customPort}` },
    });
    expect(checkRes.statusCode).toBe(200);

    const stopPort = await runCliJson(["ui", "--stop", "--json"], {
      cwd: repoDir,
      stateDir: stateDir1,
      env: env1,
    });
    expect(stopPort.exitCode).toBe(EXIT_OK);
    expect((stopPort.envelope.data as { stopped: boolean }).stopped).toBe(true);
    expect(isProcessAlive(dataPort.pid)).toBe(false);

    // 2. `proxy.mode = "off"` without `--port`
    const env2 = { ...process.env, WTLANE_STATE_DIR: stateDir2 };
    const startOff = await runCliJson(["ui", "--no-open", "--json"], {
      cwd: repoDir,
      stateDir: stateDir2,
      env: env2,
    });
    expect(startOff.exitCode).toBe(EXIT_OK);
    const dataOff = startOff.envelope.data as {
      url: string;
      host: string;
      port: number;
      hosting_mode: string;
      pid: number;
    };
    expect(dataOff.hosting_mode).toBe("standalone");
    expect(dataOff.host).toBe("127.0.0.1");
    expect(dataOff.url).toBe(`http://127.0.0.1:${dataOff.port}/`);

    const stopOff = await runCliJson(["ui", "--stop", "--json"], {
      cwd: repoDir,
      stateDir: stateDir2,
      env: env2,
    });
    expect(stopOff.exitCode).toBe(EXIT_OK);
    expect((stopOff.envelope.data as { stopped: boolean }).stopped).toBe(true);
    expect(isProcessAlive(dataOff.pid)).toBe(false);
  });

  it("streams live SSE events for both telemetry updates and atomic registry.json updates", async () => {
    const root = await makeShortTempDir("wtl-sse-live-");
    const stateDir = path.join(root, "st");
    await mkdir(stateDir, { recursive: true });

    const proxy = new BuiltinProxyServer({ stateDir, port: 0 });
    builtinServers.push(proxy);
    const port = await proxy.listen();

    const receivedFrames: string[] = [];
    const sseReq = http.request({
      host: "127.0.0.1",
      port,
      method: "GET",
      path: "/api/events",
      headers: {
        Host: `wtlane.localhost:${port}`,
        Accept: "text/event-stream",
      },
      setHost: false,
    });

    const sseConnected = new Promise<http.IncomingMessage>((resolve, reject) => {
      sseReq.on("response", (res) => resolve(res));
      sseReq.on("error", reject);
    });
    sseReq.end();

    const sseRes = await sseConnected;
    expect(sseRes.statusCode).toBe(200);

    let buffer = "";
    sseRes.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      while (buffer.includes("\n\n")) {
        const idx = buffer.indexOf("\n\n");
        receivedFrames.push(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
    });

    const waitForFrame = (
      predicate: (frame: string) => boolean,
      timeoutMs = 4_000,
    ): Promise<void> =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const poll = (): void => {
          if (receivedFrames.some(predicate)) {
            resolve();
            return;
          }
          if (Date.now() >= deadline) {
            reject(new Error(`Timed out waiting for SSE frame; received ${receivedFrames.length}`));
            return;
          }
          setTimeout(poll, 25);
        };
        poll();
      });

    // 1. Initial snapshot frame
    await waitForFrame((f) => f.startsWith("event: snapshot"));

    // 2. Record telemetry directly on embedded ProxyTelemetryStore -> triggers `event: telemetry`
    proxy.getTelemetryStore().record({
      workspace_id: "b".repeat(64),
      slug: "sse-lane",
      service: "web",
      method: "GET",
      rawUrl: "/api/ping?token=secret",
      status: 200,
      duration_ms: 12,
      protocol: "http",
    });
    await waitForFrame((f) => f.startsWith("event: telemetry") && f.includes("/api/ping"));
    expect(receivedFrames.join("\n")).not.toContain("token=secret");

    // 3. Atomic write to registry.json -> triggers debounced `event: snapshot`
    const countBeforeWrite = receivedFrames.filter((f) => f.startsWith("event: snapshot")).length;
    await writeRegistry(
      {
        version: 1,
        workspaces: {},
        updated_at: new Date().toISOString(),
      },
      { stateDir },
    );
    await waitForFrame(
      () => receivedFrames.filter((f) => f.startsWith("event: snapshot")).length > countBeforeWrite,
    );

    sseReq.destroy();
    sseRes.destroy();
  });

  it("handles --foreground graceful shutdown cleanly on SIGTERM and cleans up ui.pid", async () => {
    const root = await makeShortTempDir("wtl-ui-fg-");
    const stateDir = path.join(root, "st");
    const repoDir = path.join(root, "app");
    stateDirsToStop.push(stateDir);
    await mkdir(repoDir, { recursive: true });

    const fgPort = await allocateFreePort();
    let stdout = "";
    let exitCode = -1;
    const program = createProgram({
      cwd: repoDir,
      stateDir,
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: () => {},
      onExitCode: (code) => {
        exitCode = code;
      },
    });

    const runPromise = program.parseAsync([
      "node",
      "wtlane",
      "ui",
      "--foreground",
      "--port",
      String(fgPort),
      "--no-open",
      "--json",
    ]);

    // Wait until ui.pid appears and server responds.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const meta = await readUiPidMetadata(resolveUiPidPath({ stateDir }));
      if (meta && meta.port === fgPort) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const res = await sendHttp({
      port: fgPort,
      method: "GET",
      path: "/",
      headers: { Host: `127.0.0.1:${fgPort}` },
    });
    expect(res.statusCode).toBe(200);

    // Emit SIGTERM to trigger graceful shutdown handler registered by --foreground.
    process.emit("SIGTERM");
    await runPromise;

    expect(exitCode).toBe(EXIT_OK);
    const envelope = JSON.parse(stdout) as {
      ok: boolean;
      data: { port: number; hosting_mode: string };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.port).toBe(fgPort);
    expect(envelope.data.hosting_mode).toBe("standalone");
    expect(await readUiPidMetadata(resolveUiPidPath({ stateDir }))).toBeNull();
  });
});
