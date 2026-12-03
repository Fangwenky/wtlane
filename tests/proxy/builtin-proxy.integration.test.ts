import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { build } from "tsup";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram, EXIT_OK } from "../../src/cli/program.js";
import { type Registry, writeRegistry } from "../../src/core/index.js";
import {
  assertValidUnixSocketPath,
  BuiltinProxyBackend,
  ProxyError,
  queryBuiltinProxyHealth,
  queryBuiltinProxyRoutes,
  reloadBuiltinProxyIfRunning,
} from "../../src/proxy/index.js";
import { resolveProxyPidPath, resolveProxySockPath } from "../../src/utils/index.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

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

async function isIpv6LoopbackSupported(): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ host: "::1", port: 0, ipv6Only: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

/**
 * Encodes a single unmasked server->client RFC 6455 text frame (payload < 126 bytes).
 */
function encodeServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const frame = Buffer.alloc(2 + payload.length);
  frame[0] = 0x81; // FIN + text opcode
  frame[1] = payload.length;
  payload.copy(frame, 2);
  return frame;
}

/**
 * Encodes a masked client->server RFC 6455 text frame (payload < 126 bytes).
 */
function encodeClientTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const frame = Buffer.alloc(2 + 4 + payload.length);
  frame[0] = 0x81;
  frame[1] = 0x80 | payload.length;
  mask.copy(frame, 2);
  for (let i = 0; i < payload.length; i += 1) {
    frame[6 + i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  }
  return frame;
}

function decodeFirstTextFrame(buf: Buffer): string | null {
  if (buf.length < 2) {
    return null;
  }
  const secondByte = buf[1] ?? 0;
  const masked = (secondByte & 0x80) !== 0;
  const payloadLen = secondByte & 0x7f;
  const offset = 2 + (masked ? 4 : 0);
  if (buf.length < offset + payloadLen) {
    return null;
  }
  const payload = Buffer.alloc(payloadLen);
  if (masked) {
    const mask = buf.subarray(2, 6);
    for (let i = 0; i < payloadLen; i += 1) {
      payload[i] = (buf[offset + i] ?? 0) ^ (mask[i % 4] ?? 0);
    }
  } else {
    buf.copy(payload, 0, offset, offset + payloadLen);
  }
  return payload.toString("utf8");
}

interface EchoServerHandle {
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Lightweight zero-dependency HTTP + RFC 6455 WebSocket echo server for testing.
 */
async function startEchoServer(options: {
  readonly name: string;
  readonly host?: string;
  readonly ipv6Only?: boolean;
}): Promise<EchoServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const payload = {
        server: options.name,
        method: req.method,
        url: req.url,
        host: req.headers.host ?? null,
        xForwardedHost: req.headers["x-forwarded-host"] ?? null,
        xForwardedProto: req.headers["x-forwarded-proto"] ?? null,
        xForwardedFor: req.headers["x-forwarded-for"] ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      const json = JSON.stringify(payload);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(json)),
      });
      res.end(json);
    });
  });

  const activeSockets = new Set<net.Socket>();
  server.on("upgrade", (req, socket) => {
    const netSock = socket as net.Socket;
    activeSockets.add(netSock);
    netSock.once("close", () => activeSockets.delete(netSock));
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WS_MAGIC_GUID}`).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        "\r\n",
    );
    socket.on("data", (chunk: Buffer) => {
      const msg = decodeFirstTextFrame(chunk);
      if (msg !== null) {
        socket.write(encodeServerTextFrame(`${options.name}:${msg}`));
      }
    });
    socket.on("error", () => {});
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: 0, ...(options.ipv6Only ? { ipv6Only: true } : {}) }, () => {
      const addr = server.address();
      resolve(addr && typeof addr === "object" ? addr.port : 0);
    });
  });

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of activeSockets) {
          sock.destroy();
        }
        activeSockets.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sendHttpRequest(options: {
  readonly port: number;
  readonly hostHeader: string;
  readonly path?: string;
  readonly method?: string;
  readonly body?: string;
  readonly headers?: Record<string, string>;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: {
          Host: options.hostHeader,
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

function runWebSocketEcho(options: {
  readonly proxyPort: number;
  readonly hostHeader: string;
  readonly path?: string;
  readonly message: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const key = Buffer.from("wtlane-ws-test-key!").toString("base64");
    const expectedAccept = createHash("sha1").update(`${key}${WS_MAGIC_GUID}`).digest("base64");

    const socket = net.createConnection({ host: "127.0.0.1", port: options.proxyPort });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("WebSocket echo timed out"));
    }, 5_000);

    let handshakeDone = false;
    let buffer = Buffer.alloc(0);

    socket.once("connect", () => {
      socket.write(
        `GET ${options.path ?? "/ws"} HTTP/1.1\r\n` +
          `Host: ${options.hostHeader}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\n` +
          "Sec-WebSocket-Version: 13\r\n" +
          "\r\n",
      );
    });

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!handshakeDone) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          return;
        }
        const headerText = buffer.subarray(0, headerEnd).toString("utf8");
        if (!headerText.includes("101") || !headerText.includes(expectedAccept)) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(`Unexpected WS handshake response: ${headerText}`));
          return;
        }
        handshakeDone = true;
        buffer = buffer.subarray(headerEnd + 4);
        socket.write(encodeClientTextFrame(options.message));
      }

      if (handshakeDone && buffer.length > 0) {
        const decoded = decodeFirstTextFrame(buffer);
        if (decoded !== null) {
          clearTimeout(timer);
          socket.destroy();
          resolve(decoded);
        }
      }
    });

    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runProgramCommand(
  args: string[],
  stateDir: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  const program = createProgram({
    stateDir,
    env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    stdout: (m) => {
      stdout += m;
    },
    stderr: (m) => {
      stderr += m;
    },
    onExitCode: (code) => {
      exitCode = code;
    },
  });
  await program.parseAsync(["node", "wtlane", ...args]);
  return { exitCode, stdout, stderr };
}

describe("Built-in 1355 reverse proxy daemon integration", () => {
  const tempDirs: string[] = [];
  const stateDirsToStop: string[] = [];
  const serversToClose: EchoServerHandle[] = [];
  const backend = new BuiltinProxyBackend();

  afterEach(async () => {
    for (const srv of serversToClose.splice(0)) {
      await srv.close().catch(() => {});
    }
    for (const stateDir of stateDirsToStop.splice(0)) {
      await backend.stop({ stateDir }).catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeShortStateDir(): Promise<string> {
    const rawDir = await mkdtemp(path.join("/tmp", "wtl-px-"));
    const realDir = await realpath(rawDir);
    tempDirs.push(realDir);
    stateDirsToStop.push(realDir);
    return realDir;
  }

  it("proxies parallel HTTP + WebSocket echo services, hot-reloads routes via UDS, enforces 0o600/0o700 permissions, and stops cleanly", async () => {
    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateFreePort();

    const wtAlpha = await startEchoServer({ name: "alpha" });
    const wtBeta = await startEchoServer({ name: "beta" });
    serversToClose.push(wtAlpha, wtBeta);

    const now = new Date().toISOString();
    const initialRegistry: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        "ws-alpha": {
          workspace_id: "ws-alpha",
          repo_common_dir: "/tmp/repo/.git",
          worktree_path: "/tmp/repo-alpha",
          slug: "feat-alpha",
          state: "active",
          slot: 0,
          ports: { web: wtAlpha.port },
          resources: {},
          proxy_backend: "builtin",
          routes: {
            web: {
              service: "web",
              host: "feat-alpha.localhost",
              subdomain: "feat-alpha",
              path: "/",
              port: wtAlpha.port,
              proxy_mode: "builtin",
              protocol: "http",
              proxy_port: proxyPort,
            },
          },
          updated_at: now,
        },
        "ws-beta": {
          workspace_id: "ws-beta",
          repo_common_dir: "/tmp/repo/.git",
          worktree_path: "/tmp/repo-beta",
          slug: "feat-beta",
          state: "active",
          slot: 1,
          ports: { web: wtBeta.port },
          resources: {},
          proxy_backend: "builtin",
          routes: {
            web: {
              service: "web",
              host: "feat-beta.localhost",
              subdomain: "feat-beta",
              path: "/",
              port: wtBeta.port,
              proxy_mode: "builtin",
              protocol: "http",
              proxy_port: proxyPort,
            },
          },
          updated_at: now,
        },
        "ws-stopped": {
          workspace_id: "ws-stopped",
          repo_common_dir: "/tmp/repo/.git",
          worktree_path: "/tmp/repo-stopped",
          slug: "stopped-wt",
          state: "stopped",
          slot: 2,
          ports: {},
          resources: {},
          proxy_backend: "builtin",
          routes: {
            web: {
              service: "web",
              host: "stopped-wt.localhost",
              subdomain: "stopped-wt",
              path: "/",
              port: wtAlpha.port,
              proxy_mode: "builtin",
              protocol: "http",
              proxy_port: proxyPort,
            },
          },
          updated_at: now,
        },
      },
    };
    await writeRegistry(initialRegistry, { stateDir });

    // Start real detached daemon via BuiltinProxyBackend
    const started = await backend.ensureStarted(
      { mode: "builtin", port: proxyPort, domain: "localhost" },
      { stateDir },
    );
    expect(started.running).toBe(true);
    expect(started.port).toBe(proxyPort);
    expect(started.pid).toBeGreaterThan(0);

    const sockPath = resolveProxySockPath({ stateDir });
    const pidPath = resolveProxyPidPath({ stateDir });

    // Verify strict permissions: stateDir 0o700, proxy.sock 0o600, proxy.pid 0o600
    const [dirStat, sockStat, pidStat] = await Promise.all([
      stat(stateDir),
      stat(sockPath),
      stat(pidPath),
    ]);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(sockStat.mode & 0o777).toBe(0o600);
    expect(pidStat.mode & 0o777).toBe(0o600);

    // Verify UDS /health and /routes ignore stopped workspace entries
    const health = await queryBuiltinProxyHealth(sockPath);
    expect(health?.pid).toBe(started.pid);
    expect(health?.activeRoutes).toBe(2);
    const routesResp = await queryBuiltinProxyRoutes(sockPath);
    expect(routesResp?.count).toBe(2);

    // Verify parallel HTTP routing + X-Forwarded-* header injection
    const [alphaRes, betaRes, stoppedRes] = await Promise.all([
      sendHttpRequest({
        port: proxyPort,
        hostHeader: `feat-alpha.localhost:${proxyPort}`,
        path: "/hello?x=1",
        method: "POST",
        body: "payload-alpha",
      }),
      sendHttpRequest({
        port: proxyPort,
        hostHeader: `FEAT-BETA.LOCALHOST.:${proxyPort}`,
        path: "/world",
      }),
      sendHttpRequest({
        port: proxyPort,
        hostHeader: `stopped-wt.localhost:${proxyPort}`,
      }),
    ]);

    expect(alphaRes.statusCode).toBe(200);
    const alphaJson = JSON.parse(alphaRes.body) as Record<string, unknown>;
    expect(alphaJson.server).toBe("alpha");
    expect(alphaJson.url).toBe("/hello?x=1");
    expect(alphaJson.body).toBe("payload-alpha");
    expect(alphaJson.xForwardedHost).toBe(`feat-alpha.localhost:${proxyPort}`);
    expect(alphaJson.xForwardedProto).toBe("http");
    expect(alphaJson.xForwardedFor).toBe("127.0.0.1");

    expect(betaRes.statusCode).toBe(200);
    const betaJson = JSON.parse(betaRes.body) as Record<string, unknown>;
    expect(betaJson.server).toBe("beta");
    expect(betaJson.xForwardedProto).toBe("http");

    // Stopped workspace must not be routed
    expect(stoppedRes.statusCode).toBe(404);

    // Verify real WebSocket bidirectional echo across both worktrees in parallel
    const [wsAlphaReply, wsBetaReply] = await Promise.all([
      runWebSocketEcho({
        proxyPort,
        hostHeader: `feat-alpha.localhost:${proxyPort}`,
        message: "ping-alpha",
      }),
      runWebSocketEcho({
        proxyPort,
        hostHeader: `feat-beta.localhost:${proxyPort}`,
        message: "ping-beta",
      }),
    ]);
    expect(wsAlphaReply).toBe("alpha:ping-alpha");
    expect(wsBetaReply).toBe("beta:ping-beta");

    // Dynamic route hot-reload without restarting daemon (PID must stay identical!)
    const wtGamma = await startEchoServer({ name: "gamma" });
    serversToClose.push(wtGamma);
    const updatedRegistry: Registry = {
      version: 1,
      updated_at: new Date().toISOString(),
      workspaces: {
        "ws-gamma": {
          workspace_id: "ws-gamma",
          repo_common_dir: "/tmp/repo/.git",
          worktree_path: "/tmp/repo-gamma",
          slug: "feat-gamma",
          state: "active",
          slot: 3,
          ports: { web: wtGamma.port },
          resources: {},
          proxy_backend: "builtin",
          routes: {
            web: {
              service: "web",
              host: "feat-gamma.localhost",
              subdomain: "feat-gamma",
              path: "/",
              port: wtGamma.port,
              proxy_mode: "builtin",
              protocol: "http",
              proxy_port: proxyPort,
            },
          },
          updated_at: new Date().toISOString(),
        },
      },
    };
    await writeRegistry(updatedRegistry, { stateDir });

    const reloadStart = Date.now();
    const reloadRes = await reloadBuiltinProxyIfRunning({ stateDir });
    const reloadMs = Date.now() - reloadStart;
    expect(reloadRes?.ok).toBe(true);
    expect(reloadRes?.activeRoutes).toBe(1);
    expect(reloadMs).toBeLessThan(1_000);

    // Confirm PID did NOT change (no daemon restart)
    const healthAfter = await queryBuiltinProxyHealth(sockPath);
    expect(healthAfter?.pid).toBe(started.pid);

    // Old route returns 404, new route returns 200 immediately
    const oldAlphaRes = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `feat-alpha.localhost:${proxyPort}`,
    });
    expect(oldAlphaRes.statusCode).toBe(404);

    const gammaRes = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `feat-gamma.localhost:${proxyPort}`,
    });
    expect(gammaRes.statusCode).toBe(200);
    expect((JSON.parse(gammaRes.body) as { server: string }).server).toBe("gamma");

    // Verify `wtlane proxy status` & `wtlane proxy logs` & `wtlane proxy stop` CLI commands
    const statusCli = await runProgramCommand(["proxy", "status", "--json"], stateDir);
    expect(statusCli.exitCode).toBe(EXIT_OK);
    const statusEnv = JSON.parse(statusCli.stdout) as {
      ok: boolean;
      data: { running: boolean; backend: string; pid: number; port: number; active_routes: number };
    };
    expect(statusEnv.ok).toBe(true);
    expect(statusEnv.data.running).toBe(true);
    expect(statusEnv.data.backend).toBe("builtin");
    expect(statusEnv.data.pid).toBe(started.pid);
    expect(statusEnv.data.port).toBe(proxyPort);
    expect(statusEnv.data.active_routes).toBe(1);

    const logsCli = await runProgramCommand(["proxy", "logs", "--lines", "20"], stateDir);
    expect(logsCli.exitCode).toBe(EXIT_OK);
    expect(logsCli.stdout).toContain("Built-in proxy started");

    const stopCli = await runProgramCommand(["proxy", "stop", "--json"], stateDir);
    expect(stopCli.exitCode).toBe(EXIT_OK);
    const stopEnv = JSON.parse(stopCli.stdout) as {
      ok: boolean;
      data: { stopped: boolean; pid: number };
    };
    expect(stopEnv.ok).toBe(true);
    expect(stopEnv.data.stopped).toBe(true);
    expect(stopEnv.data.pid).toBe(started.pid);

    // Verify proxy.pid and proxy.sock were completely cleaned up on graceful exit
    await expect(access(pidPath)).rejects.toThrow();
    await expect(access(sockPath)).rejects.toThrow();
  });

  it("transparently falls back from 127.0.0.1 to [::1] for IPv6-only HTTP and WebSocket upstreams", async () => {
    if (!(await isIpv6LoopbackSupported())) {
      return;
    }

    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateFreePort();

    const ipv6Upstream = await startEchoServer({
      name: "ipv6-only",
      host: "::1",
      ipv6Only: true,
    });
    serversToClose.push(ipv6Upstream);

    const now = new Date().toISOString();
    await writeRegistry(
      {
        version: 1,
        updated_at: now,
        workspaces: {
          "ws-v6": {
            workspace_id: "ws-v6",
            repo_common_dir: "/tmp/repo/.git",
            worktree_path: "/tmp/repo-v6",
            slug: "feat-v6",
            state: "active",
            slot: 0,
            ports: { web: ipv6Upstream.port },
            resources: {},
            proxy_backend: "builtin",
            routes: {
              web: {
                service: "web",
                host: "feat-v6.localhost",
                subdomain: "feat-v6",
                path: "/",
                port: ipv6Upstream.port,
                proxy_mode: "builtin",
                protocol: "http",
                proxy_port: proxyPort,
              },
            },
            updated_at: now,
          },
        },
      },
      { stateDir },
    );

    await backend.ensureStarted(
      { mode: "builtin", port: proxyPort, domain: "localhost" },
      { stateDir },
    );

    // HTTP POST with body must succeed cleanly via IPv4 -> IPv6 fallback without dropping body
    const httpRes = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `feat-v6.localhost:${proxyPort}`,
      method: "POST",
      path: "/v6-check",
      body: "hello-ipv6-body",
    });
    expect(httpRes.statusCode).toBe(200);
    const parsed = JSON.parse(httpRes.body) as { server: string; body: string; url: string };
    expect(parsed.server).toBe("ipv6-only");
    expect(parsed.body).toBe("hello-ipv6-body");
    expect(parsed.url).toBe("/v6-check");

    // WebSocket upgrade must also fall back to [::1] and echo bidirectionally
    const wsReply = await runWebSocketEcho({
      proxyPort,
      hostHeader: `feat-v6.localhost:${proxyPort}`,
      message: "ws-over-v6",
    });
    expect(wsReply).toBe("ipv6-only:ws-over-v6");
  });

  it("renders XSS-safe HTML and structured JSON diagnostics for 502 and 404 responses", async () => {
    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateFreePort();
    const closedUpstreamPort = await allocateFreePort();
    const xssPayload = `<script>alert("xss")</script>`;

    const now = new Date().toISOString();
    await writeRegistry(
      {
        version: 1,
        updated_at: now,
        workspaces: {
          "ws-xss": {
            workspace_id: "ws-xss",
            repo_common_dir: "/tmp/repo/.git",
            worktree_path: `/tmp/wt-${xssPayload}`,
            slug: `slug-${xssPayload}`,
            state: "active",
            slot: 0,
            ports: { web: closedUpstreamPort },
            resources: {},
            proxy_backend: "builtin",
            routes: {
              web: {
                service: "web",
                host: "dead-app.localhost",
                subdomain: "dead-app",
                path: "/",
                port: closedUpstreamPort,
                proxy_mode: "builtin",
                protocol: "http",
                proxy_port: proxyPort,
              },
            },
            updated_at: now,
          },
        },
      },
      { stateDir },
    );

    await backend.ensureStarted(
      { mode: "builtin", port: proxyPort, domain: "localhost" },
      { stateDir },
    );

    // 1. 502 HTML diagnostic: escapes XSS payload, includes slug/worktree/port/wtlane exec + security headers
    const res502Html = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `dead-app.localhost:${proxyPort}`,
    });
    expect(res502Html.statusCode).toBe(502);
    expect(res502Html.headers["x-content-type-options"]).toBe("nosniff");
    expect(res502Html.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res502Html.body).not.toContain("<script>");
    expect(res502Html.body).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(res502Html.body).toContain(String(closedUpstreamPort));
    expect(res502Html.body).toContain("wtlane exec");

    // 2. 502 JSON diagnostic when Accept: application/json
    const res502Json = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `dead-app.localhost:${proxyPort}`,
      headers: { Accept: "application/json" },
    });
    expect(res502Json.statusCode).toBe(502);
    const json502 = JSON.parse(res502Json.body) as {
      error: string;
      status: number;
      route: { slug: string; worktree_path: string; port: number };
      hint: string;
    };
    expect(json502.error).toBe("bad_gateway");
    expect(json502.status).toBe(502);
    expect(json502.route.port).toBe(closedUpstreamPort);
    expect(json502.hint).toContain("wtlane exec");

    // 3. 404 HTML diagnostic with XSS host header & XSS route metadata: strictly escaped
    const res404Html = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `${xssPayload}.localhost:${proxyPort}`,
    });
    expect(res404Html.statusCode).toBe(404);
    expect(res404Html.headers["x-content-type-options"]).toBe("nosniff");
    expect(res404Html.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res404Html.body).not.toContain("<script>");
    expect(res404Html.body).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(res404Html.body).toContain("dead-app.localhost");

    // 4. 404 JSON diagnostic when Accept: application/json
    const res404Json = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `missing.localhost:${proxyPort}`,
      headers: { Accept: "application/json" },
    });
    expect(res404Json.statusCode).toBe(404);
    const json404 = JSON.parse(res404Json.body) as {
      error: string;
      active_routes: Array<{ hostname: string; port: number }>;
    };
    expect(json404.error).toBe("route_not_found");
    expect(json404.active_routes).toHaveLength(1);
    expect(json404.active_routes[0]?.hostname).toBe("dead-app.localhost");
  });

  it("refuses to clobber a port already occupied by a non-wtlane process and validates UDS path length limits", async () => {
    const stateDir = await makeShortStateDir();
    const occupiedServer = net.createServer();
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      occupiedServer.once("error", reject);
      occupiedServer.listen({ host: "127.0.0.1", port: 0 }, () => {
        const addr = occupiedServer.address();
        resolve(addr && typeof addr === "object" ? addr.port : 0);
      });
    });

    try {
      await expect(
        backend.ensureStarted(
          { mode: "builtin", port: occupiedPort, domain: "localhost" },
          { stateDir },
        ),
      ).rejects.toThrow(ProxyError);

      let caught: unknown;
      try {
        await backend.ensureStarted(
          { mode: "builtin", port: occupiedPort, domain: "localhost" },
          { stateDir },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProxyError);
      expect((caught as ProxyError).code).toBe("PROXY_PORT_IN_USE");
    } finally {
      await new Promise<void>((resolve) => occupiedServer.close(() => resolve()));
    }

    // Verify clear diagnostic error for overlong macOS UDS path (> 103 bytes)
    const longSockPath = `/private/var/folders/${"a".repeat(90)}/proxy.sock`;
    expect(() => assertValidUnixSocketPath(longSockPath, "darwin")).toThrow(ProxyError);
    try {
      assertValidUnixSocketPath(longSockPath, "darwin");
    } catch (err) {
      expect((err as ProxyError).code).toBe("PROXY_SOCK_PATH_TOO_LONG");
      expect((err as ProxyError).message).toContain("WTLANE_STATE_DIR");
    }
  });

  it("spawns and manages the built cli.js + proxy-daemon.js artifacts end-to-end", async () => {
    const bundleDir = await mkdtemp(path.join("/tmp", "wtl-dist-"));
    tempDirs.push(bundleDir);
    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateFreePort();

    await build({
      entry: {
        cli: path.resolve("src/cli/index.ts"),
        "proxy-daemon": path.resolve("src/proxy/daemon-entry.ts"),
      },
      outDir: bundleDir,
      format: ["esm"],
      target: "node22",
      platform: "node",
      noExternal: ["commander", "smol-toml", "yaml", "zod"],
      config: false,
      clean: false,
      dts: false,
      sourcemap: false,
      splitting: false,
      silent: true,
      banner: {
        js: '#!/usr/bin/env node\nimport { createRequire as __wtlaneCreateRequire } from "node:module";\nconst require = __wtlaneCreateRequire(import.meta.url);',
      },
    });

    const cliPath = path.join(bundleDir, "cli.js");
    const runBuiltCli = (args: string[]) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, ...args], {
          env: {
            ...process.env,
            WTLANE_STATE_DIR: stateDir,
            PATH: "/usr/bin:/bin",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => {
          stdout += c.toString("utf8");
        });
        child.stderr.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const upstream = await startEchoServer({ name: "built-upstream" });
    serversToClose.push(upstream);

    const now = new Date().toISOString();
    await writeRegistry(
      {
        version: 1,
        updated_at: now,
        workspaces: {
          "ws-built": {
            workspace_id: "ws-built",
            repo_common_dir: "/tmp/repo/.git",
            worktree_path: "/tmp/repo-built",
            slug: "built-wt",
            state: "active",
            slot: 0,
            ports: { web: upstream.port },
            resources: {},
            proxy_backend: "builtin",
            routes: {
              web: {
                service: "web",
                host: "built-wt.localhost",
                subdomain: "built-wt",
                path: "/",
                port: upstream.port,
                proxy_mode: "builtin",
                protocol: "http",
                proxy_port: proxyPort,
              },
            },
            updated_at: now,
          },
        },
      },
      { stateDir },
    );

    const startRes = await runBuiltCli(["proxy", "start", "--port", String(proxyPort), "--json"]);
    expect(startRes.code, startRes.stderr).toBe(0);
    const startEnv = JSON.parse(startRes.stdout) as {
      ok: boolean;
      data: { backend: string; running: boolean; port: number; active_routes: number };
    };
    expect(startEnv.ok).toBe(true);
    expect(startEnv.data.backend).toBe("builtin");
    expect(startEnv.data.running).toBe(true);
    expect(startEnv.data.port).toBe(proxyPort);
    expect(startEnv.data.active_routes).toBe(1);

    const proxied = await sendHttpRequest({
      port: proxyPort,
      hostHeader: `built-wt.localhost:${proxyPort}`,
      path: "/built-check",
    });
    expect(proxied.statusCode).toBe(200);
    expect((JSON.parse(proxied.body) as { server: string }).server).toBe("built-upstream");

    const stopRes = await runBuiltCli(["proxy", "stop", "--json"]);
    expect(stopRes.code, stopRes.stderr).toBe(0);
    const stopEnv = JSON.parse(stopRes.stdout) as { ok: boolean; data: { stopped: boolean } };
    expect(stopEnv.ok).toBe(true);
    expect(stopEnv.data.stopped).toBe(true);

    await expect(access(resolveProxyPidPath({ stateDir }))).rejects.toThrow();
    await expect(access(resolveProxySockPath({ stateDir }))).rejects.toThrow();
  });

  it("strips hop-by-hop headers and leaks zero upstream TCP sockets across consecutive keep-alive requests", async () => {
    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateFreePort();

    const activeUpstreamSockets = new Set<net.Socket>();
    const observedHeaders: Array<http.IncomingHttpHeaders> = [];
    const upstreamServer = http.createServer((req, res) => {
      observedHeaders.push({ ...req.headers });
      res.writeHead(200, { "Content-Type": "text/plain", Connection: "keep-alive" });
      res.end("ok");
    });
    upstreamServer.on("connection", (sock) => {
      activeUpstreamSockets.add(sock);
      sock.once("close", () => {
        activeUpstreamSockets.delete(sock);
      });
    });

    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstreamServer.once("error", reject);
      upstreamServer.listen({ host: "127.0.0.1", port: 0 }, () => {
        const addr = upstreamServer.address();
        resolve(addr && typeof addr === "object" ? addr.port : 0);
      });
    });
    serversToClose.push({
      port: upstreamPort,
      close: () =>
        new Promise<void>((resolve) => {
          upstreamServer.closeAllConnections();
          upstreamServer.close(() => resolve());
        }),
    });

    const now = new Date().toISOString();
    await writeRegistry(
      {
        version: 1,
        updated_at: now,
        workspaces: {
          "ws-ka": {
            workspace_id: "ws-ka",
            repo_common_dir: "/tmp/repo/.git",
            worktree_path: "/tmp/repo-ka",
            slug: "feat-ka",
            state: "active",
            slot: 0,
            ports: { web: upstreamPort },
            resources: {},
            proxy_backend: "builtin",
            routes: {
              web: {
                service: "web",
                host: "feat-ka.localhost",
                subdomain: "feat-ka",
                path: "/",
                port: upstreamPort,
                proxy_mode: "builtin",
                protocol: "http",
                proxy_port: proxyPort,
              },
            },
            updated_at: now,
          },
        },
      },
      { stateDir },
    );

    await backend.ensureStarted(
      { mode: "builtin", port: proxyPort, domain: "localhost" },
      { stateDir },
    );

    for (let i = 0; i < 6; i += 1) {
      const res = await sendHttpRequest({
        port: proxyPort,
        hostHeader: `feat-ka.localhost:${proxyPort}`,
        path: `/ka-${i}`,
        headers: {
          Connection: "keep-alive, x-custom-hop",
          "Keep-Alive": "timeout=60",
          "Proxy-Connection": "keep-alive",
          "X-Custom-Hop": "must-be-stripped",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("ok");
    }

    expect(observedHeaders).toHaveLength(6);
    for (const hdrs of observedHeaders) {
      expect(hdrs.connection).toBe("close");
      expect(hdrs["keep-alive"]).toBeUndefined();
      expect(hdrs["proxy-connection"]).toBeUndefined();
      expect(hdrs["x-custom-hop"]).toBeUndefined();
    }

    // Wait briefly for FIN/RST propagation and confirm ZERO active upstream sockets remain!
    const deadline = Date.now() + 2_000;
    while (activeUpstreamSockets.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(activeUpstreamSockets.size).toBe(0);
  });

  it("serializes concurrent ensureStarted calls to a single daemon PID and recovers from dead-PID stale pid/sock files", async () => {
    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateFreePort();
    const cfg = { mode: "builtin" as const, port: proxyPort, domain: "localhost" };

    // 1. Concurrent ensureStarted calls must converge on a single singleton PID
    const concurrentStarts = await Promise.all([
      backend.ensureStarted(cfg, { stateDir }),
      backend.ensureStarted(cfg, { stateDir }),
      backend.ensureStarted(cfg, { stateDir }),
      backend.ensureStarted(cfg, { stateDir }),
    ]);

    const pids = new Set(concurrentStarts.map((r) => r.pid));
    expect(pids.size).toBe(1);
    const singletonPid = concurrentStarts[0]?.pid;
    expect(singletonPid).toBeGreaterThan(0);

    // Stop cleanly before planting stale files
    await backend.stop({ stateDir });

    // 2. Plant stale dead-PID proxy.pid and stale proxy.sock, then verify clean recovery
    const pidPath = resolveProxyPidPath({ stateDir });
    const sockPath = resolveProxySockPath({ stateDir });
    await writeFile(
      pidPath,
      JSON.stringify({
        pid: 999_999_999,
        port: proxyPort,
        token: "dead-stale-token",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        sockPath,
      }),
      "utf8",
    );
    await writeFile(sockPath, "stale-socket-placeholder", "utf8");

    const recovered = await backend.ensureStarted(cfg, { stateDir });
    expect(recovered.running).toBe(true);
    expect(recovered.port).toBe(proxyPort);
    expect(recovered.pid).not.toBe(999_999_999);

    const health = await queryBuiltinProxyHealth(sockPath);
    expect(health?.ok).toBe(true);
    expect(health?.pid).toBe(recovered.pid);
  });
});
