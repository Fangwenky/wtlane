import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseWtlaneConfig } from "../../src/config/index.js";
import {
  assertPrimaryFuse,
  createEmptyRegistry,
  evaluatePrimaryFuse,
  isDualStackPortAvailable,
  isPortAvailable,
  PrimaryFuseError,
  runGc,
  writeRegistry,
} from "../../src/core/index.js";
import {
  buildPostgresConnectionUrl,
  type ComposeCommandRunner,
  type DriverContext,
  DriverError,
  type PgToolExecOptions,
  PostgresDriver,
  type RedisClientLike,
  RedisDriver,
  resolvePostgresUrlSchemaStyle,
} from "../../src/drivers/index.js";
import { closeTcpServer, listenInFreePortBlock } from "../helpers/free-port-pool.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

describe("M1 Modules 4 & 5 + Label GC regressions (PG, Redis, dual-stack ports, Docker Label 4-guardrail GC)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
    const canonical = await realpath(raw);
    tempDirs.push(canonical);
    return canonical;
  }

  describe("PostgreSQL Prisma ?schema= URL style & primary-fuse normalization", () => {
    it("supports url_schema_style auto/query-schema/search_path and strips conflicting options=-csearch_path", async () => {
      const root = await makeTempDir("wtlane-pg-prisma-");
      const prismaWt = path.join(root, "prisma-wt");
      const plainWt = path.join(root, "plain-wt");
      await mkdir(path.join(prismaWt, "prisma"), { recursive: true });
      await writeFile(path.join(prismaWt, "prisma", "schema.prisma"), "datasource db {}\n", "utf8");
      await mkdir(plainWt, { recursive: true });

      const prismaUrl = new URL(
        "postgres://dev:pw@127.0.0.1:5432/app?schema=public&options=-csearch_path%3Dpublic%20-cstatement_timeout%3D5000",
      );
      const plainUrl = new URL("postgres://dev:pw@127.0.0.1:5432/app?sslmode=disable");

      // auto + ?schema= in URL -> query-schema
      expect(
        await resolvePostgresUrlSchemaStyle({
          baseUrl: prismaUrl,
          configuredStyle: "auto",
          worktreePath: plainWt,
        }),
      ).toBe("query-schema");

      // auto + prisma/schema.prisma present -> query-schema
      expect(
        await resolvePostgresUrlSchemaStyle({
          baseUrl: plainUrl,
          configuredStyle: "auto",
          worktreePath: prismaWt,
        }),
      ).toBe("query-schema");

      // auto + plain URL & no prisma/schema.prisma -> search_path
      expect(
        await resolvePostgresUrlSchemaStyle({
          baseUrl: plainUrl,
          configuredStyle: "auto",
          worktreePath: plainWt,
        }),
      ).toBe("search_path");

      // query-schema output preserves unrelated options and strips search_path
      const queryStyleUrl = buildPostgresConnectionUrl({
        baseUrl: prismaUrl,
        strategy: "schema",
        database: "app",
        schema: "wtlane_app_feat_a1b2",
        urlSchemaStyle: "query-schema",
      });
      expect(queryStyleUrl).toContain("schema=wtlane_app_feat_a1b2");
      expect(queryStyleUrl).toContain("options=-cstatement_timeout%3D5000");
      expect(queryStyleUrl).not.toContain("search_path");

      // search_path style forces options=-csearch_path and removes ?schema=
      const searchPathStyleUrl = buildPostgresConnectionUrl({
        baseUrl: prismaUrl,
        strategy: "schema",
        database: "app",
        schema: "wtlane_app_feat_a1b2",
        urlSchemaStyle: "search_path",
      });
      expect(searchPathStyleUrl).toContain("search_path%3Dwtlane_app_feat_a1b2");
      expect(searchPathStyleUrl).not.toContain("schema=");
    });

    it("trips Primary-State Fuse when Prisma ?schema= or mixed ?schema= + options=-csearch_path targets primary schema", async () => {
      const cfg = parseWtlaneConfig('version = 1\n[project]\nname = "prisma-fuse"\n');
      const primaryEnv = {
        DATABASE_URL: "postgres://user:Secr3t@127.0.0.1:5432/app?schema=public",
      };

      // Candidate trying to sneak past fuse with ?schema=wtlane_iso&options=-csearch_path=public MUST trip!
      await expect(
        assertPrimaryFuse({
          config: cfg,
          isPrimary: false,
          primaryWorktreePath: "/repo/main",
          worktreePath: "/repo/wt",
          primaryEnv,
          candidateEnv: {
            DATABASE_URL:
              "postgres://user:Secr3t@localhost:5432/app?schema=wtlane_iso&options=-csearch_path%3Dpublic",
          },
        }),
      ).rejects.toThrow(PrimaryFuseError);

      // Clean isolated Prisma ?schema=wtlane_iso MUST pass!
      const ok = await evaluatePrimaryFuse({
        config: cfg,
        isPrimary: false,
        primaryWorktreePath: "/repo/main",
        worktreePath: "/repo/wt",
        primaryEnv,
        candidateEnv: {
          DATABASE_URL: "postgres://user:Secr3t@127.0.0.1:5432/app?schema=wtlane_iso",
        },
      });
      expect(ok.blocked).toBe(false);
    });
  });

  describe("PostgreSQL on_template_busy = schema-dump fallback", () => {
    it("falls back to pg_dump --schema-only + psql on 55006, keeps password out of argv, chains seed_cmd, and rolls back on failure", async () => {
      const secretPw = "SuperSecretPgDumpPass_42";
      const cfg = parseWtlaneConfig(`version = 1
[project]
name = "dump-app"
[state.db]
driver = "postgres"
strategy = "template"
template = "app_template"
on_template_busy = "schema-dump"
seed_cmd = "echo seeded"
`).state.db;
      if (cfg?.driver !== "postgres") {
        throw new Error("Expected postgres config");
      }

      const sqlLog: string[] = [];
      const toolCalls: Array<{
        cmd: string;
        args: readonly string[];
        opts: PgToolExecOptions;
      }> = [];
      const lifecycleCalls: string[] = [];
      let failPsql = false;

      const driver = new PostgresDriver({
        clientFactory: () => ({
          connect: async () => {},
          query: async (sql: string) => {
            sqlLog.push(sql);
            if (sql.includes("FROM pg_database WHERE datname")) {
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes("WITH TEMPLATE")) {
              throw Object.assign(new Error("source database is being accessed by other users"), {
                code: "55006",
              });
            }
            return { rows: [], rowCount: 0 };
          },
          end: async () => {},
        }),
        pgToolRunner: async (cmd, args, opts) => {
          toolCalls.push({ cmd, args, opts });
          if (cmd === "pg_dump") {
            return { stdout: "CREATE TABLE users (id int);\n", stderr: "" };
          }
          if (cmd === "psql" && failPsql) {
            throw new Error(`psql error for postgres://admin:${secretPw}@127.0.0.1:5432/db`);
          }
          return { stdout: "", stderr: "" };
        },
        commandRunner: async (opts) => {
          lifecycleCalls.push(opts.command);
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
      });

      const ctx: DriverContext = {
        projectName: "dump-app",
        workspaceId: "e".repeat(64),
        slug: "feat-dump",
        slot: 1,
        worktreePath: "/tmp/wt",
        primaryWorktreePath: "/tmp/main",
        repoCommonDir: "/tmp/main/.git",
        isPrimary: false,
        baseVars: { DATABASE_URL: `postgres://pguser:${secretPw}@127.0.0.1:5432/app_template` },
        hostEnv: {},
        registry: createEmptyRegistry(),
      };

      // 1. Success path: creates empty DB, runs pg_dump + psql with PGPASSWORD in env ONLY, then runs seed_cmd
      const res = await driver.provision("db", cfg, ctx);
      expect(res.created).toBe(true);
      expect(res.meta.database).toMatch(/^wtlane_/);
      expect(res.warnings?.some((w) => w.includes("pg_dump --schema-only"))).toBe(true);
      expect(lifecycleCalls).toEqual(["echo seeded"]);

      expect(toolCalls).toHaveLength(2);
      const dumpCall = toolCalls[0];
      const psqlCall = toolCalls[1];
      expect(dumpCall?.cmd).toBe("pg_dump");
      expect(dumpCall?.args).toContain("--schema-only");
      expect(dumpCall?.args).toContain("--no-owner");
      expect(dumpCall?.args).toContain("--no-privileges");
      expect(dumpCall?.args.join(" ")).not.toContain(secretPw);
      expect(dumpCall?.opts.env.PGPASSWORD).toBe(secretPw);

      expect(psqlCall?.cmd).toBe("psql");
      expect(psqlCall?.args.join(" ")).not.toContain(secretPw);
      expect(psqlCall?.opts.env.PGPASSWORD).toBe(secretPw);
      expect(psqlCall?.opts.input).toContain("CREATE TABLE users");

      // 2. Failure during psql import MUST roll back the newly created empty DB and redact password
      sqlLog.length = 0;
      failPsql = true;
      let caught: unknown;
      try {
        await driver.provision("db", cfg, ctx);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DriverError);
      expect((caught as DriverError).message).not.toContain(secretPw);
      expect(sqlLog.some((q) => q.startsWith('DROP DATABASE IF EXISTS "wtlane_'))).toBe(true);
    });
  });

  describe("Redis flush_on_acquire safety", () => {
    it("flushes newly allocated non-DB-0 slot, skips flush on reuse or flush_on_acquire=false, and never touches DB 0 on primary", async () => {
      const ops: string[] = [];
      const mockClient: RedisClientLike = {
        connect: async () => {
          ops.push("CONNECT");
        },
        ping: async () => {
          ops.push("PING");
          return "PONG";
        },
        select: async (db: number) => {
          ops.push(`SELECT ${db}`);
          return "OK";
        },
        flushdb: async () => {
          ops.push("FLUSHDB");
          return "OK";
        },
        close: async () => {},
      };
      const driver = new RedisDriver({ clientFactory: () => mockClient });

      const cfgDefault = parseWtlaneConfig(`version = 1
[project]
name = "redis-flush"
[state.cache]
driver = "redis"
`).state.cache;
      const cfgNoFlush = parseWtlaneConfig(`version = 1
[project]
name = "redis-flush"
[state.cache]
driver = "redis"
flush_on_acquire = false
`).state.cache;
      if (cfgDefault?.driver !== "redis" || cfgNoFlush?.driver !== "redis") {
        throw new Error("Expected redis configs");
      }

      const baseCtx: DriverContext = {
        projectName: "redis-flush",
        workspaceId: "f".repeat(64),
        slug: "feat-redis",
        slot: 1,
        worktreePath: "/tmp/wt",
        primaryWorktreePath: "/tmp/main",
        repoCommonDir: "/tmp/main/.git",
        isPrimary: false,
        baseVars: { REDIS_URL: "redis://127.0.0.1:6379/0" },
        hostEnv: {},
        registry: createEmptyRegistry(),
      };

      // 1. Fresh acquisition (default flush_on_acquire = true): SELECT 1 + FLUSHDB
      const first = await driver.provision("cache", cfgDefault, baseCtx);
      expect(first.created).toBe(true);
      expect(first.meta.db).toBe(1);
      expect(ops).toEqual(["CONNECT", "PING", "SELECT 1", "FLUSHDB"]);

      // 2. Reuse existing lease (`created === false`): MUST NOT FLUSHDB!
      ops.length = 0;
      const reused = await driver.provision("cache", cfgDefault, {
        ...baseCtx,
        existingMeta: first.meta,
      });
      expect(reused.created).toBe(false);
      expect(ops).toEqual(["CONNECT", "PING", "SELECT 1"]);

      // 3. Fresh acquisition with `flush_on_acquire = false`: MUST NOT FLUSHDB!
      ops.length = 0;
      const noFlush = await driver.provision("cache", cfgNoFlush, baseCtx);
      expect(noFlush.created).toBe(true);
      expect(ops).toEqual(["CONNECT", "PING", "SELECT 1"]);

      // 4. Primary worktree (`isPrimary === true`): NEVER connects or touches DB 0!
      ops.length = 0;
      const primary = await driver.provision("cache", cfgDefault, {
        ...baseCtx,
        isPrimary: true,
      });
      expect(primary.created).toBe(false);
      expect(primary.meta.db).toBe(0);
      expect(ops).toEqual([]);
    });
  });

  describe("Dual-stack port probing (IPv4 + IPv6 + IPv6 disabled fallback)", () => {
    it("detects live IPv4 and IPv6 listeners and ignores EAFNOSUPPORT/EADDRNOTAVAIL on IPv6-disabled hosts", async () => {
      // 1. Live IPv4 server on a safe non-ephemeral port makes port unavailable until closed
      const { server: ipv4Server, poolStart: ipv4Port } = await listenInFreePortBlock(1, {
        rangeStart: 24000,
        rangeEnd: 24999,
        step: 1,
      });
      try {
        expect(await isPortAvailable(ipv4Port)).toBe(false);
      } finally {
        await closeTcpServer(ipv4Server);
      }
      expect(await isPortAvailable(ipv4Port)).toBe(true);

      // 2. Unit-test dual-stack logic deterministically for IPv6 EADDRINUSE vs EAFNOSUPPORT / EADDRNOTAVAIL
      expect(
        await isDualStackPortAvailable(15000, async (_port, host) =>
          host === "127.0.0.1" ? { available: true } : { available: false, code: "EADDRINUSE" },
        ),
      ).toBe(false);

      expect(
        await isDualStackPortAvailable(15000, async (_port, host) =>
          host === "127.0.0.1" ? { available: true } : { available: false, code: "EAFNOSUPPORT" },
        ),
      ).toBe(true);

      expect(
        await isDualStackPortAvailable(15000, async (_port, host) =>
          host === "127.0.0.1" ? { available: true } : { available: false, code: "EADDRNOTAVAIL" },
        ),
      ).toBe(true);
    });
  });

  describe("Docker Label 4-guardrail orphan GC", () => {
    it("enforces all 4 guardrails (managed=true, wtlane_ prefix, inactive/unlocked worktree, containers before volumes) and never touches external volumes", async () => {
      const root = await makeTempDir("wtlane-gc-label-");
      const stateDir = await makeTempDir("wtlane-gc-label-state-");
      const repoDir = path.join(root, "repo");
      const activeWtDir = path.join(root, "wt-active");
      const lockedWtDir = path.join(root, "wt-locked");
      const deletedWtDir = path.join(root, "wt-deleted");
      await mkdir(repoDir, { recursive: true });
      await git(repoDir, ["init", "-b", "main"]);
      await writeFile(path.join(repoDir, "README.md"), "# gc label\n", "utf8");
      await git(repoDir, ["add", "."]);
      await git(repoDir, ["commit", "-m", "init"]);
      await git(repoDir, ["worktree", "add", "-b", "feat/active", activeWtDir]);
      await git(repoDir, ["worktree", "add", "--lock", "-b", "feat/locked", lockedWtDir]);
      await rm(lockedWtDir, { recursive: true, force: true }); // Missing on disk, but LOCKED in git!

      const canonicalRepo = await realpath(repoDir);
      const repoCommonDir = path.join(canonicalRepo, ".git");
      const canonicalActive = await realpath(activeWtDir);
      const activeWsId = "1".repeat(64);

      await writeRegistry(
        {
          version: 1,
          updated_at: new Date().toISOString(),
          workspaces: {
            [activeWsId]: {
              workspace_id: activeWsId,
              repo_common_dir: repoCommonDir,
              worktree_path: canonicalActive,
              slug: "feat-active",
              state: "active",
              slot: 0,
              ports: { web: 14000 },
              resources: {},
              routes: {},
              updated_at: new Date().toISOString(),
            },
          },
        },
        { stateDir },
      );

      const dockerOps: Array<readonly string[]> = [];
      const mockDockerRunner: ComposeCommandRunner = async (_cmd, args) => {
        dockerOps.push(args);
        if (args[0] === "ps") {
          return {
            stdout: [
              // 1. Legitimate orphan (deleted worktree, absent from registry, wtlane_ prefix, managed=true, matching repo_common_dir) -> MUST CLEAN
              JSON.stringify({
                ID: "cid_orphan_1",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_gone_1234,com.wtlane.workspace_id=${"2".repeat(64)},com.wtlane.worktree_path=${deletedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // 2. Active registry workspace -> MUST PROTECT
              JSON.stringify({
                ID: "cid_active_1",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_active_5678,com.wtlane.workspace_id=${activeWsId},com.wtlane.worktree_path=${canonicalActive},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // 3. Locked git worktree (even though dir missing on disk) -> MUST PROTECT
              JSON.stringify({
                ID: "cid_locked_1",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_locked_9012,com.wtlane.workspace_id=${"3".repeat(64)},com.wtlane.worktree_path=${lockedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // 4. Non-wtlane_ project prefix -> MUST PROTECT (Guardrail 2)
              JSON.stringify({
                ID: "cid_manual_1",
                Labels: `com.wtlane.managed=true,com.wtlane.project=prod_manual_stack,com.wtlane.workspace_id=${"4".repeat(64)},com.wtlane.worktree_path=${deletedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // 5. managed !== true -> MUST PROTECT (Guardrail 1)
              JSON.stringify({
                ID: "cid_unmanaged_1",
                Labels: `com.wtlane.managed=false,com.wtlane.project=wtlane_demo_unmanaged_1111,com.wtlane.workspace_id=${"5".repeat(64)},com.wtlane.worktree_path=${deletedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // 6. Missing worktree_path -> FAIL-CLOSED MUST PROTECT (P1-1)
              JSON.stringify({
                ID: "cid_missing_wtpath_1",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_nowt_7777,com.wtlane.workspace_id=${"6".repeat(64)},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // 7. Missing repo_common_dir -> FAIL-CLOSED MUST PROTECT (P1-1)
              JSON.stringify({
                ID: "cid_missing_repo_1",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_norepo_8888,com.wtlane.workspace_id=${"7".repeat(64)},com.wtlane.worktree_path=${deletedWtDir}`,
              }),
            ].join("\n"),
            stderr: "",
          };
        }
        if (args[0] === "volume" && args[1] === "ls") {
          return {
            stdout: [
              // Orphan named volume -> MUST CLEAN AFTER cid_orphan_1
              JSON.stringify({
                Name: "wtlane_demo_gone_1234_pg_data",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_gone_1234,com.docker.compose.project=wtlane_demo_gone_1234,com.wtlane.workspace_id=${"2".repeat(64)},com.wtlane.worktree_path=${deletedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // P0: Fixed-name shared volume erroneously carrying managed labels (does NOT start with `${projectName}_`) -> MUST NEVER DELETE
              JSON.stringify({
                Name: "shared_corp_pg_data",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_gone_1234,com.wtlane.workspace_id=${"2".repeat(64)},com.wtlane.worktree_path=${deletedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // P0: Volume whose com.docker.compose.project disagrees with com.wtlane.project -> MUST NEVER DELETE
              JSON.stringify({
                Name: "wtlane_demo_gone_1234_mismatch",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_gone_1234,com.docker.compose.project=other_project,com.wtlane.workspace_id=${"2".repeat(64)},com.wtlane.worktree_path=${deletedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
              // External / unlabeled volume (no com.wtlane.managed=true) -> MUST NEVER TOUCH
              JSON.stringify({
                Name: "shared_external_pg_data",
                Labels: "",
              }),
              // Locked worktree volume -> MUST PROTECT
              JSON.stringify({
                Name: "wtlane_demo_locked_9012_pg_data",
                Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_demo_locked_9012,com.wtlane.workspace_id=${"3".repeat(64)},com.wtlane.worktree_path=${lockedWtDir},com.wtlane.repo_common_dir=${repoCommonDir}`,
              }),
            ].join("\n"),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      };

      const res = await runGc({
        cwd: canonicalRepo,
        all: false,
        registry: { stateDir },
        dockerRunner: mockDockerRunner,
      });

      expect(res.cleanedDockerOrphans).toHaveLength(1);
      expect(res.cleanedDockerOrphans?.[0]).toMatchObject({
        project_name: "wtlane_demo_gone_1234",
        containers: ["cid_orphan_1"],
        volumes: ["wtlane_demo_gone_1234_pg_data"],
      });

      // Verify strict Guardrail 4 order: `docker rm -f` happens strictly BEFORE `docker volume rm`
      const rmContainerIdx = dockerOps.findIndex(
        (a) => a[0] === "rm" && a[1] === "-f" && a.includes("cid_orphan_1"),
      );
      const rmVolumeIdx = dockerOps.findIndex(
        (a) => a[0] === "volume" && a[1] === "rm" && a.includes("wtlane_demo_gone_1234_pg_data"),
      );
      expect(rmContainerIdx).toBeGreaterThan(-1);
      expect(rmVolumeIdx).toBeGreaterThan(rmContainerIdx);

      // Verify NONE of the protected containers or external/fixed-name/locked volumes were touched!
      const allOpsFlat = dockerOps.flat().join(" ");
      expect(allOpsFlat).not.toContain("cid_active_1");
      expect(allOpsFlat).not.toContain("cid_locked_1");
      expect(allOpsFlat).not.toContain("cid_manual_1");
      expect(allOpsFlat).not.toContain("cid_unmanaged_1");
      expect(allOpsFlat).not.toContain("cid_missing_wtpath_1");
      expect(allOpsFlat).not.toContain("cid_missing_repo_1");
      expect(allOpsFlat).not.toContain("shared_corp_pg_data");
      expect(allOpsFlat).not.toContain("wtlane_demo_gone_1234_mismatch");
      expect(allOpsFlat).not.toContain("shared_external_pg_data");
      expect(allOpsFlat).not.toContain("wtlane_demo_locked_9012_pg_data");

      // Warnings must be emitted for locked worktree, fixed-name volume, missing worktree_path, and missing repo_common_dir
      expect(res.warnings.some((w) => w.includes("git worktree lock"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("shared_corp_pg_data"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("missing com.wtlane.worktree_path"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("missing com.wtlane.repo_common_dir"))).toBe(true);
    });

    it("enforces repo scope isolation in non-all GC and cross-repo git worktree lock / fail-closed checks in --all GC", async () => {
      const root = await makeTempDir("wtlane-gc-scope-");
      const stateDir = await makeTempDir("wtlane-gc-scope-state-");
      const repoA = path.join(root, "repo-a");
      const repoB = path.join(root, "repo-b");
      const repoBLockedWt = path.join(root, "repo-b-locked");
      const repoBGoneWt = path.join(root, "repo-b-gone");
      const unqueryableRepoCommonDir = path.join(root, "nonexistent-repo", ".git");

      for (const dir of [repoA, repoB]) {
        await mkdir(dir, { recursive: true });
        await git(dir, ["init", "-b", "main"]);
        await writeFile(path.join(dir, "README.md"), "# repo\n", "utf8");
        await git(dir, ["add", "."]);
        await git(dir, ["commit", "-m", "init"]);
      }

      // Lock a worktree in repoB and remove its directory from disk
      await git(repoB, ["worktree", "add", "--lock", "-b", "feat/b-locked", repoBLockedWt]);
      await rm(repoBLockedWt, { recursive: true, force: true });

      const canonicalRepoA = await realpath(repoA);
      const canonicalRepoB = await realpath(repoB);
      const repoBCommonDir = path.join(canonicalRepoB, ".git");

      const makeMockDocker = (ops: Array<readonly string[]>): ComposeCommandRunner => {
        return async (_cmd, args) => {
          ops.push(args);
          if (args[0] === "ps") {
            return {
              stdout: [
                // Belongs to repoB and is genuinely gone/unlocked
                JSON.stringify({
                  ID: "cid_repob_gone",
                  Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_repob_gone_1111,com.wtlane.workspace_id=${"a".repeat(64)},com.wtlane.worktree_path=${repoBGoneWt},com.wtlane.repo_common_dir=${repoBCommonDir}`,
                }),
                // Belongs to repoB and is LOCKED (missing on disk, locked in repoB git!) -> MUST PROTECT even in --all
                JSON.stringify({
                  ID: "cid_repob_locked",
                  Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_repob_locked_2222,com.wtlane.workspace_id=${"b".repeat(64)},com.wtlane.worktree_path=${repoBLockedWt},com.wtlane.repo_common_dir=${repoBCommonDir}`,
                }),
                // Missing repo_common_dir -> fail-closed even in --all
                JSON.stringify({
                  ID: "cid_all_norepo",
                  Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_norepo_3333,com.wtlane.workspace_id=${"c".repeat(64)},com.wtlane.worktree_path=${repoBGoneWt}`,
                }),
                // Unqueryable repo_common_dir -> fail-closed even in --all
                JSON.stringify({
                  ID: "cid_all_badrepo",
                  Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_badrepo_4444,com.wtlane.workspace_id=${"d".repeat(64)},com.wtlane.worktree_path=${repoBGoneWt},com.wtlane.repo_common_dir=${unqueryableRepoCommonDir}`,
                }),
              ].join("\n"),
              stderr: "",
            };
          }
          if (args[0] === "volume" && args[1] === "ls") {
            return {
              stdout: [
                JSON.stringify({
                  Name: "wtlane_repob_gone_1111_data",
                  Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_repob_gone_1111,com.wtlane.workspace_id=${"a".repeat(64)},com.wtlane.worktree_path=${repoBGoneWt},com.wtlane.repo_common_dir=${repoBCommonDir}`,
                }),
                JSON.stringify({
                  Name: "wtlane_repob_locked_2222_data",
                  Labels: `com.wtlane.managed=true,com.wtlane.project=wtlane_repob_locked_2222,com.wtlane.workspace_id=${"b".repeat(64)},com.wtlane.worktree_path=${repoBLockedWt},com.wtlane.repo_common_dir=${repoBCommonDir}`,
                }),
              ].join("\n"),
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        };
      };

      // 1. Repo-scoped GC run inside repoA MUST NOT delete anything belonging to repoB!
      const repoAOps: Array<readonly string[]> = [];
      const repoARes = await runGc({
        cwd: canonicalRepoA,
        all: false,
        registry: { stateDir },
        dockerRunner: makeMockDocker(repoAOps),
      });
      expect(repoARes.cleanedDockerOrphans ?? []).toHaveLength(0);
      expect(repoAOps.flat().join(" ")).not.toContain("cid_repob_gone");
      expect(repoAOps.flat().join(" ")).not.toContain("wtlane_repob_gone_1111_data");

      // 2. Global `--all` GC run inside repoA cleans repoB's unlocked gone orphan,
      //    while PROTECTING repoB's locked worktree and fail-closing missing/unqueryable repo_common_dir!
      const allOps: Array<readonly string[]> = [];
      const allRes = await runGc({
        cwd: canonicalRepoA,
        all: true,
        registry: { stateDir },
        dockerRunner: makeMockDocker(allOps),
      });
      expect(allRes.cleanedDockerOrphans).toHaveLength(1);
      expect(allRes.cleanedDockerOrphans?.[0]).toMatchObject({
        project_name: "wtlane_repob_gone_1111",
        containers: ["cid_repob_gone"],
        volumes: ["wtlane_repob_gone_1111_data"],
      });
      const allFlat = allOps.flat().join(" ");
      expect(allFlat).not.toContain("cid_repob_locked");
      expect(allFlat).not.toContain("wtlane_repob_locked_2222_data");
      expect(allFlat).not.toContain("cid_all_norepo");
      expect(allFlat).not.toContain("cid_all_badrepo");
      expect(allRes.warnings.some((w) => w.includes("git worktree lock"))).toBe(true);
      expect(allRes.warnings.some((w) => w.includes("missing com.wtlane.repo_common_dir"))).toBe(
        true,
      );
      expect(allRes.warnings.some((w) => w.includes("unable to query git worktree list"))).toBe(
        true,
      );
    });
  });
});
