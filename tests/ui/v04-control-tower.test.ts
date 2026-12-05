import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRotatingLogWriter } from "../../src/core/log-rotator.js";
import { runUp } from "../../src/core/orchestrator.js";
import { PROCESS_LEDGER_VERSION, writeProcessLedgerEntry } from "../../src/core/process-ledger.js";
import {
  listWorkspaceLogCandidates,
  runManagedForegroundProcess,
} from "../../src/core/process-manager.js";
import {
  CSRF_TOKEN_HEADER,
  createControlTowerHandler,
  generateCspNonce,
  generateCsrfToken,
  probePort,
  renderControlTowerPage,
} from "../../src/ui/index.js";
import { ensureWorkspaceLogsDir, resolveWorkspaceLogFilePath } from "../../src/utils/xdg.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const res = await execFileAsync("git", [...args], { cwd, encoding: "utf8" });
  return (res.stdout ?? "").trim();
}

async function rawHttpRequest(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: params.port,
        method: params.method,
        path: params.path,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (params.body !== undefined) {
      req.write(params.body);
    }
    req.end();
  });
}

describe("v0.4 M2 Control Tower 4-loop endpoints, security guardrails & SGR-only ANSI UI", () => {
  const tempDirs: string[] = [];
  const cleanupServers: Array<http.Server | net.Server> = [];
  const cleanupHandlers: Array<{ dispose(): Promise<void> }> = [];

  async function setupFixture() {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-ct-v04-"));
    tempDirs.push(rootDir);
    const stateDir = path.join(rootDir, "state");
    const primaryDir = path.join(rootDir, "repo");
    const linkedDir = path.join(rootDir, "wt-feature");

    await execFileAsync("git", ["init", "-b", "main", primaryDir]);
    await git(primaryDir, ["config", "user.email", "test@wtlane.local"]);
    await git(primaryDir, ["config", "user.name", "wtlane-test"]);
    await writeFile(
      path.join(primaryDir, ".env"),
      [
        "DATABASE_URL=postgres://admin:SuperSecretDbPass@127.0.0.1:5432/prod_db",
        "OPENAI_API_KEY=sk-proj-supersecretkey12345678",
        "APP_SECRET=topsecretvalue",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(primaryDir, "wtlane.toml"),
      [
        "version = 1",
        "",
        "[project]",
        'name = "tower-v04"',
        "",
        "[ports]",
        "pool = [19000, 19999]",
        "slot_size = 10",
        "",
        "[ports.services]",
        'web = { offset = 0, env = "PORT" }',
        'api = { offset = 1, env = "API_PORT" }',
        "",
        "[proxy]",
        'mode = "off"',
        "",
        "[routes.web]",
        'port_ref = "web"',
        'subdomain = "{{worktree.slug}}"',
        "",
      ].join("\n"),
      "utf8",
    );
    await git(primaryDir, ["add", "."]);
    await git(primaryDir, ["commit", "-m", "init"]);
    await git(primaryDir, ["worktree", "add", "-b", "feat-ct", linkedDir]);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: path.join(rootDir, "config"),
    };

    const primaryUp = await runUp({
      worktreePath: primaryDir,
      registry: { stateDir },
      env,
      noProxy: true,
    });
    const linkedUp = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
      env,
      noProxy: true,
      unsafeAllowPrimaryState: true,
    });

    return { rootDir, stateDir, primaryDir, linkedDir, env, primaryUp, linkedUp };
  }

  afterEach(async () => {
    while (cleanupHandlers.length > 0) {
      const h = cleanupHandlers.pop();
      if (h) await h.dispose();
    }
    while (cleanupServers.length > 0) {
      const s = cleanupServers.pop();
      if (s) {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) await rm(d, { recursive: true, force: true });
    }
  });

  it("serves redacted /logs and real-time /logs/stream SSE with zero watcher/timer leaks on disconnect", async () => {
    const fx = await setupFixture();
    const wsId = fx.linkedUp.worktree.workspaceId;
    await ensureWorkspaceLogsDir(wsId, { stateDir: fx.stateDir });
    const logPath = resolveWorkspaceLogFilePath(wsId, "proc-test-1", { stateDir: fx.stateDir });
    const writer = createRotatingLogWriter({ logPath });
    writer.write("boot ok DATABASE_URL=postgres://u:SecretPass@host:5432/db\n");
    writer.write("token sk-proj-LeakAttempt123456789\n");

    let serverPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      env: fx.env,
      cwd: fx.primaryDir,
      maxSseClients: 2,
      getAllowedPorts: () => new Set([serverPort]),
    });
    cleanupHandlers.push(handler);

    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanupServers.push(server);
    serverPort = (server.address() as net.AddressInfo).port;

    // 1. GET /api/lanes/:id/logs returns redacted tail JSON
    const logsResp = await rawHttpRequest({
      port: serverPort,
      method: "GET",
      path: `/api/lanes/${wsId}/logs?tail=50`,
      headers: { Host: `127.0.0.1:${serverPort}` },
    });
    expect(logsResp.status).toBe(200);
    const logsJson = JSON.parse(logsResp.body) as {
      ok: boolean;
      proc_id: string;
      lines: string[];
    };
    expect(logsJson.ok).toBe(true);
    expect(logsJson.proc_id).toBe("proc-test-1");
    expect(logsJson.lines.join("\n")).toContain("postgres://***:***@host:5432/db");
    expect(logsJson.lines.join("\n")).not.toContain("SecretPass");
    expect(logsJson.lines.join("\n")).not.toContain("sk-proj-LeakAttempt123456789");

    // 2. GET /api/lanes/:id/logs/stream streams initial + newly appended redacted lines, then releases watcher on close
    const receivedFrames: string[] = [];
    const sseReq = http.request({
      host: "127.0.0.1",
      port: serverPort,
      method: "GET",
      path: `/api/lanes/${wsId}/logs/stream?tail=50`,
      headers: { Host: `127.0.0.1:${serverPort}` },
    });

    await new Promise<void>((resolve, reject) => {
      sseReq.on("error", () => {});
      sseReq.on("response", (res) => {
        expect(res.statusCode).toBe(200);
        res.on("data", (chunk: Buffer) => {
          receivedFrames.push(chunk.toString("utf8"));
          const joined = receivedFrames.join("");
          if (joined.includes("LIVE_APPEND_OK")) {
            resolve();
          }
        });
        setTimeout(() => {
          writer.write("LIVE_APPEND_OK Authorization: Bearer super_live_bearer_secret\n");
        }, 120);
      });
      sseReq.end();
      setTimeout(() => reject(new Error("Timed out waiting for SSE log frame")), 6_000);
    });

    expect(handler.getActiveLogWatcherCount()).toBe(1);
    expect(handler.getActiveSseClientCount()).toBe(1);
    const sseBody = receivedFrames.join("");
    expect(sseBody).toContain("event: meta");
    expect(sseBody).toContain("event: log");
    expect(sseBody).toContain("LIVE_APPEND_OK");
    expect(sseBody).not.toContain("super_live_bearer_secret");

    // Disconnect client and verify zero watcher/SSE handle leaks!
    sseReq.destroy();
    await new Promise((r) => setTimeout(r, 150));
    expect(handler.getActiveLogWatcherCount()).toBe(0);
    expect(handler.getActiveSseClientCount()).toBe(0);

    await writer.close();
  });

  it("returns strictly non-secret routes & ports from /env-snippet (zero credential leakage)", async () => {
    const fx = await setupFixture();
    const wsId = fx.linkedUp.worktree.workspaceId;

    let serverPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      env: fx.env,
      cwd: fx.primaryDir,
      getAllowedPorts: () => new Set([serverPort]),
    });
    cleanupHandlers.push(handler);

    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanupServers.push(server);
    serverPort = (server.address() as net.AddressInfo).port;

    const resp = await rawHttpRequest({
      port: serverPort,
      method: "GET",
      path: `/api/lanes/${wsId}/env-snippet`,
      headers: { Host: `127.0.0.1:${serverPort}` },
    });
    expect(resp.status).toBe(200);
    const payload = JSON.parse(resp.body) as {
      ok: boolean;
      vars: Record<string, string>;
      snippet: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.vars.PORT).toBe(String(fx.linkedUp.ports.web));
    expect(payload.vars.API_PORT).toBe(String(fx.linkedUp.ports.api));
    expect(payload.vars.WEB_URL).toContain(`127.0.0.1:${fx.linkedUp.ports.web}`);

    // Zero secrets or DB URLs ever leaked!
    expect(resp.body).not.toContain("DATABASE_URL");
    expect(resp.body).not.toContain("SuperSecretDbPass");
    expect(resp.body).not.toContain("OPENAI_API_KEY");
    expect(resp.body).not.toContain("sk-proj-");
    expect(resp.body).not.toContain("APP_SECRET");
    expect(resp.body).not.toContain("topsecretvalue");
  });

  it("enforces 4-layer mutation guardrails and hard 403 primary-lane block on POST /api/lanes/:id/reset", async () => {
    const fx = await setupFixture();
    const primaryId = fx.primaryUp.worktree.workspaceId;
    const linkedId = fx.linkedUp.worktree.workspaceId;
    const runUpSpy = vi.fn(async () => fx.linkedUp);

    let serverPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      env: fx.env,
      cwd: fx.primaryDir,
      getAllowedPorts: () => new Set([serverPort]),
      runUpFn: runUpSpy,
    });
    cleanupHandlers.push(handler);
    const csrf = handler.getCsrfToken();

    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanupServers.push(server);
    serverPort = (server.address() as net.AddressInfo).port;

    const validHeaders = {
      Host: `127.0.0.1:${serverPort}`,
      Origin: `http://127.0.0.1:${serverPort}`,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
      [CSRF_TOKEN_HEADER]: csrf,
    };

    // 1. Guardrail rejections (Host, CSRF token, Origin, Sec-Fetch-Site, Content-Type)
    const badHost = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${linkedId}/reset`,
      headers: { ...validHeaders, Host: `evil.attacker:${serverPort}` },
      body: "{}",
    });
    expect(badHost.status).toBe(403);

    const badToken = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${linkedId}/reset`,
      headers: { ...validHeaders, [CSRF_TOKEN_HEADER]: "0".repeat(64) },
      body: "{}",
    });
    expect(badToken.status).toBe(403);

    const badOrigin = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${linkedId}/reset`,
      headers: { ...validHeaders, Origin: "https://evil.example" },
      body: "{}",
    });
    expect(badOrigin.status).toBe(403);

    const badFetchSite = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${linkedId}/reset`,
      headers: { ...validHeaders, "Sec-Fetch-Site": "cross-site" },
      body: "{}",
    });
    expect(badFetchSite.status).toBe(403);

    const badCt = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${linkedId}/reset`,
      headers: { ...validHeaders, "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(badCt.status).toBe(403);

    // 2. Hard 403 block on Primary worktree lane!
    const primaryReset = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${primaryId}/reset`,
      headers: validHeaders,
      body: "{}",
    });
    expect(primaryReset.status).toBe(403);
    expect(JSON.parse(primaryReset.body).error).toBe("primary_lane_reset_forbidden");
    expect(runUpSpy).not.toHaveBeenCalled();

    // 3. Valid POST on linked worktree lane triggers `resetState: true`.
    const linkedReset = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${linkedId}/reset`,
      headers: validHeaders,
      body: "{}",
    });
    expect(linkedReset.status).toBe(200);
    expect(runUpSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: fx.linkedUp.worktree.path,
        resetState: true,
      }),
    );
  });

  it("POST /api/lanes/:id/down stops managed process group and returns stopped_procs details", async () => {
    const fx = await setupFixture();
    const wsId = fx.linkedUp.worktree.workspaceId;
    const webPort = fx.linkedUp.ports.web;
    if (webPort === undefined) {
      throw new Error("Expected web port to be allocated");
    }

    const srvScript = path.join(fx.rootDir, "lane-srv.mjs");
    await writeFile(
      srvScript,
      `import net from "node:net";
const s = net.createServer();
s.listen(${webPort}, "127.0.0.1", () => console.log("READY"));
setInterval(() => {}, 1000);
`,
      "utf8",
    );

    const fgPromise = runManagedForegroundProcess({
      workspaceId: wsId,
      command: process.execPath,
      args: [srvScript],
      cwd: fx.linkedDir,
      env: { ...fx.linkedUp.env, PATH: process.env.PATH ?? "" },
      stateOptions: { stateDir: fx.stateDir },
      writeStdout: () => {},
      writeStderr: () => {},
      registerSignals: false,
    });

    // Wait for TCP listener to come up.
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if ((await probePort(webPort, 150)).listening) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await probePort(webPort, 150)).listening).toBe(true);

    let serverPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      env: fx.env,
      cwd: fx.primaryDir,
      getAllowedPorts: () => new Set([serverPort]),
    });
    cleanupHandlers.push(handler);

    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanupServers.push(server);
    serverPort = (server.address() as net.AddressInfo).port;

    const downResp = await rawHttpRequest({
      port: serverPort,
      method: "POST",
      path: `/api/lanes/${wsId}/down`,
      headers: {
        Host: `127.0.0.1:${serverPort}`,
        Origin: `http://127.0.0.1:${serverPort}`,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
        [CSRF_TOKEN_HEADER]: handler.getCsrfToken(),
      },
      body: JSON.stringify({ keep_state: false }),
    });
    expect(downResp.status).toBe(200);
    const downData = JSON.parse(downResp.body) as {
      ok: boolean;
      stopped_procs: Array<{ pid: number; status: string }>;
    };
    expect(downData.ok).toBe(true);
    expect(downData.stopped_procs).toHaveLength(1);
    expect(["stopped", "killed"]).toContain(downData.stopped_procs[0]?.status);

    await fgPromise;
    expect((await probePort(webPort, 200)).listening).toBe(false);
  });

  it("never trusts tampered ledger log_path outside workspace logs/ and rejects proc traversal (..)", async () => {
    const fx = await setupFixture();
    const wsId = fx.linkedUp.worktree.workspaceId;
    const outsideSecretFile = path.join(fx.rootDir, "outside-secret.txt");
    await writeFile(outsideSecretFile, "TOP_SECRET_OUTSIDE_FILE_CONTENT\n", "utf8");

    // Write a tampered ledger entry whose `log_path` points to an arbitrary file outside `logs/`.
    await writeProcessLedgerEntry(
      {
        version: PROCESS_LEDGER_VERSION,
        proc_id: "proc-tampered",
        workspace_id: wsId,
        pid: 999999,
        pgid: 999999,
        platform: process.platform === "darwin" ? "darwin" : "linux",
        command_fingerprint: "node:1234567890ab",
        command_display: "node server.js",
        cwd: fx.linkedDir,
        mode: "daemon",
        log_path: outsideSecretFile,
        started_at: new Date().toISOString(),
      },
      { stateDir: fx.stateDir },
    );

    // 1. `listWorkspaceLogCandidates` must ALWAYS derive canonical `<ws>/logs/proc-tampered.log`.
    const candidates = await listWorkspaceLogCandidates(wsId, { stateDir: fx.stateDir });
    const tampered = candidates.find((c) => c.procId === "proc-tampered");
    expect(tampered).toBeDefined();
    expect(tampered?.logPath).not.toBe(outsideSecretFile);
    expect(tampered?.logPath).toContain(path.join("logs", "proc-tampered.log"));

    let serverPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      env: fx.env,
      cwd: fx.primaryDir,
      getAllowedPorts: () => new Set([serverPort]),
    });
    cleanupHandlers.push(handler);

    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanupServers.push(server);
    serverPort = (server.address() as net.AddressInfo).port;

    // 2. GET /api/lanes/:id/logs?proc=proc-tampered must NEVER read outsideSecretFile.
    const logsResp = await rawHttpRequest({
      port: serverPort,
      method: "GET",
      path: `/api/lanes/${wsId}/logs?proc=proc-tampered`,
      headers: { Host: `127.0.0.1:${serverPort}` },
    });
    expect(logsResp.status).toBe(200);
    expect(logsResp.body).not.toContain("TOP_SECRET_OUTSIDE_FILE_CONTENT");
    expect(JSON.parse(logsResp.body).lines).toEqual([]);

    // 3. GET /api/lanes/:id/logs/stream?proc=proc-tampered must NEVER stream outsideSecretFile.
    const sseFrames: string[] = [];
    const sseReq = http.request({
      host: "127.0.0.1",
      port: serverPort,
      method: "GET",
      path: `/api/lanes/${wsId}/logs/stream?proc=proc-tampered`,
      headers: { Host: `127.0.0.1:${serverPort}` },
    });
    await new Promise<void>((resolve) => {
      sseReq.on("error", () => {});
      sseReq.on("response", (res) => {
        res.on("data", (chunk: Buffer) => {
          sseFrames.push(chunk.toString("utf8"));
          if (sseFrames.join("").includes("event: meta")) {
            setTimeout(resolve, 100);
          }
        });
      });
      sseReq.end();
    });
    sseReq.destroy();
    expect(sseFrames.join("")).not.toContain("TOP_SECRET_OUTSIDE_FILE_CONTENT");

    // 4. P2-2: `proc` query containing `..` (e.g. `a..b`) must be rejected with 400 on both endpoints!
    for (const badPath of [
      `/api/lanes/${wsId}/logs?proc=a..b`,
      `/api/lanes/${wsId}/logs/stream?proc=a..b`,
      `/api/lanes/${wsId}/logs?proc=..`,
    ]) {
      const badResp = await rawHttpRequest({
        port: serverPort,
        method: "GET",
        path: badPath,
        headers: { Host: `127.0.0.1:${serverPort}` },
      });
      expect(badResp.status).toBe(400);
      expect(JSON.parse(badResp.body).error).toBe("invalid_proc_id");
    }
  });

  it("enforces < 35 KB UTF-8 page gate, zero XSS/RCE surface, and safe SGR-only ANSI DOM rendering", () => {
    const csrf = generateCsrfToken();
    const nonce = generateCspNonce();
    const html = renderControlTowerPage(csrf, nonce);
    const bytes = Buffer.byteLength(html, "utf8");

    expect(bytes).toBeLessThan(35 * 1024);
    expect(html).not.toMatch(/innerHTML/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    // Zero arbitrary start/restart command execution endpoints or UI controls.
    expect(html).not.toContain("/start");
    expect(html).not.toContain("/restart");
    expect(html).not.toContain("/exec");

    // Extract inline JS and execute its exported `window.__wtlaneRenderAnsiLine` inside a fake DOM sandbox.
    const scriptMatch = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
    expect(scriptMatch).not.toBeNull();
    const code = scriptMatch?.[1] ?? "";

    interface FakeNode {
      nodeType: number;
      tagName?: string;
      className: string;
      textContent: string;
      childNodes: FakeNode[];
      hidden: boolean;
      checked: boolean;
      disabled: boolean;
      value: string;
      dataset: Record<string, string>;
      appendChild(child: FakeNode): FakeNode;
      append(...children: FakeNode[]): void;
      replaceChildren(...children: FakeNode[]): void;
      addEventListener(): void;
      setAttribute(): void;
      removeAttribute(): void;
      getAttribute(name: string): string | null;
      remove(): void;
    }

    const makeEl = (tag: string): FakeNode => {
      const node: FakeNode = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        childNodes: [],
        hidden: false,
        checked: false,
        disabled: false,
        value: "",
        dataset: {},
        appendChild(c) {
          this.childNodes.push(c);
          return c;
        },
        append(...cs) {
          this.childNodes.push(...cs);
        },
        replaceChildren(...cs) {
          this.childNodes = [...cs];
        },
        addEventListener() {},
        setAttribute() {},
        removeAttribute() {},
        getAttribute(name) {
          return name === "content" ? csrf : null;
        },
        remove() {},
      };
      return node;
    };

    const elCache = new Map<string, FakeNode>();
    const fakeDoc = {
      documentElement: makeEl("html"),
      querySelector: () => makeEl("meta"),
      getElementById: (id: string) => {
        let found = elCache.get(id);
        if (!found) {
          found = makeEl("div");
          elCache.set(id, found);
        }
        return found;
      },
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string): FakeNode => ({
        ...makeEl("#text"),
        nodeType: 3,
        tagName: undefined,
        textContent: text,
      }),
      addEventListener() {},
    };

    const fakeWindow: Record<string, unknown> = {
      matchMedia: () => ({ matches: false, addEventListener() {} }),
    };

    const sandbox = {
      window: fakeWindow,
      document: fakeDoc,
      localStorage: { getItem: () => null, setItem() {} },
      fetch: async () => ({
        ok: true,
        json: async () => ({ repos: [], lanes: [], recent_requests: [] }),
      }),
      URL,
      setTimeout,
      clearTimeout,
      navigator: {},
    };

    vm.runInNewContext(code, sandbox);
    const renderAnsiLine = fakeWindow.__wtlaneRenderAnsiLine as (
      raw: string,
      opts?: { readonly stream?: string; readonly ts?: string },
    ) => FakeNode;
    expect(typeof renderAnsiLine).toBe("function");

    // 1. SGR color + bold rendered safely via WCAG AA className + textContent
    const styledRow = renderAnsiLine("\x1b[1;31mERROR\x1b[0m ok \x1b[32mREADY\x1b[0m");
    expect(styledRow.childNodes).toHaveLength(3);
    expect(styledRow.childNodes[0]?.tagName).toBe("SPAN");
    expect(styledRow.childNodes[0]?.className).toBe("b f1");
    expect(styledRow.childNodes[0]?.textContent).toBe("ERROR");
    expect(styledRow.childNodes[1]?.textContent).toBe(" ok ");
    expect(styledRow.childNodes[2]?.className).toBe("f2");
    expect(styledRow.childNodes[2]?.textContent).toBe("READY");

    // 2. XSS, OSC 0/8 hyperlinks, non-SGR CSI, and 256-color/bg codes are stripped into safe text nodes
    const evilRow = renderAnsiLine(
      "\x1b]0;title-pwn\x07\x1b]8;;http://evil.test\x07\x1b[2J\x1b[38;5;196m\x1b[48;5;21m\x1b[31m<img src=x onerror=alert(1)><script>alert(2)</script>\x1b[0m",
    );
    expect(evilRow.childNodes).toHaveLength(1);
    expect(evilRow.childNodes[0]?.tagName).toBe("SPAN");
    expect(evilRow.childNodes[0]?.className).toBe("f1");
    expect(evilRow.childNodes[0]?.textContent).toBe(
      "<img src=x onerror=alert(1)><script>alert(2)</script>",
    );

    // 3. [REDACTED] renders as a dedicated neutral chip (.rd), stderr adds .e, and \r keeps final segment
    const redactedRow = renderAnsiLine("old-progress\rkey=[REDACTED] \x1b[2;3;4mmeta\x1b[0m", {
      stream: "stderr",
    });
    expect(redactedRow.className).toBe("ln e");
    expect(redactedRow.childNodes.map((n) => n.textContent).join("")).toBe("key=[REDACTED] meta");
    const chip = redactedRow.childNodes.find((n) => n.className === "rd");
    expect(chip?.textContent).toBe("[REDACTED]");
    const metaSpan = redactedRow.childNodes.find((n) => n.className === "dm it ul");
    expect(metaSpan?.textContent).toBe("meta");
  });

  it("renders Live Traffic thead/tbody cleanly via el(), keeps <input> textContent empty, and guards oG against modal race conditions", async () => {
    const csrf = generateCsrfToken();
    const nonce = generateCspNonce();
    const html = renderControlTowerPage(csrf, nonce);
    const scriptMatch = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
    const code = scriptMatch?.[1] ?? "";

    interface DomNode {
      nodeType: number;
      tagName?: string;
      id: string;
      className: string;
      textContent: string;
      childNodes: DomNode[];
      hidden: boolean;
      disabled: boolean;
      checked: boolean;
      value: string;
      title: string;
      dataset: Record<string, string>;
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild: (c: DomNode) => DomNode;
      append: (...cs: DomNode[]) => void;
      prepend: (...cs: DomNode[]) => void;
      replaceChildren: (...cs: DomNode[]) => void;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
      setAttribute: (k: string, v: string) => void;
      removeAttribute: (k: string) => void;
      getAttribute: (k: string) => string | null;
      remove: () => void;
      focus: () => void;
    }

    const makeEl = (tag: string): DomNode => {
      const attrs = new Map<string, string>();
      const node: DomNode = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: "",
        className: "",
        textContent: "",
        childNodes: [],
        hidden: false,
        disabled: false,
        checked: false,
        value: "",
        title: "",
        dataset: {},
        listeners: {},
        appendChild(c) {
          this.childNodes.push(c);
          return c;
        },
        append(...cs) {
          this.childNodes.push(...cs);
        },
        prepend(...cs) {
          this.childNodes.unshift(...cs);
        },
        replaceChildren(...cs) {
          this.childNodes = [...cs];
        },
        addEventListener(ev, fn) {
          this.listeners[ev] = this.listeners[ev] ?? [];
          this.listeners[ev].push(fn);
        },
        setAttribute(k, v) {
          attrs.set(k, v);
        },
        removeAttribute(k) {
          attrs.delete(k);
        },
        getAttribute(k) {
          return k === "content" ? csrf : (attrs.get(k) ?? null);
        },
        remove() {},
        focus() {},
      };
      return node;
    };

    const byId = new Map<string, DomNode>();
    const fakeDoc = {
      documentElement: makeEl("html"),
      querySelector: () => makeEl("meta"),
      getElementById: (id: string) => {
        let found = byId.get(id);
        if (!found) {
          found = makeEl("div");
          found.id = id;
          byId.set(id, found);
        }
        return found;
      },
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string): DomNode => ({
        ...makeEl("#text"),
        nodeType: 3,
        tagName: undefined,
        textContent: text,
      }),
      createDocumentFragment: () => makeEl("#fragment"),
      addEventListener() {},
    };

    const gcDeferred: { resolve?: (val: unknown) => void } = {};
    const gcPreviewPromise = new Promise((resolve) => {
      gcDeferred.resolve = resolve;
    });

    const sampleLane = {
      workspace_id: "ws-lane-1",
      slug: "feat-billing",
      repo_name: "acme-web",
      repo_common_dir: "/tmp/acme/.git",
      worktree_path: "/tmp/acme/feat-billing",
      branch: "feat-billing",
      slot: 599,
      status: "active",
      is_primary: false,
      is_current: true,
      requests_60s: 2,
      ports: [{ service: "web", port: 19990, listening: true, latency_ms: 2 }],
      routes: [
        {
          service: "web",
          hostname: "feat-billing.localhost",
          url: "http://feat-billing.localhost:1355",
          path: "/",
        },
      ],
      states: [{ name: "db", driver: "postgres", summary: "postgres · wtl_feat_billing_599" }],
      processes: [
        {
          procId: "p1",
          pid: 41822,
          pgid: 41822,
          alive: true,
          mode: "managed",
          commandDisplay: "pnpm dev",
        },
      ],
    };

    const snapshotPayload = {
      proxy: {
        backend: "builtin",
        running: true,
        port: 1355,
        uptime_ms: 12000,
        telemetry_available: true,
      },
      summary: { active_lanes: 1, stopped_lanes: 0, orphaned_lanes: 1, total_requests_60s: 2 },
      repos: [
        {
          repo_name: "acme-web",
          repo_root: "/tmp/acme",
          repo_common_dir: "/tmp/acme/.git",
          lanes: [sampleLane],
        },
      ],
      lanes: [sampleLane],
      recent_requests: [
        {
          ts: "2026-12-05T08:00:01.000Z",
          workspace_id: "ws-lane-1",
          slug: "feat-billing",
          method: "GET",
          pathname: "/api/orders",
          status: 200,
          duration_ms: 14,
          protocol: "http",
        },
        {
          ts: "2026-12-05T08:00:02.000Z",
          workspace_id: "ws-lane-1",
          slug: "feat-billing",
          method: "POST",
          pathname: "/api/fail",
          status: 500,
          duration_ms: 82,
          protocol: "http",
        },
      ],
    };

    const fakeWindow: Record<string, unknown> = {
      matchMedia: () => ({ matches: false, addEventListener() {} }),
    };

    vm.runInNewContext(code, {
      window: fakeWindow,
      document: fakeDoc,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async (url: string) => {
        if (url === "/api/gc/preview") {
          const data = await gcPreviewPromise;
          return { ok: true, json: async () => data };
        }
        return { ok: true, json: async () => snapshotPayload };
      },
      URL,
      setTimeout,
      clearTimeout,
      navigator: {},
    });

    // Wait for initial ref(0) snapshot fetch & render
    await new Promise((r) => setTimeout(r, 20));

    const collectAll = (root: DomNode): DomNode[] => {
      const out: DomNode[] = [root];
      for (const child of root.childNodes) {
        out.push(...collectAll(child));
      }
      return out;
    };

    const collectText = (node: DomNode): string =>
      node.childNodes.length > 0 ? node.childNodes.map(collectText).join("") : node.textContent;

    const tbRoot = byId.get("tb");
    const lrRoot = byId.get("lr");
    expect(tbRoot).toBeDefined();
    expect(lrRoot).toBeDefined();

    // Verify zero malformed className (e.g. "[object Object]") across entire rendered traffic & lanes DOM
    const allNodes = [...collectAll(tbRoot as DomNode), ...collectAll(lrRoot as DomNode)];
    for (const node of allNodes) {
      expect(typeof node.className).toBe("string");
      expect(node.className).not.toContain("[object");
    }

    // Verify Live Traffic table has 6 <th> headers and 2 <tbody> rows
    const thead = allNodes.find((n) => n.tagName === "THEAD");
    const tbody = allNodes.find((n) => n.tagName === "TBODY");
    expect(thead).toBeDefined();
    expect(tbody).toBeDefined();
    const thHeaders = collectAll(thead as DomNode)
      .filter((n) => n.tagName === "TH")
      .map((n) => n.textContent);
    expect(thHeaders).toEqual(["Time", "Method", "Lane", "Path", "Status", "Duration"]);

    const bodyRows = (tbody as DomNode).childNodes.filter((n) => n.tagName === "TR");
    expect(bodyRows).toHaveLength(2);
    expect(collectText(bodyRows[0] as DomNode)).toContain("/api/orders");
    expect(collectText(bodyRows[0] as DomNode)).toContain("200");
    expect(bodyRows[1]?.className).toBe("r5");
    expect(collectText(bodyRows[1] as DomNode)).toContain("/api/fail");
    expect(collectText(bodyRows[1] as DomNode)).toContain("500");

    // Verify P2-1 (oG async race guard) & P2-2 (<input> checkbox textContent is empty, not "0")
    const gcBtn = byId.get("b-gc");
    expect(gcBtn?.listeners.click?.length).toBeGreaterThan(0);
    gcBtn?.listeners.click?.[0]?.({ currentTarget: gcBtn });

    // Switch immediately to Stop Lane modal while /api/gc/preview is still pending
    const stopBtn = collectAll(lrRoot as DomNode).find(
      (n) => n.tagName === "BUTTON" && n.textContent === "Stop Lane",
    );
    expect(stopBtn).toBeDefined();
    stopBtn?.listeners.click?.[0]?.({ currentTarget: stopBtn });

    const modalBody = byId.get("my") as DomNode;
    const modalTitle = byId.get("mt") as DomNode;
    expect(modalTitle.textContent).toBe("Stop feat-billing?");
    const checkbox = collectAll(modalBody).find((n) => n.tagName === "INPUT");
    expect(checkbox).toBeDefined();
    expect(checkbox?.textContent).toBe("");

    // Now resolve the stale /api/gc/preview response — must NOT overwrite Stop Lane modal!
    gcDeferred.resolve?.({
      orphans: [{ slug: "stale-orphan", worktree_path: "/tmp/old", slot: 1 }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(modalTitle.textContent).toBe("Stop feat-billing?");
    expect(collectText(modalBody)).not.toContain("stale-orphan");
  });

  it("P1-3: returns 403 JSON on /logs and /logs/stream when workspace logs/ is tampered with a symlink, without crashing the server", async () => {
    const fx = await setupFixture();
    const wsId = fx.linkedUp.worktree.workspaceId;

    // Replace workspace logs/ dir with a symlink pointing outside stateDir
    const outsideDir = path.join(fx.rootDir, "outside-logs-target");
    await mkdir(outsideDir, { recursive: true });
    const wsDir = path.join(fx.stateDir, "workspaces", wsId);
    await mkdir(wsDir, { recursive: true });
    const logsDir = path.join(wsDir, "logs");
    await rm(logsDir, { recursive: true, force: true });
    await symlink(outsideDir, logsDir, "dir");

    let serverPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      env: fx.env,
      cwd: fx.primaryDir,
      getAllowedPorts: () => new Set([serverPort]),
    });
    cleanupHandlers.push(handler);

    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanupServers.push(server);
    serverPort = (server.address() as net.AddressInfo).port;

    const logsResp = await rawHttpRequest({
      port: serverPort,
      method: "GET",
      path: `/api/lanes/${wsId}/logs`,
      headers: { Host: `127.0.0.1:${serverPort}` },
    });
    expect(logsResp.status).toBe(403);
    expect(JSON.parse(logsResp.body).error).toBe("path_security_violation");

    const streamResp = await rawHttpRequest({
      port: serverPort,
      method: "GET",
      path: `/api/lanes/${wsId}/logs/stream`,
      headers: { Host: `127.0.0.1:${serverPort}` },
    });
    expect(streamResp.status).toBe(403);
    expect(JSON.parse(streamResp.body).error).toBe("path_security_violation");

    // Server MUST stay alive and serve normal requests cleanly afterwards
    const snapResp = await rawHttpRequest({
      port: serverPort,
      method: "GET",
      path: "/api/snapshot",
      headers: { Host: `127.0.0.1:${serverPort}` },
    });
    expect(snapResp.status).toBe(200);
  });

  it("renders Primary lane cards with empty states without leaking '0' before Stop Lane and keeps page <= 34 KB", async () => {
    const csrf = generateCsrfToken();
    const nonce = generateCspNonce();
    const html = renderControlTowerPage(csrf, nonce);
    const bytes = Buffer.byteLength(html, "utf8");
    expect(bytes).toBeLessThan(35 * 1024);
    expect(bytes).toBeLessThanOrEqual(34 * 1024);

    const scriptMatch = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
    const code = scriptMatch?.[1] ?? "";

    interface DomNode {
      nodeType: number;
      tagName?: string;
      id: string;
      className: string;
      textContent: string;
      childNodes: DomNode[];
      hidden: boolean;
      disabled: boolean;
      value: string;
      dataset: Record<string, string>;
      appendChild: (c: DomNode) => DomNode;
      append: (...cs: DomNode[]) => void;
      replaceChildren: (...cs: DomNode[]) => void;
      addEventListener: () => void;
      setAttribute: (k: string, v: string) => void;
      removeAttribute: () => void;
      getAttribute: (k: string) => string | null;
      remove: () => void;
    }

    const makeEl = (tag: string): DomNode => {
      const attrs = new Map<string, string>();
      return {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: "",
        className: "",
        textContent: "",
        childNodes: [],
        hidden: false,
        disabled: false,
        value: "",
        dataset: {},
        appendChild(c) {
          this.childNodes.push(c);
          return c;
        },
        append(...cs) {
          this.childNodes.push(...cs);
        },
        replaceChildren(...cs) {
          this.childNodes = [...cs];
        },
        addEventListener() {},
        setAttribute(k, v) {
          attrs.set(k, v);
        },
        removeAttribute() {},
        getAttribute(k) {
          return k === "content" ? csrf : (attrs.get(k) ?? null);
        },
        remove() {},
      };
    };

    const byId = new Map<string, DomNode>();
    const fakeDoc = {
      documentElement: makeEl("html"),
      querySelector: () => makeEl("meta"),
      getElementById: (id: string) => {
        let found = byId.get(id);
        if (!found) {
          found = makeEl("div");
          found.id = id;
          byId.set(id, found);
        }
        return found;
      },
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string): DomNode => ({
        ...makeEl("#text"),
        nodeType: 3,
        tagName: undefined,
        textContent: text,
      }),
      createDocumentFragment: () => makeEl("#fragment"),
      addEventListener() {},
    };

    const primaryNoStateLane = {
      workspace_id: "ws-primary-main",
      slug: "main",
      repo_name: "acme-web",
      repo_common_dir: "/tmp/acme/.git",
      worktree_path: "/tmp/acme",
      branch: "feat/auth-passkeys-very-long-branch-name",
      slot: 400,
      status: "active",
      is_primary: true,
      is_current: true,
      primary_fuse_protected: true,
      config_source: "repo",
      requests_60s: 0,
      ports: [{ service: "web", port: 14000, listening: true, latency_ms: 1 }],
      routes: [],
      states: [],
      processes: [],
    };

    const snapshotPayload = {
      proxy: { backend: "builtin", running: true, port: 1355, telemetry_available: true },
      summary: { active_lanes: 1, stopped_lanes: 0, orphaned_lanes: 0, total_requests_60s: 0 },
      repos: [
        {
          repo_name: "acme-web",
          repo_root: "/tmp/acme",
          repo_common_dir: "/tmp/acme/.git",
          lanes: [primaryNoStateLane],
        },
      ],
      lanes: [primaryNoStateLane],
      recent_requests: [],
    };

    vm.runInNewContext(code, {
      window: { matchMedia: () => ({ matches: false, addEventListener() {} }) },
      document: fakeDoc,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ ok: true, json: async () => snapshotPayload }),
      URL,
      setTimeout,
      clearTimeout,
      navigator: {},
    });

    await new Promise((r) => setTimeout(r, 20));

    const collectAll = (root: DomNode): DomNode[] => {
      const out: DomNode[] = [root];
      for (const child of root.childNodes) {
        out.push(...collectAll(child));
      }
      return out;
    };
    const collectText = (node: DomNode): string =>
      node.childNodes.length > 0 ? node.childNodes.map(collectText).join("") : node.textContent;

    const lrRoot = byId.get("lr") as DomNode;
    const allNodes = collectAll(lrRoot);
    const footer = allNodes.find((n) => n.className.includes("cf"));
    expect(footer).toBeDefined();

    // Footer must NEVER contain a stray "0" text node (regression for "0 Stop Lane").
    const footerNodes = collectAll(footer as DomNode);
    const zeroTextNodes = footerNodes.filter((n) => n.nodeType === 3 && n.textContent === "0");
    expect(zeroTextNodes).toHaveLength(0);
    expect(collectText(footer as DomNode)).not.toContain("0Stop Lane");
    expect(collectText(footer as DomNode)).not.toContain("0 Stop Lane");

    const footerButtons = footerNodes
      .filter((n) => n.tagName === "BUTTON")
      .map((n) => collectText(n));
    expect(footerButtons).toEqual(["Logs", "Copy Env", "Doctor", "Stop Lane"]);

    // Subtitle renders as a non-flex `.sb` block so CSS text-overflow:ellipsis works properly.
    const subtitle = allNodes.find((n) => n.className.split(" ").includes("sb"));
    expect(subtitle).toBeDefined();
    expect(subtitle?.className.split(" ")).not.toContain("fr");
    expect(collectText(subtitle as DomNode)).toContain("slot 400");
    expect(collectText(subtitle as DomNode)).toContain("✓ DB fuse");
    expect(collectText(subtitle as DomNode)).toContain("repo config");
  });
});
