import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  dockerComposeStateSchema,
  postgresStateSchema,
  sqliteStateSchema,
} from "../../src/config/schema.js";
import { withFileLock } from "../../src/core/lock.js";
import { runUp } from "../../src/core/orchestrator.js";
import {
  assertHiddenTemplateDbAllowed,
  buildHiddenTemplateDbName,
  ensureHiddenTemplateDb,
} from "../../src/core/pg-template-cache.js";
import { createEmptyRegistry, readRegistry } from "../../src/core/registry.js";
import { detectWorktree } from "../../src/core/worktree.js";
import {
  type ComposeCommandRunner,
  computeComposeOverrideSha256,
  DockerComposeDriver,
} from "../../src/drivers/docker-compose/driver.js";
import { type PostgresClientLike, PostgresDriver } from "../../src/drivers/postgres.js";
import { DriverRegistry } from "../../src/drivers/registry.js";
import { SqliteDriver } from "../../src/drivers/sqlite.js";
import type {
  DriverContext,
  DriverHealthStatus,
  DriverProvisionResult,
  DriverTeardownResult,
  StateDriver,
} from "../../src/drivers/types.js";
import { ProxyTelemetryStore } from "../../src/proxy/telemetry.js";
import {
  ProxyUdsRpcHandler,
  queryProxyRpcLogs,
  queryProxyRpcRecentErrors,
  queryProxyRpcStatus,
  requestUdsRpc,
  UDS_RPC_VERSION,
  UDS_RPC_VERSION_HEADER,
  verifySecureUdsSocket,
} from "../../src/proxy/uds-rpc.js";
import { installHookFastPathSh } from "../../src/setup/hook-fastpath-sh.js";
import { runSetup, runSetupUninstall } from "../../src/setup/setup.js";
import { createNoopProxyManager } from "../helpers/noop-proxy.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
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
  const rootDir = await makeTempDir("wtlane-v05-m1-git-");
  const mainRepo = path.join(rootDir, "repo");
  const linkedWt = path.join(rootDir, "repo-feat");
  await mkdir(mainRepo, { recursive: true });
  await git(mainRepo, ["init", "-b", "main"]);
  await git(mainRepo, ["config", "user.name", "Test"]);
  await git(mainRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(mainRepo, "README.md"), "# test\n", "utf8");
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", "init"]);
  await git(mainRepo, ["worktree", "add", "-b", "feat/perf", linkedWt]);
  return { rootDir, mainRepo, linkedWt };
}

async function runShHook(
  wrapperPath: string,
  event: string,
  cwd: string,
  stdinJson: unknown,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      wrapperPath,
      [event],
      { cwd, env, timeout: 10_000 },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: number }).code === "number"
            ? Number((error as NodeJS.ErrnoException & { code?: number }).code)
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(stdinJson));
  });
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M1 — POSIX sh fast-path, UDS RPC security, concurrent DAG, and driver speedups", () => {
  describe("POSIX sh fast-path wrapper security equivalence", () => {
    it("short-circuits primary worktree and non-Git dirs while blocking 100% of destructive commands in linked worktrees", async () => {
      const { mainRepo, linkedWt } = await createRepoWithWorktree();
      const nonGitDir = await makeTempDir("wtlane-v05-nongit-");
      const stateDir = await makeTempDir("wtlane-v05-state-");
      const configDir = await makeTempDir("wtlane-v05-cfg-");

      const hookFastJsPath = path.resolve(process.cwd(), "dist", "hook-fast.js");
      if (!existsSync(hookFastJsPath)) {
        await withFileLock(
          path.join(os.tmpdir(), "wtlane-vitest-dist-build.lock"),
          async () => {
            if (!existsSync(hookFastJsPath)) {
              await execFileAsync("pnpm", ["build"], { cwd: process.cwd(), timeout: 60_000 });
            }
          },
          { timeoutMs: 60_000 },
        );
      }
      const installed = await installHookFastPathSh({ stateDir }, { hookFastJsPath });
      expect(installed.wrapperPath).toBe(path.join(stateDir, "bin", "wtlane-hook-fast.sh"));

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };

      const destructiveCommands = [
        "npx prisma migrate reset --force",
        "prisma db push --force-reset",
        "dropdb myapp_dev",
        "docker compose down -v",
        "npx drizzle-kit push",
        "rails db:reset",
      ];

      // 1. Primary worktree: short-circuits with exit 0 and empty output (zero Node spawn)
      for (const cmd of destructiveCommands.slice(0, 2)) {
        const res = await runShHook(
          installed.wrapperPath,
          "claude-pre-tool",
          mainRepo,
          { tool_name: "Bash", tool_input: { command: cmd }, cwd: mainRepo },
          env,
        );
        expect(res.code).toBe(0);
        expect(res.stdout.trim()).toBe("");
      }

      // 2. Non-Git directory: short-circuits with exit 0 and empty output
      const nonGitRes = await runShHook(
        installed.wrapperPath,
        "claude-pre-tool",
        nonGitDir,
        { tool_name: "Bash", tool_input: { command: "dropdb prod" }, cwd: nonGitDir },
        env,
      );
      expect(nonGitRes.code).toBe(0);
      expect(nonGitRes.stdout.trim()).toBe("");

      // 3. Linked worktree: MUST fall through to hook-fast.js and block ALL destructive commands (0 leaks!)
      for (const cmd of destructiveCommands) {
        const res = await runShHook(
          installed.wrapperPath,
          "claude-pre-tool",
          linkedWt,
          { tool_name: "Bash", tool_input: { command: cmd }, cwd: linkedWt },
          env,
        );
        expect(res.code).toBe(0);
        const parsed = JSON.parse(res.stdout) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        };
        expect(
          parsed.hookSpecificOutput?.permissionDecision,
          `Expected destructive command "${cmd}" to be denied in linked worktree`,
        ).toBe("deny");
      }

      // 4. Nested subdirectory inside linked worktree also falls through and blocks!
      const nestedDir = path.join(linkedWt, "apps", "api");
      await mkdir(nestedDir, { recursive: true });
      const nestedRes = await runShHook(
        installed.wrapperPath,
        "claude-pre-tool",
        nestedDir,
        {
          tool_name: "Bash",
          tool_input: { command: "prisma migrate reset --force" },
          cwd: nestedDir,
        },
        env,
      );
      expect(nestedRes.code).toBe(0);
      expect(
        (JSON.parse(nestedRes.stdout) as { hookSpecificOutput?: { permissionDecision?: string } })
          .hookSpecificOutput?.permissionDecision,
      ).toBe("deny");

      // 5. Safe wrapped command via `wtlane exec --` is allowed in linked worktree
      const wrappedRes = await runShHook(
        installed.wrapperPath,
        "claude-pre-tool",
        linkedWt,
        {
          tool_name: "Bash",
          tool_input: { command: "wtlane exec -- npx prisma migrate reset --force" },
          cwd: linkedWt,
        },
        env,
      );
      expect(wrappedRes.code).toBe(0);
      expect(wrappedRes.stdout.trim()).toBe("");
    });

    it("upgrades legacy 'wtlane hook <event>' configs cleanly and removes wrapper on uninstall", async () => {
      const homeDir = await makeTempDir("wtlane-v05-setup-home-");
      const stateDir = await makeTempDir("wtlane-v05-setup-state-");
      const configDir = await makeTempDir("wtlane-v05-setup-cfg-");

      // Pre-populate legacy Claude settings.json with old v0.4 hook command
      const claudeDir = path.join(homeDir, ".claude");
      await mkdir(claudeDir, { recursive: true });
      await writeFile(
        path.join(claudeDir, "settings.json"),
        JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [{ type: "command", command: "wtlane hook claude-pre-tool" }],
                },
              ],
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const runner = {
        async findBinary() {
          return null;
        },
        async exec() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      };
      await runSetup({
        homeDir,
        stateDir,
        configDir,
        agents: ["claude"],
        cliRunner: runner,
      });

      const upgraded = JSON.parse(
        await readFile(path.join(claudeDir, "settings.json"), "utf8"),
      ) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
      expect(upgraded.hooks.PreToolUse).toHaveLength(1);
      expect(upgraded.hooks.PreToolUse[0]?.hooks[0]?.command).toBe(
        `${path.join(stateDir, "bin", "wtlane-hook-fast.sh")} claude-pre-tool`,
      );

      // Wrapper exists and is executable (0o755)
      const wrapperStat = await lstat(path.join(stateDir, "bin", "wtlane-hook-fast.sh"));
      expect(wrapperStat.isFile()).toBe(true);
      expect((wrapperStat.mode & 0o111) !== 0).toBe(true);

      // Uninstall removes both hook entry and wrapper file
      await runSetupUninstall({ homeDir, stateDir, cliRunner: runner });
      const afterUninstall = JSON.parse(
        await readFile(path.join(claudeDir, "settings.json"), "utf8"),
      ) as { hooks?: { PreToolUse?: unknown[] } };
      expect(afterUninstall.hooks?.PreToolUse ?? []).toHaveLength(0);
      await expect(lstat(path.join(stateDir, "bin", "wtlane-hook-fast.sh"))).rejects.toThrow();
    });
  });

  describe("Secure UDS RPC verification, timeout fallback, and cache invalidation", () => {
    it("enforces 0o700 dir, 0o600 socket, rejects symlinks and permissive modes", async () => {
      const base = await makeTempDir("wtlane-uds-sec-");
      const stateDir = path.join(base, "state");
      await mkdir(stateDir, { mode: 0o700 });
      await chmod(stateDir, 0o700);
      const sockPath = path.join(stateDir, "proxy.sock");

      const srv = http.createServer((_req, res) => {
        res.writeHead(200, {
          "Content-Type": "application/json",
          [UDS_RPC_VERSION_HEADER]: UDS_RPC_VERSION,
        });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
      activeServers.push(srv);

      // Permissive socket mode (0o644) MUST be rejected
      await chmod(sockPath, 0o644);
      const permFail = await verifySecureUdsSocket(stateDir, sockPath);
      expect(permFail.ok).toBe(false);
      expect(permFail.reason).toMatch(/0o600/);

      // Tightening socket to 0o600 succeeds
      await chmod(sockPath, 0o600);
      const okRes = await verifySecureUdsSocket(stateDir, sockPath);
      expect(okRes.ok).toBe(true);

      // Permissive stateDir (0o755) MUST be rejected
      await chmod(stateDir, 0o755);
      const dirPermFail = await verifySecureUdsSocket(stateDir, sockPath);
      expect(dirPermFail.ok).toBe(false);
      await chmod(stateDir, 0o700);

      // Symlinked socket MUST be rejected
      const symlinkSock = path.join(stateDir, "sym.sock");
      await symlink(sockPath, symlinkSock);
      const symSockFail = await verifySecureUdsSocket(stateDir, symlinkSock);
      expect(symSockFail.ok).toBe(false);
      expect(symSockFail.reason).toMatch(/symbolic link/i);

      // Symlinked stateDir MUST be rejected
      const symlinkDir = path.join(base, "sym-state");
      await symlink(stateDir, symlinkDir);
      const symDirFail = await verifySecureUdsSocket(
        symlinkDir,
        path.join(symlinkDir, "proxy.sock"),
      );
      expect(symDirFail.ok).toBe(false);
      expect(symDirFail.reason).toMatch(/symbolic link/i);
    });

    it("transparently returns null after 300ms timeout against a hung UDS server", async () => {
      const stateDir = await makeTempDir("wtlane-uds-timeout-");
      await chmod(stateDir, 0o700);
      const sockPath = path.join(stateDir, "proxy.sock");

      const hungServer = http.createServer((_req, _res) => {
        // Deliberately never respond to test client 300ms timeout fallback.
      });
      await new Promise<void>((resolve) => hungServer.listen(sockPath, resolve));
      activeServers.push(hungServer);
      await chmod(sockPath, 0o600);

      const started = Date.now();
      const result = await requestUdsRpc(stateDir, "/rpc/status", { timeoutMs: 250 });
      const elapsed = Date.now() - started;

      expect(result).toBeNull();
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(2_000);
    });

    it("serves /rpc/status, /rpc/logs, /rpc/recent-errors and invalidates cache on reload", async () => {
      const stateDir = await makeTempDir("wtlane-uds-live-");
      await chmod(stateDir, 0o700);
      const sockPath = path.join(stateDir, "proxy.sock");
      const wsId = "a".repeat(64);

      const registryPath = path.join(stateDir, "registry.json");
      await writeFile(
        registryPath,
        JSON.stringify({
          version: 1,
          updated_at: new Date().toISOString(),
          workspaces: {
            [wsId]: {
              workspace_id: wsId,
              repo_common_dir: "/tmp/repo/.git",
              slug: "feat-v1",
              worktree_path: "/tmp/repo-feat-v1",
              state: "active",
              slot: 1,
              ports: { app: 43101 },
              resources: {},
              routes: {},
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          },
        }),
        { mode: 0o600 },
      );

      // Write a redacted log file with an error
      const logsDir = path.join(stateDir, "workspaces", wsId, "logs");
      await mkdir(logsDir, { recursive: true, mode: 0o700 });
      const nowIso = new Date().toISOString();
      await writeFile(
        path.join(logsDir, "proc-1.log"),
        `${[
          `${nowIso} INFO server listening`,
          `${nowIso} TypeError: Cannot read properties of undefined (reading 'user')`,
          `    at handleRequest (/app/src/api.ts:42:11)`,
        ].join("\n")}\n`,
        { mode: 0o600 },
      );

      const telemetry = new ProxyTelemetryStore();
      telemetry.record({
        workspace_id: wsId,
        slug: "feat-v1",
        service: "app",
        method: "POST",
        rawUrl: "/api/orders?token=supersecret",
        status: 500,
        duration_ms: 48,
        protocol: "http",
      });

      const rpcHandler = new ProxyUdsRpcHandler({
        stateDir,
        getTelemetrySnapshot: () => telemetry.getSnapshot(),
      });

      const srv = http.createServer(async (req, res) => {
        const parsed = new URL(req.url ?? "/", "http://unix");
        let body: unknown;
        if (parsed.pathname === "/rpc/status") {
          body = await rpcHandler.handleStatus(parsed.searchParams);
        } else if (parsed.pathname === "/rpc/logs") {
          body = await rpcHandler.handleLogs(parsed.searchParams);
        } else if (parsed.pathname === "/rpc/recent-errors") {
          body = await rpcHandler.handleRecentErrors(parsed.searchParams);
        } else {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          [UDS_RPC_VERSION_HEADER]: UDS_RPC_VERSION,
        });
        res.end(JSON.stringify(body));
      });
      await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
      activeServers.push(srv);
      await chmod(sockPath, 0o600);

      try {
        const status1 = await queryProxyRpcStatus(stateDir, { all: true });
        expect(status1?.ok).toBe(true);
        expect(status1?.workspaces[0]?.slug).toBe("feat-v1");

        // Update registry.json and trigger explicit cache invalidation (POST /reload path)
        await writeFile(
          registryPath,
          JSON.stringify({
            version: 1,
            updated_at: new Date().toISOString(),
            workspaces: {
              [wsId]: {
                workspace_id: wsId,
                repo_common_dir: "/tmp/repo/.git",
                slug: "feat-v2",
                worktree_path: "/tmp/repo-feat-v2",
                state: "active",
                slot: 1,
                ports: { app: 43101 },
                resources: {},
                routes: {},
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            },
          }),
          { mode: 0o600 },
        );
        rpcHandler.invalidateAll();

        const status2 = await queryProxyRpcStatus(stateDir, { all: true });
        expect(status2?.workspaces[0]?.slug).toBe("feat-v2");

        const logsRes = await queryProxyRpcLogs(stateDir, {
          workspaceId: wsId,
          errorsOnly: true,
        });
        expect(logsRes?.ok).toBe(true);
        expect(logsRes?.lines.some((l) => l.includes("TypeError"))).toBe(true);

        const errsRes = await queryProxyRpcRecentErrors(stateDir, { workspaceId: wsId });
        expect(errsRes?.ok).toBe(true);
        expect(errsRes?.correlated_errors.some((e) => e.kind === "http_5xx_with_stack")).toBe(true);
        // Query string with secret MUST NOT appear in pathname
        expect(JSON.stringify(errsRes)).not.toContain("supersecret");
      } finally {
        rpcHandler.close();
      }
    });
  });

  describe("3-way concurrent DAG rollback on mid-flight failure", () => {
    it("rolls back sibling newly-created state resources when another concurrent driver fails", async () => {
      const { linkedWt } = await createRepoWithWorktree();
      const stateDir = await makeTempDir("wtlane-dag-state-");
      const configDir = await makeTempDir("wtlane-dag-cfg-");

      await writeFile(
        path.join(linkedWt, "wtlane.toml"),
        [
          "version = 1",
          "",
          "[project]",
          'name = "dag-test"',
          "",
          "[ports.services.api]",
          "offset = 0",
          "",
          "[state.alpha]",
          'driver = "sqlite"',
          'source = "./alpha.db"',
          "",
          "[state.beta]",
          'driver = "redis"',
          "",
        ].join("\n"),
        "utf8",
      );

      const events: string[] = [];
      const driverRegistry = new DriverRegistry();

      const alphaDriver: StateDriver = {
        kind: "sqlite",
        validateConfig() {},
        async provision(name: string): Promise<DriverProvisionResult> {
          events.push(`alpha:provision:${name}`);
          return {
            created: true,
            templateVars: { path: "/tmp/alpha-clone.db" },
            meta: {
              kind: "sqlite",
              path: "/tmp/alpha-clone.db",
              strategy: "copy",
            },
          };
        },
        async teardown(name: string): Promise<DriverTeardownResult> {
          events.push(`alpha:teardown:${name}`);
          return {};
        },
        async reset(): Promise<DriverProvisionResult> {
          throw new Error("not used");
        },
        async healthcheck(): Promise<DriverHealthStatus> {
          return { healthy: true };
        },
        async resolveTemplateVars() {
          return { path: "/tmp/alpha-clone.db" };
        },
      };

      const betaDriver: StateDriver = {
        kind: "redis",
        validateConfig() {},
        async provision(name: string): Promise<DriverProvisionResult> {
          events.push(`beta:provision:${name}`);
          await new Promise((r) => setTimeout(r, 25));
          throw new Error("Simulated Redis connection refused");
        },
        async teardown(): Promise<DriverTeardownResult> {
          events.push("beta:teardown");
          return {};
        },
        async reset(): Promise<DriverProvisionResult> {
          throw new Error("not used");
        },
        async healthcheck(): Promise<DriverHealthStatus> {
          return { healthy: false };
        },
        async resolveTemplateVars() {
          return {};
        },
      };

      driverRegistry.register(alphaDriver);
      driverRegistry.register(betaDriver);

      await expect(
        runUp({
          worktreePath: linkedWt,
          registry: { stateDir },
          env: { ...process.env, WTLANE_STATE_DIR: stateDir, WTLANE_CONFIG_DIR: configDir },
          proxyManager: createNoopProxyManager(),
          driverRegistry,
          noProxy: true,
        }),
      ).rejects.toThrow(/Simulated Redis connection refused/);

      // Sibling driver alpha MUST have been rolled back via teardown!
      expect(events).toContain("alpha:provision:alpha");
      expect(events).toContain("beta:provision:beta");
      expect(events).toContain("alpha:teardown:alpha");

      // Registry MUST NOT retain a half-baked workspace entry
      const reg = await readRegistry({ stateDir });
      expect(Object.keys(reg.workspaces)).toHaveLength(0);
    });
  });

  describe("Docker Compose override_sha256 hot short-circuit", () => {
    it("skips docker compose up -d when override_sha256 matches and containers are running/healthy, but re-runs on change or resetState", async () => {
      const { linkedWt } = await createRepoWithWorktree();
      const wt = await detectWorktree(linkedWt);
      const stateDir = await makeTempDir("wtlane-compose-hot-");
      const artifactDir = path.join(stateDir, "workspaces", wt.workspaceId);
      await mkdir(artifactDir, { recursive: true, mode: 0o700 });

      const composePath = path.join(linkedWt, "docker-compose.yml");
      await writeFile(
        composePath,
        [
          "services:",
          "  db:",
          "    image: postgres:16-alpine",
          "    ports:",
          '      - "5432:5432"',
          "",
        ].join("\n"),
        "utf8",
      );

      let upCalls = 0;
      const containerState = "running";
      let containerHealth = "healthy";

      const runner: ComposeCommandRunner = async (_cmd, args) => {
        if (args[0] === "compose" && args[1] === "version") {
          return { exitCode: 0, stdout: "2.27.0", stderr: "" };
        }
        if (args.includes("up")) {
          upCalls += 1;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args.includes("ps")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Service: "db",
              Name: "wtlane-db-1",
              State: containerState,
              Health: containerHealth,
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const driver = new DockerComposeDriver({ runner });
      const config = dockerComposeStateSchema.parse({
        driver: "docker-compose",
        compose_files: ["docker-compose.yml"],
        services: { db: { ports: [] } },
        ports_mode: "auto",
      });
      const baseCtx: DriverContext = {
        projectName: "compose-hot",
        workspaceId: wt.workspaceId,
        slug: "feat-perf",
        slot: 1,
        worktreePath: wt.path,
        primaryWorktreePath: wt.primaryWorktreePath,
        repoCommonDir: wt.gitCommonDir,
        isPrimary: false,
        ports: { db: 55432 },
        baseVars: {},
        hostEnv: process.env,
        registry: createEmptyRegistry(),
        workspaceArtifactDir: artifactDir,
        artifactStorage: "state-dir",
      };

      // 1. Cold start: runs `docker compose up -d` and persists override_sha256
      const res1 = await driver.provision("stack", config, baseCtx);
      expect(upCalls).toBe(1);
      expect(res1.meta.kind).toBe("docker-compose");
      const sha1 = res1.meta.override_sha256;
      expect(sha1).toMatch(/^[a-f0-9]{64}$/);
      expect(
        await computeComposeOverrideSha256({
          resolvedComposeFiles: [composePath],
          overrideContent: "services: {}\n",
          profiles: [],
          upArgs: [],
        }),
      ).toMatch(/^[a-f0-9]{64}$/);

      // 2. Hot start with identical compose + running/healthy containers: MUST skip `up -d`!
      const res2 = await driver.provision("stack", config, {
        ...baseCtx,
        existingMeta: res1.meta,
      });
      expect(upCalls).toBe(1);
      expect(res2.created).toBe(false);

      // 3. Unhealthy container MUST trigger `up -d`
      containerHealth = "unhealthy";
      await driver.provision("stack", config, { ...baseCtx, existingMeta: res1.meta });
      expect(upCalls).toBe(2);
      containerHealth = "healthy";

      // 4. Modified compose file changes override_sha256 and triggers `up -d`
      await writeFile(
        composePath,
        [
          "services:",
          "  db:",
          "    image: postgres:17-alpine",
          "    ports:",
          '      - "5432:5432"',
          "",
        ].join("\n"),
        "utf8",
      );
      const res4 = await driver.provision("stack", config, {
        ...baseCtx,
        existingMeta: res1.meta,
      });
      expect(upCalls).toBe(3);
      expect(res4.meta.override_sha256).not.toBe(sha1);

      // 5. Explicit resetState bypasses hot short-circuit
      await driver.provision("stack", config, {
        ...baseCtx,
        existingMeta: res4.meta,
        resetState: true,
      });
      expect(upCalls).toBe(4);
    });
  });

  describe("SQLite COPYFILE_FICLONE fast path + WAL safety guardrail", () => {
    it("clones clean SQLite file via FICLONE fast path and preserves WAL refusal + primary teardown guard", async () => {
      const { mainRepo, linkedWt } = await createRepoWithWorktree();
      const wt = await detectWorktree(linkedWt);
      const stateDir = await makeTempDir("wtlane-sqlite-ficlone-");
      const artifactDir = path.join(stateDir, "workspaces", wt.workspaceId);
      await mkdir(artifactDir, { recursive: true, mode: 0o700 });

      const sourceDb = path.join(mainRepo, "dev.db");
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(sourceDb);
      db.exec(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('test-payload');",
      );
      db.close();

      let cliCalled = false;
      const driver = new SqliteDriver({
        cliBackup: async () => {
          cliCalled = true;
        },
      });

      const ctx: DriverContext = {
        projectName: "sqlite-test",
        workspaceId: wt.workspaceId,
        slug: "feat-perf",
        slot: 1,
        worktreePath: wt.path,
        primaryWorktreePath: wt.primaryWorktreePath,
        repoCommonDir: wt.gitCommonDir,
        isPrimary: false,
        ports: {},
        baseVars: {},
        hostEnv: process.env,
        registry: createEmptyRegistry(),
        workspaceArtifactDir: artifactDir,
        artifactStorage: "state-dir",
      };

      const sqliteCfg = sqliteStateSchema.parse({
        driver: "sqlite",
        source: "./dev.db",
        strategy: "copy",
      });

      const res = await driver.provision("appdb", sqliteCfg, ctx);
      expect(res.created).toBe(true);
      expect(cliCalled).toBe(false);
      const cloned = await readFile(res.meta.path);
      expect(cloned.toString()).toContain("test-payload");

      // Active non-empty WAL with null online-backup hooks MUST refuse unsafe static copy
      await writeFile(`${sourceDb}-wal`, Buffer.from("active-wal-frames"));
      const strictDriver = new SqliteDriver({ nodeSqliteBackup: null, cliBackup: null });
      await expect(
        strictDriver.provision("appdb_wal", sqliteCfg, {
          ...ctx,
          slug: "feat-wal-test",
        }),
      ).rejects.toThrow(/WAL/i);
    });
  });

  describe("PostgreSQL hidden zero-connection template cache", () => {
    it("enforces strict guardrails and clones via ALLOW_CONNECTIONS=false hidden template without altering primary DB", async () => {
      const hiddenName = buildHiddenTemplateDbName({
        repoCommonDir: "/repos/myapp/.git",
        templateDb: "myapp_dev",
      });
      expect(hiddenName).toMatch(/^wtlane_tpl_[a-f0-9]{8}_[a-f0-9]{8}$/);

      // Guardrails reject system DBs, primary DB, and non-wtlane_tpl_ identifiers
      expect(() => assertHiddenTemplateDbAllowed("postgres")).toThrow();
      expect(() => assertHiddenTemplateDbAllowed("template1")).toThrow();
      expect(() => assertHiddenTemplateDbAllowed("myapp_dev", "myapp_dev")).toThrow();
      expect(() => assertHiddenTemplateDbAllowed(hiddenName, hiddenName)).toThrow();
      expect(() => assertHiddenTemplateDbAllowed("wtlane_not_hidden")).toThrow();

      // Test cache miss -> cache hit flow via PostgresDriver with hidden_template: true
      const executedSql: string[] = [];
      const existingDbs = new Set<string>(["myapp_dev"]);

      const mockClient: PostgresClientLike = {
        async connect() {},
        async end() {},
        async query(sql: string, params?: readonly unknown[]) {
          executedSql.push(sql);
          if (sql.includes("FROM pg_database WHERE datname = $1")) {
            const name = String(params?.[0] ?? "");
            if (existingDbs.has(name)) {
              return { rows: [{ datallowconn: !name.startsWith("wtlane_tpl_") }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          }
          if (sql.startsWith("CREATE DATABASE ")) {
            const match = /^CREATE DATABASE "([^"]+)"/.exec(sql);
            if (match?.[1]) {
              existingDbs.add(match[1]);
            }
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      };

      const { linkedWt } = await createRepoWithWorktree();
      const wt = await detectWorktree(linkedWt);
      const driver = new PostgresDriver({
        clientFactory: () => mockClient,
      });

      const ctx: DriverContext = {
        projectName: "pg-test",
        workspaceId: wt.workspaceId,
        slug: "feat-perf",
        slot: 1,
        worktreePath: wt.path,
        primaryWorktreePath: wt.primaryWorktreePath,
        repoCommonDir: wt.gitCommonDir,
        isPrimary: false,
        ports: {},
        baseVars: {},
        hostEnv: {
          ...process.env,
          DATABASE_URL: "postgresql://postgres:secret@127.0.0.1:5432/myapp_dev",
        },
        registry: createEmptyRegistry(),
      };
      const pgConfig = postgresStateSchema.parse({
        driver: "postgres",
        strategy: "template",
        url_env: "DATABASE_URL",
        template_db: "myapp_dev",
        hidden_template: true,
      });

      // 1. First provision (cache miss): atomically creates wtlane_tpl_* with ALLOW_CONNECTIONS false
      // under pg_advisory_lock, then creates lane DB from wtlane_tpl_* (never altering primary DB!).
      await driver.provision("main_pg", pgConfig, ctx);

      const lockStatements = executedSql.filter((s) => s.includes("pg_advisory_lock"));
      const unlockStatements = executedSql.filter((s) => s.includes("pg_advisory_unlock"));
      expect(lockStatements.length).toBeGreaterThanOrEqual(1);
      expect(unlockStatements.length).toBe(lockStatements.length);

      const createTplStatements = executedSql.filter(
        (s) =>
          s.startsWith("CREATE DATABASE") &&
          s.includes("wtlane_tpl_") &&
          s.includes("ALLOW_CONNECTIONS false"),
      );
      expect(createTplStatements).toHaveLength(1);
      expect(createTplStatements[0]).toContain('WITH TEMPLATE "myapp_dev" ALLOW_CONNECTIONS false');

      // Primary DB MUST NEVER be altered!
      const alterStatements = executedSql.filter((s) => s.startsWith("ALTER DATABASE"));
      expect(alterStatements).toHaveLength(0);

      // 2. Second provision (different lane, cache hit): clones directly from wtlane_tpl_* without touching myapp_dev!
      executedSql.length = 0;
      const lane2Res = await driver.provision("main_pg", pgConfig, {
        ...ctx,
        workspaceId: "b".repeat(64),
        slug: "feat-other",
      });
      expect(lane2Res.created).toBe(true);
      const createStmts2 = executedSql.filter((s) => s.startsWith("CREATE DATABASE"));
      expect(createStmts2).toHaveLength(1);
      expect(createStmts2[0]).toContain('WITH TEMPLATE "wtlane_tpl_');
      expect(createStmts2[0]).not.toContain('"myapp_dev"');

      // Also verify direct ensureHiddenTemplateDb cache hit
      const hitRes = await ensureHiddenTemplateDb(mockClient, {
        sourceTemplateDb: "myapp_dev",
        hiddenTemplateDb: buildHiddenTemplateDbName({
          repoCommonDir: wt.gitCommonDir,
          templateDb: "myapp_dev",
          host: "127.0.0.1",
          port: 5432,
        }),
      });
      expect(hitRes.hit).toBe(true);
      expect(hitRes.created).toBe(false);
    });
  });
});
