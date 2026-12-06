import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  dockerComposeStateSchema,
  postgresStateSchema,
  sqliteStateSchema,
} from "../../src/config/schema.js";
import { appendWorkspaceAuditEvent, readWorkspaceAuditEvents } from "../../src/core/audit.js";
import { correlateLaneErrors } from "../../src/core/error-correlator.js";
import { withFileLock } from "../../src/core/lock.js";
import { readTailLines } from "../../src/core/log-rotator.js";
import { withWorkspaceOpsLock } from "../../src/core/ops-lock.js";
import { runUp } from "../../src/core/orchestrator.js";
import {
  buildHiddenTemplateDbName,
  cleanupRepoHiddenTemplateDbs,
  ensureHiddenTemplateDb,
} from "../../src/core/pg-template-cache.js";
import { isDualStackPortAvailable } from "../../src/core/ports.js";
import { writeProcessLedgerEntry } from "../../src/core/process-ledger.js";
import {
  startManagedDaemonProcess,
  stopWorkspaceProcesses,
} from "../../src/core/process-manager.js";
import { createEmptyRegistry, readRegistry } from "../../src/core/registry.js";
import { runTrust } from "../../src/core/trust.js";
import { detectWorktree, parseWorktreeListPorcelain } from "../../src/core/worktree.js";
import {
  computeComposeOverrideSha256,
  DockerComposeDriver,
  hasComposeHotBypassArgs,
} from "../../src/drivers/docker-compose/index.js";
import { type PostgresClientLike, PostgresDriver } from "../../src/drivers/postgres.js";
import { SqliteDriver } from "../../src/drivers/sqlite.js";
import type { DriverContext } from "../../src/drivers/types.js";
import { parseHookModeFromGlobalToml, resolveHookModeSafe } from "../../src/hooks/runner.js";
import { WtlaneMcpServer } from "../../src/mcp/server.js";
import { requestProxyUds } from "../../src/proxy/builtin.js";
import { ProxyTelemetryStore } from "../../src/proxy/telemetry.js";
import { ProxyUdsRpcHandler } from "../../src/proxy/uds-rpc.js";
import { installHookFastPathSh } from "../../src/setup/hook-fastpath-sh.js";
import {
  hasInlineSecretInCommandArgs,
  redactCommandDisplay,
  redactTextLine,
} from "../../src/utils/redact.js";
import { XdgPathSecurityError } from "../../src/utils/xdg.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];
const cleanupWorkspaces: Array<{ workspaceId: string; stateDir: string }> = [];

async function ensureDistBuilt(): Promise<void> {
  const required = [
    path.resolve("dist/cli.js"),
    path.resolve("dist/hook-fast.js"),
    path.resolve("dist/proxy-daemon.js"),
    path.resolve("dist/proc-daemon.js"),
  ];
  if (required.every((p) => existsSync(p))) {
    return;
  }
  await withFileLock(
    path.join(os.tmpdir(), "wtlane-vitest-dist-build.lock"),
    async () => {
      if (required.every((p) => existsSync(p))) {
        return;
      }
      await execFileAsync("pnpm", ["build"], { cwd: process.cwd(), timeout: 60_000 });
    },
    { timeoutMs: 60_000 },
  );
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepoWithLinkedWorktree(prefix: string): Promise<{
  root: string;
  mainRepo: string;
  linkedWt: string;
}> {
  const root = await makeTempDir(prefix);
  const mainRepo = path.join(root, "repo-main");
  const linkedWt = path.join(root, "repo-feat");
  await mkdir(mainRepo, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: mainRepo });
  await execFileAsync("git", ["config", "user.email", "test@wtlane.dev"], { cwd: mainRepo });
  await execFileAsync("git", ["config", "user.name", "wtlane-test"], { cwd: mainRepo });
  await writeFile(path.join(mainRepo, "README.md"), "# test\n");
  await execFileAsync("git", ["add", "."], { cwd: mainRepo });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: mainRepo });
  await execFileAsync("git", ["worktree", "add", "-b", "feat/r1", linkedWt], { cwd: mainRepo });
  return { root, mainRepo, linkedWt };
}

afterEach(async () => {
  while (cleanupWorkspaces.length > 0) {
    const item = cleanupWorkspaces.pop();
    if (item) {
      await stopWorkspaceProcesses(item.workspaceId, { stateDir: item.stateDir }).catch(() => {});
    }
  }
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

describe("PR #33 Reviewer Round 1 — 3 P0 + 10 P1 + 6 P2 Regressions", () => {
  beforeAll(async () => {
    await ensureDistBuilt();
  }, 60_000);
  describe("P0-1: SQLite read-locked COPYFILE_FICLONE_FORCE, -journal/WAL refusal & sidecar cleanup", () => {
    it("refuses Tier 0 when -journal exists or WAL is uncheckpointed, uses read-locked Tier 0 when clean, and removes stale target sidecars", async () => {
      const { root, mainRepo, linkedWt } = await initGitRepoWithLinkedWorktree("wtl-r1-sqlite-");
      const stateDir = path.join(root, "state");
      const wt = await detectWorktree(linkedWt);
      const artifactDir = path.join(stateDir, "workspaces", wt.workspaceId);
      await mkdir(artifactDir, { recursive: true, mode: 0o700 });

      const { DatabaseSync } = await import("node:sqlite");
      const sourceDb = path.join(mainRepo, "app.db");
      const db = new DatabaseSync(sourceDb);
      db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', '1');");
      db.close();

      const ctx: DriverContext = {
        projectName: "sqlite-r1",
        workspaceId: wt.workspaceId,
        slug: "feat-r1",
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
      const cfg = sqliteStateSchema.parse({
        driver: "sqlite",
        source: "./app.db",
        strategy: "copy",
      });

      // 1. Rollback -journal present => Tier 0 MUST NOT run, falls back cleanly to Tier 1 online backup.
      await writeFile(`${sourceDb}-journal`, Buffer.from("active-rollback-journal"));
      let ficloneCalls = 0;
      let nodeBackupCalls = 0;
      const driverWithJournal = new SqliteDriver({
        ficloneBackup: async (src, dst) => {
          ficloneCalls += 1;
          await copyFile(src, dst);
        },
        nodeSqliteBackup: async (src, dst) => {
          nodeBackupCalls += 1;
          await copyFile(src, dst);
        },
        cliBackup: null,
      });
      const resJournal = await driverWithJournal.provision("db_journal", cfg, ctx);
      expect(resJournal.created).toBe(true);
      expect(ficloneCalls).toBe(0);
      expect(nodeBackupCalls).toBe(1);

      // Tier 3 static fallback MUST also refuse when -journal exists and online backups are disabled.
      const strictDriver = new SqliteDriver({
        ficloneBackup: null,
        nodeSqliteBackup: null,
        cliBackup: null,
      });
      await expect(strictDriver.provision("db_journal_strict", cfg, ctx)).rejects.toThrow(
        /WAL\/journal/i,
      );
      await rm(`${sourceDb}-journal`, { force: true });

      // 2. Uncheckpointed active WAL with open write transaction => Tier 0 MUST refuse (busy/non-empty WAL),
      //    and Tier 1 VACUUM INTO succeeds cleanly.
      const walDb = new DatabaseSync(sourceDb);
      walDb.exec("PRAGMA journal_mode = WAL;");
      walDb.exec("BEGIN IMMEDIATE; INSERT INTO kv VALUES ('wal_row', '2');");
      let walFicloneCalls = 0;
      const driverWal = new SqliteDriver({
        ficloneBackup: async (src, dst) => {
          walFicloneCalls += 1;
          await copyFile(src, dst);
        },
        cliBackup: null,
      });
      const resWal = await driverWal.provision("db_wal_busy", cfg, ctx);
      expect(resWal.created).toBe(true);
      expect(walFicloneCalls).toBe(0);
      walDb.exec("COMMIT;");
      walDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      walDb.exec("PRAGMA journal_mode = DELETE;");
      walDb.close();

      // 3. Clean DB => Tier 0 read-locked ficlone succeeds AND cleans stale target sidecars before rename.
      const sqliteSubdir = path.join(artifactDir, "sqlite");
      await mkdir(sqliteSubdir, { recursive: true, mode: 0o700 });
      const targetPath = path.join(sqliteSubdir, "db_clean.sqlite");
      await writeFile(`${targetPath}-wal`, Buffer.from("stale-target-wal"));
      await writeFile(`${targetPath}-shm`, Buffer.from("stale-target-shm"));

      let cleanFicloneCalls = 0;
      const driverClean = new SqliteDriver({
        ficloneBackup: async (src, dst) => {
          cleanFicloneCalls += 1;
          await copyFile(src, dst);
        },
        cliBackup: null,
      });
      const resClean = await driverClean.provision("db_clean", cfg, ctx);
      expect(resClean.created).toBe(true);
      expect(cleanFicloneCalls).toBe(1);
      await expect(readFile(`${resClean.meta.path}-wal`)).rejects.toThrow();
      await expect(readFile(`${resClean.meta.path}-shm`)).rejects.toThrow();
    });
  });

  describe("P0-2 & P1-8: CLI flag, curl -u/--user, bash -c, generic Auth, and URL path token redaction", () => {
    it("scrubs single-dash/compound flags, curl -u/--user, bash -c inline flags, and URL path tokens without false positives", () => {
      const secretCases: Array<[string, string[], string]> = [
        ["myapp", ["-password", "SecretPass1"], "SecretPass1"],
        ["myapp", ["--db-password", "DbSecret2"], "DbSecret2"],
        ["myapp", ["--jwt-secret", "JwtSecret3"], "JwtSecret3"],
        ["myapp", ["-token", "TokSecret4"], "TokSecret4"],
        ["curl", ["-u", "admin:CurlPass5", "https://example.com"], "CurlPass5"],
        ["curl", ["--user=admin:CurlPass6", "https://example.com"], "CurlPass6"],
        ["curl", ["-uadmin:CurlPass7", "https://example.com"], "CurlPass7"],
        ["bash", ["-c", "node app.js --db-password InlineSecret8"], "InlineSecret8"],
      ];

      for (const [cmd, args, secret] of secretCases) {
        const display = redactCommandDisplay(cmd, args);
        expect(display).not.toContain(secret);
        expect(hasInlineSecretInCommandArgs(cmd, args)).toBe(true);
      }

      // Benign single-letter flags MUST stay restartable (zero false positives).
      expect(hasInlineSecretInCommandArgs("python3", ["-u", "app.py"])).toBe(false);
      expect(hasInlineSecretInCommandArgs("node", ["server.js", "-p", "3000"])).toBe(false);
      expect(redactCommandDisplay("python3", ["-u", "app.py"])).toBe("python3 -u app.py");

      // P1-8: Generic Authorization scheme & URL path segment token boundary.
      const genericAuth = redactTextLine("Authorization: Token my_custom_secret_token_99");
      expect(genericAuth).not.toContain("my_custom_secret_token_99");
      expect(genericAuth).toContain("[REDACTED]");

      const urlPathToken = redactTextLine(
        "GET https://api.example.com/v1/keys/ghp_1234567890abcdef1234/status",
      );
      expect(urlPathToken).not.toContain("ghp_1234567890abcdef1234");
      expect(urlPathToken).toContain("/v1/keys/[REDACTED]/status");
    });
  });

  describe("P0-3: POSIX sh `cd -P .` symlink safety & TOML multi-line/quoted hook mode parser", () => {
    it("resolves symlinked CWD pointing into a linked worktree via `cd -P .` and still blocks destructive commands", async () => {
      const { root, linkedWt } = await initGitRepoWithLinkedWorktree("wtl-r1-sh-sym-");
      const stateDir = path.join(root, "state");
      const configDir = path.join(root, "config");
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(configDir, "config.toml"),
        '[ports]\npool = [\n  14000,\n  19999,\n]\n["hooks"]\nmode = "enforce"\n',
      );

      const { wrapperPath } = await installHookFastPathSh(
        { stateDir },
        {
          hookFastJsPath: path.resolve("dist/hook-fast.js"),
          nodeBinary: process.execPath,
        },
      );

      // Create a symlink outside the git repo pointing into a subdirectory of the linked worktree.
      const subDir = path.join(linkedWt, "packages", "api");
      await mkdir(subDir, { recursive: true });
      const symlinkDir = path.join(root, "external-link-to-wt");
      await symlink(subDir, symlinkDir);

      // Run wrapper with cwd = symlinkDir (must resolve physical dir via `cd -P .` and fall through to hook-fast.js).
      const { spawn } = await import("node:child_process");
      const blocked = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn(wrapperPath, ["claude-pre-tool"], {
            cwd: symlinkDir,
            env: {
              ...process.env,
              WTLANE_STATE_DIR: stateDir,
              WTLANE_CONFIG_DIR: configDir,
            },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (d: Buffer) => {
            out += d.toString("utf8");
          });
          child.stderr.on("data", (d: Buffer) => {
            err += d.toString("utf8");
          });
          child.on("close", (code) => resolve({ code, stdout: out, stderr: err }));
          child.stdin.on("error", () => {});
          child.stdin.end(
            JSON.stringify({
              tool_name: "Bash",
              tool_input: { command: "dropdb myapp_dev" },
              cwd: symlinkDir,
            }),
          );
        },
      );

      // Wrapper MUST NOT short-circuit; hook-fast.js in enforce mode returns permissionDecision="deny".
      expect(blocked.code).toBe(0);
      expect(blocked.stdout.trim().length).toBeGreaterThan(0);
      const parsed = JSON.parse(blocked.stdout) as {
        hookSpecificOutput?: { permissionDecision?: string };
      };
      expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny");
    });

    it('parses multi-line TOML arrays, multi-line strings, and quoted ["hooks"] headers without silently downgrading to advise', async () => {
      const multilineToml = [
        "[ports]",
        "pool = [",
        "  14000,",
        "  19999",
        "]",
        'note = """',
        "[hooks]",
        'mode = "off"',
        '"""',
        '["hooks"]',
        'mode = "enforce"',
      ].join("\n");

      expect(parseHookModeFromGlobalToml(multilineToml)).toBe("enforce");

      const dir = await makeTempDir("wtl-r1-toml-");
      await writeFile(path.join(dir, "config.toml"), multilineToml);
      expect(await resolveHookModeSafe({ env: process.env, configDir: dir })).toBe("enforce");

      // Dotted key syntax falls back cleanly via lazy smol-toml parser.
      const dottedToml = 'hooks.mode = "enforce"\n';
      await writeFile(path.join(dir, "config.toml"), dottedToml);
      expect(await resolveHookModeSafe({ env: process.env, configDir: dir })).toBe("enforce");
    });
  });

  describe("P1-1 & P1-2: ops.lock concurrency, migrate_cmd after deliverEnvFile, rollback & post_up isolation", () => {
    it("serializes concurrent runUp on the same workspace and allows same-chain ops.lock reentrancy", async () => {
      const { root, mainRepo, linkedWt } = await initGitRepoWithLinkedWorktree("wtl-r1-up-lock-");
      const stateDir = path.join(root, "state");
      const wt = await detectWorktree(linkedWt);

      // Reentrancy check within same async chain
      const reentrantVal = await withWorkspaceOpsLock(
        wt.workspaceId,
        async () => withWorkspaceOpsLock(wt.workspaceId, async () => "reentered-ok", { stateDir }),
        { stateDir },
      );
      expect(reentrantVal).toBe("reentered-ok");

      // Write minimal wtlane.toml
      await writeFile(
        path.join(mainRepo, "wtlane.toml"),
        `version = 1\n\n[project]\nname = "lock-test"\n\n[ports]\npool = [32000, 32999]\nslot_size = 10\n[ports.services]\napp = 0\n\n[env]\ntarget = ".env.wtlane"\n[env.vars]\nPORT = "{{ports.app}}"\n`,
      );
      await copyFile(path.join(mainRepo, "wtlane.toml"), path.join(linkedWt, "wtlane.toml"));

      // Concurrent runUp on same linked worktree must serialize cleanly via ops.lock
      const [r1, r2] = await Promise.all([
        runUp({ worktreePath: linkedWt, registry: { stateDir }, noProxy: true }),
        runUp({ worktreePath: linkedWt, registry: { stateDir }, noProxy: true }),
      ]);
      expect(r1.slot).toBe(r2.slot);
      expect(r1.ports.app).toBe(r2.ports.app);
    });

    it("executes migrate_cmd AFTER deliverEnvFile (with rendered .env), rolls back .env on migrate failure, and keeps committed state when post_up fails", async () => {
      const { root, mainRepo, linkedWt } = await initGitRepoWithLinkedWorktree("wtl-r1-dag-order-");
      const stateDir = path.join(root, "state");
      const markerFile = path.join(root, "migrate-saw-env.txt");

      const checkScript = path.join(root, "check-env.cjs");
      await writeFile(
        checkScript,
        `const fs = require("node:fs");\nconst txt = fs.readFileSync(".env.wtlane", "utf8");\nfs.writeFileSync(${JSON.stringify(markerFile)}, String(process.env.PORT) + "|" + String(txt.includes("DATABASE_URL=")));\n`,
      );
      const tomlOk = [
        "version = 1",
        "[project]",
        'name = "dag-order"',
        "[ports]",
        "pool = [33000, 33999]",
        "slot_size = 10",
        "[ports.services]",
        "app = 0",
        "[state.appdb]",
        'driver = "sqlite"',
        'strategy = "empty"',
        'target = ".wtlane/app.sqlite"',
        'url_env = "DATABASE_URL"',
        `migrate_cmd = ${JSON.stringify(`node ${checkScript}`)}`,
        "[env]",
        'target = ".env.wtlane"',
        "[env.vars]",
        'PORT = "{{ports.app}}"',
        'DATABASE_URL = "{{state.appdb.url}}"',
      ].join("\n");
      await writeFile(path.join(linkedWt, "wtlane.toml"), tomlOk);
      await runTrust({ worktreePath: linkedWt, stateDir });

      const upRes = await runUp({ worktreePath: linkedWt, registry: { stateDir }, noProxy: true });
      const marker = await readFile(markerFile, "utf8");
      expect(marker).toBe(`${upRes.ports.app}|true`);

      // Failing migrate_cmd on a fresh worktree MUST roll back newly written .env.wtlane and SQLite file!
      const linkedFail = path.join(root, "repo-fail");
      await execFileAsync("git", ["worktree", "add", "-b", "feat/fail-mig", linkedFail], {
        cwd: mainRepo,
      });
      await writeFile(
        path.join(linkedFail, "wtlane.toml"),
        [
          "version = 1",
          "[project]",
          'name = "dag-fail"',
          "[ports]",
          "pool = [33000, 33999]",
          "slot_size = 10",
          "[ports.services]",
          "app = 0",
          "[state.appdb]",
          'driver = "sqlite"',
          'strategy = "empty"',
          'target = ".wtlane/app.sqlite"',
          'url_env = "DATABASE_URL"',
          `migrate_cmd = ${JSON.stringify(`${process.execPath} -e "process.exit(1)"`)}`,
          "[env]",
          'target = ".env.wtlane"',
          "[env.vars]",
          'PORT = "{{ports.app}}"',
          'DATABASE_URL = "{{state.appdb.url}}"',
        ].join("\n"),
      );
      await runTrust({ worktreePath: linkedFail, stateDir });
      await expect(
        runUp({ worktreePath: linkedFail, registry: { stateDir }, noProxy: true }),
      ).rejects.toThrow(/migrate_cmd|lifecycle|failed/i);
      await expect(readFile(path.join(linkedFail, ".env.wtlane"))).rejects.toThrow();
      await expect(readFile(path.join(linkedFail, ".wtlane", "app.sqlite"))).rejects.toThrow();

      // Failing bootstrap.post_up MUST NOT roll back already-committed isolated resources!
      const linkedPostUpFail = path.join(root, "repo-postup-fail");
      await execFileAsync("git", ["worktree", "add", "-b", "feat/postup-fail", linkedPostUpFail], {
        cwd: mainRepo,
      });
      await writeFile(
        path.join(linkedPostUpFail, "wtlane.toml"),
        [
          "version = 1",
          "[project]",
          'name = "dag-postup"',
          "[ports]",
          "pool = [33000, 33999]",
          "slot_size = 10",
          "[ports.services]",
          "app = 0",
          "[state.appdb]",
          'driver = "sqlite"',
          'strategy = "empty"',
          'target = ".wtlane/app.sqlite"',
          'url_env = "DATABASE_URL"',
          "[bootstrap]",
          `post_up = ${JSON.stringify(`${process.execPath} -e "process.exit(1)"`)}`,
          "[env]",
          'target = ".env.wtlane"',
          "[env.vars]",
          'PORT = "{{ports.app}}"',
          'DATABASE_URL = "{{state.appdb.url}}"',
        ].join("\n"),
      );
      await runTrust({ worktreePath: linkedPostUpFail, stateDir });
      const postUpWt = await detectWorktree(linkedPostUpFail);
      await expect(
        runUp({ worktreePath: linkedPostUpFail, registry: { stateDir }, noProxy: true }),
      ).rejects.toThrow(/post_up|failed/i);
      // Committed isolated SQLite DB & registry entry MUST remain intact (NOT rolled back).
      await expect(
        readFile(path.join(linkedPostUpFail, ".wtlane", "app.sqlite")),
      ).resolves.toBeDefined();
      const regAfter = await readRegistry({ stateDir });
      expect(regAfter.workspaces[postUpWt.workspaceId]?.state).toBe("active");
    });
  });

  describe("P1-3: Compose override SHA inputs, hot bypass flags, ps -a & profile filtering", () => {
    it("changes SHA on childEnv/.env/flattenedConfig changes, detects hot bypass flags, and re-runs up on exited container or replica shortfall", async () => {
      const shaDir = await makeTempDir("wtl-r1-sha-");
      const compFile = path.join(shaDir, "docker-compose.yml");
      await writeFile(compFile, "services:\n  api:\n    image: alpine\n");
      await writeFile(path.join(shaDir, ".env"), "FOO=bar\n");

      const baseSha = await computeComposeOverrideSha256({
        resolvedComposeFiles: [compFile],
        overrideContent: "services:\n  api: {}\n",
        profiles: ["web"],
        upArgs: [],
        childEnv: { A: "1" },
        worktreePath: shaDir,
        flattenedConfigJson: '{"services":{"api":{}}}',
      });
      const diffEnvSha = await computeComposeOverrideSha256({
        resolvedComposeFiles: [compFile],
        overrideContent: "services:\n  api: {}\n",
        profiles: ["web"],
        upArgs: [],
        childEnv: { A: "2" },
        worktreePath: shaDir,
        flattenedConfigJson: '{"services":{"api":{}}}',
      });
      await writeFile(path.join(shaDir, ".env"), "FOO=baz\n");
      const diffDotEnvSha = await computeComposeOverrideSha256({
        resolvedComposeFiles: [compFile],
        overrideContent: "services:\n  api: {}\n",
        profiles: ["web"],
        upArgs: [],
        childEnv: { A: "1" },
        worktreePath: shaDir,
        flattenedConfigJson: '{"services":{"api":{}}}',
      });
      const diffFlatSha = await computeComposeOverrideSha256({
        resolvedComposeFiles: [compFile],
        overrideContent: "services:\n  api: {}\n",
        profiles: ["web"],
        upArgs: [],
        childEnv: { A: "1" },
        worktreePath: shaDir,
        flattenedConfigJson: '{"services":{"api":{"image":"busybox"}}}',
      });
      expect(baseSha).not.toBe(diffEnvSha);
      expect(baseSha).not.toBe(diffDotEnvSha);
      expect(diffDotEnvSha).not.toBe(diffFlatSha);

      expect(hasComposeHotBypassArgs(["--build"])).toBe(true);
      expect(hasComposeHotBypassArgs(["--force-recreate"])).toBe(true);
      expect(hasComposeHotBypassArgs(["--pull=always"])).toBe(true);
      expect(hasComposeHotBypassArgs(["--pull", "always"])).toBe(true);
      expect(hasComposeHotBypassArgs(["--wait"])).toBe(false);

      // Verify ps -a exited container forces `up` re-run even when SHA matches.
      const dir = await makeTempDir("wtl-r1-compose-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        [
          "services:",
          "  api:",
          "    image: alpine",
          "    deploy:",
          "      replicas: 2",
          "  worker:",
          "    image: alpine",
          "    profiles:",
          "      - jobs",
        ].join("\n"),
      );

      let psPayload = `${JSON.stringify({ Service: "api", State: "running", Health: "healthy" })}\n${JSON.stringify({ Service: "api", State: "exited", Health: "" })}\n`;
      const invokedCommands: string[][] = [];
      const driver = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          invokedCommands.push([...args]);
          if (args.includes("version")) {
            return { stdout: "v2.29.0\n", stderr: "" };
          }
          if (args.includes("ps")) {
            return { stdout: psPayload, stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
      });
      const cfg = dockerComposeStateSchema.parse({
        driver: "docker-compose",
        compose_files: ["docker-compose.yml"],
      });
      const ctx: DriverContext = {
        projectName: "comp-r1",
        workspaceId: "c".repeat(64),
        slug: "feat-c",
        slot: 1,
        worktreePath: dir,
        primaryWorktreePath: dir,
        repoCommonDir: path.join(dir, ".git"),
        isPrimary: false,
        ports: {},
        baseVars: {},
        hostEnv: process.env,
        registry: createEmptyRegistry(),
      };

      // First provision creates override and runs `up`.
      const first = await driver.provision("stack", cfg, ctx);
      expect(invokedCommands.some((a) => a.includes("up"))).toBe(true);

      // Second provision with 1 exited replica MUST NOT hot-skip (calls `ps -a` and re-runs `up`).
      invokedCommands.length = 0;
      await driver.provision("stack", cfg, { ...ctx, existingMeta: first.meta });
      expect(invokedCommands.some((a) => a.includes("ps") && a.includes("-a"))).toBe(true);
      expect(invokedCommands.some((a) => a.includes("up"))).toBe(true);

      // Third provision with 2 running healthy `api` replicas (and inactive profile `worker` absent) DOES hot-skip!
      psPayload = `${JSON.stringify({ Service: "api", State: "running", Health: "healthy" })}\n${JSON.stringify({ Service: "api", State: "running", Health: "healthy" })}\n`;
      invokedCommands.length = 0;
      const third = await driver.provision("stack", cfg, { ...ctx, existingMeta: first.meta });
      expect(third.created).toBe(false);
      expect(invokedCommands.some((a) => a.includes("up"))).toBe(false);
    });
  });

  describe("P1-4 & P1-5: PG advisory lock, 42P04 hit, 55006 scoped to effectiveTemplateDb, PG<13 drop & cleanup", () => {
    it("treats 42P04 as concurrent cache hit, never terminates primary DB on 55006, supports PG<13 rebuild drop, and cleans repo templates", async () => {
      const executedSql: Array<{ sql: string; values?: readonly unknown[] }> = [];
      let simulate42P04 = true;
      const existingDbs = new Set<string>(["myapp_dev"]);

      const mockClient: PostgresClientLike = {
        connect: async () => {},
        end: async () => {},
        query: async (text, values) => {
          executedSql.push({ sql: text.trim(), values });
          if (text.includes("SHOW server_version_num")) {
            return { rows: [{ server_version_num: "120005" }], rowCount: 1 };
          }
          if (text.includes("pg_advisory_lock") || text.includes("pg_advisory_unlock")) {
            return { rows: [], rowCount: 0 };
          }
          if (text.includes("SELECT datname, datallowconn FROM pg_database WHERE datname = $1")) {
            const name = String(values?.[0] ?? "");
            return existingDbs.has(name)
              ? { rows: [{ datname: name, datallowconn: false }], rowCount: 1 }
              : { rows: [], rowCount: 0 };
          }
          if (text.includes("SELECT datname FROM pg_database WHERE datname LIKE $1")) {
            const prefix = String(values?.[0] ?? "").replace(/%$/, "");
            const matched = [...existingDbs]
              .filter((d) => d.startsWith(prefix))
              .map((datname) => ({ datname }));
            return { rows: matched, rowCount: matched.length };
          }
          if (text.startsWith("CREATE DATABASE")) {
            const match = /^CREATE DATABASE "([^"]+)"/.exec(text);
            const target = match?.[1] ?? "";
            if (simulate42P04 && target.startsWith("wtlane_tpl_")) {
              simulate42P04 = false;
              existingDbs.add(target);
              const err = new Error("duplicate database") as Error & { code?: string };
              err.code = "42P04";
              throw err;
            }
            existingDbs.add(target);
            return { rows: [], rowCount: 0 };
          }
          if (text.startsWith("DROP DATABASE")) {
            const match = /"([^"]+)"/.exec(text);
            if (match?.[1]) {
              existingDbs.delete(match[1]);
            }
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      };

      const tplName = buildHiddenTemplateDbName({
        repoCommonDir: "/repos/demo/.git",
        templateDb: "myapp_dev",
      });

      // 42P04 treated as cache hit + advisory lock released
      const hitOn42P04 = await ensureHiddenTemplateDb(mockClient, {
        sourceTemplateDb: "myapp_dev",
        hiddenTemplateDb: tplName,
      });
      expect(hitOn42P04.hit).toBe(true);
      expect(executedSql.some((q) => q.sql.includes("pg_advisory_unlock"))).toBe(true);

      // Rebuild on PG 12 (server_version_num = 120005) drops WITHOUT `WITH (FORCE)`
      executedSql.length = 0;
      const rebuilt = await ensureHiddenTemplateDb(mockClient, {
        sourceTemplateDb: "myapp_dev",
        hiddenTemplateDb: tplName,
        rebuild: true,
      });
      expect(rebuilt.hit).toBe(false);
      const dropSql = executedSql.find((q) => q.sql.startsWith("DROP DATABASE"))?.sql ?? "";
      expect(dropSql).toContain(tplName);
      expect(dropSql).not.toContain("FORCE");

      // Cleanup repo hidden templates drops ONLY this repo's wtlane_tpl_* DBs
      existingDbs.add("wtlane_tpl_ffffffff_11111111");
      const dropped = await cleanupRepoHiddenTemplateDbs(mockClient, "/repos/demo/.git");
      expect(dropped).toEqual([tplName]);
      expect(existingDbs.has("wtlane_tpl_ffffffff_11111111")).toBe(true);
      expect(existingDbs.has("myapp_dev")).toBe(true);

      // 55006 on lane creation from hidden template MUST terminate ONLY wtlane_tpl_*, NEVER myapp_dev!
      const terminatedDbs: string[] = [];
      let laneCreateAttempts = 0;
      const pgDriver = new PostgresDriver({
        clientFactory: () => ({
          connect: async () => {},
          end: async () => {},
          query: async (text, values) => {
            if (text.includes("pg_terminate_backend")) {
              terminatedDbs.push(String(values?.[0] ?? ""));
              return { rows: [], rowCount: 1 };
            }
            if (text.includes("SELECT datname, datallowconn FROM pg_database WHERE datname = $1")) {
              return { rows: [{ datname: String(values?.[0]), datallowconn: false }], rowCount: 1 };
            }
            if (text.includes("SELECT 1 FROM pg_database WHERE datname = $1")) {
              return { rows: [], rowCount: 0 };
            }
            if (text.startsWith("CREATE DATABASE") && !text.includes("ALLOW_CONNECTIONS")) {
              laneCreateAttempts += 1;
              if (laneCreateAttempts === 1) {
                const err = new Error(
                  "source database is being accessed by other users",
                ) as Error & {
                  code?: string;
                };
                err.code = "55006";
                throw err;
              }
            }
            return { rows: [], rowCount: 0 };
          },
        }),
      });
      const pgConfig = postgresStateSchema.parse({
        driver: "postgres",
        strategy: "template",
        url_env: "DATABASE_URL",
        template_db: "myapp_dev",
        hidden_template: true,
        on_template_busy: "terminate",
      });
      await pgDriver.provision("main_pg", pgConfig, {
        projectName: "pg-r1",
        workspaceId: "d".repeat(64),
        slug: "feat-d",
        slot: 1,
        worktreePath: "/tmp/wt-d",
        primaryWorktreePath: "/tmp/wt-main",
        repoCommonDir: "/repos/demo/.git",
        isPrimary: false,
        ports: {},
        baseVars: {},
        hostEnv: { DATABASE_URL: "postgresql://postgres:secret@127.0.0.1:5432/myapp_dev" },
        registry: createEmptyRegistry(),
      });
      expect(terminatedDbs.length).toBeGreaterThanOrEqual(1);
      expect(terminatedDbs.every((db) => db.startsWith("wtlane_tpl_"))).toBe(true);
      expect(terminatedDbs).not.toContain("myapp_dev");
    });
  });

  describe("P1-6, P1-7 & P2-3: UDS security, cache fallback, handleLogs validation & handlePs fields", () => {
    it("rejects insecure 0o644/symlink sockets in requestProxyUds, validates proc_id early, refreshes cache without watcher, and exposes restartable without restart_spec", async () => {
      const stateDir = await makeTempDir("wtl-r1-uds-");
      await chmod(stateDir, 0o700);
      const sockPath = path.join(stateDir, "proxy.sock");

      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      });
      await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
      activeServers.push(srv);

      // 0o644 socket MUST be rejected by requestProxyUds
      await chmod(sockPath, 0o644);
      await expect(requestProxyUds(sockPath, "GET", "/health", 500)).rejects.toThrow(
        /0o600|insecure/i,
      );

      // Symlink socket MUST be rejected by requestProxyUds
      await chmod(sockPath, 0o600);
      const symSock = path.join(stateDir, "sym.sock");
      await symlink(sockPath, symSock);
      await expect(requestProxyUds(symSock, "GET", "/health", 500)).rejects.toThrow(
        /symbolic link|insecure/i,
      );

      // ProxyUdsRpcHandler: handleLogs validates proc_id BEFORE missing logs dir early return
      const wsId = "e".repeat(64);
      const handler = new ProxyUdsRpcHandler({
        stateDir,
        getTelemetrySnapshot: () => new ProxyTelemetryStore().getSnapshot(),
        enableWatch: false,
      });
      await expect(
        handler.handleLogs(new URLSearchParams({ workspace_id: wsId, proc_id: "../escape" })),
      ).rejects.toThrow(XdgPathSecurityError);

      // With enableWatch: false, mtime check picks up updated registry.json cleanly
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
              slug: "lane-a",
              worktree_path: "/tmp/repo-lane-a",
              state: "active",
              slot: 1,
              ports: { app: 44100 },
              resources: {},
              routes: {},
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          },
        }),
        { mode: 0o600 },
      );
      const s1 = await handler.handleStatus(new URLSearchParams({ all: "1" }));
      expect(s1.workspaces[0]?.slug).toBe("lane-a");

      // Write a process ledger entry with restart_spec and confirm handlePs reports restartable:true WITHOUT leaking restart_spec
      await writeProcessLedgerEntry(
        {
          version: 1,
          proc_id: "p-restartable",
          workspace_id: wsId,
          pid: process.pid,
          pgid: process.pid,
          platform: process.platform === "darwin" ? "darwin" : "linux",
          command_fingerprint: "abc",
          command_display: "node app.js",
          cwd: "/tmp/repo-lane-a",
          mode: "daemon",
          log_path: path.join(stateDir, "workspaces", wsId, "logs", "p-restartable.log"),
          started_at: new Date().toISOString(),
          restartable: true,
          restart_spec: { executable: "node", args: ["app.js"] },
        },
        { stateDir },
      );
      const psRes = await handler.handlePs(new URLSearchParams({ all: "1" }));
      expect(psRes.processes).toHaveLength(1);
      expect(psRes.processes[0]?.restartable).toBe(true);
      expect(Array.isArray(psRes.processes[0]?.listening_ports)).toBe(true);
      expect(JSON.stringify(psRes)).not.toContain("restart_spec");
      handler.close();
    });
  });

  describe("P1-8: Un-timestamped correlator accuracy & bounded EOF readTailLines", () => {
    it("never pairs an un-timestamped log block with HTTP 5xx via mtime, and reads bounded EOF tail on large logs", async () => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const res = correlateLaneErrors({
        nowMs,
        windowSec: 60,
        telemetryRecords: [
          {
            ts: nowIso,
            workspace_id: "f".repeat(64),
            slug: "feat-f",
            service: "api",
            method: "GET",
            pathname: "/boom",
            status: 500,
            duration_ms: 12,
            protocol: "http",
          },
        ],
        logBlocks: [
          {
            procId: "p1",
            commandDisplay: "node api.js",
            alive: true,
            tsMs: null, // Un-timestamped log line!
            tsIso: new Date(nowMs + 100).toISOString(),
            lines: ["TypeError: old un-timestamped error"],
            isCrash: false,
          },
        ],
      });

      expect(res.correlated_errors.some((e) => e.kind === "http_5xx_with_stack")).toBe(false);
      expect(res.correlated_errors.some((e) => e.kind === "http_5xx_only")).toBe(true);
      expect(res.correlated_errors.some((e) => e.kind === "stderr_error")).toBe(true);

      // Bounded EOF tail read on a >300KB log file returns exact last 5 redacted lines & exact totalBytes
      const dir = await makeTempDir("wtl-r1-tail-");
      const bigLog = path.join(dir, "big.log");
      const linePayload = `${"x".repeat(200)}\n`;
      const body = `${linePayload.repeat(1600)}tail-line-1\ntail-line-2\ntail-line-3\ntail-line-4\nAuthorization: Token SecretTail5\n`;
      await writeFile(bigLog, body, { mode: 0o600 });
      const tailRes = await readTailLines(bigLog, 5);
      expect(tailRes.exists).toBe(true);
      expect(tailRes.totalBytes).toBe(Buffer.byteLength(body, "utf8"));
      expect(tailRes.lines).toHaveLength(5);
      expect(tailRes.lines[0]).toBe("tail-line-1");
      expect(tailRes.lines[4]).toContain("[REDACTED]");
      expect(tailRes.lines[4]).not.toContain("SecretTail5");
    });
  });

  describe("P1-9 & P2-1: Fail-closed audit.jsonl symlink refusal & mid-flight restart error audit", () => {
    it("refuses wtlane_restart BEFORE stopping live process when audit.jsonl is symlinked, and audits outcome=error on spawn failure", async () => {
      const { root, mainRepo, linkedWt } = await initGitRepoWithLinkedWorktree("wtl-r1-mcp-audit-");
      const stateDir = path.join(root, "state");
      await writeFile(
        path.join(mainRepo, "wtlane.toml"),
        `version = 1\n\n[project]\nname = "audit-test"\n\n[ports]\npool = [34000, 34999]\nslot_size = 10\n[ports.services]\napp = 0\n`,
      );
      await copyFile(path.join(mainRepo, "wtlane.toml"), path.join(linkedWt, "wtlane.toml"));
      const wt = await detectWorktree(linkedWt);
      cleanupWorkspaces.push({ workspaceId: wt.workspaceId, stateDir });

      // Start a live managed daemon process
      const started = await startManagedDaemonProcess({
        workspaceId: wt.workspaceId,
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: linkedWt,
        env: { ...process.env } as Record<string, string>,
        stateOptions: { stateDir },
      });

      // Plant symlink at audit.jsonl pointing outside stateDir
      const outsideTarget = path.join(root, "outside-audit.txt");
      await writeFile(outsideTarget, "original-content");
      const auditPath = path.join(stateDir, "workspaces", wt.workspaceId, "audit.jsonl");
      await symlink(outsideTarget, auditPath);

      const server = new WtlaneMcpServer({ cwd: linkedWt, stateDir, allowOps: true });
      const symResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "wtlane_restart", arguments: { proc_id: started.procId } },
      });
      const symResult = (symResp && "result" in symResp ? symResp.result : undefined) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(symResult.isError).toBe(true);
      // Outside file untouched AND live daemon MUST STILL BE ALIVE!
      expect(await readFile(outsideTarget, "utf8")).toBe("original-content");
      expect(() => process.kill(started.pid, 0)).not.toThrow();

      // Also verify direct appendWorkspaceAuditEvent rejects symlink with XdgPathSecurityError
      await expect(
        appendWorkspaceAuditEvent(
          wt.workspaceId,
          { action: "test", outcome: "allowed" },
          { stateDir },
        ),
      ).rejects.toThrow(XdgPathSecurityError);

      // Remove symlink and test mid-flight spawn failure writes `outcome: "error"` to audit.jsonl
      await rm(auditPath, { force: true });
      await writeProcessLedgerEntry(
        {
          version: 1,
          proc_id: "broken-bin-proc",
          workspace_id: wt.workspaceId,
          pid: started.pid,
          pgid: started.pgid,
          platform: process.platform === "darwin" ? "darwin" : "linux",
          command_fingerprint: "mismatch",
          command_display: "nonexistent-binary-xyz",
          cwd: linkedWt,
          mode: "daemon",
          log_path: path.join(
            stateDir,
            "workspaces",
            wt.workspaceId,
            "logs",
            "broken-bin-proc.log",
          ),
          started_at: new Date().toISOString(),
          restartable: true,
          restart_spec: { executable: "/nonexistent/wtlane-missing-binary-xyz", args: [] },
        },
        { stateDir },
      );

      const failResp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "wtlane_restart", arguments: { proc_id: "broken-bin-proc" } },
      });
      const failResult = (failResp && "result" in failResp ? failResp.result : undefined) as {
        isError?: boolean;
      };
      expect(failResult.isError).toBe(true);
      const auditEvents = await readWorkspaceAuditEvents(wt.workspaceId, { stateDir });
      expect(
        auditEvents.some(
          (e) =>
            e.action === "wtlane_restart" &&
            e.outcome === "error" &&
            e.reason === "RESTART_SPAWN_FAILED",
        ),
      ).toBe(true);
    });
  });

  describe("P2-2, P2-4 & P2-6: slim proc-daemon chunk graph, CLI hook --help, integer since_sec, EPROTONOSUPPORT & trailing-space paths", () => {
    it("verifies slim dist/proc-daemon.js graph has zero zod, CLI hook --help falls through, since_sec rejects floats, EPROTONOSUPPORT passes, and trailing-space paths survive", async () => {
      // P2-2: Walk static imports of built dist/proc-daemon.js and assert zero `zod` dependency!
      const distDir = path.resolve("dist");
      const visited = new Set<string>();
      const queue = [path.join(distDir, "proc-daemon.js")];
      let importsZod = false;
      while (queue.length > 0) {
        const file = queue.pop();
        if (!file || visited.has(file)) {
          continue;
        }
        visited.add(file);
        const content = await readFile(file, "utf8");
        if (/from\s*["']zod["']/.test(content)) {
          importsZod = true;
        }
        for (const m of content.matchAll(/from\s*["'](\.[^"']+)["']/g)) {
          const rel = m[1];
          if (rel) {
            queue.push(path.resolve(path.dirname(file), rel));
          }
        }
      }
      expect(importsZod).toBe(false);

      // P2-4: `node dist/cli.js hook claude-pre-tool --help` falls through to Commander (exit 0)
      const helpRes = await execFileAsync(process.execPath, [
        path.resolve("dist/cli.js"),
        "hook",
        "claude-pre-tool",
        "--help",
      ]);
      expect(helpRes.stdout).toMatch(/Usage:|hook/i);

      // P2-6: wtlane_logs rejects non-integer since_sec: 1.5 with JSON-RPC -32602
      const mcp = new WtlaneMcpServer();
      const floatResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "wtlane_logs", arguments: { since_sec: 1.5 } },
      });
      expect(floatResp && "error" in floatResp ? floatResp.error.code : undefined).toBe(-32602);

      // P2-6: isDualStackPortAvailable treats EPROTONOSUPPORT on ::1 as IPv4-only available
      const avail = await isDualStackPortAvailable(14000, async (_port, host) =>
        host === "127.0.0.1" ? { available: true } : { available: false, code: "EPROTONOSUPPORT" },
      );
      expect(avail).toBe(true);

      // P2-6: parseWorktreeListPorcelain preserves worktree path with trailing space
      const parsed = parseWorktreeListPorcelain(
        "worktree /tmp/repo with space \nHEAD 1234567890abcdef1234567890abcdef12345678\nbranch refs/heads/main\n",
      );
      expect(parsed[0]?.path).toBe("/tmp/repo with space ");
    });
  });
});
