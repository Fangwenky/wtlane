import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseWtlaneConfig } from "../../src/config/index.js";
import {
  assertRegistrySafe,
  createEmptyRegistry,
  type Registry,
  readRegistry,
  runDown,
  runUp,
  sanitizeDiagnosticText,
} from "../../src/core/index.js";
import {
  allocateRedisDbIndex,
  assertPgTeardownAllowed,
  assertRedisFlushAllowed,
  assertSafeSqlitePathChars,
  assertSqliteTeardownAllowed,
  backupWithNodeSqlite,
  backupWithSqliteCli,
  buildPostgresConnectionUrl,
  buildPostgresIsolatedName,
  buildRedisConnectionUrl,
  createDefaultDriverRegistry,
  type DriverContext,
  DriverError,
  DriverRegistry,
  encodeRespCommand,
  escapeSqliteCliArg,
  PG_DROP_RETRY_BACKOFF_MS,
  PG_MAX_IDENTIFIER_BYTES,
  type PgQueryResult,
  type PostgresClientLike,
  PostgresDriver,
  type PostgresResourceMeta,
  parseRespFrame,
  quotePgIdentifier,
  type RedisClientLike,
  RedisDriver,
  type RedisResourceMeta,
  RespRedisClient,
  SqliteDriver,
  type SqliteResourceMeta,
} from "../../src/drivers/index.js";
import { resolveRegistryLockPath } from "../../src/utils/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

function makeBaseContext(overrides: Partial<DriverContext> = {}): DriverContext {
  return {
    projectName: "acme-app",
    workspaceId: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
    slug: "feat-billing",
    slot: 1,
    worktreePath: "/tmp/wt-feat-billing",
    primaryWorktreePath: "/tmp/main",
    repoCommonDir: "/tmp/main/.git",
    isPrimary: false,
    baseVars: {},
    hostEnv: {},
    registry: createEmptyRegistry(),
    ...overrides,
  };
}

describe("M2 state driver unit tests", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return realpath(dir);
  }

  describe("DriverRegistry", () => {
    it("registers postgres, sqlite, and redis drivers and returns a clear M3 error for docker-compose", () => {
      const reg = createDefaultDriverRegistry();
      expect(reg.has("postgres")).toBe(true);
      expect(reg.has("sqlite")).toBe(true);
      expect(reg.has("redis")).toBe(true);
      expect(reg.has("docker-compose")).toBe(false);
      expect(reg.listKinds()).toEqual(["postgres", "sqlite", "redis"]);

      let caught: unknown;
      try {
        reg.get("docker-compose", "infra");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DriverError);
      const err = caught as DriverError;
      expect(err.code).toBe("DRIVER_NOT_IMPLEMENTED");
      expect(err.driver).toBe("docker-compose");
      expect(err.message).toContain("M3");
    });
  });

  describe("PostgreSQL driver unit tests", () => {
    it("generates normalized wtlane_<proj>_<slug>_<hash4> names <= 63 bytes and quotes SQL identifiers safely", () => {
      const normal = buildPostgresIsolatedName({
        prefix: "wtlane_",
        projectName: "My-Cool.App",
        slug: "feat/long-branch-name",
        workspaceId: "0123456789abcdef0123456789abcdef",
        stateName: "db",
      });
      expect(normal).toMatch(/^wtlane_my_cool_app_feat_long_branch_name_[a-f0-9]{4}$/);
      expect(Buffer.byteLength(normal, "utf8")).toBeLessThanOrEqual(PG_MAX_IDENTIFIER_BYTES);

      const superLong = buildPostgresIsolatedName({
        prefix: "wtlane_enterprise_",
        projectName: "very-long-monorepo-project-name-that-exceeds-limits",
        slug: "feat-super-extremely-long-feature-branch-slug-exceeding-63-bytes-easily",
        workspaceId: "fedcba9876543210fedcba9876543210",
        stateName: "primary_db",
      });
      expect(superLong.startsWith("wtlane_enterprise_")).toBe(true);
      expect(superLong).toMatch(/^wtlane_[a-z0-9_]+_[a-f0-9]{4}$/);
      expect(Buffer.byteLength(superLong, "utf8")).toBeLessThanOrEqual(PG_MAX_IDENTIFIER_BYTES);

      expect(quotePgIdentifier('my"db')).toBe('"my""db"');
      expect(() => quotePgIdentifier("bad\0name")).toThrow(DriverError);
      expect(() => quotePgIdentifier("a".repeat(64))).toThrow(DriverError);
    });

    it("builds schema strategy URL preserving existing query params and URL-encoding options=-csearch_path", () => {
      const base = new URL(
        "postgres://dev:s3cr3t@127.0.0.1:5432/app_dev?sslmode=require&connect_timeout=5&schema=public",
      );
      const result = buildPostgresConnectionUrl({
        baseUrl: base,
        strategy: "schema",
        database: "app_dev",
        schema: "wtlane_acme_feat_1a2b",
      });
      expect(result).toContain("sslmode=require");
      expect(result).toContain("connect_timeout=5");
      expect(result).toContain("options=-csearch_path%3Dwtlane_acme_feat_1a2b");
      expect(result).not.toContain("schema=public");
    });

    it("uses single atomic DROP DATABASE WITH (FORCE) on PostgreSQL >= 13", async () => {
      const executedSql: string[] = [];
      const mockClient: PostgresClientLike = {
        connect: async () => {},
        query: async (sql: string): Promise<PgQueryResult> => {
          executedSql.push(sql);
          if (sql === "SHOW server_version_num") {
            return { rows: [{ server_version_num: "160004" }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        end: async () => {},
      };

      const driver = new PostgresDriver({ clientFactory: () => mockClient });
      const meta: PostgresResourceMeta = {
        kind: "postgres",
        strategy: "template",
        database: "wtlane_acme_feat_abcd",
        host: "127.0.0.1",
        port: 5432,
      };
      const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "acme"
[state.db]
driver = "postgres"
`).state.db;
      if (cfg?.driver !== "postgres") {
        throw new Error("Expected postgres config");
      }

      const ctx = makeBaseContext({
        baseVars: { DATABASE_URL: "postgres://admin:secret@127.0.0.1:5432/main_dev" },
        existingMeta: meta,
      });

      await driver.teardown("db", cfg, meta, ctx);

      expect(executedSql).toEqual([
        "SHOW server_version_num",
        'DROP DATABASE IF EXISTS "wtlane_acme_feat_abcd" WITH (FORCE)',
      ]);
    });

    it("falls back to 3-step drop with 200ms/500ms/1000ms backoff retries on PG 12 (server_version_num = 120018)", async () => {
      const executedSql: string[] = [];
      const sleepCalls: number[] = [];
      let dropAttempts = 0;

      const mockClient: PostgresClientLike = {
        connect: async () => {},
        query: async (sql: string): Promise<PgQueryResult> => {
          executedSql.push(sql);
          if (sql === "SHOW server_version_num") {
            return { rows: [{ server_version_num: "120018" }], rowCount: 1 };
          }
          if (sql.startsWith("DROP DATABASE IF EXISTS")) {
            dropAttempts += 1;
            // Fail with 55006 on the first 3 attempts, succeed on the 4th (after 3 retries).
            if (dropAttempts <= 3) {
              const pgErr = Object.assign(new Error("database is being accessed by other users"), {
                code: "55006",
              });
              throw pgErr;
            }
          }
          return { rows: [], rowCount: 0 };
        },
        end: async () => {},
      };

      const driver = new PostgresDriver({
        clientFactory: () => mockClient,
        sleep: async (ms: number) => {
          sleepCalls.push(ms);
        },
      });

      const meta: PostgresResourceMeta = {
        kind: "postgres",
        strategy: "template",
        database: "wtlane_acme_pg12_1234",
        host: "127.0.0.1",
        port: 5432,
      };
      const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "acme"
[state.db]
driver = "postgres"
`).state.db;
      if (cfg?.driver !== "postgres") {
        throw new Error("Expected postgres config");
      }

      const ctx = makeBaseContext({
        baseVars: { DATABASE_URL: "postgres://admin:secret@127.0.0.1:5432/main_dev" },
        existingMeta: meta,
      });

      await driver.teardown("db", cfg, meta, ctx);

      expect(dropAttempts).toBe(4);
      expect(sleepCalls).toEqual([...PG_DROP_RETRY_BACKOFF_MS]);
      expect(executedSql[0]).toBe("SHOW server_version_num");
      expect(executedSql[1]).toBe('REVOKE CONNECT ON DATABASE "wtlane_acme_pg12_1234" FROM PUBLIC');
      expect(executedSql[2]).toContain("pg_terminate_backend");
      expect(executedSql[3]).toBe('DROP DATABASE IF EXISTS "wtlane_acme_pg12_1234"');
      expect(executedSql.some((s) => s.includes("WITH (FORCE)"))).toBe(false);
    });

    it("never terminates template DB connections on 55006 by default, and terminates only when explicitly enabled", async () => {
      const cfgDefault = parseWtlaneConfig(`
version = 1
[project]
name = "acme"
[state.db]
driver = "postgres"
template = "acme_tpl"
`).state.db;
      const cfgForce = parseWtlaneConfig(`
version = 1
[project]
name = "acme"
[state.db]
driver = "postgres"
template = "acme_tpl"
terminate_template_connections = true
`).state.db;
      if (cfgDefault?.driver !== "postgres" || !cfgForce || cfgForce.driver !== "postgres") {
        throw new Error("Expected postgres configs");
      }

      // Case 1: Default refuses to terminate template connections on 55006
      const defaultSql: string[] = [];
      const driverDefault = new PostgresDriver({
        clientFactory: () => ({
          connect: async () => {},
          query: async (sql: string) => {
            defaultSql.push(sql);
            if (sql.startsWith("SELECT 1 FROM pg_database")) {
              return { rows: [], rowCount: 0 };
            }
            if (sql.startsWith("CREATE DATABASE")) {
              throw Object.assign(new Error("source database is being accessed by other users"), {
                code: "55006",
              });
            }
            return { rows: [], rowCount: 0 };
          },
          end: async () => {},
        }),
      });

      const ctx = makeBaseContext({
        baseVars: {
          WTLANE_PG_ADMIN_URL: "postgres://admin:TopSecret99@127.0.0.1:5432/postgres",
          DATABASE_URL: "postgres://app:AppSecret88@127.0.0.1:5432/acme_tpl",
        },
      });

      let caught: unknown;
      try {
        await driverDefault.provision("db", cfgDefault, ctx);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DriverError);
      const err = caught as DriverError;
      expect(err.code).toBe("PG_TEMPLATE_IN_USE");
      expect(err.message).toContain("--force-terminate");
      expect(err.message).toContain("terminate_template_connections");
      expect(err.message).not.toContain("TopSecret99");
      expect(err.message).not.toContain("AppSecret88");
      expect(defaultSql.some((s) => s.includes("pg_terminate_backend"))).toBe(false);

      // Case 2: With `terminate_template_connections = true` (or `forceTerminate: true`), terminates & retries
      for (const mode of ["config", "cli"] as const) {
        const sqlLog: string[] = [];
        let terminated = false;
        const driverForce = new PostgresDriver({
          clientFactory: () => ({
            connect: async () => {},
            query: async (sql: string) => {
              sqlLog.push(sql);
              if (sql.startsWith("SELECT 1 FROM pg_database")) {
                return { rows: [], rowCount: 0 };
              }
              if (sql.includes("pg_terminate_backend")) {
                terminated = true;
                return { rows: [], rowCount: 1 };
              }
              if (sql.startsWith("CREATE DATABASE") && !terminated) {
                throw Object.assign(new Error("source database is being accessed"), {
                  code: "55006",
                });
              }
              return { rows: [], rowCount: 0 };
            },
            end: async () => {},
          }),
          sleep: async () => {},
        });

        const res = await driverForce.provision(
          "db",
          mode === "config" ? cfgForce : cfgDefault,
          mode === "cli" ? { ...ctx, forceTerminate: true } : ctx,
        );
        expect(res.created).toBe(true);
        expect(res.meta.kind).toBe("postgres");
        expect(sqlLog.some((s) => s.includes("pg_terminate_backend"))).toBe(true);
      }
    });

    it("enforces double guardrails blocking non-wtlane, system, template, and unregistered PG targets", () => {
      const registeredDb: PostgresResourceMeta = {
        kind: "postgres",
        strategy: "template",
        database: "wtlane_acme_feat_1111",
        host: "127.0.0.1",
        port: 5432,
      };
      const registeredSchema: PostgresResourceMeta = {
        kind: "postgres",
        strategy: "schema",
        database: "acme_dev",
        schema: "wtlane_acme_feat_2222",
        host: "127.0.0.1",
        port: 5432,
      };

      // Rejects non-wtlane, system DBs, template DB, mismatched DB, and missing registry meta
      expect(() =>
        assertPgTeardownAllowed({
          strategy: "template",
          target: "prod_db",
          registryMeta: { ...registeredDb, database: "prod_db" },
        }),
      ).toThrow(DriverError);

      for (const sysDb of ["postgres", "template0", "template1"]) {
        expect(() =>
          assertPgTeardownAllowed({
            strategy: "template",
            target: sysDb,
            registryMeta: { ...registeredDb, database: sysDb },
          }),
        ).toThrow(DriverError);
      }

      expect(() =>
        assertPgTeardownAllowed({
          strategy: "template",
          target: "wtlane_template_src",
          registryMeta: { ...registeredDb, database: "wtlane_template_src" },
          templateDb: "wtlane_template_src",
        }),
      ).toThrow(DriverError);

      expect(() =>
        assertPgTeardownAllowed({
          strategy: "template",
          target: "wtlane_acme_other_9999",
          registryMeta: registeredDb,
        }),
      ).toThrow(DriverError);

      expect(() =>
        assertPgTeardownAllowed({
          strategy: "template",
          target: "wtlane_acme_feat_1111",
          registryMeta: undefined,
        }),
      ).toThrow(DriverError);

      // Schema guardrails: rejects `public` and mismatched/unregistered schemas
      expect(() =>
        assertPgTeardownAllowed({
          strategy: "schema",
          target: "public",
          registryMeta: { ...registeredSchema, schema: "public" },
        }),
      ).toThrow(DriverError);

      expect(() =>
        assertPgTeardownAllowed({
          strategy: "schema",
          target: "wtlane_acme_wrong_3333",
          registryMeta: registeredSchema,
        }),
      ).toThrow(DriverError);

      // Valid matching targets pass cleanly
      expect(() =>
        assertPgTeardownAllowed({
          strategy: "template",
          target: "wtlane_acme_feat_1111",
          registryMeta: registeredDb,
        }),
      ).not.toThrow();

      expect(() =>
        assertPgTeardownAllowed({
          strategy: "schema",
          target: "wtlane_acme_feat_2222",
          registryMeta: registeredSchema,
        }),
      ).not.toThrow();
    });
  });

  describe("SQLite driver unit tests", () => {
    it("performs WAL-safe backup via node:sqlite, falls back to sqlite3 CLI, refuses raw copy on non-empty WAL, and cleans -wal/-shm", async () => {
      const root = await makeTempDir("wtlane-sqlite-unit-");
      const primaryDir = path.join(root, "primary");
      const wtDir = path.join(root, "wt");
      await mkdir(primaryDir, { recursive: true });
      await mkdir(wtDir, { recursive: true });

      const sourceFile = path.join(primaryDir, "dev.db");
      const { DatabaseSync } = await import("node:sqlite");
      const writer = new DatabaseSync(sourceFile);
      writer.exec(
        "PRAGMA journal_mode = WAL; CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'wal-live-row');",
      );

      const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "sqlite-test"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/isolated.db"
`).state.local;
      if (cfg?.driver !== "sqlite") {
        throw new Error("Expected sqlite config");
      }

      const ctx = makeBaseContext({
        primaryWorktreePath: primaryDir,
        worktreePath: wtDir,
      });

      try {
        // 1. Tier 1 (`node:sqlite` VACUUM INTO) copies live WAL data cleanly
        const driverTier1 = new SqliteDriver();
        const res1 = await driverTier1.provision("local", cfg, ctx);
        expect(res1.created).toBe(true);
        expect(res1.meta).toEqual({
          kind: "sqlite",
          path: path.join(wtDir, ".wtlane", "isolated.db"),
          strategy: "copy",
        });
        expect(res1.templateVars.url).toBe(`file:${res1.meta.path}`);

        const verify1 = new DatabaseSync(res1.meta.path, { readOnly: true });
        expect(verify1.prepare("SELECT body FROM notes").all()).toEqual([{ body: "wal-live-row" }]);
        verify1.close();

        // Create -wal and -shm sidecar files on the isolated copy, then teardown and verify all 3 are removed.
        await writeFile(`${res1.meta.path}-wal`, "dummy-wal", "utf8");
        await writeFile(`${res1.meta.path}-shm`, "dummy-shm", "utf8");
        await driverTier1.teardown("local", cfg, res1.meta, { ...ctx, existingMeta: res1.meta });
        await expect(access(res1.meta.path)).rejects.toThrow();
        await expect(access(`${res1.meta.path}-wal`)).rejects.toThrow();
        await expect(access(`${res1.meta.path}-shm`)).rejects.toThrow();

        // 2. Tier 3 (both online backends unavailable) MUST refuse when non-empty -wal exists!
        const driverStaticOnly = new SqliteDriver({
          nodeSqliteBackup: null,
          cliBackup: null,
        });
        await expect(driverStaticOnly.provision("local", cfg, ctx)).rejects.toMatchObject({
          code: "SQLITE_WAL_UNSAFE_COPY",
        });
      } finally {
        writer.close();
      }

      // 3. Static fallback succeeds with a clear warning when there is NO non-empty -wal file.
      await rm(`${sourceFile}-wal`, { force: true });
      await rm(`${sourceFile}-shm`, { force: true });
      const driverStaticFallback = new SqliteDriver({
        nodeSqliteBackup: null,
        cliBackup: null,
      });
      const resStatic = await driverStaticFallback.provision("local", cfg, ctx);
      expect(resStatic.created).toBe(true);
      expect(resStatic.warnings?.[0]).toContain("static file copy");
    });

    it("blocks path traversal, symlink escapes, and deleting source or unregistered SQLite files", async () => {
      const root = await makeTempDir("wtlane-sqlite-sec-");
      const primaryDir = path.join(root, "primary");
      const wtDir = path.join(root, "wt");
      const outsideDir = path.join(root, "outside");
      await mkdir(primaryDir, { recursive: true });
      await mkdir(wtDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const sourceDb = path.join(primaryDir, "dev.db");
      const outsideDb = path.join(outsideDir, "secret.db");
      await writeFile(sourceDb, "", "utf8");
      await writeFile(outsideDb, "", "utf8");
      await symlink(outsideDb, path.join(wtDir, "escaped.db"));
      await symlink(outsideDir, path.join(wtDir, "escaped-dir"));

      const driver = new SqliteDriver();
      const ctx = makeBaseContext({ primaryWorktreePath: primaryDir, worktreePath: wtDir });

      const badTargets = ["../outside/pwn.db", outsideDb, "escaped.db", "escaped-dir/pwn.db"];
      for (const badTarget of badTargets) {
        const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "sec"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ${JSON.stringify(badTarget)}
`).state.local;
        if (cfg?.driver !== "sqlite") {
          throw new Error("Expected sqlite config");
        }
        await expect(driver.provision("local", cfg, ctx)).rejects.toMatchObject({
          code: "SQLITE_PATH_SECURITY",
        });
      }

      // Teardown guardrails: reject deleting source DB or unregistered path
      const metaSource: SqliteResourceMeta = {
        kind: "sqlite",
        path: sourceDb,
        strategy: "copy",
      };
      await expect(
        assertSqliteTeardownAllowed({
          targetPath: sourceDb,
          registryMeta: metaSource,
          worktreePath: primaryDir,
          primaryWorktreePath: primaryDir,
          isPrimary: true,
          config: { driver: "sqlite", mode: "copy", source: "dev.db", target: "dev.db" },
        }),
      ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

      await expect(
        assertSqliteTeardownAllowed({
          targetPath: path.join(wtDir, "unregistered.db"),
          registryMeta: undefined,
          worktreePath: wtDir,
          primaryWorktreePath: primaryDir,
          isPrimary: false,
        }),
      ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });
    });
  });

  describe("Redis driver & RESP2 unit tests", () => {
    it("encodes/parses RESP2 frames accurately and strictly forbids FLUSHALL", () => {
      expect(encodeRespCommand(["SELECT", "3"]).toString("utf8")).toBe(
        "*2\r\n$6\r\nSELECT\r\n$1\r\n3\r\n",
      );
      expect(encodeRespCommand(["FLUSHDB"]).toString("utf8")).toBe("*1\r\n$7\r\nFLUSHDB\r\n");

      expect(() => encodeRespCommand(["FLUSHALL"])).toThrow(DriverError);
      expect(() => encodeRespCommand(["flushall", "ASYNC"])).toThrow(DriverError);

      expect(parseRespFrame(Buffer.from("+OK\r\n"))).toEqual({ value: "OK", nextOffset: 5 });
      expect(parseRespFrame(Buffer.from(":42\r\n"))).toEqual({ value: 42, nextOffset: 5 });
      expect(parseRespFrame(Buffer.from("$4\r\nPONG\r\n"))).toEqual({
        value: "PONG",
        nextOffset: 10,
      });
      expect(parseRespFrame(Buffer.from("$-1\r\n"))).toEqual({ value: null, nextOffset: 5 });
      expect(parseRespFrame(Buffer.from("$10\r\npart"))).toBeNull();
      expect(parseRespFrame(Buffer.from("*2\r\n$3\r\nfoo\r\n:7\r\n"))).toEqual({
        value: ["foo", 7],
        nextOffset: 17,
      });
    });

    it("allocates cross-repo exclusive db_index leases avoiding DB 0, hints wtlane gc on exhaustion, and enforces flush guardrails", async () => {
      const now = new Date().toISOString();
      const registry: Registry = {
        version: 1,
        updated_at: now,
        workspaces: {
          "ws-other-repo": {
            workspace_id: "ws-other-repo",
            repo_common_dir: "/other/.git",
            worktree_path: "/other-wt",
            slug: "other",
            slot: 0,
            ports: {},
            resources: {
              cache: {
                kind: "redis",
                strategy: "db_index",
                host: "localhost",
                port: 6379,
                db: 1,
              },
            },
            routes: {},
            updated_at: now,
          },
          "ws-second-wt": {
            workspace_id: "ws-second-wt",
            repo_common_dir: "/repo/.git",
            worktree_path: "/repo-wt2",
            slug: "wt2",
            slot: 1,
            ports: {},
            resources: {
              cache: {
                kind: "redis",
                strategy: "db_index",
                host: "127.0.0.1",
                port: 6379,
                db: 2,
              },
            },
            routes: {},
            updated_at: now,
          },
        },
      };

      // DB 1 (localhost) and DB 2 (127.0.0.1) are occupied -> allocates DB 3 on [::1]!
      const allocated = allocateRedisDbIndex({
        stateName: "cache",
        workspaceId: "ws-new",
        host: "::1",
        port: 6379,
        range: [1, 3],
        registry,
      });
      expect(allocated).toEqual({ db: 3, reused: false });

      // When range [1, 2] is completely occupied -> throws REDIS_DB_EXHAUSTED with `wtlane gc` hint
      let exhaustedErr: unknown;
      try {
        allocateRedisDbIndex({
          stateName: "cache",
          workspaceId: "ws-new",
          host: "127.0.0.1",
          port: 6379,
          range: [1, 2],
          registry,
        });
      } catch (error) {
        exhaustedErr = error;
      }
      expect(exhaustedErr).toBeInstanceOf(DriverError);
      expect((exhaustedErr as DriverError).code).toBe("REDIS_DB_EXHAUSTED");
      expect((exhaustedErr as DriverError).message).toContain("wtlane gc");

      // URL rewriting preserves auth & query params while replacing path with /<db>
      const builtUrl = buildRedisConnectionUrl(
        new URL("rediss://alice:s3cr3t@redis.internal:6380/0?db=0&family=4"),
        4,
      );
      expect(builtUrl).toBe("rediss://alice:s3cr3t@redis.internal:6380/4?family=4");

      // Guardrails reject DB 0 and unregistered/mismatched DBs
      const leasedMeta: RedisResourceMeta = {
        kind: "redis",
        strategy: "db_index",
        host: "127.0.0.1",
        port: 6379,
        db: 3,
      };
      expect(() =>
        assertRedisFlushAllowed({ db: 0, registryMeta: { ...leasedMeta, db: 0 } }),
      ).toThrow(DriverError);
      expect(() => assertRedisFlushAllowed({ db: 3, registryMeta: undefined })).toThrow(
        DriverError,
      );
      expect(() => assertRedisFlushAllowed({ db: 4, registryMeta: leasedMeta })).toThrow(
        DriverError,
      );

      // Verify teardown executes SELECT <db> + FLUSHDB only
      const ops: string[] = [];
      const mockRedis: RedisClientLike = {
        connect: async () => {},
        ping: async () => "PONG",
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
      const driver = new RedisDriver({ clientFactory: () => mockRedis });
      await driver.teardown(
        "cache",
        undefined,
        leasedMeta,
        makeBaseContext({ existingMeta: leasedMeta }),
      );
      expect(ops).toEqual(["SELECT 3", "FLUSHDB"]);
    });
  });

  describe("Security redaction & orchestrator rollback", () => {
    it("sanitizes credentials in diagnostics and keeps registry.json password-free", () => {
      const scrubbed = sanitizeDiagnosticText(
        "Failed connecting to postgres://admin:PgPass_789@localhost:5432/app?token=tok123&sslmode=require and redis://:RedSecret@127.0.0.1:6379/0",
      );
      expect(scrubbed).not.toContain("PgPass_789");
      expect(scrubbed).not.toContain("tok123");
      expect(scrubbed).not.toContain("RedSecret");
      expect(scrubbed).toContain("sslmode=require");

      const sampleSafeRegistry: Registry = {
        version: 1,
        updated_at: new Date().toISOString(),
        workspaces: {
          "ws-1": {
            workspace_id: "ws-1",
            repo_common_dir: "/repo/.git",
            worktree_path: "/repo-wt",
            slug: "feat-sec",
            slot: 0,
            ports: { web: 40000 },
            resources: {
              db: {
                kind: "postgres",
                strategy: "template",
                database: "wtlane_app_feat_sec_a1b2",
                host: "127.0.0.1",
                port: 5432,
              },
              local: {
                kind: "sqlite",
                strategy: "copy",
                path: "/repo-wt/.wtlane/dev.db",
              },
              cache: {
                kind: "redis",
                strategy: "db_index",
                host: "127.0.0.1",
                port: 6379,
                db: 1,
              },
            },
            routes: {},
            updated_at: new Date().toISOString(),
          },
        },
      };
      expect(() => assertRegistrySafe(sampleSafeRegistry)).not.toThrow();
    });

    it("rolls back newly provisioned state resources and leaves registry.json untouched when primary fuse trips during up", async () => {
      const root = await makeTempDir("wtlane-rollback-");
      const stateDir = await makeTempDir("wtlane-rollback-state-");
      const mainDir = path.join(root, "main");
      const linkedDir = path.join(root, "linked");
      await mkdir(mainDir, { recursive: true });

      await git(mainDir, ["init", "-b", "main"]);
      const { DatabaseSync } = await import("node:sqlite");
      const srcDb = new DatabaseSync(path.join(mainDir, "dev.db"));
      srcDb.exec("CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);");
      srcDb.close();

      await writeFile(
        path.join(mainDir, ".env"),
        "DATABASE_URL=postgres://admin:secret_pw@127.0.0.1:5432/primary_prod\n",
        "utf8",
      );
      await writeFile(
        path.join(mainDir, "wtlane.toml"),
        `
version = 1
[project]
name = "rollback-test"
[ports]
pool = [49000, 49999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
protect_main_db = true
[env.vars]
PORT = "{{ports.web}}"
SQLITE_URL = "{{state.local.url}}"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
`,
        "utf8",
      );
      await git(mainDir, ["add", "."]);
      await git(mainDir, ["commit", "-m", "init"]);
      await git(mainDir, ["worktree", "add", "-b", "feat/rollback", linkedDir]);

      // Primary DATABASE_URL is NOT isolated -> primary fuse MUST trip AFTER SQLite provisioned,
      // and orchestrator MUST roll back `.wtlane/dev.db`, write NO `.env.wtlane`, and leave registry empty!
      await expect(runUp({ worktreePath: linkedDir, registry: { stateDir } })).rejects.toThrow(
        /Primary database safety fuse/,
      );

      await expect(access(path.join(linkedDir, ".wtlane", "dev.db"))).rejects.toThrow();
      await expect(access(path.join(linkedDir, ".env.wtlane"))).rejects.toThrow();
      const reg = await readRegistry({ stateDir });
      expect(Object.keys(reg.workspaces)).toHaveLength(0);

      // Verify clean up/down roundtrip once DATABASE_URL is isolated.
      await writeFile(
        path.join(linkedDir, "wtlane.toml"),
        `
version = 1
[project]
name = "rollback-test"
[ports]
pool = [49000, 49999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
protect_main_db = true
[env.vars]
PORT = "{{ports.web}}"
DATABASE_URL = "postgres://admin:secret_pw@127.0.0.1:5432/wtlane_isolated"
SQLITE_URL = "{{state.local.url}}"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
`,
        "utf8",
      );
      const upOk = await runUp({ worktreePath: linkedDir, registry: { stateDir } });
      expect(upOk.resources.local?.kind).toBe("sqlite");
      const rawRegText = await readFile(path.join(stateDir, "registry.json"), "utf8");
      expect(rawRegText).not.toContain("secret_pw");

      const downOk = await runDown({ worktreePath: linkedDir, registry: { stateDir } });
      expect(downOk.removed).toBe(true);
      await expect(access(path.join(linkedDir, ".wtlane", "dev.db"))).rejects.toThrow();
    });

    it("supports quotes and backslashes in SQLite filenames while rejecting control characters at all 3 backup entry points", async () => {
      const root = await makeTempDir("wtlane-sqlite-chars-");
      const primaryDir = path.join(root, "primary");
      const wtDir = path.join(root, "wt");
      await mkdir(primaryDir, { recursive: true });
      await mkdir(wtDir, { recursive: true });

      const specialName = `dev'quote"slash\\db.sqlite`;
      const sourcePath = path.join(primaryDir, specialName);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(sourcePath);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('ok');");

      try {
        // Legal filename with `'`, `"`, and `\` succeeds via Tier 1 (`node:sqlite`) AND Tier 2 (`sqlite3` CLI).
        const destTier1 = path.join(wtDir, `copy1'quote"slash\\db.sqlite`);
        await backupWithNodeSqlite(sourcePath, destTier1);
        const check1 = new DatabaseSync(destTier1, { readOnly: true });
        expect(check1.prepare("SELECT v FROM t").all()).toEqual([{ v: "ok" }]);
        check1.close();

        const destTier2 = path.join(wtDir, `copy2'quote"slash\\db.sqlite`);
        await backupWithSqliteCli(sourcePath, destTier2);
        const check2 = new DatabaseSync(destTier2, { readOnly: true });
        expect(check2.prepare("SELECT v FROM t").all()).toEqual([{ v: "ok" }]);
        check2.close();
      } finally {
        db.close();
      }

      // Control characters (`\n`, `\r`, `\0`, `\t`, DEL) rejected at all 3 entry points.
      const forbiddenInputs = [
        "dev\n.shell id.db",
        "dev\r.backup evil.db",
        "dev\0evil.db",
        "dev\tevil.db",
        "dev\x7fevil.db",
      ];
      const driver = new SqliteDriver();
      const ctx = makeBaseContext({ primaryWorktreePath: primaryDir, worktreePath: wtDir });

      for (const bad of forbiddenInputs) {
        expect(() => assertSafeSqlitePathChars(bad)).toThrow(DriverError);
        expect(() => escapeSqliteCliArg(bad)).toThrow(DriverError);
        await expect(backupWithNodeSqlite(bad, path.join(wtDir, "out.db"))).rejects.toMatchObject({
          code: "SQLITE_PATH_SECURITY",
        });
        await expect(backupWithNodeSqlite(sourcePath, bad)).rejects.toMatchObject({
          code: "SQLITE_PATH_SECURITY",
        });
        await expect(
          driver.provision(
            "local",
            { driver: "sqlite", mode: "copy", source: specialName, target: bad },
            ctx,
          ),
        ).rejects.toMatchObject({ code: "SQLITE_PATH_SECURITY" });
      }
    });

    it("handles TCP frame fragmentation, coalescing, invalid RESP lengths, and socket cleanup on ACL AUTH failure", async () => {
      // Strict numeric header validation rejects trailing garbage in `:`, `$`, `*`.
      for (const malformed of ["$12abc\r\n", ":12x\r\n", "*3foo\r\n", ": 5\r\n", "$+4\r\n"]) {
        expect(() => parseRespFrame(Buffer.from(malformed))).toThrow(DriverError);
      }

      // 1. Local mock TCP server sending fragmented (1-byte chunks) AND coalesced (pipelined) frames.
      const frameServer = net.createServer((socket) => {
        let seen = 0;
        socket.on("data", () => {
          seen += 1;
          if (seen === 1) {
            // Split `$4\r\nPONG\r\n` into tiny 1-byte TCP chunks.
            const bytes = Buffer.from("$4\r\nPONG\r\n");
            bytes.forEach((b, idx) => {
              setTimeout(() => {
                if (!socket.destroyed) {
                  socket.write(Buffer.from([b]));
                }
              }, idx * 5);
            });
          } else if (seen === 2) {
            // Coalesce TWO frames (`+OK\r\n` + `:7\r\n`) into a single TCP write!
            socket.write(Buffer.from("+OK\r\n:7\r\n"));
          }
        });
      });

      await new Promise<void>((resolve) => frameServer.listen(0, "127.0.0.1", resolve));
      const frameAddr = frameServer.address();
      if (!frameAddr || typeof frameAddr === "string") {
        throw new Error("Expected TCP server address");
      }

      const client = new RespRedisClient({
        host: "127.0.0.1",
        port: frameAddr.port,
        tls: false,
        timeoutMs: 2_000,
      });

      try {
        await client.connect();
        expect(await client.ping()).toBe("PONG");
        // Queue two commands so the server coalesces both responses into a single chunk.
        const [sel, num] = await Promise.all([client.select(2), client.command(["DBSIZE"])]);
        expect(sel).toBe("OK");
        expect(num).toBe(7);
      } finally {
        await client.close();
        // Calling close() a second time on an already-closed socket must resolve immediately.
        await client.close();
        await new Promise<void>((resolve) => frameServer.close(() => resolve()));
      }

      // 2. Local mock TCP server rejecting ACL AUTH -> client closes socket immediately without leaking handles.
      let serverSawSocketClose = false;
      let resolveServerClosed: (() => void) | undefined;
      const serverClosedPromise = new Promise<void>((resolve) => {
        resolveServerClosed = resolve;
      });

      const authFailServer = net.createServer((socket) => {
        socket.on("close", () => {
          serverSawSocketClose = true;
          resolveServerClosed?.();
        });
        socket.once("data", () => {
          socket.write(Buffer.from("-WRONGPASS invalid username-password pair\r\n"));
        });
      });

      await new Promise<void>((resolve) => authFailServer.listen(0, "127.0.0.1", resolve));
      const authAddr = authFailServer.address();
      if (!authAddr || typeof authAddr === "string") {
        throw new Error("Expected TCP server address");
      }

      const badAuthClient = new RespRedisClient({
        host: "127.0.0.1",
        port: authAddr.port,
        tls: false,
        username: "alice",
        password: "wrong-password",
        timeoutMs: 2_000,
      });

      try {
        await expect(badAuthClient.connect()).rejects.toMatchObject({
          code: "REDIS_OPERATION_FAILED",
        });
        // Server must observe socket closure promptly (no leaked socket handle).
        await Promise.race([
          serverClosedPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("Socket was not closed after AUTH failure")), 1_500),
          ),
        ]);
        expect(serverSawSocketClose).toBe(true);
        // Subsequent close() must not hang on already-destroyed socket.
        await badAuthClient.close();
      } finally {
        await new Promise<void>((resolve) => authFailServer.close(() => resolve()));
      }
    });

    it("preserves pre-existing resources on --reset-state mid-failure, warns on removed state config, and releases registry.lock during external driver I/O", async () => {
      const root = await makeTempDir("wtlane-p1-orchestrator-");
      const stateDir = await makeTempDir("wtlane-p1-orchestrator-state-");
      const mainDir = path.join(root, "main");
      const linkedDir = path.join(root, "linked");
      await mkdir(mainDir, { recursive: true });

      await git(mainDir, ["init", "-b", "main"]);
      const { DatabaseSync } = await import("node:sqlite");
      const srcDb = new DatabaseSync(path.join(mainDir, "dev.db"));
      srcDb.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('seed');");
      srcDb.close();

      await writeFile(
        path.join(mainDir, "wtlane.toml"),
        `
version = 1
[project]
name = "p1-checks"
[ports]
pool = [56100, 56199]
slot_size = 10
[ports.services]
web = 0
[env]
output_mode = "file"
target = ".env.wtlane"
[env.vars]
PORT = "{{ports.web}}"
SQLITE_URL = "{{state.local.url}}"
REDIS_URL = "{{state.cache.url}}"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
db_range = [1, 5]
`,
        "utf8",
      );
      await git(mainDir, ["add", "."]);
      await git(mainDir, ["commit", "-m", "init"]);
      await git(mainDir, ["worktree", "add", "-b", "feat/p1", linkedDir]);

      const lockPath = resolveRegistryLockPath({ stateDir });
      let lockPresentDuringProvision = false;
      let lockPresentDuringTeardown = false;
      let failRedisReset = false;

      const makeMockRedis = (): RedisClientLike => ({
        connect: async () => {
          try {
            await access(lockPath);
            lockPresentDuringProvision = true;
          } catch {
            // Expected: registry.lock MUST NOT be held during external Redis I/O!
          }
        },
        ping: async () => "PONG",
        select: async () => "OK",
        flushdb: async () => {
          if (failRedisReset) {
            throw new Error("simulated redis reset failure");
          }
          try {
            await access(lockPath);
            lockPresentDuringTeardown = true;
          } catch {
            // Expected: registry.lock MUST NOT be held during external teardown!
          }
          return "OK";
        },
        close: async () => {},
      });

      const driverRegistry = new DriverRegistry()
        .register(new PostgresDriver())
        .register(new SqliteDriver())
        .register(new RedisDriver({ clientFactory: makeMockRedis }));

      // 1. Initial `up`: succeeds and never holds registry.lock during external Redis I/O.
      const initialUp = await runUp({
        worktreePath: linkedDir,
        registry: { stateDir },
        driverRegistry,
      });
      expect(lockPresentDuringProvision).toBe(false);
      const localDbPath = initialUp.resources.local?.path;
      expect(localDbPath).toBeDefined();

      // 2. `--reset-state` where SQLite resets cleanly (`created: true`) and Redis fails:
      //    pre-existing SQLite DB MUST NOT be deleted by rollback, and registry MUST preserve both resources!
      failRedisReset = true;
      await expect(
        runUp({
          worktreePath: linkedDir,
          registry: { stateDir },
          driverRegistry,
          resetState: true,
        }),
      ).rejects.toThrow(/simulated redis reset failure/);
      failRedisReset = false;

      // Pre-existing SQLite file must STILL exist on disk!
      if (localDbPath) {
        await expect(access(localDbPath)).resolves.toBeUndefined();
      }
      const regAfterFailedReset = await readRegistry({ stateDir });
      const wsEntry = Object.values(regAfterFailedReset.workspaces)[0];
      expect(wsEntry?.resources.local?.kind).toBe("sqlite");
      expect(wsEntry?.resources.cache?.kind).toBe("redis");

      // 3. Remove `[state.cache]` from wtlane.toml and re-run `up`:
      //    old `cache` metadata MUST be preserved in registry.json with a clear warning!
      await writeFile(
        path.join(linkedDir, "wtlane.toml"),
        `
version = 1
[project]
name = "p1-checks"
[ports]
pool = [56100, 56199]
slot_size = 10
[ports.services]
web = 0
[env]
output_mode = "file"
target = ".env.wtlane"
[env.vars]
PORT = "{{ports.web}}"
SQLITE_URL = "{{state.local.url}}"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
`,
        "utf8",
      );
      const upAfterConfigRemove = await runUp({
        worktreePath: linkedDir,
        registry: { stateDir },
        driverRegistry,
      });
      expect(upAfterConfigRemove.resources.cache?.kind).toBe("redis");
      expect(upAfterConfigRemove.warnings.some((w) => w.includes('"cache"'))).toBe(true);
      expect(upAfterConfigRemove.warnings.some((w) => w.includes("wtlane down"))).toBe(true);

      // 4. `down` tears down BOTH `local` and preserved `cache` without holding registry.lock!
      const downRes = await runDown({
        worktreePath: linkedDir,
        registry: { stateDir },
        driverRegistry,
      });
      expect(lockPresentDuringTeardown).toBe(false);
      expect(downRes.tornDownResources.local?.kind).toBe("sqlite");
      expect(downRes.tornDownResources.cache?.kind).toBe("redis");
      const regAfterDown = await readRegistry({ stateDir });
      expect(Object.keys(regAfterDown.workspaces)).toHaveLength(0);
    });
  });
});
