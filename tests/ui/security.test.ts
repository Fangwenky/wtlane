import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isSafeControlTowerUrl,
  openBrowserSafely,
  type RunningStandaloneUiServer,
  startStandaloneUiServer,
  UiUrlSecurityError,
  validateHostHeader,
  verifyCsrfToken,
} from "../../src/ui/index.js";

interface RawHttpResult {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

function sendRawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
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

interface SseConnectionHandle {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly firstChunk: Promise<string>;
  close(): void;
}

function openSseConnection(options: {
  readonly port: number;
  readonly hostHeader: string;
  readonly extraHeaders?: Record<string, string>;
}): Promise<SseConnectionHandle> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: "GET",
        path: "/api/events",
        headers: {
          Host: options.hostHeader,
          Accept: "text/event-stream",
          ...(options.extraHeaders ?? {}),
        },
        setHost: false,
      },
      (res) => {
        let settledChunk = false;
        let resolveFirstChunk: (chunk: string) => void = () => {};
        const firstChunk = new Promise<string>((r) => {
          resolveFirstChunk = r;
        });

        let acc = "";
        res.on("data", (chunk: Buffer) => {
          acc += chunk.toString("utf8");
          if (!settledChunk && acc.includes("\n\n")) {
            settledChunk = true;
            resolveFirstChunk(acc);
          }
        });
        res.on("end", () => {
          if (!settledChunk) {
            settledChunk = true;
            resolveFirstChunk(acc);
          }
        });
        res.on("error", () => {
          if (!settledChunk) {
            settledChunk = true;
            resolveFirstChunk(acc);
          }
        });

        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          firstChunk,
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Condition not met within ${timeoutMs}ms`));
        return;
      }
      setTimeout(poll, 15);
    };
    poll();
  });
}

describe("Control Tower security guardrails", () => {
  const tempDirs: string[] = [];
  const runningServers: RunningStandaloneUiServer[] = [];

  afterEach(async () => {
    for (const srv of runningServers.splice(0)) {
      await srv.shutdown("test-cleanup");
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function startTestUiServer(options?: {
    readonly portProbeIntervalMs?: number;
  }): Promise<{ readonly server: RunningStandaloneUiServer; readonly stateDir: string }> {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-ui-sec-"));
    tempDirs.push(stateDir);
    const server = await startStandaloneUiServer({
      stateDir,
      port: 0,
      registerSignalHandlers: false,
      handlerOverrides: {
        portProbeIntervalMs: options?.portProbeIntervalMs ?? 50,
      },
    });
    runningServers.push(server);
    return { server, stateDir };
  }

  it("blocks spoofed Hosts, suffix domains, wrong ports, and malformed Hosts with 403 across all endpoints", async () => {
    const { server } = await startTestUiServer();
    const csrfToken = server.handler.getCsrfToken();
    const validWsId = "a".repeat(64);
    const wrongPort = server.port === 65534 ? 65533 : server.port + 1;

    const evilHosts = [
      "evil.com",
      `evil.com:${server.port}`,
      "wtlane.localhost.evil.com",
      `wtlane.localhost.evil.com:${server.port}`,
      `wtlane.localhost:${wrongPort}`,
      `127.0.0.1:${wrongPort}`,
      `localhost:${wrongPort}`,
      `[::1]:${wrongPort}`,
      "127.0.0.1",
      "localhost",
      "[::1]",
      "wtlane.localhost evil.com",
    ];

    const endpoints: Array<{ readonly method: "GET" | "POST"; readonly path: string }> = [
      { method: "GET", path: "/" },
      { method: "GET", path: "/api/snapshot" },
      { method: "GET", path: "/api/events" },
      { method: "GET", path: "/api/gc/preview" },
      { method: "POST", path: "/api/gc" },
      { method: "POST", path: `/api/lanes/${validWsId}/down` },
      { method: "POST", path: `/api/lanes/${validWsId}/doctor` },
    ];

    for (const badHost of evilHosts) {
      for (const ep of endpoints) {
        const headers: Record<string, string> = { Host: badHost };
        if (ep.method === "POST") {
          headers["Content-Type"] = "application/json";
          headers["X-Wtlane-Token"] = csrfToken;
          headers["Sec-Fetch-Site"] = "same-origin";
        }
        const res = await sendRawHttpRequest({
          port: server.port,
          method: ep.method,
          path: ep.path,
          headers,
          body: ep.method === "POST" ? "{}" : undefined,
        });
        expect(res.statusCode, `Expected 403 for ${ep.method} ${ep.path} Host=${badHost}`).toBe(
          403,
        );
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
        expect(res.headers["x-frame-options"]).toBe("DENY");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
      }
    }

    // Also unit-check control chars, leading whitespace, and empty/missing Host directly.
    expect(validateHostHeader(undefined, [server.port]).ok).toBe(false);
    expect(validateHostHeader("", [server.port]).ok).toBe(false);
    expect(validateHostHeader(" wtlane.localhost", [server.port]).ok).toBe(false);
    expect(validateHostHeader("wtlane.localhost\r\nX-Injected: 1", [server.port]).ok).toBe(false);
    expect(validateHostHeader("wtlane.localhost", [server.port]).ok).toBe(true);
    expect(validateHostHeader(`wtlane.localhost:${server.port}`, [server.port]).ok).toBe(true);
    expect(validateHostHeader(`127.0.0.1:${server.port}`, [server.port]).ok).toBe(true);
    expect(validateHostHeader(`localhost:${server.port}`, [server.port]).ok).toBe(true);
    expect(validateHostHeader(`[::1]:${server.port}`, [server.port]).ok).toBe(true);
  });

  it("enforces CSRF token, Sec-Fetch-Site, same-origin Origin, and JSON Content-Type on mutations and blocks cross-site GET /", async () => {
    const { server, stateDir } = await startTestUiServer();
    const csrfToken = server.handler.getCsrfToken();
    const hostHeader = `127.0.0.1:${server.port}`;

    // Verify ui.pid never leaks csrfToken.
    const pidRaw = await readFile(path.join(stateDir, "ui.pid"), "utf8");
    expect(pidRaw).not.toContain(csrfToken);

    // Cross-site GET / is refused (never leaks <meta name="wtlane-csrf">).
    const crossSiteRoot = await sendRawHttpRequest({
      port: server.port,
      method: "GET",
      path: "/",
      headers: {
        Host: hostHeader,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(crossSiteRoot.statusCode).toBe(403);
    expect(crossSiteRoot.body).not.toContain(csrfToken);

    // Missing X-Wtlane-Token
    const missingToken = await sendRawHttpRequest({
      port: server.port,
      method: "POST",
      path: "/api/gc",
      headers: {
        Host: hostHeader,
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "same-origin",
        Origin: `http://${hostHeader}`,
      },
      body: "{}",
    });
    expect(missingToken.statusCode).toBe(403);

    // Wrong X-Wtlane-Token (same byte length and different byte length)
    for (const badToken of ["0".repeat(csrfToken.length), "short-token", `${csrfToken}extra`]) {
      expect(verifyCsrfToken(csrfToken, badToken)).toBe(false);
      const wrongToken = await sendRawHttpRequest({
        port: server.port,
        method: "POST",
        path: "/api/gc",
        headers: {
          Host: hostHeader,
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
          Origin: `http://${hostHeader}`,
          "X-Wtlane-Token": badToken,
        },
        body: "{}",
      });
      expect(wrongToken.statusCode).toBe(403);
    }

    // Sec-Fetch-Site != same-origin on POST
    for (const badFetchSite of ["cross-site", "same-site", "none"]) {
      const res = await sendRawHttpRequest({
        port: server.port,
        method: "POST",
        path: "/api/gc",
        headers: {
          Host: hostHeader,
          "Content-Type": "application/json",
          "Sec-Fetch-Site": badFetchSite,
          Origin: `http://${hostHeader}`,
          "X-Wtlane-Token": csrfToken,
        },
        body: "{}",
      });
      expect(res.statusCode).toBe(403);
    }

    // Cross-site / mismatched Origin on POST
    for (const badOrigin of [
      "http://evil.com",
      "https://wtlane.localhost.evil.com",
      "null",
      `http://localhost:${server.port}`,
      `http://127.0.0.1:${server.port + 1}`,
      `http://${hostHeader}/extra`,
    ]) {
      const res = await sendRawHttpRequest({
        port: server.port,
        method: "POST",
        path: "/api/gc",
        headers: {
          Host: hostHeader,
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
          Origin: badOrigin,
          "X-Wtlane-Token": csrfToken,
        },
        body: "{}",
      });
      expect(res.statusCode, `Expected 403 for Origin=${badOrigin}`).toBe(403);
    }

    // Non-JSON Content-Type on POST
    for (const badCt of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=abc",
      "",
    ]) {
      const headers: Record<string, string> = {
        Host: hostHeader,
        "Sec-Fetch-Site": "same-origin",
        Origin: `http://${hostHeader}`,
        "X-Wtlane-Token": csrfToken,
      };
      if (badCt) {
        headers["Content-Type"] = badCt;
      }
      const res = await sendRawHttpRequest({
        port: server.port,
        method: "POST",
        path: "/api/gc",
        headers,
        body: "{}",
      });
      expect(res.statusCode, `Expected 403 for Content-Type=${badCt}`).toBe(403);
    }

    // Valid mutation with `application/json; charset=utf-8` succeeds!
    const validRes = await sendRawHttpRequest({
      port: server.port,
      method: "POST",
      path: "/api/gc",
      headers: {
        Host: hostHeader,
        "Content-Type": "application/json; charset=utf-8",
        "Sec-Fetch-Site": "same-origin",
        Origin: `http://${hostHeader}`,
        "X-Wtlane-Token": csrfToken,
      },
      body: "{}",
    });
    expect(validRes.statusCode).toBe(200);
    expect(validRes.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("sets strict anti-clickjacking headers, zero ACAO, and rotates CSP nonce on every GET /", async () => {
    const { server } = await startTestUiServer();
    const hostHeader = `wtlane.localhost:${server.port}`;

    const res1 = await sendRawHttpRequest({
      port: server.port,
      method: "GET",
      path: "/",
      headers: { Host: hostHeader },
    });
    const res2 = await sendRawHttpRequest({
      port: server.port,
      method: "GET",
      path: "/",
      headers: { Host: hostHeader },
    });

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);

    for (const res of [res1, res2]) {
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(res.headers["content-security-policy"]).toContain("base-uri 'none'");
      expect(res.body).toContain(
        `<meta name="wtlane-csrf" content="${server.handler.getCsrfToken()}">`,
      );
    }

    const nonceMatch1 = /script-src 'nonce-([^']+)'/.exec(
      String(res1.headers["content-security-policy"] ?? ""),
    );
    const nonceMatch2 = /script-src 'nonce-([^']+)'/.exec(
      String(res2.headers["content-security-policy"] ?? ""),
    );
    expect(nonceMatch1?.[1]).toBeTruthy();
    expect(nonceMatch2?.[1]).toBeTruthy();
    expect(nonceMatch1?.[1]).not.toBe(nonceMatch2?.[1]);
    expect(res1.body).toContain(`<script nonce="${nonceMatch1?.[1]}">`);
    expect(res2.body).toContain(`<script nonce="${nonceMatch2?.[1]}">`);
  });

  it("rejects invalid workspaceId formats, path traversal, nonexistent IDs, invalid repo filters, and oversized JSON bodies", async () => {
    const { server } = await startTestUiServer();
    const csrfToken = server.handler.getCsrfToken();
    const hostHeader = `127.0.0.1:${server.port}`;

    const authHeaders = {
      Host: hostHeader,
      "Content-Type": "application/json",
      "Sec-Fetch-Site": "same-origin",
      Origin: `http://${hostHeader}`,
      "X-Wtlane-Token": csrfToken,
    };

    const invalidIds = [
      "../etc/passwd",
      "..%2f..%2fetc",
      "not-64-hex",
      "A".repeat(64),
      "g".repeat(64),
      `${"a".repeat(63)}/`,
    ];

    for (const badId of invalidIds) {
      const downRes = await sendRawHttpRequest({
        port: server.port,
        method: "POST",
        path: `/api/lanes/${badId}/down`,
        headers: authHeaders,
        body: "{}",
      });
      expect(downRes.statusCode, `Expected 400 for down workspaceId=${badId}`).toBe(400);

      const doctorRes = await sendRawHttpRequest({
        port: server.port,
        method: "POST",
        path: `/api/lanes/${badId}/doctor`,
        headers: authHeaders,
        body: "{}",
      });
      expect(doctorRes.statusCode, `Expected 400 for doctor workspaceId=${badId}`).toBe(400);
    }

    // Valid 64-hex ID absent from registry.json -> 404
    const missingId = "f".repeat(64);
    const missingDown = await sendRawHttpRequest({
      port: server.port,
      method: "POST",
      path: `/api/lanes/${missingId}/down`,
      headers: authHeaders,
      body: "{}",
    });
    expect(missingDown.statusCode).toBe(404);

    const missingDoctor = await sendRawHttpRequest({
      port: server.port,
      method: "POST",
      path: `/api/lanes/${missingId}/doctor`,
      headers: authHeaders,
      body: "{}",
    });
    expect(missingDoctor.statusCode).toBe(404);

    // Unregistered repo filter on GET /api/snapshot -> 400
    const badRepoSnap = await sendRawHttpRequest({
      port: server.port,
      method: "GET",
      path: "/api/snapshot?repo=%2Fetc%2Fpasswd",
      headers: { Host: hostHeader },
    });
    expect(badRepoSnap.statusCode).toBe(400);

    // Oversized body (> 16 KiB) -> 413
    const hugeBody = JSON.stringify({ pad: "x".repeat(20 * 1024) });
    const hugeRes = await sendRawHttpRequest({
      port: server.port,
      method: "POST",
      path: "/api/gc",
      headers: authHeaders,
      body: hugeBody,
    });
    expect(hugeRes.statusCode).toBe(413);
  });

  it("caps concurrent SSE connections at 16 (17th gets 429) and completely clears the 3s probe timer & watchers when all clients disconnect", async () => {
    const { server } = await startTestUiServer({ portProbeIntervalMs: 100 });
    const hostHeader = `127.0.0.1:${server.port}`;

    // Before any SSE client connects, zero background timers or watchers are active.
    expect(server.handler.getActiveSseClientCount()).toBe(0);
    expect(server.handler.isPortProbeTimerActive()).toBe(false);
    expect(server.handler.isStateWatcherActive()).toBe(false);
    expect(server.handler.isTelemetrySubscriptionActive()).toBe(false);

    const clients: SseConnectionHandle[] = [];
    try {
      for (let i = 0; i < 16; i += 1) {
        const conn = await openSseConnection({ port: server.port, hostHeader });
        expect(conn.statusCode).toBe(200);
        expect(conn.headers["content-type"]).toContain("text/event-stream");
        expect(conn.headers["access-control-allow-origin"]).toBeUndefined();
        expect(conn.headers["x-frame-options"]).toBe("DENY");
        clients.push(conn);
      }

      // First client receives initial snapshot frame.
      const firstFrame = await clients[0]?.firstChunk;
      expect(firstFrame).toContain("event: snapshot");

      expect(server.handler.getActiveSseClientCount()).toBe(16);
      expect(server.handler.isPortProbeTimerActive()).toBe(true);
      expect(server.handler.isStateWatcherActive()).toBe(true);
      expect(server.handler.isTelemetrySubscriptionActive()).toBe(true);

      // 17th SSE connection is rejected with 429 Too Many Requests.
      const overflowRes = await sendRawHttpRequest({
        port: server.port,
        method: "GET",
        path: "/api/events",
        headers: { Host: hostHeader, Accept: "text/event-stream" },
      });
      expect(overflowRes.statusCode).toBe(429);
      expect(overflowRes.headers["access-control-allow-origin"]).toBeUndefined();
    } finally {
      for (const client of clients) {
        client.close();
      }
    }

    // Once all SSE clients disconnect, active count drops to 0 and all timers/watchers stop.
    await waitForCondition(() => server.handler.getActiveSseClientCount() === 0, 2_000);
    expect(server.handler.isPortProbeTimerActive()).toBe(false);
    expect(server.handler.isStateWatcherActive()).toBe(false);
    expect(server.handler.isTelemetrySubscriptionActive()).toBe(false);
    expect(server.handler.getMetrics()).toEqual({
      activeSseClients: 0,
      portProbeTimerActive: false,
      keepaliveTimerActive: false,
      stateWatcherActive: false,
      telemetrySubscriptionActive: false,
    });
  });
});

describe("openBrowserSafely URL whitelist & headless Linux handling", () => {
  it("accepts only whitelisted local Control Tower root URLs and rejects all others", async () => {
    const allowedUrls = [
      "http://wtlane.localhost/",
      "https://wtlane.localhost/",
      "http://wtlane.localhost:1355/",
      "http://127.0.0.1:13559/",
      "http://localhost:13559/",
      "https://localhost:8443/",
    ];
    for (const url of allowedUrls) {
      expect(isSafeControlTowerUrl(url), `Expected valid URL: ${url}`).toBe(true);
    }

    const rejectedUrls = [
      "https://evil.com/",
      "http://wtlane.localhost.evil.com/",
      "http://wtlane.localhost:1355",
      "http://wtlane.localhost:1355/extra",
      "http://wtlane.localhost:1355/?token=abc",
      "http://127.0.0.1:13559/;rm -rf /",
      "http://127.0.0.1:0/",
      "http://127.0.0.1:70000/",
      "http://127.0.0.1:01355/",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://user:pass@127.0.0.1:13559/",
    ];
    for (const badUrl of rejectedUrls) {
      expect(isSafeControlTowerUrl(badUrl), `Expected rejected URL: ${badUrl}`).toBe(false);
      await expect(
        openBrowserSafely(badUrl, {
          platform: "darwin",
          execFileFn: vi.fn(async () => {}),
        }),
      ).rejects.toThrow(UiUrlSecurityError);
    }
  });

  it("uses execFile 'open' on macOS, 'xdg-open' on graphical Linux, and skips headless Linux/SSH", async () => {
    const macExec = vi.fn(async () => {});
    const macRes = await openBrowserSafely("http://wtlane.localhost:1355/", {
      platform: "darwin",
      env: {},
      execFileFn: macExec,
    });
    expect(macRes).toEqual({ opened: true, command: "open" });
    expect(macExec).toHaveBeenCalledTimes(1);
    expect(macExec).toHaveBeenCalledWith(
      "open",
      ["http://wtlane.localhost:1355/"],
      expect.objectContaining({ timeout: 3_000 }),
    );

    const x11Exec = vi.fn(async () => {});
    const x11Res = await openBrowserSafely("http://127.0.0.1:13559/", {
      platform: "linux",
      env: { DISPLAY: ":0" },
      execFileFn: x11Exec,
    });
    expect(x11Res).toEqual({ opened: true, command: "xdg-open" });
    expect(x11Exec).toHaveBeenCalledWith(
      "xdg-open",
      ["http://127.0.0.1:13559/"],
      expect.objectContaining({ timeout: 3_000 }),
    );

    const waylandExec = vi.fn(async () => {});
    const waylandRes = await openBrowserSafely("http://127.0.0.1:13559/", {
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      execFileFn: waylandExec,
    });
    expect(waylandRes).toEqual({ opened: true, command: "xdg-open" });
    expect(waylandExec).toHaveBeenCalledTimes(1);

    // Headless Linux / SSH without DISPLAY or WAYLAND_DISPLAY skips launching cleanly.
    const headlessExec = vi.fn(async () => {});
    const headlessRes = await openBrowserSafely("http://127.0.0.1:13559/", {
      platform: "linux",
      env: { SSH_CONNECTION: "10.0.0.1 54321 10.0.0.2 22" },
      execFileFn: headlessExec,
    });
    expect(headlessRes).toEqual({ opened: false, reason: "headless" });
    expect(headlessExec).not.toHaveBeenCalled();
  });
});
