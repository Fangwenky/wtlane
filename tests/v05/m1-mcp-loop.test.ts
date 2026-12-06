import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { readWorkspaceAuditEvents } from "../../src/core/audit.js";
import { correlateLaneErrors, extractLogErrorBlocks } from "../../src/core/error-correlator.js";
import { acquireWorkspaceOpsLock, withWorkspaceOpsLock } from "../../src/core/ops-lock.js";
import {
  listWorkspaceProcessEntries,
  readProcessLedgerEntry,
  writeProcessLedgerEntry,
} from "../../src/core/process-ledger.js";
import {
  startManagedDaemonProcess,
  stopWorkspaceProcesses,
} from "../../src/core/process-manager.js";
import { detectWorktree } from "../../src/core/worktree.js";
import { createMcpServer, JSONRPC_INVALID_PARAMS } from "../../src/mcp/server.js";
import { hasInlineSecretInCommandArgs } from "../../src/utils/redact.js";
import { createNoopProxyManager } from "../helpers/noop-proxy.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const cleanupWorkspaces: Array<{ workspaceId: string; stateDir: string }> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createRepoWithWorktree(): Promise<{
  rootDir: string;
  mainRepo: string;
  linkedWt: string;
}> {
  const rootDir = await makeTempDir("wtlane-v05-mcp-git-");
  const mainRepo = path.join(rootDir, "repo");
  const linkedWt = path.join(rootDir, "repo-feat");
  await mkdir(mainRepo, { recursive: true });
  await git(mainRepo, ["init", "-b", "main"]);
  await git(mainRepo, ["config", "user.name", "Test"]);
  await git(mainRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(mainRepo, "README.md"), "# mcp-v05\n", "utf8");
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", "init"]);
  await git(mainRepo, ["worktree", "add", "-b", "feat/mcp", linkedWt]);
  return { rootDir, mainRepo, linkedWt };
}

function parseToolJson(res: unknown): { isError: boolean; data: Record<string, unknown> } {
  const r = res as {
    result: { isError: boolean; content: Array<{ type: string; text: string }> };
  };
  return {
    isError: r.result.isError,
    data: JSON.parse(r.result.content[0]?.text ?? "{}") as Record<string, unknown>,
  };
}

afterEach(async () => {
  while (cleanupWorkspaces.length > 0) {
    const item = cleanupWorkspaces.pop();
    if (item) {
      await stopWorkspaceProcesses(item.workspaceId, {
        stateDir: item.stateDir,
        stopTimeoutMs: 2_000,
      }).catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M1 — MCP Backend Observability Loop & --allow-ops Security", () => {
  describe("Tool exposure modes (default / --allow-up / --allow-ops)", () => {
    it("exposes 8 read-only tools by default, 9 with --allow-up, and 10 with --allow-ops", async () => {
      const stateDir = await makeTempDir("wtlane-mcp-modes-");
      const noopProxy = createNoopProxyManager();

      const defaultServer = createMcpServer({ stateDir, proxyManager: noopProxy });
      const resDefault = await defaultServer.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });
      const defaultNames = (
        resDefault as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(defaultNames).toEqual([
        "wtlane_status",
        "wtlane_env",
        "wtlane_routes",
        "wtlane_doctor",
        "wtlane_ps",
        "wtlane_logs",
        "wtlane_traffic",
        "wtlane_recent_errors",
      ]);

      // Calling wtlane_restart without --allow-ops MUST be rejected
      const deniedRestart = await defaultServer.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "wtlane_restart", arguments: {} },
      });
      expect((deniedRestart as { error: { code: number } }).error.code).toBe(
        JSONRPC_INVALID_PARAMS,
      );

      // --allow-up exposes wtlane_ensure, still rejects wtlane_restart
      const allowUpServer = createMcpServer({
        stateDir,
        allowUp: true,
        proxyManager: noopProxy,
      });
      const resUp = await allowUpServer.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: {},
      });
      const upNames = (resUp as { result: { tools: Array<{ name: string }> } }).result.tools.map(
        (t) => t.name,
      );
      expect(upNames).toContain("wtlane_ensure");
      expect(upNames).not.toContain("wtlane_restart");

      // --allow-ops exposes both wtlane_ensure and wtlane_restart
      const allowOpsServer = createMcpServer({
        stateDir,
        allowOps: true,
        proxyManager: noopProxy,
      });
      const resOps = await allowOpsServer.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/list",
        params: {},
      });
      const opsNames = (resOps as { result: { tools: Array<{ name: string }> } }).result.tools.map(
        (t) => t.name,
      );
      expect(opsNames).toEqual([
        "wtlane_status",
        "wtlane_env",
        "wtlane_routes",
        "wtlane_doctor",
        "wtlane_ps",
        "wtlane_logs",
        "wtlane_traffic",
        "wtlane_recent_errors",
        "wtlane_ensure",
        "wtlane_restart",
        "wtlane_snapshot",
        "wtlane_restore",
      ]);
    });
  });

  describe("Red-team secret redaction across wtlane_ps, wtlane_logs, wtlane_traffic, wtlane_recent_errors", () => {
    it("scrubs multi-line PEM keys, DB/Redis credentials, Bearer/JWT, and API keys with zero plaintext leaks", async () => {
      const { linkedWt } = await createRepoWithWorktree();
      const wt = await detectWorktree(linkedWt);
      const stateDir = await makeTempDir("wtlane-mcp-redteam-state-");
      const configDir = await makeTempDir("wtlane-mcp-redteam-cfg-");
      const env = { ...process.env, WTLANE_STATE_DIR: stateDir, WTLANE_CONFIG_DIR: configDir };

      // Plant a synthetic process ledger entry + log file containing EVERY secret category
      // (constructed dynamically to avoid triggering static secret scanners on test fixtures)
      const secretValues = [
        "SuperSecretPgPass999",
        "R3d1sTopSecret888",
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9FakePemBody",
        ["sk", "proj", "RedTeamSecretKey1234567890"].join("-"),
        ["ghp", "RedTeamGitHubToken1234567890abcd"].join("_"),
        ["xoxb", "1234567890", "RedTeamSlackToken"].join("-"),
        ["AKIA", "IOSFODNN7REDTEAM"].join(""),
        ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJyZWR0ZWFtIn0", "SuperSecretJwtSig12345"].join("."),
        "BearerTopSecretToken987654321",
      ];

      const logsDir = path.join(stateDir, "workspaces", wt.workspaceId, "logs");
      await mkdir(logsDir, { recursive: true, mode: 0o700 });
      const logPath = path.join(logsDir, "redteam-proc.log");
      const nowIso = new Date().toISOString();

      await writeFile(
        logPath,
        `${[
          `${nowIso} INFO starting with postgres://admin:${secretValues[0]}@127.0.0.1:5432/prod`,
          `${nowIso} Error: redis connection failed redis://:${secretValues[1]}@127.0.0.1:6379/0`,
          `    at connect (/app/db.ts:12:4)`,
          `    -----BEGIN RSA PRIVATE KEY-----`,
          `    ${secretValues[2]}`,
          `    -----END RSA PRIVATE KEY-----`,
          `    Authorization: Bearer ${secretValues[8]}`,
          `    OPENAI_API_KEY=${secretValues[3]} GITHUB_TOKEN=${secretValues[4]}`,
          `    SLACK=${secretValues[5]} AWS=${secretValues[6]} JWT=${secretValues[7]}`,
        ].join("\n")}\n`,
        { mode: 0o600 },
      );

      await writeProcessLedgerEntry(
        {
          version: 1,
          proc_id: "redteam-proc",
          workspace_id: wt.workspaceId,
          pid: 999999,
          pgid: 999999,
          platform: process.platform === "darwin" ? "darwin" : "linux",
          command_fingerprint: "deadbeef",
          command_display: `node server.js --password ${secretValues[0]} --token ${secretValues[3]}`,
          cwd: linkedWt,
          mode: "daemon",
          log_path: logPath,
          started_at: nowIso,
          restartable: false,
          // Even if caller mistakenly passes restart_spec with secrets, writeProcessLedgerEntry MUST strip it!
          restart_spec: {
            executable: "node",
            args: ["server.js", "--password", secretValues[0] ?? ""],
          },
        },
        { stateDir },
      );

      // Verify disk ledger file has ZERO plaintext secrets and NO restart_spec
      const rawLedger = await readFile(
        path.join(stateDir, "workspaces", wt.workspaceId, "procs", "redteam-proc.json"),
        "utf8",
      );
      expect(rawLedger).not.toContain(secretValues[0]);
      expect(rawLedger).not.toContain("restart_spec");

      const server = createMcpServer({
        cwd: linkedWt,
        stateDir,
        env,
        proxyManager: createNoopProxyManager(),
      });

      const psRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "wtlane_ps", arguments: { cwd: linkedWt } },
      });
      const logsRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "wtlane_logs", arguments: { cwd: linkedWt, tail: 100 } },
      });
      const trafficRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "wtlane_traffic", arguments: { cwd: linkedWt } },
      });
      const errorsRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "wtlane_recent_errors", arguments: { cwd: linkedWt } },
      });

      const combined = JSON.stringify({ psRes, logsRes, trafficRes, errorsRes });
      for (const secret of secretValues) {
        expect(combined, `Secret leaked in MCP response: ${secret}`).not.toContain(secret);
      }

      // Verify structured contents still work properly
      const parsedLogs = parseToolJson(logsRes);
      expect(parsedLogs.isError).toBe(false);
      expect(parsedLogs.data.ok).toBe(true);
      expect((parsedLogs.data.lines as string[]).length).toBeGreaterThan(0);

      const parsedTraffic = parseToolJson(trafficRes);
      expect(parsedTraffic.isError).toBe(false);
      expect(parsedTraffic.data.telemetry_available).toBe(false);

      const parsedErrors = parseToolJson(errorsRes);
      expect(parsedErrors.isError).toBe(false);
      expect((parsedErrors.data.correlated_errors as unknown[]).length).toBeGreaterThan(0);
    });
  });

  describe("±2000ms error correlator accuracy", () => {
    it("correlates in-window 5xx + stderr stack into http_5xx_with_stack and keeps >2000ms separate", () => {
      const baseMs = Date.parse("2026-12-06T12:00:10.000Z");
      const inWindowLogIso = new Date(baseMs + 450).toISOString();
      const outWindowLogIso = new Date(baseMs + 8_500).toISOString();

      const blocks = extractLogErrorBlocks({
        procId: "api-1",
        commandDisplay: "node api.js",
        alive: true,
        fallbackTsMs: baseMs,
        lines: [
          `${inWindowLogIso} TypeError: null pointer in checkout`,
          `    at checkout (/app/checkout.ts:18:5)`,
          `${outWindowLogIso} Error: background cron timeout`,
          `    at runCron (/app/cron.ts:9:2)`,
        ],
      });

      const res = correlateLaneErrors({
        nowMs: baseMs + 15_000,
        windowSec: 60,
        telemetryRecords: [
          {
            ts: new Date(baseMs).toISOString(),
            workspace_id: "a".repeat(64),
            slug: "feat-mcp",
            service: "api",
            method: "POST",
            pathname: "/api/checkout",
            status: 500,
            duration_ms: 21,
            protocol: "http",
          },
          {
            ts: new Date(baseMs + 20_000).toISOString(),
            workspace_id: "a".repeat(64),
            slug: "feat-mcp",
            service: "api",
            method: "GET",
            pathname: "/api/health",
            status: 502,
            duration_ms: 5,
            protocol: "http",
          },
        ],
        logBlocks: blocks,
      });

      const withStack = res.correlated_errors.find((e) => e.kind === "http_5xx_with_stack");
      const httpOnly = res.correlated_errors.find((e) => e.kind === "http_5xx_only");
      const stderrOnly = res.correlated_errors.find((e) => e.kind === "stderr_error");

      expect(withStack).toBeDefined();
      expect(withStack?.http?.pathname).toBe("/api/checkout");
      expect(withStack?.correlation_delta_ms).toBe(450);
      expect(withStack?.stack_excerpt.some((l) => l.includes("checkout.ts"))).toBe(true);

      expect(httpOnly).toBeDefined();
      expect(httpOnly?.http?.pathname).toBe("/api/health");

      expect(stderrOnly).toBeDefined();
      expect(stderrOnly?.stack_excerpt.some((l) => l.includes("background cron timeout"))).toBe(
        true,
      );
    });
  });

  describe("wtlane_restart security boundaries, inline-secret blocking, ops.lock, and audit.jsonl", () => {
    it("detects inline secrets accurately without false positives on benign server commands", () => {
      expect(hasInlineSecretInCommandArgs("node", ["server.js", "--port", "3000"])).toBe(false);
      expect(
        hasInlineSecretInCommandArgs("pnpm", ["dev", "-p", "3000", "--host", "127.0.0.1"]),
      ).toBe(false);

      expect(hasInlineSecretInCommandArgs("node", ["server.js", "--password", "secret"])).toBe(
        true,
      );
      expect(
        hasInlineSecretInCommandArgs("node", [
          "server.js",
          `--api-key=${["sk", "live", "1234567890"].join("_")}`,
        ]),
      ).toBe(true);
      expect(hasInlineSecretInCommandArgs("node", ["postgres://u:p@localhost:5432/db"])).toBe(true);
      expect(
        hasInlineSecretInCommandArgs("curl", ["-H", "Authorization: Bearer tok12345678"]),
      ).toBe(true);
      expect(hasInlineSecretInCommandArgs("node", ["API_TOKEN=secret123"])).toBe(true);
    });

    it("forbids primary worktree, arbitrary command/args, and inline-secret processes, while safely restarting valid linked processes with audit.jsonl (0o600)", async () => {
      const { mainRepo, linkedWt } = await createRepoWithWorktree();
      const mainWt = await detectWorktree(mainRepo);
      const linkedInfo = await detectWorktree(linkedWt);
      const stateDir = await makeTempDir("wtlane-restart-state-");
      const configDir = await makeTempDir("wtlane-restart-cfg-");
      const env = { ...process.env, WTLANE_STATE_DIR: stateDir, WTLANE_CONFIG_DIR: configDir };
      cleanupWorkspaces.push({ workspaceId: linkedInfo.workspaceId, stateDir });

      const server = createMcpServer({
        cwd: linkedWt,
        allowOps: true,
        stateDir,
        env,
        proxyManager: createNoopProxyManager(),
      });

      // 1. Primary worktree MUST be rejected with PRIMARY_LANE_FORBIDDEN (403) + denied audit entry
      const primaryRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "wtlane_restart", arguments: { cwd: mainRepo } },
      });
      const primaryParsed = parseToolJson(primaryRes);
      expect(primaryParsed.isError).toBe(true);
      expect((primaryParsed.data.error as { code: string; status: number }).code).toBe(
        "PRIMARY_LANE_FORBIDDEN",
      );
      expect((primaryParsed.data.error as { status: number }).status).toBe(403);

      const primaryAudit = await readWorkspaceAuditEvents(mainWt.workspaceId, { stateDir });
      expect(
        primaryAudit.some((e) => e.outcome === "denied" && e.reason === "PRIMARY_LANE_FORBIDDEN"),
      ).toBe(true);

      // 2. Arbitrary command / args / shell params MUST be rejected at JSON-RPC schema boundary
      for (const forbidden of [
        { cwd: linkedWt, command: "rm -rf /" },
        { cwd: linkedWt, args: ["-c", "id"] },
        { cwd: linkedWt, shell: "/bin/sh" },
      ]) {
        const badRes = await server.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "wtlane_restart", arguments: forbidden },
        });
        expect((badRes as { error: { code: number } }).error.code).toBe(JSONRPC_INVALID_PARAMS);
      }

      // 3. Process started with inline secret arg is marked restartable=false (NO restart_spec on disk)
      //    and wtlane_restart MUST refuse with NON_RESTARTABLE_SECRET_ARGS
      const secretProc = await startManagedDaemonProcess({
        workspaceId: linkedInfo.workspaceId,
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 5000)", "--", "--password", "InlineSecret999"],
        cwd: linkedWt,
        env: { PATH: process.env.PATH ?? "" },
        hostEnv: env,
        stateOptions: { stateDir },
      });

      const secretLedger = await readProcessLedgerEntry(linkedInfo.workspaceId, secretProc.procId, {
        stateDir,
      });
      expect(secretLedger?.restartable).toBe(false);
      expect(secretLedger?.restart_spec).toBeUndefined();

      const rawSecretLedgerText = await readFile(
        path.join(
          stateDir,
          "workspaces",
          linkedInfo.workspaceId,
          "procs",
          `${secretProc.procId}.json`,
        ),
        "utf8",
      );
      expect(rawSecretLedgerText).not.toContain("InlineSecret999");

      const secretRestartRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "wtlane_restart",
          arguments: { cwd: linkedWt, proc_id: secretProc.procId },
        },
      });
      const secretRestartParsed = parseToolJson(secretRestartRes);
      expect(secretRestartParsed.isError).toBe(true);
      expect((secretRestartParsed.data.error as { code: string }).code).toBe(
        "NON_RESTARTABLE_SECRET_ARGS",
      );

      // Stop secret process so we can test valid restart cleanly
      await stopWorkspaceProcesses(linkedInfo.workspaceId, { stateDir, stopTimeoutMs: 2_000 });

      // 4. Valid non-secret managed process restarts cleanly with a NEW PID/PGID
      const cleanProc = await startManagedDaemonProcess({
        workspaceId: linkedInfo.workspaceId,
        command: process.execPath,
        args: ["-e", "console.log('booted-ok'); setInterval(() => {}, 5000)"],
        cwd: linkedWt,
        env: { PATH: process.env.PATH ?? "" },
        hostEnv: env,
        stateOptions: { stateDir },
      });

      const cleanLedger = await readProcessLedgerEntry(linkedInfo.workspaceId, cleanProc.procId, {
        stateDir,
      });
      expect(cleanLedger?.restartable).toBe(true);
      expect(cleanLedger?.restart_spec).toEqual({
        executable: process.execPath,
        args: ["-e", "console.log('booted-ok'); setInterval(() => {}, 5000)"],
      });

      // Verify wtlane_ps NEVER exposes restart_spec
      const psBefore = await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "wtlane_ps", arguments: { cwd: linkedWt } },
      });
      expect(JSON.stringify(psBefore)).not.toContain("restart_spec");

      // Execute wtlane_restart on cleanProc
      const restartRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "wtlane_restart",
          arguments: { cwd: linkedWt, proc_id: cleanProc.procId },
        },
      });
      const restartParsed = parseToolJson(restartRes);
      expect(restartParsed.isError).toBe(false);
      expect(restartParsed.data.ok).toBe(true);
      expect(JSON.stringify(restartParsed.data)).not.toContain("restart_spec");

      const restarted = restartParsed.data.restarted as {
        proc_id: string;
        pid: number;
        pgid: number;
      };
      expect(restarted.proc_id).not.toBe(cleanProc.procId);
      expect(restarted.pid).not.toBe(cleanProc.pid);

      // Verify old ledger entry was replaced with new live entry
      const remainingEntries = await listWorkspaceProcessEntries(linkedInfo.workspaceId, {
        stateDir,
      });
      expect(remainingEntries.map((e) => e.proc_id)).toEqual([restarted.proc_id]);

      // Verify audit.jsonl has 0o600 permissions and both denied + allowed entries
      const auditPath = path.join(stateDir, "workspaces", linkedInfo.workspaceId, "audit.jsonl");
      const auditStat = await lstat(auditPath);
      expect(auditStat.mode & 0o777).toBe(0o600);

      const linkedAudit = await readWorkspaceAuditEvents(linkedInfo.workspaceId, { stateDir });
      expect(
        linkedAudit.some(
          (e) => e.outcome === "denied" && e.reason === "NON_RESTARTABLE_SECRET_ARGS",
        ),
      ).toBe(true);
      expect(
        linkedAudit.some((e) => e.outcome === "allowed" && e.action === "wtlane_restart"),
      ).toBe(true);
      expect(JSON.stringify(linkedAudit)).not.toContain("InlineSecret999");
    });

    it("enforces ops.lock concurrency exclusion, stale lock recovery, and rejects symlinked ops.lock", async () => {
      const stateDir = await makeTempDir("wtlane-opslock-");
      const wsId = "c".repeat(64);

      // 1. Concurrent exclusion: second caller waits until first releases
      const order: string[] = [];
      const first = withWorkspaceOpsLock(
        wsId,
        async () => {
          order.push("first:start");
          await new Promise((r) => setTimeout(r, 80));
          order.push("first:end");
        },
        { stateDir, timeoutMs: 2_000, retryIntervalMs: 10 },
      );
      await new Promise((r) => setTimeout(r, 15));
      const second = withWorkspaceOpsLock(
        wsId,
        async () => {
          order.push("second:start");
        },
        { stateDir, timeoutMs: 2_000, retryIntervalMs: 10 },
      );
      await Promise.all([first, second]);
      expect(order).toEqual(["first:start", "first:end", "second:start"]);

      // 2. Stale lock (dead PID on same host) is reaped cleanly
      const wsDir = path.join(stateDir, "workspaces", wsId);
      const lockPath = path.join(wsDir, "ops.lock");
      await writeFile(
        lockPath,
        `${JSON.stringify({
          token: "dead-token",
          pid: 999999,
          hostname: os.hostname(),
          created_at: new Date(Date.now() - 60_000).toISOString(),
          created_at_ms: Date.now() - 60_000,
        })}\n`,
        { mode: 0o600 },
      );
      const recovered = await acquireWorkspaceOpsLock(wsId, {
        stateDir,
        timeoutMs: 2_000,
        retryIntervalMs: 10,
      });
      await recovered.release();

      // 3. Symlinked ops.lock MUST be rejected
      const outside = path.join(stateDir, "decoy");
      await writeFile(outside, "decoy", "utf8");
      await chmod(outside, 0o600);
      await symlink(outside, lockPath);
      await expect(acquireWorkspaceOpsLock(wsId, { stateDir, timeoutMs: 500 })).rejects.toThrow(
        /symbolic link/i,
      );
    });
  });
});
