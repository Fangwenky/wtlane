import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import vm from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import {
  formatGcMicroReceipt,
  formatGoMicroReceipt,
  formatGuardMicroReceipt,
  formatSnapMicroReceipt,
} from "../../src/cli/receipts.js";
import { acquireFileLock } from "../../src/core/lock.js";
import { runUp } from "../../src/core/orchestrator.js";
import { captureProcessIdentity } from "../../src/core/pid-guard.js";
import { PROCESS_LEDGER_VERSION, writeProcessLedgerEntry } from "../../src/core/process-ledger.js";
import { updateRegistry } from "../../src/core/registry.js";
import { listLaneSnapshots } from "../../src/core/snapshot.js";
import {
  readWtlaneStats,
  recordWtlaneStatEvent,
  summarizeWtlaneStats,
} from "../../src/core/stats.js";
import { detectWorktree } from "../../src/core/worktree.js";
import { runHook } from "../../src/hooks/runner.js";
import { createMcpServer, MCP_RESTORE_TOOL_DEFINITION } from "../../src/mcp/server.js";
import { createDefaultProxyManager, ProxyTelemetryStore } from "../../src/proxy/index.js";
import {
  createControlTowerHandler,
  generateCspNonce,
  generateCsrfToken,
  renderControlTowerPage,
} from "../../src/ui/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const noopProxy = createDefaultProxyManager();

function createSqliteDb(filePath: string, value: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS rows (id INTEGER PRIMARY KEY, val TEXT NOT NULL);");
    db.exec("DELETE FROM rows;");
    db.prepare("INSERT INTO rows (val) VALUES (?)").run(value);
  } finally {
    db.close();
  }
}

function readSqliteVal(filePath: string): string {
  const db = new DatabaseSync(filePath);
  try {
    const row = db.prepare("SELECT val FROM rows LIMIT 1").get() as { val: string } | undefined;
    return row?.val ?? "";
  } finally {
    db.close();
  }
}

function writeSqliteVal(filePath: string, value: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec("DELETE FROM rows;");
    db.prepare("INSERT INTO rows (val) VALUES (?)").run(value);
  } finally {
    db.close();
  }
}

async function createSqliteFixture() {
  const rootDir = await makeTempDir("wtlane-m3-suite-");
  const primaryWt = path.join(rootDir, "repo");
  const linkedWt = path.join(rootDir, "repo-linked");
  const stateDir = path.join(rootDir, "state");
  const configDir = path.join(rootDir, "config");

  await mkdir(primaryWt, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(configDir, { recursive: true });

  await execFileAsync("git", ["init", "-b", "main"], { cwd: primaryWt });
  await execFileAsync("git", ["config", "user.email", "test@wtlane.dev"], { cwd: primaryWt });
  await execFileAsync("git", ["config", "user.name", "wtlane-test"], { cwd: primaryWt });

  await mkdir(path.join(primaryWt, "data"), { recursive: true });
  createSqliteDb(path.join(primaryWt, "data", "app.sqlite"), "seed-v1");

  await writeFile(
    path.join(primaryWt, "wtlane.toml"),
    [
      "version = 1",
      "[project]",
      'name = "m3-demo"',
      "[ports]",
      "pool = [18100, 18999]",
      "slot_size = 10",
      "[ports.services]",
      "web = 0",
      "[env]",
      'output_mode = "none"',
      "[proxy]",
      'mode = "off"',
      "[state.db]",
      'driver = "sqlite"',
      'strategy = "copy"',
      'source = "data/app.sqlite"',
      'target = ".wtlane/app.sqlite"',
      'url_env = "DATABASE_URL"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(path.join(primaryWt, ".gitignore"), ".wtlane/\n", "utf8");
  await execFileAsync("git", ["add", "wtlane.toml", ".gitignore", "data/app.sqlite"], {
    cwd: primaryWt,
  });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: primaryWt });
  await execFileAsync("git", ["worktree", "add", linkedWt, "-b", "feat/warroom"], {
    cwd: primaryWt,
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WTLANE_STATE_DIR: stateDir,
    WTLANE_CONFIG_DIR: configDir,
  };

  await runUp({
    worktreePath: primaryWt,
    env,
    registry: { stateDir, env },
    configDir,
    proxyManager: noopProxy,
    noProxy: true,
    skipBootstrap: true,
  });
  const linkedUp = await runUp({
    worktreePath: linkedWt,
    env,
    registry: { stateDir, env },
    configDir,
    proxyManager: noopProxy,
    noProxy: true,
    skipBootstrap: true,
  });

  const primaryInfo = await detectWorktree(primaryWt);
  const linkedInfo = await detectWorktree(linkedWt);

  return {
    rootDir,
    primaryWt,
    linkedWt,
    primaryInfo,
    linkedInfo,
    linkedUp,
    stateDir,
    configDir,
    env,
  };
}

function sendHttpRaw(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: Buffer;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const bodyBuf = options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: {
          ...options.headers,
          ...(bodyBuf !== undefined ? { "Content-Length": String(bodyBuf.byteLength) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            body: rawBody.toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M3 — MCP --allow-ops (wtlane_snapshot / wtlane_restore)", () => {
  it("keeps default MCP strictly 8 read-only tools and exposes wtlane_snapshot + wtlane_restore under --allow-ops with strict security guardrails", async () => {
    const fx = await createSqliteFixture();
    const linkedDb = path.join(fx.linkedWt, ".wtlane", "app.sqlite");

    // Default read-only MCP strictly 8 tools
    const roServer = createMcpServer({
      stateDir: fx.stateDir,
      env: fx.env,
      proxyManager: noopProxy,
    });
    const roList = (await roServer.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    })) as { result: { tools: Array<{ name: string }> } };
    expect(roList.result.tools.map((t) => t.name)).toEqual([
      "wtlane_status",
      "wtlane_env",
      "wtlane_routes",
      "wtlane_doctor",
      "wtlane_ps",
      "wtlane_logs",
      "wtlane_traffic",
      "wtlane_recent_errors",
    ]);

    // --allow-ops exposes 12 tools with additionalProperties: false on snapshot & restore
    const opsServer = createMcpServer({
      stateDir: fx.stateDir,
      env: fx.env,
      allowOps: true,
      proxyManager: noopProxy,
    });
    const opsList = (await opsServer.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    })) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: { additionalProperties?: boolean; properties?: Record<string, unknown> };
        }>;
      };
    };
    expect(opsList.result.tools).toHaveLength(12);
    const snapSchema = opsList.result.tools.find((t) => t.name === "wtlane_snapshot")?.inputSchema;
    const restoreSchema = opsList.result.tools.find(
      (t) => t.name === "wtlane_restore",
    )?.inputSchema;
    expect(snapSchema?.additionalProperties).toBe(false);
    expect(restoreSchema?.additionalProperties).toBe(false);
    expect(Object.keys(snapSchema?.properties ?? {})).not.toContain("command");
    expect(Object.keys(restoreSchema?.properties ?? {})).not.toContain("command");

    // Reject arbitrary command arguments (JSON-RPC -32602 invalid params or tool isError)
    const badArgRes = (await opsServer.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "wtlane_snapshot",
        arguments: { cwd: fx.linkedWt, command: "rm -rf /" },
      },
    })) as {
      error?: { code: number; message: string };
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    if (badArgRes.error) {
      expect(badArgRes.error.code).toBe(-32602);
    } else {
      expect(badArgRes.result?.isError).toBe(true);
      expect(badArgRes.result?.content[0]?.text).toMatch(/unsupported|additional|unknown|invalid/i);
    }

    // Reject primary lane
    const primaryRes = (await opsServer.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "wtlane_snapshot",
        arguments: { cwd: fx.primaryWt, name: "forbidden" },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(primaryRes.result.isError).toBe(true);
    expect(primaryRes.result.content[0]?.text).toContain("PRIMARY_LANE_FORBIDDEN");

    // End-to-end save -> mutate -> restore via MCP + audit.jsonl written
    writeSqliteVal(linkedDb, "mcp-before");
    const saveRes = (await opsServer.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "wtlane_snapshot",
        arguments: { cwd: fx.linkedWt, name: "mcp-point" },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(saveRes.result.isError).toBeFalsy();

    writeSqliteVal(linkedDb, "mcp-broken");
    const restoreRes = (await opsServer.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "wtlane_restore",
        arguments: { cwd: fx.linkedWt, snapshot: "mcp-point" },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(restoreRes.result.isError).toBeFalsy();
    expect(readSqliteVal(linkedDb)).toBe("mcp-before");

    // Verify audit.jsonl recorded both operations
    const auditPath = path.join(
      fx.stateDir,
      "workspaces",
      fx.linkedInfo.workspaceId,
      "audit.jsonl",
    );
    const auditRaw = await readFile(auditPath, "utf8");
    expect(auditRaw).toContain('"action":"wtlane_snapshot"');
    expect(auditRaw).toContain('"action":"wtlane_restore"');

    // Tamper audit.jsonl into a symlink -> fail-closed before executing snapshot!
    const outsideFile = path.join(fx.rootDir, "outside-audit.txt");
    await writeFile(outsideFile, "do-not-touch\n", "utf8");
    await rm(auditPath, { force: true });
    await symlink(outsideFile, auditPath);
    const tamperedRes = (await opsServer.handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "wtlane_snapshot",
        arguments: { cwd: fx.linkedWt, name: "blocked-by-audit-symlink" },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(tamperedRes.result.isError).toBe(true);
    expect(await readFile(outsideFile, "utf8")).toBe("do-not-touch\n");
  });
});

describe("v0.5.0 M3 — War Room Control Tower (size, gzip, Error Spotlight, Error Pack, Snap APIs)", () => {
  it("enforces <= 45 KiB UTF-8 and <= 16 KiB gzip across 100 random high-entropy tokens, zero duplicate IDs, and zero CSS collisions", () => {
    let maxRaw = 0;
    let maxGz = 0;
    for (let i = 0; i < 100; i++) {
      const html = renderControlTowerPage(generateCsrfToken(), generateCspNonce());
      const raw = Buffer.byteLength(html, "utf8");
      const gz = gzipSync(Buffer.from(html, "utf8")).length;
      if (raw > maxRaw) maxRaw = raw;
      if (gz > maxGz) maxGz = gz;
    }
    expect(maxRaw).toBeLessThanOrEqual(45 * 1024);
    expect(maxGz).toBeLessThanOrEqual(16 * 1024);

    const html = renderControlTowerPage(randomBytes(32).toString("hex"), generateCspNonce());
    const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), (m) => m[1]);
    const dupIds = ids.filter((id, idx) => ids.indexOf(id) !== idx);
    expect(dupIds).toEqual([]);
    expect(html).not.toMatch(/innerHTML/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it("mounts Error Spotlight only on errors, updates red-dot favicon/title, supports dismiss, and strictly whitelists editor URLs in VM DOM", async () => {
    const html = renderControlTowerPage(generateCsrfToken(), generateCspNonce());
    const script = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i)?.[1] ?? "";

    interface MockNode {
      nodeType: number;
      tagName?: string;
      id: string;
      className: string;
      textContent: string;
      hidden: boolean;
      disabled: boolean;
      href?: string;
      value: string;
      title: string;
      style: Record<string, string>;
      childNodes: MockNode[];
      listeners: Record<string, Array<(e?: unknown) => void>>;
      attrs: Map<string, string>;
      parentNode: MockNode | null;
      appendChild(c: MockNode): MockNode;
      append(...cs: MockNode[]): void;
      prepend(...cs: MockNode[]): void;
      replaceChildren(...cs: MockNode[]): void;
      addEventListener(ev: string, fn: (e?: unknown) => void): void;
      setAttribute(k: string, v: string): void;
      removeAttribute(k: string): void;
      getAttribute(k: string): string | null;
      remove(): void;
      focus(): void;
    }

    const createDomHarness = (snapshotPayload: Record<string, unknown>) => {
      const byId = new Map<string, MockNode>();
      const makeEl = (tag: string, id = ""): MockNode => {
        const node: MockNode = {
          nodeType: 1,
          tagName: tag.toUpperCase(),
          id,
          className: "",
          textContent: "",
          hidden: false,
          disabled: false,
          value: "",
          title: "",
          style: {},
          childNodes: [],
          listeners: {},
          attrs: new Map(),
          parentNode: null,
          appendChild(c) {
            c.parentNode = this;
            this.childNodes.push(c);
            if (c.id) byId.set(c.id, c);
            return c;
          },
          append(...cs) {
            for (const c of cs) this.appendChild(c);
          },
          prepend(...cs) {
            for (const c of [...cs].reverse()) {
              c.parentNode = this;
              this.childNodes.unshift(c);
              if (c.id) byId.set(c.id, c);
            }
          },
          replaceChildren(...cs) {
            this.childNodes = [];
            for (const c of cs) this.appendChild(c);
          },
          addEventListener(ev, fn) {
            const list = this.listeners[ev] ?? [];
            list.push(fn);
            this.listeners[ev] = list;
          },
          setAttribute(k, v) {
            this.attrs.set(k, v);
            if (k === "id") {
              this.id = v;
              byId.set(v, this);
            }
          },
          removeAttribute(k) {
            this.attrs.delete(k);
          },
          getAttribute(k) {
            return this.attrs.get(k) ?? null;
          },
          remove() {
            if (this.parentNode) {
              this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
            }
            if (this.id) byId.delete(this.id);
          },
          focus() {},
        };
        if (id) byId.set(id, node);
        return node;
      };

      const staticIds = [
        "lvs",
        "sd",
        "sl",
        "pxi",
        "rf",
        "b-gc",
        "gcb",
        "b-rf",
        "b-th",
        "app",
        "ka",
        "kas",
        "kp",
        "kps",
        "km",
        "kms",
        "kr",
        "krs",
        "lr",
        "tc",
        "tb",
        "ft",
        "pop",
        "drw",
        "dh",
        "dk",
        "dt",
        "ls",
        "dx",
        "d2",
        "lt",
        "bep",
        "bf",
        "bc",
        "bl",
        "rc",
        "rm",
        "br",
        "lw",
        "lv",
        "le",
        "jp",
        "df",
        "db",
        "mb",
        "md",
        "mi",
        "mt",
        "ms",
        "mx",
        "my",
        "mc",
        "mo",
        "tr",
      ];
      for (const id of staticIds) makeEl("div", id);
      const favLink = makeEl("link");
      favLink.attrs.set(
        "href",
        "data:image/svg+xml,%3Csvg%20xmlns='http%3A%2F%2Fwww.w3.org/2000/svg'%3E%3C/svg%3E",
      );
      const csrfMeta = makeEl("meta");
      csrfMeta.attrs.set("content", "a".repeat(64));

      const doc = {
        title: "wtlane Control Tower",
        documentElement: Object.assign(makeEl("html"), { dataset: {} as Record<string, string> }),
        querySelector: (sel: string) =>
          sel.includes("wtlane-csrf") ? csrfMeta : sel.includes('rel="icon"') ? favLink : null,
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => makeEl(tag),
        createTextNode: (text: string): MockNode => ({
          ...makeEl("#text"),
          nodeType: 3,
          tagName: undefined,
          textContent: text,
        }),
        createDocumentFragment: () => makeEl("#fragment"),
        addEventListener() {},
      };

      vm.runInNewContext(script, {
        window: { matchMedia: () => ({ matches: false }) },
        document: doc,
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        fetch: async () => ({ ok: true, json: async () => snapshotPayload }),
        URL,
        setTimeout,
        clearTimeout,
        navigator: {},
      });

      return { doc, byId, favLink };
    };

    const collectAll = (root: MockNode): MockNode[] => [
      root,
      ...root.childNodes.flatMap((c) => collectAll(c)),
    ];

    // 1. Healthy snapshot -> #spot is COMPLETELY ABSENT from DOM
    const healthyLane = {
      workspace_id: "a".repeat(64),
      slug: "feat-clean",
      worktree_path: "/tmp/repo/feat-clean",
      repo_name: "demo",
      repo_common_dir: "/tmp/repo/.git",
      status: "active",
      slot: 1,
      is_current: true,
      is_primary: false,
      branch: "feat/clean",
      config_source: "repo",
      artifact_storage: "worktree",
      ports: [
        { service: "web", port: 14201, listening: true, latency_ms: 2 },
        { service: "worker", port: 14202, listening: false, latency_ms: null },
      ],
      routes: [],
      states: [{ name: "db", driver: "sqlite", summary: "sqlite:app.sqlite" }],
      processes: [],
      rss_bytes: 128 * 1024 * 1024,
      idle_seconds: 120,
      recent_errors: [],
      snapshots: [],
      editor_targets: { worktree_path: "/tmp/repo/feat-clean", repo_root: "/tmp/repo" },
      requests_60s: 4,
      primary_fuse_protected: true,
      updated_at: new Date().toISOString(),
    };
    const healthyHarness = createDomHarness({
      proxy: {
        backend: "builtin",
        running: true,
        port: 1355,
        uptime_ms: 5000,
        telemetry_available: true,
      },
      summary: { active_lanes: 1, stopped_lanes: 0, orphaned_lanes: 0, total_requests_60s: 4 },
      repos: [
        {
          repo_name: "demo",
          repo_root: "/tmp/repo",
          repo_common_dir: "/tmp/repo/.git",
          lanes: [healthyLane],
        },
      ],
      lanes: [healthyLane],
      recent_requests: [],
      stats: {
        guard_blocks_30d: 3,
        fuse_blocks_30d: 1,
        orphans_reclaimed_30d: 2,
        bytes_reclaimed_30d: 0,
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(healthyHarness.byId.get("spot")).toBeUndefined();
    expect(healthyHarness.doc.title).toBe("wtlane Control Tower");
    // Editor link strictly uses cursor://file/ whitelist
    const lrNodes = collectAll(healthyHarness.byId.get("lr") as MockNode);
    const editorAnchor = lrNodes.find(
      (n) => n.tagName === "A" && n.href?.startsWith("cursor://file/"),
    );
    expect(editorAnchor?.href).toBe("cursor://file/tmp/repo/feat-clean");
    // Idle port pill wraps "idle" in a separate <span class="t3 xs"> flex item so it never glues onto "worker:14202"
    const idlePill = lrNodes.find((n) => n.tagName === "SPAN" && n.className === "pc t3");
    expect(idlePill).toBeDefined();
    expect(idlePill?.childNodes).toHaveLength(3);
    expect(idlePill?.childNodes[0]?.className).toBe("dt d3");
    expect(idlePill?.childNodes[1]?.nodeType).toBe(3);
    expect(idlePill?.childNodes[1]?.textContent).toBe("worker:14202");
    expect(idlePill?.childNodes[2]?.tagName).toBe("SPAN");
    expect(idlePill?.childNodes[2]?.className).toBe("t3 xs");
    expect(idlePill?.childNodes[2]?.textContent).toBe("idle");
    // Footer stats rendered
    expect(healthyHarness.byId.get("ft")?.hidden).toBe(false);
    expect(healthyHarness.byId.get("ft")?.textContent).toContain("Blocked 4 primary-DB writes");

    // 2. Unhealthy snapshot -> #spot mounts, red-dot favicon + title update, dismiss removes #spot
    const failingLane = {
      ...healthyLane,
      workspace_id: "b".repeat(64),
      slug: "feat-broken",
      editor_targets: { worktree_path: "/tmp/../etc/passwd", repo_root: "/tmp/repo" },
      recent_errors: [
        {
          kind: "http_5xx",
          ts: new Date().toISOString(),
          http: { method: "POST", pathname: "/api/checkout", status: 500, duration_ms: 42 },
          stack_excerpt: ["TypeError: Cannot read properties of undefined"],
        },
      ],
    };
    const errHarness = createDomHarness({
      proxy: {
        backend: "builtin",
        running: true,
        port: 1355,
        uptime_ms: 5000,
        telemetry_available: true,
      },
      summary: { active_lanes: 1, stopped_lanes: 0, orphaned_lanes: 0, total_requests_60s: 1 },
      repos: [
        {
          repo_name: "demo",
          repo_root: "/tmp/repo",
          repo_common_dir: "/tmp/repo/.git",
          lanes: [failingLane],
        },
      ],
      lanes: [failingLane],
      recent_requests: [],
    });
    await new Promise((r) => setTimeout(r, 20));

    const spot = errHarness.byId.get("spot");
    expect(spot).toBeDefined();
    expect(errHarness.doc.title).toContain("● 1 error");
    expect(errHarness.favLink.href).toContain("%23EF4444");
    // Traversal editor path `/tmp/../etc/passwd` must NOT produce cursor:// link
    const errLrNodes = collectAll(errHarness.byId.get("lr") as MockNode);
    expect(errLrNodes.some((n) => n.tagName === "A" && n.href?.includes("etc"))).toBe(false);

    // Click dismiss button in #spot -> removes #spot and restores clean title
    const dismissBtn = collectAll(spot as MockNode).find(
      (n) => n.tagName === "BUTTON" && n.attrs.get("aria-label") === "Dismiss",
    );
    expect(dismissBtn).toBeDefined();
    dismissBtn?.listeners.click?.[0]?.({ currentTarget: dismissBtn });
    expect(errHarness.byId.get("spot")).toBeUndefined();
    expect(errHarness.doc.title).toBe("wtlane Control Tower");
  });

  it("serves gzipped HTML with Vary: Accept-Encoding, redacted Error Pack <= 6 KB, and 4-layer CSRF protected Snap & Reset APIs", async () => {
    const fx = await createSqliteFixture();
    const linkedWsId = fx.linkedInfo.workspaceId;
    const primaryWsId = fx.primaryInfo.workspaceId;
    const linkedDb = path.join(fx.linkedWt, ".wtlane", "app.sqlite");

    // Seed a managed log file containing secrets (PEM + DB URI + API key) to verify Error Pack redaction
    const logsDir = path.join(fx.stateDir, "workspaces", linkedWsId, "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      path.join(logsDir, "proc-err1.log"),
      `${[
        JSON.stringify({
          ts: new Date().toISOString(),
          stream: "stderr",
          line: "FATAL postgres://admin:TopSecretDbPass77@127.0.0.1:5432/prod sk-proj-SECRETKEY1234567890",
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          stream: "stderr",
          line: "-----BEGIN PRIVATE KEY-----",
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          stream: "stderr",
          line: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9SUPERSECRETPEM",
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          stream: "stderr",
          line: "-----END PRIVATE KEY-----",
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    let boundPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      configDir: fx.configDir,
      env: fx.env,
      cwd: fx.linkedWt,
      proxyManager: noopProxy,
      getAllowedPorts: () => (boundPort > 0 ? [boundPort] : []),
    });
    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    boundPort = port;
    const origin = `http://127.0.0.1:${port}`;
    const host = `127.0.0.1:${port}`;

    try {
      // 1. GET / with Accept-Encoding: gzip -> Content-Encoding: gzip + Vary: Accept-Encoding + <= 16 KiB
      const gzRes = await sendHttpRaw({
        port,
        method: "GET",
        path: "/",
        headers: { Host: host, "Accept-Encoding": "gzip" },
      });
      expect(gzRes.status).toBe(200);
      expect(gzRes.headers["content-encoding"]).toBe("gzip");
      expect(gzRes.headers.vary).toBe("Accept-Encoding");
      expect(gzRes.rawBody.byteLength).toBeLessThanOrEqual(16 * 1024);
      const html = gunzipSync(gzRes.rawBody).toString("utf8");
      const csrf = html.match(/<meta name="wtlane-csrf" content="([^"]+)">/)?.[1] ?? "";
      expect(csrf).toHaveLength(64);

      const mutHeaders = {
        Host: host,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        "X-Wtlane-Token": csrf,
        "Content-Type": "application/json",
      };

      // 2. GET /api/lanes/:id/error-pack -> <= 6 KB Markdown with ZERO secret leaks
      const epRes = await sendHttpRaw({
        port,
        method: "GET",
        path: `/api/lanes/${linkedWsId}/error-pack`,
        headers: { Host: host, "Sec-Fetch-Site": "same-origin" },
      });
      expect(epRes.status).toBe(200);
      const epJson = JSON.parse(epRes.body) as { ok: boolean; markdown: string };
      expect(epJson.ok).toBe(true);
      expect(Buffer.byteLength(epJson.markdown, "utf8")).toBeLessThanOrEqual(6 * 1024);
      expect(epJson.markdown).not.toContain("TopSecretDbPass77");
      expect(epJson.markdown).not.toContain("sk-proj-SECRETKEY1234567890");
      expect(epJson.markdown).not.toContain("SUPERSECRETPEM");

      // 3. Snap endpoints enforce 4-layer CSRF (cross-site rejected 403) and Primary 403
      const badCsrf = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/snapshots`,
        headers: { ...mutHeaders, "X-Wtlane-Token": "wrong" },
        body: "{}",
      });
      expect(badCsrf.status).toBe(403);

      const badDeleteCsrf = await sendHttpRaw({
        port,
        method: "DELETE",
        path: `/api/lanes/${linkedWsId}/snapshots/snap_deadbeef`,
        headers: { ...mutHeaders, Origin: "https://evil.example" },
        body: "{}",
      });
      expect(badDeleteCsrf.status).toBe(403);

      const primarySnap = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${primaryWsId}/snapshots`,
        headers: mutHeaders,
        body: JSON.stringify({ name: "nope" }),
      });
      expect(primarySnap.status).toBe(403);

      // 4. End-to-end Snap save -> mutate -> restore -> delete via War Room HTTP API
      writeSqliteVal(linkedDb, "ui-state-v1");
      const saveRes = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/snapshots`,
        headers: mutHeaders,
        body: JSON.stringify({ name: "ui-snap-1" }),
      });
      expect(saveRes.status).toBe(200);
      const saveData = JSON.parse(saveRes.body) as { ok: boolean; snapshot: { id: string } };
      expect(saveData.ok).toBe(true);
      const snapId = saveData.snapshot.id;

      writeSqliteVal(linkedDb, "ui-state-corrupted");
      const restoreRes = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/snapshots/${snapId}/restore`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(restoreRes.status).toBe(200);
      expect(readSqliteVal(linkedDb)).toBe("ui-state-v1");

      // 5. POST /api/lanes/:id/reset auto-saves a pre_reset safety snapshot before resetting DB
      writeSqliteVal(linkedDb, "before-ui-reset");
      const resetRes = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/reset`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(resetRes.status).toBe(200);
      expect(readSqliteVal(linkedDb)).toBe("seed-v1");
      const afterResetSnaps = await listLaneSnapshots({
        worktreePath: fx.linkedWt,
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
      });
      expect(afterResetSnaps.snapshots.some((s) => s.trigger === "pre_reset")).toBe(true);

      // 6. DELETE /api/lanes/:id/snapshots/:snapId removes the manual snapshot
      const delRes = await sendHttpRaw({
        port,
        method: "DELETE",
        path: `/api/lanes/${linkedWsId}/snapshots/${snapId}`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(delRes.status, `DELETE body: ${delRes.body}`).toBe(200);
      const delData = JSON.parse(delRes.body) as { snapshots: Array<{ id: string }> };
      expect(delData.snapshots.some((s) => s.id === snapId)).toBe(false);
    } finally {
      handler.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("prefers the real 5xx route and offending/crashed process in Error Pack headers on multi-route, multi-process lanes", async () => {
    const fx = await createSqliteFixture();
    const linkedWsId = fx.linkedInfo.workspaceId;

    // Register multiple routes: primary "web" route first, secondary "api" route second
    await updateRegistry(
      (reg) => {
        const current = reg.workspaces[linkedWsId];
        if (!current) return reg;
        return {
          ...reg,
          workspaces: {
            ...reg.workspaces,
            [linkedWsId]: {
              ...current,
              routes: {
                web: {
                  service: "web",
                  host: "web-multi.localhost",
                  subdomain: "web-multi",
                  path: "/",
                  port: 18100,
                  proxy_mode: "builtin",
                  protocol: "http",
                  proxy_port: 1355,
                },
                api: {
                  service: "api",
                  host: "api-multi.localhost",
                  subdomain: "api-multi",
                  path: "/",
                  port: 18101,
                  proxy_mode: "builtin",
                  protocol: "http",
                  proxy_port: 1355,
                },
              },
            },
          },
        };
      },
      { stateDir: fx.stateDir, env: fx.env },
    );

    const logsDir = path.join(fx.stateDir, "workspaces", linkedWsId, "logs");
    await mkdir(logsDir, { recursive: true });

    const webProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], {
      stdio: "ignore",
      detached: true,
    });
    const apiProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], {
      stdio: "ignore",
      detached: true,
    });
    const telemetryStore = new ProxyTelemetryStore();

    let boundPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      configDir: fx.configDir,
      env: fx.env,
      cwd: fx.linkedWt,
      proxyManager: noopProxy,
      telemetryStore,
      getAllowedPorts: () => (boundPort > 0 ? [boundPort] : []),
    });
    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    boundPort = port;
    const host = `127.0.0.1:${port}`;

    try {
      const webPid = webProc.pid as number;
      const apiPid = apiProc.pid as number;
      const [webIdent, apiIdent] = await Promise.all([
        captureProcessIdentity({
          pid: webPid,
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 10_000)"],
        }),
        captureProcessIdentity({
          pid: apiPid,
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 10_000)"],
        }),
      ]);
      if (!webIdent || !apiIdent) {
        throw new Error("Expected live process identities for spawned test processes");
      }

      const nowMs = Date.now();
      const errIso = new Date(nowMs).toISOString();
      const webLogPath = path.join(logsDir, "proc_a_web.log");
      const apiLogPath = path.join(logsDir, "proc_b_api.log");

      await writeFile(
        webLogPath,
        `${JSON.stringify({ ts: errIso, stream: "stdout", line: "web ready on :18100" })}\n`,
        "utf8",
      );
      await writeFile(
        apiLogPath,
        `${[
          JSON.stringify({
            ts: errIso,
            stream: "stderr",
            line: `${errIso} TypeError: Order total cannot be negative`,
          }),
          JSON.stringify({
            ts: errIso,
            stream: "stderr",
            line: "    at createOrder (/app/src/orders.ts:42:11)",
          }),
        ].join("\n")}\n`,
        "utf8",
      );

      await writeProcessLedgerEntry(
        {
          version: PROCESS_LEDGER_VERSION,
          proc_id: "proc_a_web",
          workspace_id: linkedWsId,
          pid: webIdent.pid,
          pgid: webIdent.pgid,
          platform: webIdent.platform,
          ...(webIdent.boot_id ? { boot_id: webIdent.boot_id } : {}),
          ...(webIdent.start_ticks ? { start_ticks: webIdent.start_ticks } : {}),
          ...(webIdent.lstart_utc ? { lstart_utc: webIdent.lstart_utc } : {}),
          command_fingerprint: webIdent.command_fingerprint,
          command_display: "pnpm --filter web dev",
          cwd: fx.linkedWt,
          mode: "daemon",
          log_path: webLogPath,
          started_at: new Date(nowMs - 10_000).toISOString(),
        },
        { stateDir: fx.stateDir, env: fx.env },
      );

      await writeProcessLedgerEntry(
        {
          version: PROCESS_LEDGER_VERSION,
          proc_id: "proc_b_api",
          workspace_id: linkedWsId,
          pid: apiIdent.pid,
          pgid: apiIdent.pgid,
          platform: apiIdent.platform,
          ...(apiIdent.boot_id ? { boot_id: apiIdent.boot_id } : {}),
          ...(apiIdent.start_ticks ? { start_ticks: apiIdent.start_ticks } : {}),
          ...(apiIdent.lstart_utc ? { lstart_utc: apiIdent.lstart_utc } : {}),
          command_fingerprint: apiIdent.command_fingerprint,
          command_display: "node api-server.js",
          cwd: fx.linkedWt,
          mode: "daemon",
          log_path: apiLogPath,
          started_at: new Date(nowMs - 5_000).toISOString(),
        },
        { stateDir: fx.stateDir, env: fx.env },
      );

      // Scenario 1: HTTP 500 hits the secondary `api` route and correlates with `proc_b_api`
      telemetryStore.record({
        workspace_id: linkedWsId,
        slug: fx.linkedUp.slug,
        service: "api",
        method: "POST",
        rawUrl: "/v1/orders",
        status: 500,
        duration_ms: 87,
        protocol: "http",
        now: nowMs,
      });

      const res1 = await sendHttpRaw({
        port,
        method: "GET",
        path: `/api/lanes/${linkedWsId}/error-pack`,
        headers: { Host: host, "Sec-Fetch-Site": "same-origin" },
      });
      expect(res1.status).toBe(200);
      const pack1 = JSON.parse(res1.body) as { ok: boolean; markdown: string };
      expect(pack1.ok).toBe(true);
      expect(pack1.markdown).toContain("- url: http://api-multi.localhost:1355/v1/orders");
      expect(pack1.markdown).not.toContain("- url: http://web-multi.localhost:1355");
      expect(pack1.markdown).toContain(`- process: node api-server.js · pid ${apiPid} · running`);
      expect(pack1.markdown).not.toContain("- process: pnpm --filter web dev");

      // Scenario 2: A newer exited worker crash takes priority over the still-running web process
      const workerCrashIso = new Date(nowMs + 5_000).toISOString();
      const workerLogPath = path.join(logsDir, "proc_c_worker.log");
      await writeFile(
        workerLogPath,
        `${JSON.stringify({
          ts: workerCrashIso,
          stream: "stderr",
          line: `${workerCrashIso} FATAL Exited with code 1: worker queue disconnected`,
        })}\n`,
        "utf8",
      );
      await writeProcessLedgerEntry(
        {
          version: PROCESS_LEDGER_VERSION,
          proc_id: "proc_c_worker",
          workspace_id: linkedWsId,
          pid: 999_999,
          pgid: 999_999,
          platform: process.platform === "darwin" ? "darwin" : "linux",
          command_fingerprint: "node",
          command_display: "node worker.js",
          cwd: fx.linkedWt,
          mode: "daemon",
          log_path: workerLogPath,
          started_at: new Date(nowMs - 2_000).toISOString(),
        },
        { stateDir: fx.stateDir, env: fx.env },
      );

      const res2 = await sendHttpRaw({
        port,
        method: "GET",
        path: `/api/lanes/${linkedWsId}/error-pack`,
        headers: { Host: host, "Sec-Fetch-Site": "same-origin" },
      });
      expect(res2.status).toBe(200);
      const pack2 = JSON.parse(res2.body) as { ok: boolean; markdown: string };
      expect(pack2.ok).toBe(true);
      expect(pack2.markdown).toContain("- process: node worker.js · pid 999999 · exited");
      expect(pack2.markdown).not.toContain("- process: pnpm --filter web dev");
    } finally {
      webProc.kill("SIGKILL");
      apiProc.kill("SIGKILL");
      await handler.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("v0.5.0 M3 — Micro-Receipts, Privacy-Free stats.json & Docs/Hard-Boundary Audits", () => {
  it("formats all 4 micro-receipts as 1 restrained line with zero emoji, zero '!', and NO_COLOR safety", () => {
    const receipts = [
      formatGoMicroReceipt({
        slug: "feat-auth",
        durationMs: 420,
        cowDurationMs: 110,
        url: "http://feat-auth.localhost:1355",
        color: false,
      }),
      formatGuardMicroReceipt({
        commandSummary: "prisma migrate reset",
        targetDb: "app_dev",
        monthCount: 3,
        nextHint: "wtlane run -- prisma migrate reset",
        color: false,
      }),
      formatSnapMicroReceipt({
        name: "pre-migrate-1",
        durationMs: 180,
        color: false,
      }),
      formatSnapMicroReceipt({
        skippedOver500Mb: true,
        dbName: "wtlane_big_db",
        sizeMb: 640,
        limitMb: 500,
        color: false,
      }),
      formatGcMicroReceipt({
        lanes: 2,
        ports: 4,
        diskBytes: 12 * 1024 * 1024,
        color: false,
      }),
    ];

    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const r of receipts) {
      const lines = r.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(r).not.toContain("!");
      expect(r).not.toContain("\u001b[");
      expect(emojiRe.test(r)).toBe(false);
    }
  });

  it("persists privacy-free stats.json at 0o600, rejects symlinks fail-closed, and stores zero paths or secrets", async () => {
    const rootDir = await makeTempDir("wtlane-m3-stats-");
    const stateDir = path.join(rootDir, "state");
    await mkdir(stateDir, { recursive: true });

    await recordWtlaneStatEvent(
      {
        guard_blocks: 2,
        fuse_blocks: 1,
        orphans_reclaimed: 3,
        bytes_reclaimed: 2_097_152,
        repoCommonDir: "/Users/secret-name/private-project/.git",
        coldInstallDurationMs: 1200,
      },
      { stateDir },
    );

    const statsPath = path.join(stateDir, "stats.json");
    const st = await lstat(statsPath);
    expect(st.mode & 0o777).toBe(0o600);

    const raw = await readFile(statsPath, "utf8");
    expect(raw).not.toContain("secret-name");
    expect(raw).not.toContain("private-project");

    const store = await readWtlaneStats({ stateDir });
    const summary = summarizeWtlaneStats(store);
    expect(summary.guard_blocks_30d).toBe(2);
    expect(summary.fuse_blocks_30d).toBe(1);
    expect(summary.orphans_reclaimed_30d).toBe(3);
    expect(summary.bytes_reclaimed_30d).toBe(2_097_152);

    // Symlinked stats.json fails closed without writing to target
    const target = path.join(rootDir, "outside-stats.json");
    await writeFile(target, "untouched\n", "utf8");
    await rm(statsPath, { force: true });
    await symlink(target, statsPath);
    await expect(recordWtlaneStatEvent({ guard_blocks: 1 }, { stateDir })).rejects.toThrow(
      /symlink|symbolic link/i,
    );
    expect(await readFile(target, "utf8")).toBe("untouched\n");
  });

  it("enforces SKILL.md <= 140 lines, 100% valid relative Markdown links across all 5 READMEs + docs, and package.json hard boundaries", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");

    // 1. package.json hard boundaries
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      "commander",
      "pg",
      "smol-toml",
      "yaml",
      "zod",
    ]);
    expect(pkg.files).toContain("dist");
    expect(pkg.files).not.toContain("assets");

    // 2. SKILL.md strictly <= 140 lines
    const skillRaw = await readFile(path.join(repoRoot, "skills/wtlane/SKILL.md"), "utf8");
    expect(skillRaw.trimEnd().split("\n").length).toBeLessThanOrEqual(140);

    // 3. Zero broken relative Markdown links across 5 READMEs, docs/*.md, and SKILL.md
    const mdFiles = [
      "README.md",
      "README.zh-CN.md",
      "README.ja.md",
      "README.ko.md",
      "README.es.md",
      "docs/quickstart.md",
      "docs/configuration.md",
      "docs/integrations.md",
      "skills/wtlane/SKILL.md",
    ];
    for (const relFile of mdFiles) {
      const absFile = path.join(repoRoot, relFile);
      const content = await readFile(absFile, "utf8");
      const dir = path.dirname(absFile);
      for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const rawTarget = (match[1] ?? "").trim();
        if (
          !rawTarget ||
          rawTarget.startsWith("http://") ||
          rawTarget.startsWith("https://") ||
          rawTarget.startsWith("#") ||
          rawTarget.startsWith("mailto:")
        ) {
          continue;
        }
        const targetPath = rawTarget.split("#")[0] ?? "";
        if (!targetPath) continue;
        const resolved = path.resolve(dir, targetPath);
        await expect(
          access(resolved),
          `Broken link "${rawTarget}" in ${relFile}`,
        ).resolves.toBeUndefined();
      }
    }
  });

  it("Round 1 regression: P1-5/6/7 UI error-pack/reset/snapshot security & audit, P2 gzip;q=0 / method split / force validation / MCP restore destructiveHint, P1-8/9 & P2 DOM, P1-10 hook stats timeout & P1-11 docs", async () => {
    const fx = await createSqliteFixture();
    const linkedWsId = fx.linkedInfo.workspaceId;
    const primaryWsId = fx.primaryInfo.workspaceId;

    // 1. P2 MCP wtlane_restore destructiveHint + strict args.snapshot validation
    expect(MCP_RESTORE_TOOL_DEFINITION.annotations.destructiveHint).toBe(true);
    const mcp = createMcpServer({
      cwd: fx.linkedWt,
      env: fx.env,
      stateDir: fx.stateDir,
      allowOps: true,
    });
    const badSnapArg = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 91,
      method: "tools/call",
      params: {
        name: "wtlane_restore",
        arguments: { cwd: fx.linkedWt, name: "ok", snapshot: "../evil" },
      },
    });
    expect(badSnapArg && "error" in badSnapArg ? badSnapArg.error.code : undefined).toBe(-32602);
    const conflictSnapArg = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 92,
      method: "tools/call",
      params: { name: "wtlane_restore", arguments: { cwd: fx.linkedWt, name: "a", snapshot: "b" } },
    });
    expect(
      conflictSnapArg && "error" in conflictSnapArg ? conflictSnapArg.error.code : undefined,
    ).toBe(-32602);

    // 2. UI backend P1-5, P1-6, P1-7 & P2 tests
    let boundPort = 0;
    const handler = createControlTowerHandler({
      stateDir: fx.stateDir,
      configDir: fx.configDir,
      env: fx.env,
      cwd: fx.linkedWt,
      proxyManager: noopProxy,
      getAllowedPorts: () => (boundPort > 0 ? [boundPort] : []),
    });
    const server = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    boundPort = port;
    const host = `127.0.0.1:${port}`;
    const origin = `http://${host}`;

    try {
      // P2: Accept-Encoding: gzip;q=0 must NOT compress
      const noGzRes = await sendHttpRaw({
        port,
        method: "GET",
        path: "/",
        headers: { Host: host, "Accept-Encoding": "gzip;q=0" },
      });
      expect(noGzRes.status).toBe(200);
      expect(noGzRes.headers["content-encoding"]).toBeUndefined();
      const csrf = noGzRes.body.match(/<meta name="wtlane-csrf" content="([^"]+)">/)?.[1] ?? "";
      expect(csrf).toHaveLength(64);
      const mutHeaders = {
        Host: host,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        "X-Wtlane-Token": csrf,
        "Content-Type": "application/json",
      };

      // P2: Clear 405 separation between DELETE /:snapId and POST /:snapId/delete
      const postBareDelete = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/snapshots/snap_deadbeef`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(postBareDelete.status).toBe(405);
      expect(postBareDelete.headers.allow).toBe("DELETE");

      const delPostSuffix = await sendHttpRaw({
        port,
        method: "DELETE",
        path: `/api/lanes/${linkedWsId}/snapshots/snap_deadbeef/delete`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(delPostSuffix.status).toBe(405);
      expect(delPostSuffix.headers.allow).toBe("POST");

      // P2: POST /snapshots rejects non-boolean force and returns sanitized snapshot (no internal paths)
      const badForce = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/snapshots`,
        headers: mutHeaders,
        body: JSON.stringify({ name: "s1", force: "yes" }),
      });
      expect(badForce.status).toBe(400);

      const goodSnap = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/snapshots`,
        headers: mutHeaders,
        body: JSON.stringify({ name: "sanitized-1" }),
      });
      expect(goodSnap.status).toBe(200);
      expect(goodSnap.body).not.toContain("target_path");
      expect(goodSnap.body).not.toContain("artifact_file");

      // P1-7: Primary 403 on snapshot write records `denied` audit event; missing target records `error` audit event
      const primaryDeny = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${primaryWsId}/snapshots`,
        headers: mutHeaders,
        body: JSON.stringify({ name: "nope" }),
      });
      expect(primaryDeny.status).toBe(403);
      const primaryAudit = await readFile(
        path.join(fx.stateDir, "workspaces", primaryWsId, "audit.jsonl"),
        "utf8",
      );
      expect(primaryAudit).toContain('"action":"ui_snapshot_save"');
      expect(primaryAudit).toContain('"outcome":"denied"');

      const missingRestore = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/snapshots/snap_000000000000000000000000/restore`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(missingRestore.status).toBe(500);
      const linkedAudit = await readFile(
        path.join(fx.stateDir, "workspaces", linkedWsId, "audit.jsonl"),
        "utf8",
      );
      expect(linkedAudit).toContain('"action":"ui_snapshot_restore"');
      expect(linkedAudit).toContain('"outcome":"error"');

      // P1-6: Reset records `allowed` audit event, and rejects symlinked audit.jsonl with 403
      const resetOk = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/reset`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(resetOk.status).toBe(200);
      const auditAfterReset = await readFile(
        path.join(fx.stateDir, "workspaces", linkedWsId, "audit.jsonl"),
        "utf8",
      );
      expect(auditAfterReset).toContain('"action":"ui_reset"');
      expect(auditAfterReset).toContain('"outcome":"allowed"');

      const outsideTarget = path.join(fx.rootDir, "outside-audit.txt");
      await writeFile(outsideTarget, "untouched\n", "utf8");
      const linkedAuditPath = path.join(fx.stateDir, "workspaces", linkedWsId, "audit.jsonl");
      await rm(linkedAuditPath, { force: true });
      await symlink(outsideTarget, linkedAuditPath);
      const resetSymlink = await sendHttpRaw({
        port,
        method: "POST",
        path: `/api/lanes/${linkedWsId}/reset`,
        headers: mutHeaders,
        body: "{}",
      });
      expect(resetSymlink.status).toBe(403);
      expect(JSON.parse(resetSymlink.body).error).toBe("path_security_violation");
      expect(await readFile(outsideTarget, "utf8")).toBe("untouched\n");

      // P1-5: GET /error-pack returns 403 path_security_violation when workspace logs/ is symlinked
      const linkedLogsDir = path.join(fx.stateDir, "workspaces", linkedWsId, "logs");
      await rm(linkedLogsDir, { recursive: true, force: true });
      await symlink(fx.rootDir, linkedLogsDir);
      const epSymlink = await sendHttpRaw({
        port,
        method: "GET",
        path: `/api/lanes/${linkedWsId}/error-pack`,
        headers: { Host: host, "Sec-Fetch-Site": "same-origin" },
      });
      expect(epSymlink.status).toBe(403);
      expect(JSON.parse(epSymlink.body).error).toBe("path_security_violation");
    } finally {
      handler.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 3. P1-8, P1-9 & P2 Frontend VM DOM regression (re-alert after recovery & new 5xx ts, Cancel keeps popover open, POSIX cd escaping)
    const html = renderControlTowerPage("a".repeat(64), "b".repeat(22));
    const script = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i)?.[1] ?? "";
    const byId = new Map<string, Record<string, unknown>>();
    const docListeners: Record<string, Array<(e: unknown) => void>> = {};
    let copiedText = "";

    type VmNode = {
      tagName?: string;
      id: string;
      className: string;
      classList: { contains: (c: string) => boolean };
      hidden: boolean;
      textContent: string;
      style: Record<string, string>;
      childNodes: VmNode[];
      parentNode: VmNode | null;
      attrs: Map<string, string>;
      listeners: Record<string, Array<(e: unknown) => void>>;
      nextSibling: VmNode | null;
      offsetWidth: number;
      offsetHeight: number;
      appendChild: (c: VmNode) => VmNode;
      append: (...cs: VmNode[]) => void;
      prepend: (...cs: VmNode[]) => void;
      after: (c: VmNode) => void;
      replaceChildren: (...cs: VmNode[]) => void;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
      setAttribute: (k: string, v: string) => void;
      removeAttribute: (k: string) => void;
      getAttribute: (k: string) => string | null;
      remove: () => void;
      contains: (t: unknown) => boolean;
      querySelector: (sel: string) => VmNode | null;
      querySelectorAll: (sel: string) => VmNode[];
      getBoundingClientRect: () => { right: number; bottom: number; top: number; left: number };
      focus: () => void;
    };

    const collect = (n: VmNode): VmNode[] => [n, ...n.childNodes.flatMap(collect)];
    const makeNode = (tag: string, id = ""): VmNode => {
      const node: VmNode = {
        tagName: tag.toUpperCase(),
        id,
        className: "",
        classList: {
          contains(c: string) {
            return node.className.split(/\s+/).includes(c);
          },
        },
        hidden: id === "pop" || id === "drw" || id === "mb",
        textContent: "",
        style: {},
        childNodes: [],
        parentNode: null,
        attrs: new Map(),
        listeners: {},
        get nextSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.childNodes.indexOf(this);
          return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
        },
        offsetWidth: 336,
        offsetHeight: 200,
        appendChild(c) {
          c.parentNode = this;
          this.childNodes.push(c);
          if (c.id) byId.set(c.id, c);
          return c;
        },
        append(...cs) {
          for (const c of cs) this.appendChild(c);
        },
        prepend(...cs) {
          for (const c of [...cs].reverse()) {
            c.parentNode = this;
            this.childNodes.unshift(c);
            if (c.id) byId.set(c.id, c);
          }
        },
        after(c) {
          if (!this.parentNode) return;
          const idx = this.parentNode.childNodes.indexOf(this);
          c.parentNode = this.parentNode;
          this.parentNode.childNodes.splice(idx + 1, 0, c);
        },
        replaceChildren(...cs) {
          this.childNodes = [];
          for (const c of cs) this.appendChild(c);
        },
        addEventListener(ev, fn) {
          const list = this.listeners[ev] ?? [];
          list.push(fn);
          this.listeners[ev] = list;
        },
        setAttribute(k, v) {
          this.attrs.set(k, v);
          if (k === "id") {
            this.id = v;
            byId.set(v, this);
          }
        },
        removeAttribute(k) {
          this.attrs.delete(k);
        },
        getAttribute(k) {
          return this.attrs.get(k) ?? null;
        },
        remove() {
          if (this.parentNode) {
            this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
            this.parentNode = null;
          }
          if (this.id) byId.delete(this.id);
        },
        contains(t) {
          return collect(this).includes(t as VmNode);
        },
        querySelector(sel) {
          if (sel === "button") return collect(this).find((n) => n.tagName === "BUTTON") ?? null;
          return null;
        },
        querySelectorAll(sel) {
          if (sel === ".ne") return collect(this).filter((n) => n.classList.contains("ne"));
          return [];
        },
        getBoundingClientRect: () => ({ right: 500, bottom: 200, top: 170, left: 420 }),
        focus() {},
      };
      if (id) byId.set(id, node);
      return node;
    };

    for (const id of [
      "lvs",
      "sd",
      "sl",
      "pxi",
      "rf",
      "b-gc",
      "gcb",
      "b-rf",
      "b-th",
      "app",
      "ka",
      "kas",
      "kp",
      "kps",
      "km",
      "kms",
      "kr",
      "krs",
      "lr",
      "tc",
      "tb",
      "ft",
      "pop",
      "drw",
      "dh",
      "dk",
      "dt",
      "ls",
      "dx",
      "d2",
      "lt",
      "bep",
      "bf",
      "bc",
      "bl",
      "rc",
      "rm",
      "br",
      "lw",
      "lv",
      "le",
      "jp",
      "df",
      "db",
      "mb",
      "md",
      "mi",
      "mt",
      "ms",
      "mx",
      "my",
      "mc",
      "mo",
      "tr",
    ]) {
      makeNode("div", id);
    }
    const csrfMeta = makeNode("meta");
    csrfMeta.attrs.set("content", "a".repeat(64));
    const favLink = makeNode("link");
    favLink.attrs.set(
      "href",
      "data:image/svg+xml,%3Csvg%20xmlns='http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%3E%3C/svg%3E",
    );

    const trickyPath = "/tmp/repo/a'b$(id)";
    const baseLane = {
      workspace_id: "c".repeat(64),
      slug: "feat-r1",
      worktree_path: trickyPath,
      repo_name: "demo",
      repo_common_dir: "/tmp/repo/.git",
      status: "active",
      slot: 1,
      is_current: true,
      is_primary: false,
      branch: "feat/r1",
      config_source: "repo",
      artifact_storage: "worktree",
      ports: [
        { service: "web", port: 14201, listening: true, latency_ms: 2 },
        { service: "worker", port: 14202, listening: false, latency_ms: null },
      ],
      routes: [],
      states: [{ name: "db", driver: "sqlite", summary: "sqlite:app.sqlite" }],
      processes: [],
      rss_bytes: 0,
      idle_seconds: 10,
      recent_errors: [
        {
          kind: "http_5xx",
          ts: "2026-12-06T10:00:00.000Z",
          http: { method: "GET", pathname: "/api/boom", status: 500, duration_ms: 10 },
          stack_excerpt: ["Error: boom 1"],
        },
      ],
      snapshots: [
        {
          id: "snap_11112222",
          name: "before-fix",
          kind: "manual",
          created_at: "2026-12-06T09:00:00.000Z",
          duration_ms: 50,
          size_bytes: 4096,
          drivers: [],
        },
      ],
      editor_targets: { worktree_path: "/tmp/repo/feat-r1", repo_root: "/tmp/repo" },
      requests_60s: 1,
      primary_fuse_protected: true,
      updated_at: "2026-12-06T10:00:00.000Z",
    };

    let currentPayload: Record<string, unknown> = {
      proxy: {
        backend: "builtin",
        running: true,
        port: 1355,
        uptime_ms: 1000,
        telemetry_available: true,
      },
      summary: { active_lanes: 1, stopped_lanes: 0, orphaned_lanes: 0, total_requests_60s: 1 },
      repos: [
        {
          repo_name: "demo",
          repo_root: "/tmp/repo",
          repo_common_dir: "/tmp/repo/.git",
          lanes: [baseLane],
        },
      ],
      lanes: [baseLane],
      recent_requests: [],
    };

    const doc = {
      title: "wtlane Control Tower",
      documentElement: Object.assign(makeNode("html"), { dataset: {} as Record<string, string> }),
      querySelector: (sel: string) => {
        if (sel.includes("wtlane-csrf")) return csrfMeta;
        if (sel.includes('rel="icon"')) return favLink;
        const pfMatch = /^\[data-pf="([^"]+)"\]$/.exec(sel);
        if (pfMatch?.[1]) {
          return (
            collect(byId.get("lr") as VmNode).find((n) => n.attrs.get("data-pf") === pfMatch[1]) ??
            null
          );
        }
        return null;
      },
      getElementById: (id: string) => (byId.get(id) as VmNode | undefined) ?? null,
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (text: string) => Object.assign(makeNode("#text"), { textContent: text }),
      createDocumentFragment: () => makeNode("#fragment"),
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = docListeners[ev] ?? [];
        list.push(fn);
        docListeners[ev] = list;
      },
    };

    vm.runInNewContext(script, {
      window: { innerWidth: 1280, innerHeight: 800, matchMedia: () => ({ matches: false }) },
      document: doc,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ ok: true, json: async () => currentPayload }),
      URL,
      setTimeout,
      clearTimeout,
      navigator: {
        clipboard: {
          writeText: async (s: string) => {
            copiedText = s;
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    // P1-8: Dismiss 5xx -> refresh with newer 5xx timestamp -> #spot RE-APPEARS!
    const spot1 = byId.get("spot") as VmNode;
    expect(spot1).toBeDefined();
    const dismissBtn = collect(spot1).find((n) => n.attrs.get("aria-label") === "Dismiss");
    dismissBtn?.listeners.click?.[0]?.({ currentTarget: dismissBtn });
    expect(byId.get("spot")).toBeUndefined();

    // Update payload with a NEWER 5xx timestamp and click Refresh
    const laneNew5xx = {
      ...baseLane,
      recent_errors: [
        {
          kind: "http_5xx",
          ts: "2026-12-06T10:05:00.000Z",
          http: { method: "GET", pathname: "/api/boom", status: 500, duration_ms: 12 },
          stack_excerpt: ["Error: boom 2"],
        },
      ],
    };
    currentPayload = {
      ...currentPayload,
      repos: [
        {
          repo_name: "demo",
          repo_root: "/tmp/repo",
          repo_common_dir: "/tmp/repo/.git",
          lanes: [laneNew5xx],
        },
      ],
      lanes: [laneNew5xx],
    };
    const rfBtn = byId.get("b-rf") as VmNode;
    rfBtn.listeners.click?.[0]?.({ currentTarget: rfBtn });
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get("spot")).toBeDefined();

    // P1-9: Snap popover inline restore Cancel keeps #pop open (stopPropagation + composedPath)
    const snapBtn = collect(byId.get("lr") as VmNode).find(
      (n) => n.tagName === "BUTTON" && n.attrs.get("aria-haspopup") === "dialog",
    );
    expect(snapBtn).toBeDefined();
    snapBtn?.listeners.click?.[0]?.({ currentTarget: snapBtn, target: snapBtn });
    const pop = byId.get("pop") as VmNode;
    expect(pop.hidden).toBe(false);
    const restoreTrigger = collect(pop).find(
      (n) => n.tagName === "BUTTON" && n.textContent === "Restore",
    );
    restoreTrigger?.listeners.click?.[0]?.({
      currentTarget: restoreTrigger,
      target: restoreTrigger,
    });
    const cancelBtn = collect(pop).find(
      (n) => n.tagName === "BUTTON" && n.textContent === "Cancel",
    );
    expect(cancelBtn).toBeDefined();
    let stopped = false;
    cancelBtn?.listeners.click?.[0]?.({
      currentTarget: cancelBtn,
      target: cancelBtn,
      stopPropagation: () => {
        stopped = true;
      },
    });
    expect(stopped).toBe(true);
    // Even if a synthetic global click fires with composedPath containing pop, #pop stays open!
    for (const fn of docListeners.click ?? []) {
      fn({ target: cancelBtn, composedPath: () => [cancelBtn, pop] });
    }
    expect(pop.hidden).toBe(false);

    // P2: Copy cd path uses POSIX single-quote escaping (`'` -> `'\''`) so `$(id)` cannot execute
    const moreBtn = collect(byId.get("lr") as VmNode).find(
      (n) => n.tagName === "BUTTON" && n.attrs.get("aria-haspopup") === "menu",
    );
    moreBtn?.listeners.click?.[0]?.({ currentTarget: moreBtn, target: moreBtn });
    const copyCdBtn = collect(pop).find((n) => n.textContent.includes("Copy cd path"));
    expect(copyCdBtn).toBeDefined();
    copyCdBtn?.listeners.click?.[0]?.({ currentTarget: copyCdBtn, target: copyCdBtn });
    await new Promise((r) => setTimeout(r, 15));
    expect(copiedText).toBe("cd '/tmp/repo/a'\\''b$(id)'");

    // 4. P1-10 & P2 Hook: lockTimeoutMs fails fast when stats.lock is held, homeDir forwarded, Gemini/Cursor include guardMonthNote
    const statLockDir = await makeTempDir("wtlane-m3-p10-");
    const held = await acquireFileLock(path.join(statLockDir, "stats.lock"));
    const t0 = Date.now();
    try {
      await expect(
        recordWtlaneStatEvent({ guard_blocks: 1 }, { stateDir: statLockDir, lockTimeoutMs: 120 }),
      ).rejects.toThrow(/lock|timeout/i);
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally {
      await held.release();
    }

    const hookHome = await makeTempDir("wtlane-m3-hook-home-");
    const hookEnv: NodeJS.ProcessEnv = { ...process.env };
    delete hookEnv.WTLANE_STATE_DIR;
    delete hookEnv.XDG_STATE_HOME;
    const gemRes = await runHook({
      event: "gemini-before-tool",
      cwd: fx.linkedWt,
      env: hookEnv,
      homeDir: hookHome,
      stdin: JSON.stringify({
        tool_name: "run_shell_command",
        tool_input: { command: "prisma migrate reset" },
      }),
    });
    expect(gemRes.exitCode).toBe(0);
    expect(gemRes.stderr).toBe("");
    const gemJson = JSON.parse(gemRes.stdout) as { decision: string; reason: string };
    expect(gemJson.decision).toBe("deny");
    expect(gemJson.reason).toContain("1st this month");

    const curRes = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedWt,
      env: hookEnv,
      homeDir: hookHome,
      stdin: JSON.stringify({ command: "prisma migrate reset" }),
    });
    expect(curRes.exitCode).toBe(0);
    const curJson = JSON.parse(curRes.stdout) as {
      permission: string;
      user_message: string;
      agent_message: string;
    };
    expect(curJson.permission).toBe("deny");
    expect(curJson.user_message).toContain("2nd this month");
    expect(curJson.agent_message).toContain("2nd this month");
    // Verify homeDir was forwarded to stats.json under hookHome
    await expect(
      access(path.join(hookHome, ".local", "state", "wtlane", "stats.json")),
    ).resolves.toBeUndefined();

    // 5. P1-11 & P2 Docs: real keys/defaults/commands across configuration.md & all 5 READMEs
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const configDoc = await readFile(path.join(repoRoot, "docs/configuration.md"), "utf8");
    expect(configDoc).toContain("dir_template");
    expect(configDoc).toContain("auto_inject_port");
    expect(configDoc).toContain("false` (opt-in)");
    expect(configDoc).not.toContain("worktree_dir");
    expect(configDoc).not.toContain("auto_port_flags");
    expect(configDoc).not.toContain("FastAPI");

    for (const readme of [
      "README.md",
      "README.zh-CN.md",
      "README.ja.md",
      "README.ko.md",
      "README.es.md",
    ]) {
      const text = await readFile(path.join(repoRoot, readme), "utf8");
      expect(text, `${readme} must not mention nonexistent --from`).not.toContain("--from");
      expect(text, `${readme} must align framework list to Uvicorn/Flask`).not.toContain("FastAPI");
      expect(text, `${readme} should mention Uvicorn`).toContain("Uvicorn");
      expect(text, `${readme} should mention Flask`).toContain("Flask");
    }
  });
});
