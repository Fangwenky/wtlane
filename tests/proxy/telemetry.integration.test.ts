import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Registry, writeRegistry } from "../../src/core/index.js";
import {
  BuiltinProxyBackend,
  queryBuiltinProxyTelemetry,
  type RunningProxyDaemon,
  startProxyDaemon,
} from "../../src/proxy/index.js";
import { resolveProxySockPath } from "../../src/utils/index.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

async function allocateClosedPort(): Promise<number> {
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

async function startHttpAndWsUpstream(): Promise<{
  readonly port: number;
  close(): Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.stringify({ ok: true, method: req.method });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      });
      res.end(body);
    });
  });

  const wsSockets = new Set<net.Socket>();
  server.on("upgrade", (req, socket) => {
    const netSock = socket as net.Socket;
    wsSockets.add(netSock);
    netSock.once("close", () => wsSockets.delete(netSock));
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
    socket.on("error", () => {});
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const addr = server.address();
      resolve(addr && typeof addr === "object" ? addr.port : 0);
    });
  });

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of wsSockets) {
          s.destroy();
        }
        wsSockets.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sendHttpRequest(options: {
  readonly port: number;
  readonly hostHeader: string;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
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

function sendRawUpgrade(options: {
  readonly proxyPort: number;
  readonly hostHeader: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const key = Buffer.from("wtlane-telemetry-ws!").toString("base64");
    const socket = net.createConnection({ host: "127.0.0.1", port: options.proxyPort });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("WS upgrade timed out"));
    }, 5_000);

    let buffer = "";
    socket.once("connect", () => {
      const extraHeaders = Object.entries(options.headers ?? {})
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join("");
      socket.write(
        `GET ${options.path} HTTP/1.1\r\n` +
          `Host: ${options.hostHeader}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\n` +
          "Sec-WebSocket-Version: 13\r\n" +
          extraHeaders +
          "\r\n",
      );
    });

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\r\n\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        resolve(buffer.split("\r\n")[0] ?? "");
      }
    });

    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("Built-in proxy sanitized telemetry integration", () => {
  const tempDirs: string[] = [];
  const daemons: RunningProxyDaemon[] = [];
  const servers: Array<{ close(): Promise<void> }> = [];
  const backend = new BuiltinProxyBackend();

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
      await daemon.shutdown("test cleanup").catch(() => {});
    }
    for (const srv of servers.splice(0)) {
      await srv.close().catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeShortStateDir(): Promise<string> {
    const raw = await mkdtemp(path.join("/tmp", "wtl-tel-"));
    const real = await realpath(raw);
    tempDirs.push(real);
    return real;
  }

  it("records sanitized HTTP (200/502) and WebSocket (101/502) traffic via UDS GET /telemetry without leaking secrets", async () => {
    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateClosedPort();
    const deadPort = await allocateClosedPort();
    const upstream = await startHttpAndWsUpstream();
    servers.push(upstream);

    const now = new Date().toISOString();
    const registry: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        ["a".repeat(64)]: {
          workspace_id: "a".repeat(64),
          repo_common_dir: "/tmp/repo/.git",
          worktree_path: "/tmp/repo-wt-live",
          slug: "live-lane",
          state: "active",
          slot: 0,
          ports: { web: upstream.port },
          resources: {},
          routes: {
            web: {
              service: "web",
              host: "live-lane.localhost",
              subdomain: "live-lane",
              path: "/",
              port: upstream.port,
              proxy_mode: "builtin",
              protocol: "http",
              proxy_port: proxyPort,
            },
          },
          proxy_backend: "builtin",
          updated_at: now,
        },
        ["b".repeat(64)]: {
          workspace_id: "b".repeat(64),
          repo_common_dir: "/tmp/repo/.git",
          worktree_path: "/tmp/repo-wt-dead",
          slug: "dead-lane",
          state: "active",
          slot: 1,
          ports: { api: deadPort },
          resources: {},
          routes: {
            api: {
              service: "api",
              host: "dead-lane.localhost",
              subdomain: "dead-lane",
              path: "/",
              port: deadPort,
              proxy_mode: "builtin",
              protocol: "http",
              proxy_port: proxyPort,
            },
          },
          proxy_backend: "builtin",
          updated_at: now,
        },
      },
    };
    await writeRegistry(registry, { stateDir });

    const daemon = await startProxyDaemon({
      stateDir,
      port: proxyPort,
      registerSignalHandlers: false,
    });
    daemons.push(daemon);

    // 1. HTTP 200 carrying query secrets, Authorization, Cookie, and sensitive POST body
    const httpOk = await sendHttpRequest({
      port: daemon.port,
      hostHeader: `live-lane.localhost:${daemon.port}`,
      method: "POST",
      path: "/api/session?secret=abc&token=xyz",
      headers: {
        Authorization: "Bearer supersecret",
        Cookie: "sid=123; csrf=topsecret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: "my-body-password" }),
    });
    expect(httpOk.statusCode).toBe(200);

    // 2. HTTP 502 on matched route whose upstream is down
    const http502 = await sendHttpRequest({
      port: daemon.port,
      hostHeader: `dead-lane.localhost:${daemon.port}`,
      method: "GET",
      path: "/v1/fail?api_key=leaked502",
      headers: {
        Authorization: "Bearer anothersecret",
      },
    });
    expect(http502.statusCode).toBe(502);

    // 3. WebSocket 101 carrying secret query param and Cookie
    const ws101Line = await sendRawUpgrade({
      proxyPort: daemon.port,
      hostHeader: `live-lane.localhost:${daemon.port}`,
      path: "/realtime/events?secret=ws_secret&token=ws_token",
      headers: {
        Authorization: "Bearer ws_bearer_secret",
        Cookie: "sid=ws123",
      },
    });
    expect(ws101Line).toContain("101");

    // 4. WebSocket 502 on dead upstream
    const ws502Line = await sendRawUpgrade({
      proxyPort: daemon.port,
      hostHeader: `dead-lane.localhost:${daemon.port}`,
      path: "/ws/broken?pwd=broken_secret",
    });
    expect(ws502Line).toContain("502");

    // Allow microtasks/socket close handlers to settle
    await new Promise((r) => setTimeout(r, 30));

    const telemetry = await backend.getTelemetry({ stateDir });
    expect(telemetry).not.toBeNull();
    expect(telemetry?.started_at).toBe(daemon.startedAt);
    expect(telemetry?.total_requests_60s).toBe(4);
    expect(telemetry?.per_lane_counts_60s).toEqual({
      ["a".repeat(64)]: 2,
      ["b".repeat(64)]: 2,
    });
    expect(telemetry?.recent).toHaveLength(4);

    // Verify zero credential / query / header / body leakage anywhere in serialized telemetry
    const serialized = JSON.stringify(telemetry);
    for (const forbidden of [
      "secret=abc",
      "token=xyz",
      "supersecret",
      "sid=123",
      "csrf=topsecret",
      "my-body-password",
      "api_key",
      "leaked502",
      "anothersecret",
      "ws_secret",
      "ws_token",
      "ws_bearer_secret",
      "sid=ws123",
      "broken_secret",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    const byKey = new Map(
      (telemetry?.recent ?? []).map((r) => [`${r.protocol}:${r.status}:${r.pathname}`, r]),
    );
    expect(byKey.get("http:200:/api/session")).toMatchObject({
      workspace_id: "a".repeat(64),
      slug: "live-lane",
      service: "web",
      method: "POST",
      pathname: "/api/session",
      status: 200,
      protocol: "http",
    });
    expect(byKey.get("http:502:/v1/fail")).toMatchObject({
      workspace_id: "b".repeat(64),
      slug: "dead-lane",
      service: "api",
      method: "GET",
      pathname: "/v1/fail",
      status: 502,
      protocol: "http",
    });
    expect(byKey.get("ws:101:/realtime/events")).toMatchObject({
      workspace_id: "a".repeat(64),
      slug: "live-lane",
      service: "web",
      method: "GET",
      pathname: "/realtime/events",
      status: 101,
      protocol: "ws",
    });
    expect(byKey.get("ws:502:/ws/broken")).toMatchObject({
      workspace_id: "b".repeat(64),
      slug: "dead-lane",
      service: "api",
      method: "GET",
      pathname: "/ws/broken",
      status: 502,
      protocol: "ws",
    });
  });

  it("gracefully returns null when proxy is not running or when older daemon responds 404 to /telemetry", async () => {
    const stateDir = await makeShortStateDir();

    // 1. Not running -> null (no throw)
    expect(await backend.getTelemetry({ stateDir })).toBeNull();

    // 2. Older daemon returning 404 on /telemetry -> null (no throw)
    const sockPath = resolveProxySockPath({ stateDir });
    const legacyServer = http.createServer((_req, res) => {
      const body = JSON.stringify({ ok: false, error: "Unknown control endpoint: GET /telemetry" });
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(body);
    });
    await new Promise<void>((resolve, reject) => {
      legacyServer.once("error", reject);
      legacyServer.listen(sockPath, () => resolve());
    });
    servers.push({
      close: () =>
        new Promise<void>((resolve) => {
          legacyServer.closeAllConnections();
          legacyServer.close(() => resolve());
        }),
    });

    expect(await queryBuiltinProxyTelemetry(sockPath)).toBeNull();
    expect(await backend.getTelemetry({ stateDir })).toBeNull();
  });
});
