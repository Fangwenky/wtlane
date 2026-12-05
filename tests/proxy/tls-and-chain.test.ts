import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseWtlaneConfig } from "../../src/config/index.js";
import { runUp } from "../../src/core/orchestrator.js";
import type { Registry } from "../../src/core/registry-schema.js";
import {
  BuiltinProxyBackend,
  BuiltinProxyServer,
  buildForwardedHeaders,
  buildRawUpgradeRequest,
  ensureMkcertCredentials,
  getBuiltinProxyTelemetry,
  loadCustomTlsCredentials,
  MKCERT_HOSTS,
  PortlessBackend,
  ProxyError,
  ProxyManager,
  WTLANE_HOP_HEADER,
} from "../../src/proxy/index.js";
import { CSRF_TOKEN_HEADER, ensureControlTowerRunning } from "../../src/ui/index.js";

const execFileAsync = promisify(execFile);

async function generateSelfSignedCert(dir: string): Promise<{ certPath: string; keyPath: string }> {
  const certPath = path.join(dir, "test-cert.pem");
  const keyPath = path.join(dir, "test-key.pem");
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=localhost",
  ]);
  return { certPath, keyPath };
}

function makeRegistryForHost(hostname: string, upstreamPort: number): Registry {
  const now = new Date().toISOString();
  return {
    version: 1,
    workspaces: {
      ["a".repeat(64)]: {
        workspace_id: "a".repeat(64),
        repo_common_dir: "/tmp/repo/.git",
        worktree_path: "/tmp/repo",
        slug: "feat-chain",
        slot: 0,
        ports: { web: upstreamPort },
        resources: {},
        routes: {
          web: {
            service: "web",
            host: hostname,
            path: "/",
            port: upstreamPort,
            proxy_mode: "portless",
            protocol: "https",
            proxy_port: 443,
          },
        },
        proxy_backend: "portless",
        aliases: ["feat-chain"],
        state: "active",
        updated_at: now,
      },
    },
    updated_at: now,
  };
}

function httpRequestRaw(options: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers,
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
    req.end();
  });
}

describe("v0.4.0 M3: HTTPS TLS (mkcert/custom) & portless Chain Mode telemetry", () => {
  const tempDirs: string[] = [];
  const serversToClose: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    for (const s of serversToClose.splice(0)) {
      await s.close().catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    const real = await realpath(dir);
    tempDirs.push(real);
    return real;
  }

  it("validates [proxy] schema fields portless_telemetry, tls, tls_cert, tls_key while staying backward compatible", () => {
    const chainCfg = parseWtlaneConfig(`
version = 1
[project]
name = "tls-demo"
[proxy]
mode = "auto"
portless_telemetry = "direct"
tls = "mkcert"
`);
    expect(chainCfg.proxy.portless_telemetry).toBe("direct");
    expect(chainCfg.proxy.tls).toBe("mkcert");

    // custom tls without tls_cert / tls_key fails validation cleanly
    expect(() =>
      parseWtlaneConfig(`
version = 1
[project]
name = "tls-demo"
[proxy]
tls = "custom"
`),
    ).toThrow(/tls_cert|tls_key/);
  });

  it("enforces Chain Mode loop circuit breaker (508), preserves X-Forwarded-Proto: https from trusted loopback, and routes via X-Forwarded-Host fallback", async () => {
    const stateDir = await makeTempDir("wtlane-chain-srv-");
    let capturedHeaders: http.IncomingHttpHeaders = {};

    const upstream = http.createServer((req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, proto: req.headers["x-forwarded-proto"] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;
    serversToClose.push({
      close: () => new Promise<void>((resolve) => upstream.close(() => resolve())),
    });

    const proxy = new BuiltinProxyServer({
      stateDir,
      port: 0,
      enableControlTower: false,
    });
    proxy.setRoutesFromRegistry(makeRegistryForHost("feat-chain.localhost", upstreamPort));
    const proxyPort = await proxy.listen();
    serversToClose.push({ close: () => proxy.closeGracefully(500) });

    // 1. Loop detection: incoming X-Wtlane-Hop: 1 MUST immediately return 508 Loop Detected
    const loopRes = await httpRequestRaw({
      port: proxyPort,
      headers: {
        Host: "feat-chain.localhost",
        Accept: "application/json",
        [WTLANE_HOP_HEADER]: "1",
      },
    });
    expect(loopRes.statusCode).toBe(508);
    expect(JSON.parse(loopRes.body).error).toBe("loop_detected");

    // 2. Trusted loopback X-Forwarded-Proto: https preservation + X-Forwarded-Host fallback
    // Simulates portless rewriting Host to 127.0.0.1:<relayPort> while sending X-Forwarded-Host & X-Forwarded-Proto: https
    const chainRes = await httpRequestRaw({
      port: proxyPort,
      path: "/api/ping",
      headers: {
        Host: `127.0.0.1:${proxyPort}`,
        "X-Forwarded-Host": "feat-chain.localhost",
        "X-Forwarded-Proto": "https",
      },
    });
    expect(chainRes.statusCode).toBe(200);
    expect(capturedHeaders["x-forwarded-proto"]).toBe("https");
    expect(capturedHeaders["x-forwarded-host"]).toBe("feat-chain.localhost");
    expect(capturedHeaders[WTLANE_HOP_HEADER]).toBe("1");

    // Telemetry captured the chained HTTPS request!
    const snap = proxy.getTelemetrySnapshot();
    expect(snap.total_requests_60s).toBe(1);
    expect(snap.recent[0]?.slug).toBe("feat-chain");
    expect(snap.recent[0]?.pathname).toBe("/api/ping");

    // 3. Untrusted (non-loopback) remoteAddress MUST NOT spoof X-Forwarded-Proto: https
    const spoofedHeaders = buildForwardedHeaders(
      {
        headers: {
          host: "feat-chain.localhost",
          "x-forwarded-proto": "https",
        },
        socket: { remoteAddress: "10.0.0.5" } as net.Socket,
      },
      "feat-chain.localhost",
      "http",
    );
    expect(spoofedHeaders["x-forwarded-proto"]).toBe("http");
    expect(spoofedHeaders[WTLANE_HOP_HEADER]).toBe("1");

    // 4. WebSocket upgrade raw request preserves X-Forwarded-Proto: https from loopback and injects X-Wtlane-Hop: 1
    const rawUpgrade = buildRawUpgradeRequest(
      {
        method: "GET",
        url: "/ws",
        httpVersion: "1.1",
        headers: {
          host: `127.0.0.1:${proxyPort}`,
          "x-forwarded-host": "feat-chain.localhost",
          "x-forwarded-proto": "https",
          upgrade: "websocket",
          connection: "Upgrade",
        },
        rawHeaders: [
          "Host",
          `127.0.0.1:${proxyPort}`,
          "X-Forwarded-Host",
          "feat-chain.localhost",
          "X-Forwarded-Proto",
          "https",
          "Upgrade",
          "websocket",
          "Connection",
          "Upgrade",
        ],
        socket: { remoteAddress: "::ffff:127.0.0.1" } as net.Socket,
      } as unknown as http.IncomingMessage,
      "feat-chain.localhost",
      "http",
      { preserveForwardedHost: true },
    );
    expect(rawUpgrade).toContain("X-Forwarded-Proto: https\r\n");
    expect(rawUpgrade).toContain("X-Forwarded-Host: feat-chain.localhost\r\n");
    expect(rawUpgrade).toContain("X-Wtlane-Hop: 1\r\n");
  });

  it("self-heals from Chain Mode relay failure to direct portless aliasing and records fallbackReason", async () => {
    const sandbox = await makeTempDir("wtlane-chain-fallback-");
    const binDir = path.join(sandbox, "bin");
    await mkdir(binDir, { recursive: true });
    const shimPath = path.join(binDir, "portless");
    await writeFile(shimPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    await chmod(shimPath, 0o755);

    const aliasCalls: string[][] = [];
    const fakePortless = new PortlessBackend({
      runner: async (_bin, args) => {
        if (args[0] === "--help") {
          return { exitCode: 0, stdout: "Commands:\n proxy\n alias\n", stderr: "" };
        }
        if (args[0] === "proxy" && args[1] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ running: true, protocol: "https", port: 443, pid: 9999 }),
            stderr: "",
          };
        }
        if (args[0] === "alias") {
          aliasCalls.push([...args]);
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    class FailingRelayBuiltin extends BuiltinProxyBackend {
      override async ensureChainRelayStarted(): Promise<{
        port: number;
        pid: number;
        reusedExisting: boolean;
      }> {
        throw new Error("simulated relay bind error");
      }
    }

    const manager = new ProxyManager({
      portless: fakePortless,
      builtin: new FailingRelayBuiltin(),
    });

    const env = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    const prepared = await manager.prepare(
      { mode: "auto", port: 1355, domain: "localhost", portless_telemetry: "chain" },
      { stateDir: path.join(sandbox, "state"), env, cwd: sandbox },
    );

    expect(prepared.kind).toBe("portless");
    expect(prepared.protocol).toBe("https");
    expect(prepared.port).toBe(443);
    expect(prepared.chainRelayPort).toBeUndefined();
    expect(prepared.fallbackReason).toMatch(/fell back to direct mode/i);
    expect(prepared.fallbackReason).toContain("simulated relay bind error");

    // Registering routes uses the app port directly (direct fallback!)
    await prepared.backend.registerRoutes(
      {
        workspaceId: "ws-1",
        routes: [
          {
            name: "web",
            service: "web",
            subdomain: "feat-x",
            hostname: "feat-x.localhost",
            path: "/",
            port: 14500,
          },
        ],
      },
      { stateDir: path.join(sandbox, "state"), env, cwd: sandbox },
    );
    expect(aliasCalls).toContainEqual(["alias", "feat-x", "14500", "--force"]);
  });

  it("invokes mkcert with exact host list, enforces 0o700 certs dir & 0o600 key, errors clearly when mkcert is missing, and serves native node:https with custom certs", async () => {
    const stateDir = await makeTempDir("wtlane-tls-state-");
    const certFixtureDir = await makeTempDir("wtlane-tls-fixture-");
    const { certPath: sampleCert, keyPath: sampleKey } =
      await generateSelfSignedCert(certFixtureDir);
    const { readFile } = await import("node:fs/promises");
    const [certPem, keyPem] = await Promise.all([readFile(sampleCert), readFile(sampleKey)]);

    // 1. Missing mkcert produces clear installation guidance
    await expect(
      ensureMkcertCredentials({
        stateDir,
        locateMkcert: async () => null,
      }),
    ).rejects.toThrow(/mkcert was not found in PATH.*brew install mkcert/i);

    // 2. mkcert runner invocation & 0o700 dir / 0o600 key permissions
    let capturedArgs: readonly string[] = [];
    const creds = await ensureMkcertCredentials({
      stateDir,
      locateMkcert: async () => "/usr/local/bin/mkcert",
      mkcertRunner: async (_bin, args) => {
        capturedArgs = args;
        const cIdx = args.indexOf("-cert-file");
        const kIdx = args.indexOf("-key-file");
        await writeFile(args[cIdx + 1] ?? "", certPem);
        await writeFile(args[kIdx + 1] ?? "", keyPem);
        return { exitCode: 0, stdout: "Created cert\n", stderr: "" };
      },
    });

    expect(capturedArgs.slice(-MKCERT_HOSTS.length)).toEqual([...MKCERT_HOSTS]);
    const certsDirStat = await stat(path.join(stateDir, "certs"));
    expect(certsDirStat.mode & 0o777).toBe(0o700);
    const keyStat = await stat(creds.keyPath);
    expect(keyStat.mode & 0o777).toBe(0o600);

    // 3. Symlinked certs/ directory is strictly rejected
    const badStateDir = await makeTempDir("wtlane-tls-symlink-");
    await symlink(certFixtureDir, path.join(badStateDir, "certs"));
    await expect(
      ensureMkcertCredentials({
        stateDir: badStateDir,
        locateMkcert: async () => "/usr/local/bin/mkcert",
      }),
    ).rejects.toThrow(/symbolic link/i);

    // 4. Custom TLS credentials validation (valid & invalid)
    const customCreds = await loadCustomTlsCredentials({
      tlsCert: sampleCert,
      tlsKey: sampleKey,
    });
    expect(customCreds.mode).toBe("custom");
    expect(customCreds.cert.toString("utf8")).toContain("BEGIN CERTIFICATE");

    await expect(
      loadCustomTlsCredentials({
        tlsCert: path.join(certFixtureDir, "missing.pem"),
        tlsKey: sampleKey,
      }),
    ).rejects.toThrow(ProxyError);

    // 5. BuiltinProxyServer serves real HTTPS traffic using custom TLS credentials + telemetry
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ proto: req.headers["x-forwarded-proto"] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;
    serversToClose.push({
      close: () => new Promise<void>((resolve) => upstream.close(() => resolve())),
    });

    const httpsProxy = new BuiltinProxyServer({
      stateDir,
      port: 0,
      enableControlTower: false,
      tls: { cert: customCreds.cert, key: customCreds.key },
    });
    httpsProxy.setRoutesFromRegistry(makeRegistryForHost("feat-chain.localhost", upstreamPort));
    const httpsPort = await httpsProxy.listen();
    serversToClose.push({ close: () => httpsProxy.closeGracefully(500) });

    expect(httpsProxy.serverProtocol).toBe("https");
    const tlsResp = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port: httpsPort,
          path: "/tls-check",
          headers: { Host: "feat-chain.localhost" },
          rejectUnauthorized: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

    expect(tlsResp.statusCode).toBe(200);
    expect(JSON.parse(tlsResp.body).proto).toBe("https");
    expect(httpsProxy.getTelemetrySnapshot().total_requests_60s).toBe(1);
  });

  it("P1-1: first wtlane up in portless Chain Mode hot-reloads the relay proxy so requests return 200 and increment telemetry", async () => {
    const sandbox = await makeTempDir("wtlane-chain-e2e-");
    const stateDir = await makeTempDir("wtl-ch-");
    const repoDir = path.join(sandbox, "repo");
    const binDir = path.join(sandbox, "bin");
    await mkdir(repoDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const git = (cwd: string, args: string[]) =>
      execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        encoding: "utf8",
      });

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1\n[project]\nname = "chain-e2e"\n[ports]\npool = [49600, 49699]\nslot_size = 10\n[ports.services]\nweb = 0\n[proxy]\nmode = "auto"\nport = 1355\nportless_telemetry = "chain"\n[routes.web]\nsubdomain = "{{worktree.slug}}"\nport_ref = "web"\n`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    const shimPath = path.join(binDir, "portless");
    await writeFile(shimPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    await chmod(shimPath, 0o755);

    const registeredAliasPorts: number[] = [];
    const fakePortless = new PortlessBackend({
      runner: async (_bin, args) => {
        if (args[0] === "--help") {
          return { exitCode: 0, stdout: "Commands:\n proxy\n alias\n", stderr: "" };
        }
        if (args[0] === "proxy" && args[1] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ running: true, protocol: "http", port: 1355, pid: 8888 }),
            stderr: "",
          };
        }
        if (args[0] === "alias" && args[1] !== "--remove") {
          registeredAliasPorts.push(Number.parseInt(args[2] ?? "0", 10));
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
    });
    const builtin = new BuiltinProxyBackend();
    serversToClose.push({
      close: async () => {
        await builtin.stop({ stateDir }).catch(() => {});
      },
    });
    const proxyManager = new ProxyManager({ portless: fakePortless, builtin });
    const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };

    const up = await runUp({
      worktreePath: repoDir,
      registry: { stateDir },
      env,
      proxyManager,
    });
    expect(up.proxyBackend).toBe("portless");
    const relayPort = registeredAliasPorts[0] ?? 0;
    expect(relayPort).toBeGreaterThan(0);
    const webPort = up.ports.web ?? 0;
    expect(webPort).toBeGreaterThan(0);

    // Bind app server on the exact port allocated by wtlane up
    const appServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, slug: up.slug }));
    });
    await new Promise<void>((resolve) => appServer.listen(webPort, "127.0.0.1", resolve));
    serversToClose.push({
      close: () => new Promise<void>((resolve) => appServer.close(() => resolve())),
    });

    // Request through the chain relay IMMEDIATELY after first runUp (must return 200, NOT 404!)
    const resp = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: relayPort,
          path: "/hello-chain",
          headers: { Host: `${up.slug}.localhost:${relayPort}` },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

    expect(resp.statusCode).toBe(200);
    expect(JSON.parse(resp.body)).toEqual({ ok: true, slug: up.slug });

    const telemetry = await getBuiltinProxyTelemetry({ stateDir });
    expect(telemetry?.total_requests_60s).toBeGreaterThanOrEqual(1);
    expect(telemetry?.recent.some((r) => r.pathname === "/hello-chain")).toBe(true);
  });

  it("P1-2: startUiServer returns https:// under builtin TLS and accepts 4-layer authenticated HTTPS POST mutations", async () => {
    const stateDir = await makeTempDir("wtl-uitls-");
    const certDir = await makeTempDir("wtlane-uitls-cert-");
    const { certPath, keyPath } = await generateSelfSignedCert(certDir);

    // Allocate free port for the TLS builtin daemon
    const freeServer = http.createServer();
    await new Promise<void>((resolve) => freeServer.listen(0, "127.0.0.1", resolve));
    const tlsPort = (freeServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => freeServer.close(() => resolve()));

    const builtin = new BuiltinProxyBackend();
    serversToClose.push({
      close: async () => {
        await builtin.stop({ stateDir }).catch(() => {});
      },
    });
    const proxyManager = new ProxyManager({ builtin });

    const started = await ensureControlTowerRunning({
      stateDir,
      cwd: certDir,
      proxyManager,
      proxyConfig: {
        mode: "builtin",
        port: tlsPort,
        domain: "localhost",
        tls: "custom",
        tls_cert: certPath,
        tls_key: keyPath,
      },
    });
    expect(started.hosting_mode).toBe("builtin");
    expect(started.url).toBe(`https://wtlane.localhost:${tlsPort}/`);

    // Fetch Control Tower HTML over HTTPS to obtain the runtime CSRF token
    const htmlResp = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port: tlsPort,
          path: "/",
          headers: { Host: `wtlane.localhost:${tlsPort}` },
          rejectUnauthorized: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(htmlResp.statusCode).toBe(200);
    const tokenMatch = /<meta name="wtlane-csrf" content="([a-f0-9]{64})">/i.exec(htmlResp.body);
    const csrfToken = tokenMatch?.[1] ?? "";
    expect(csrfToken).toMatch(/^[a-f0-9]{64}$/);

    // Authenticated POST /api/gc over HTTPS with all 4 CSRF layers must succeed (200)
    const postResp = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const payload = JSON.stringify({ dry_run: true });
      const req = https.request(
        {
          host: "127.0.0.1",
          port: tlsPort,
          method: "POST",
          path: "/api/gc",
          headers: {
            Host: `wtlane.localhost:${tlsPort}`,
            Origin: `https://wtlane.localhost:${tlsPort}`,
            "Sec-Fetch-Site": "same-origin",
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(payload)),
            [CSRF_TOKEN_HEADER]: csrfToken,
          },
          rejectUnauthorized: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
    expect(postResp.statusCode).toBe(200);
    expect(JSON.parse(postResp.body).ok).toBe(true);
  });
});
