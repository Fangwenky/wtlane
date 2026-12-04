import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseWtlaneConfig } from "../../src/config/index.js";
import { createEmptyRegistry } from "../../src/core/index.js";
import {
  type DriverContext,
  DriverError,
  type LifecycleCommandRunOptions,
  PostgresDriver,
  RedisDriver,
  SqliteDriver,
} from "../../src/drivers/index.js";

describe("P0-3: migrate_cmd / seed_cmd execution and honest Redis mode errors", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(raw);
    return realpath(raw);
  }

  it("runs migrate_cmd then seed_cmd on Postgres fresh provision and --reset-state with isolated env, skips on idempotent re-up, and aborts seed_cmd if migrate_cmd fails", async () => {
    const root = await makeTempDir("wtlane-pg-hooks-");
    const wtDir = path.join(root, "wt-feat");
    await mkdir(wtDir, { recursive: true });

    const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "acme"
[state.db]
driver = "postgres"
strategy = "schema"
migrate_cmd = "echo migrate"
seed_cmd = "echo seed"
`).state.db;
    if (cfg?.driver !== "postgres") {
      throw new Error("Expected postgres config");
    }

    let schemaExists = false;
    const calls: LifecycleCommandRunOptions[] = [];
    let failMigrate = false;

    const driver = new PostgresDriver({
      clientFactory: () => ({
        connect: async () => {},
        query: async (sql: string) => {
          if (sql.includes("information_schema.schemata")) {
            return {
              rows: schemaExists ? [{ "?column?": 1 }] : [],
              rowCount: schemaExists ? 1 : 0,
            };
          }
          if (sql.startsWith("CREATE SCHEMA")) {
            schemaExists = true;
            return { rows: [], rowCount: 0 };
          }
          if (sql.startsWith("DROP SCHEMA")) {
            schemaExists = false;
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
        end: async () => {},
      }),
      commandRunner: async (opts) => {
        calls.push(opts);
        if (failMigrate && opts.command === "echo migrate") {
          return {
            exitCode: 2,
            stdout: "running migration 001",
            stderr:
              "ERROR: syntax error against postgres://admin:SuperSecretPgPass@127.0.0.1:5432/main_dev",
          };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const primaryUrl = "postgres://admin:SuperSecretPgPass@127.0.0.1:5432/main_dev";
    const ctx: DriverContext = {
      projectName: "acme",
      workspaceId: "b".repeat(64),
      slug: "feat-migrations",
      slot: 1,
      worktreePath: wtDir,
      primaryWorktreePath: path.join(root, "main"),
      repoCommonDir: path.join(root, "main", ".git"),
      isPrimary: false,
      baseVars: { DATABASE_URL: primaryUrl },
      hostEnv: {},
      registry: createEmptyRegistry(),
    };

    // 1. Fresh provision (`created === true`): runs migrate_cmd first, then seed_cmd with isolated URL & cwd
    const first = await driver.provision("db", cfg, ctx);
    expect(first.created).toBe(true);
    expect(first.lifecycleCommands?.map((c) => c.step)).toEqual(["migrate_cmd", "seed_cmd"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.command).toBe("echo migrate");
    expect(calls[1]?.command).toBe("echo seed");
    for (const call of calls) {
      expect(call.cwd).toBe(wtDir);
      expect(call.env.DATABASE_URL).toBe(first.templateVars.url);
      expect(call.env.DATABASE_URL).not.toBe(primaryUrl);
      expect(call.env.DATABASE_URL).toContain(`search_path%3D${first.meta.schema}`);
      expect(call.env.PGOPTIONS).toBe(`-csearch_path=${first.meta.schema}`);
    }

    // 2. Idempotent second provision (`created === false`): skips migrate_cmd & seed_cmd
    calls.length = 0;
    const second = await driver.provision("db", cfg, { ...ctx, existingMeta: first.meta });
    expect(second.created).toBe(false);
    expect(second.lifecycleCommands).toBeUndefined();
    expect(calls).toHaveLength(0);

    // 3. `--reset-state` (`reset`): drops & recreates (`created === true`), re-runs migrate_cmd + seed_cmd
    const afterReset = await driver.reset("db", cfg, first.meta, {
      ...ctx,
      existingMeta: first.meta,
    });
    expect(afterReset.created).toBe(true);
    expect(calls.map((c) => c.command)).toEqual(["echo migrate", "echo seed"]);

    // 4. Failing migrate_cmd rolls back the newly created schema, redacts credentials, and NEVER runs seed_cmd;
    //    subsequent retry after fixing migration sees created === true and runs both migrate_cmd and seed_cmd.
    schemaExists = false;
    calls.length = 0;
    failMigrate = true;
    let caught: unknown;
    try {
      await driver.provision("db", cfg, ctx);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DriverError);
    const err = caught as DriverError;
    expect(err.code).toBe("PG_LIFECYCLE_CMD_FAILED");
    expect(err.message).toContain("migrate_cmd");
    expect(err.message).toContain("echo migrate");
    expect(err.message).toContain("exited with code 2");
    expect(err.message).toContain("syntax error");
    expect(err.message).not.toContain("SuperSecretPgPass");
    expect(calls.map((c) => c.command)).toEqual(["echo migrate"]);
    expect(schemaExists).toBe(false);

    // Retry after fixing migrate_cmd must treat schema as newly created and run both hooks!
    failMigrate = false;
    calls.length = 0;
    const recoveredSchema = await driver.provision("db", cfg, ctx);
    expect(recoveredSchema.created).toBe(true);
    expect(schemaExists).toBe(true);
    expect(recoveredSchema.lifecycleCommands?.map((c) => c.step)).toEqual([
      "migrate_cmd",
      "seed_cmd",
    ]);
    expect(calls.map((c) => c.command)).toEqual(["echo migrate", "echo seed"]);
  });

  it("rolls back freshly created Postgres template DB and schema when migrate_cmd or seed_cmd fails so retries re-run hooks cleanly", async () => {
    const root = await makeTempDir("wtlane-pg-tpl-rollback-");
    const wtDir = path.join(root, "wt-feat");
    await mkdir(wtDir, { recursive: true });

    const tplCfg = parseWtlaneConfig(`
version = 1
[project]
name = "acme"
[state.db]
driver = "postgres"
strategy = "template"
migrate_cmd = "echo migrate-tpl"
seed_cmd = "echo seed-tpl"
`).state.db;
    if (tplCfg?.driver !== "postgres") {
      throw new Error("Expected postgres template config");
    }

    let dbExists = false;
    const executedSql: string[] = [];
    const calls: LifecycleCommandRunOptions[] = [];
    let failStep: "migrate_cmd" | "seed_cmd" | null = "seed_cmd";

    const driver = new PostgresDriver({
      clientFactory: () => ({
        connect: async () => {},
        query: async (sql: string) => {
          executedSql.push(sql);
          if (sql === "SHOW server_version_num") {
            return { rows: [{ server_version_num: "160004" }], rowCount: 1 };
          }
          if (sql.includes("FROM pg_database WHERE datname")) {
            return { rows: dbExists ? [{ "?column?": 1 }] : [], rowCount: dbExists ? 1 : 0 };
          }
          if (sql.startsWith("CREATE DATABASE")) {
            dbExists = true;
            return { rows: [], rowCount: 0 };
          }
          if (sql.startsWith("DROP DATABASE")) {
            dbExists = false;
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
        end: async () => {},
      }),
      commandRunner: async (opts) => {
        calls.push(opts);
        if (
          (failStep === "migrate_cmd" && opts.command === "echo migrate-tpl") ||
          (failStep === "seed_cmd" && opts.command === "echo seed-tpl")
        ) {
          return { exitCode: 1, stdout: "", stderr: `failed at ${failStep}` };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const ctx: DriverContext = {
      projectName: "acme",
      workspaceId: "d".repeat(64),
      slug: "feat-tpl-rb",
      slot: 1,
      worktreePath: wtDir,
      primaryWorktreePath: path.join(root, "main"),
      repoCommonDir: path.join(root, "main", ".git"),
      isPrimary: false,
      baseVars: { DATABASE_URL: "postgres://admin:pw@127.0.0.1:5432/main_dev" },
      hostEnv: {},
      registry: createEmptyRegistry(),
    };

    // 1. seed_cmd fails after DB was created -> isolated DB MUST be dropped via teardown guardrail (never main_dev!)
    await expect(driver.provision("db", tplCfg, ctx)).rejects.toMatchObject({
      code: "PG_LIFECYCLE_CMD_FAILED",
      message: expect.stringContaining("seed_cmd"),
    });
    expect(dbExists).toBe(false);
    const dropSql = executedSql.find((s) => s.startsWith("DROP DATABASE"));
    expect(dropSql).toBeDefined();
    expect(dropSql).toContain("wtlane_");
    expect(dropSql).not.toContain("main_dev");

    // 2. Fix seed_cmd and retry -> creates fresh DB (`created === true`) and runs both migrate_cmd + seed_cmd
    failStep = null;
    calls.length = 0;
    const recovered = await driver.provision("db", tplCfg, ctx);
    expect(recovered.created).toBe(true);
    expect(dbExists).toBe(true);
    expect(recovered.lifecycleCommands?.map((c) => c.step)).toEqual(["migrate_cmd", "seed_cmd"]);
    expect(calls.map((c) => c.command)).toEqual(["echo migrate-tpl", "echo seed-tpl"]);
  });

  it("executes real SQLite migrate_cmd in worktree cwd against isolated SQLite file only (idempotent + reset + error handling)", async () => {
    const root = await makeTempDir("wtlane-sqlite-migrate-");
    const primaryDir = path.join(root, "primary");
    const wtDir = path.join(root, "wt-feat");
    await mkdir(primaryDir, { recursive: true });
    await mkdir(wtDir, { recursive: true });

    const { DatabaseSync } = await import("node:sqlite");
    const primaryDbPath = path.join(primaryDir, "dev.db");
    const srcDb = new DatabaseSync(primaryDbPath);
    srcDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
    srcDb.exec("INSERT INTO items (name) VALUES ('primary-only');");
    srcDb.close();

    // Small migration script inside worktree that asserts isolated env & writes a new row into the isolated DB
    const migrateScript = path.join(wtDir, "migrate.mjs");
    await writeFile(
      migrateScript,
      `
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
const dbUrl = process.env.DATABASE_URL ?? "";
if (!dbUrl.startsWith("file:")) {
  console.error("Missing file: DATABASE_URL");
  process.exit(3);
}
const dbPath = dbUrl.slice(5);
const db = new DatabaseSync(dbPath);
db.exec("INSERT INTO items (name) VALUES ('migrated-in-isolated-db');");
db.close();
writeFileSync("migrate-ran.json", JSON.stringify({ cwd: process.cwd(), dbUrl }));
`,
      "utf8",
    );

    const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "sqlite-mig"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
url_env = "DATABASE_URL"
migrate_cmd = "${process.execPath.replace(/\\/g, "\\\\")} migrate.mjs"
`).state.local;
    if (cfg?.driver !== "sqlite") {
      throw new Error("Expected sqlite config");
    }

    const driver = new SqliteDriver();
    const ctx: DriverContext = {
      projectName: "sqlite-mig",
      workspaceId: "c".repeat(64),
      slug: "feat-sqlite",
      slot: 1,
      worktreePath: wtDir,
      primaryWorktreePath: primaryDir,
      repoCommonDir: path.join(primaryDir, ".git"),
      isPrimary: false,
      baseVars: { DATABASE_URL: `file:${primaryDbPath}` },
      hostEnv: process.env,
      registry: createEmptyRegistry(),
    };

    // 1. First provision executes real migrate_cmd against isolated DB only
    const first = await driver.provision("local", cfg, ctx);
    expect(first.created).toBe(true);
    expect(first.lifecycleCommands?.map((c) => c.step)).toEqual(["migrate_cmd"]);

    const isolatedDb = new DatabaseSync(first.meta.path, { readOnly: true });
    expect(isolatedDb.prepare("SELECT name FROM items ORDER BY id").all()).toEqual([
      { name: "primary-only" },
      { name: "migrated-in-isolated-db" },
    ]);
    isolatedDb.close();

    // Primary SQLite DB MUST remain completely untouched!
    const primaryCheck = new DatabaseSync(primaryDbPath, { readOnly: true });
    expect(primaryCheck.prepare("SELECT name FROM items ORDER BY id").all()).toEqual([
      { name: "primary-only" },
    ]);
    primaryCheck.close();

    // 2. Second idempotent provision does NOT re-run migrate_cmd (row count stays 2)
    const second = await driver.provision("local", cfg, { ...ctx, existingMeta: first.meta });
    expect(second.created).toBe(false);
    expect(second.lifecycleCommands).toBeUndefined();
    const isolatedAfterSecond = new DatabaseSync(first.meta.path, { readOnly: true });
    expect(isolatedAfterSecond.prepare("SELECT name FROM items ORDER BY id").all()).toHaveLength(2);
    isolatedAfterSecond.close();

    // 3. Reset recreates isolated copy and re-runs migrate_cmd
    const resetRes = await driver.reset("local", cfg, first.meta, {
      ...ctx,
      existingMeta: first.meta,
    });
    expect(resetRes.created).toBe(true);
    expect(resetRes.lifecycleCommands?.map((c) => c.step)).toEqual(["migrate_cmd"]);

    // 4. Failing migrate_cmd rolls back the newly created SQLite file (+ -wal/-shm sidecars),
    //    leaves primary source untouched, and lets a subsequent retry re-run migrate_cmd as newly created.
    const failingTargetRel = ".wtlane/failing.db";
    const failingTargetAbs = path.join(wtDir, failingTargetRel);
    const failScriptPath = path.join(wtDir, "fail-migrate.mjs");
    await writeFile(
      failScriptPath,
      `
import { writeFileSync } from "node:fs";
const dbPath = process.env.WTLANE_SQLITE_PATH;
writeFileSync(dbPath + "-wal", "partial-wal");
writeFileSync(dbPath + "-shm", "partial-shm");
console.error("boom-sqlite-migrate");
process.exit(4);
`,
      "utf8",
    );
    const failingCfg = {
      ...cfg,
      target: failingTargetRel,
      migrate_cmd: `${process.execPath.replace(/\\/g, "\\\\")} fail-migrate.mjs`,
    };
    await expect(driver.provision("local", failingCfg, ctx)).rejects.toMatchObject({
      code: "SQLITE_LIFECYCLE_CMD_FAILED",
      message: expect.stringContaining("boom-sqlite-migrate"),
    });

    // Newly created isolated SQLite file and its -wal/-shm sidecars MUST be rolled back!
    await expect(access(failingTargetAbs)).rejects.toThrow();
    await expect(access(`${failingTargetAbs}-wal`)).rejects.toThrow();
    await expect(access(`${failingTargetAbs}-shm`)).rejects.toThrow();

    // Primary SQLite DB MUST still be untouched!
    const primaryStillIntact = new DatabaseSync(primaryDbPath, { readOnly: true });
    expect(primaryStillIntact.prepare("SELECT name FROM items ORDER BY id").all()).toEqual([
      { name: "primary-only" },
    ]);
    primaryStillIntact.close();

    // Retry with fixed migrate_cmd on the SAME target path sees `created === true` and runs migrate_cmd!
    const fixedCfg = {
      ...cfg,
      target: failingTargetRel,
      migrate_cmd: `${process.execPath.replace(/\\/g, "\\\\")} migrate.mjs`,
    };
    const retried = await driver.provision("local", fixedCfg, ctx);
    expect(retried.created).toBe(true);
    expect(retried.lifecycleCommands?.map((c) => c.step)).toEqual(["migrate_cmd"]);
    const retriedDb = new DatabaseSync(retried.meta.path, { readOnly: true });
    expect(retriedDb.prepare("SELECT name FROM items ORDER BY id").all()).toEqual([
      { name: "primary-only" },
      { name: "migrated-in-isolated-db" },
    ]);
    retriedDb.close();
  });

  it("honestly rejects unimplemented Redis modes (key-prefix / instance) with DRIVER_NOT_IMPLEMENTED", () => {
    const driver = new RedisDriver();
    for (const mode of ["key-prefix", "instance"] as const) {
      const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "redis-mode"
[state.cache]
driver = "redis"
mode = "${mode}"
`).state.cache;
      if (cfg?.driver !== "redis") {
        throw new Error("Expected redis config");
      }
      expect(() => driver.validateConfig("cache", cfg)).toThrowError(DriverError);
      try {
        driver.validateConfig("cache", cfg);
      } catch (error) {
        const err = error as DriverError;
        expect(err.code).toBe("DRIVER_NOT_IMPLEMENTED");
        expect(err.message).toContain("db-index");
      }
    }
  });
});
