import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  assertRegistrySafe,
  prepareExecContext,
  readRegistry,
  runDown,
  runEnv,
  runStatus,
  runUp,
} from "../../src/core/index.js";
import {
  DriverError,
  parseRedisConnectionOptions,
  RespRedisClient,
} from "../../src/drivers/index.js";
import { findFreePortBlock } from "../helpers/free-port-pool.js";

const execFileAsync = promisify(execFile);

const PG_TEST_URL = process.env.WTLANE_TEST_POSTGRES_URL?.trim() || "";
const REDIS_TEST_URL = process.env.WTLANE_TEST_REDIS_URL?.trim() || "";
const REQUIRE_CONTAINERS = process.env.WTLANE_REQUIRE_CONTAINER_TESTS === "1";
const HAS_CONTAINERS = PG_TEST_URL.length > 0 && REDIS_TEST_URL.length > 0;

function requireDefined<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

function replacePgDb(baseUrl: string, database: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
}

async function withPgClient<T>(
  connectionString: string,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function withRedisClient<T>(
  redisUrl: string,
  db: number,
  fn: (client: RespRedisClient) => Promise<T>,
): Promise<T> {
  const client = new RespRedisClient(parseRedisConnectionOptions(new URL(redisUrl)));
  await client.connect();
  try {
    await client.select(db);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

describe("M2 SQLite WAL multi-worktree integration (no Docker required)", () => {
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

  it("isolates WAL-mode SQLite across two parallel git worktrees and supports --reset-state and --keep-state", async () => {
    const root = await makeTempDir("wtlane-m2-sqlite-e2e-");
    const stateDir = await makeTempDir("wtlane-m2-sqlite-state-");
    const mainDir = path.join(root, "main");
    const wtAlpha = path.join(root, "wt-alpha");
    const wtBeta = path.join(root, "wt-beta");
    await mkdir(mainDir, { recursive: true });

    await git(mainDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(mainDir, "wtlane.toml"),
      `
version = 1
[project]
name = "sqlite-e2e"
[ports]
pool = [50000, 50999]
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
DATABASE_URL = "{{state.local.url}}"
SQLITE_PATH = "{{state.local.path}}"
[state.local]
driver = "sqlite"
mode = "copy"
source = "prisma/dev.db"
target = ".wtlane/dev.db"
`,
      "utf8",
    );
    await writeFile(path.join(mainDir, ".env"), "DATABASE_URL=file:./prisma/dev.db\n", "utf8");
    await mkdir(path.join(mainDir, "prisma"), { recursive: true });

    const { DatabaseSync } = await import("node:sqlite");
    const sourceDbPath = path.join(mainDir, "prisma", "dev.db");
    const primaryWriter = new DatabaseSync(sourceDbPath);
    primaryWriter.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'seed-from-wal');",
    );

    await git(mainDir, ["add", "wtlane.toml", ".env"]);
    await git(mainDir, ["commit", "-m", "initial commit"]);
    await git(mainDir, ["worktree", "add", "-b", "feat/alpha", wtAlpha]);
    await git(mainDir, ["worktree", "add", "-b", "feat/beta", wtBeta]);

    try {
      // Provision both linked worktrees while primary WAL writer is still open!
      const [upAlpha, upBeta] = await Promise.all([
        runUp({ worktreePath: wtAlpha, registry: { stateDir } }),
        runUp({ worktreePath: wtBeta, registry: { stateDir } }),
      ]);

      const alphaDbPath = requireDefined(upAlpha.resources.local?.path, "alphaDbPath");
      const betaDbPath = requireDefined(upBeta.resources.local?.path, "betaDbPath");
      expect(alphaDbPath).toBe(path.join(wtAlpha, ".wtlane", "dev.db"));
      expect(betaDbPath).toBe(path.join(wtBeta, ".wtlane", "dev.db"));
      expect(upAlpha.env.DATABASE_URL).toBe(`file:${alphaDbPath}`);
      expect(upBeta.env.DATABASE_URL).toBe(`file:${betaDbPath}`);

      // Write independent WAL rows in alpha and beta.
      const dbA = new DatabaseSync(alphaDbPath);
      dbA.exec("PRAGMA journal_mode = WAL; INSERT INTO items VALUES (2, 'alpha-only');");
      dbA.close();

      const dbB = new DatabaseSync(betaDbPath);
      dbB.exec("PRAGMA journal_mode = WAL; INSERT INTO items VALUES (2, 'beta-only');");
      dbB.close();

      // Verify mutual isolation + untouched primary source.
      const checkA = new DatabaseSync(alphaDbPath, { readOnly: true });
      expect(checkA.prepare("SELECT label FROM items ORDER BY id").all()).toEqual([
        { label: "seed-from-wal" },
        { label: "alpha-only" },
      ]);
      checkA.close();

      const checkB = new DatabaseSync(betaDbPath, { readOnly: true });
      expect(checkB.prepare("SELECT label FROM items ORDER BY id").all()).toEqual([
        { label: "seed-from-wal" },
        { label: "beta-only" },
      ]);
      checkB.close();

      expect(primaryWriter.prepare("SELECT label FROM items ORDER BY id").all()).toEqual([
        { label: "seed-from-wal" },
      ]);

      // `wtlane env` & `wtlane status` report state cleanly.
      const envAlpha = await runEnv({ worktreePath: wtAlpha, registry: { stateDir } });
      expect(envAlpha.rendered.mergedVars.SQLITE_PATH).toBe(alphaDbPath);

      const status = await runStatus({ worktreePath: mainDir, registry: { stateDir } });
      expect(status.workspaces).toHaveLength(2);
      expect(status.workspaces.find((w) => w.slug === "feat-alpha")?.resources.local?.path).toBe(
        alphaDbPath,
      );

      // `up --reset-state` restores alpha back to the seed from primary WAL source.
      await runUp({ worktreePath: wtAlpha, registry: { stateDir }, resetState: true });
      const checkAReset = new DatabaseSync(alphaDbPath, { readOnly: true });
      expect(checkAReset.prepare("SELECT label FROM items ORDER BY id").all()).toEqual([
        { label: "seed-from-wal" },
      ]);
      checkAReset.close();

      // Write a marker row, then `down --keep-state` preserves the SQLite DB while removing env & slot.
      const dbAKeep = new DatabaseSync(alphaDbPath);
      dbAKeep.exec("INSERT INTO items VALUES (3, 'kept-across-down');");
      dbAKeep.close();

      const downKeep = await runDown({
        worktreePath: wtAlpha,
        registry: { stateDir },
        keepState: true,
      });
      expect(downKeep.removed).toBe(true);
      expect(downKeep.keepState).toBe(true);
      expect(downKeep.workspaceState).toBe("stopped");
      expect(downKeep.keptResources.local?.path).toBe(alphaDbPath);
      expect(downKeep.tornDownResources).toEqual({});
      await expect(access(path.join(wtAlpha, ".env.wtlane"))).rejects.toThrow();

      // Stopped entry must remain in registry.json with empty ports/routes & preserved resources.
      const regWhileStopped = await readRegistry({ stateDir });
      const stoppedAlpha = Object.values(regWhileStopped.workspaces).find(
        (w) => w.worktree_path === wtAlpha,
      );
      expect(stoppedAlpha?.state).toBe("stopped");
      expect(stoppedAlpha?.ports).toEqual({});
      expect(stoppedAlpha?.routes).toEqual({});
      expect(stoppedAlpha?.resources.local?.path).toBe(alphaDbPath);

      // `status` reports `stopped`; `env` reports `registered: false`; `exec --no-auto-up` refuses.
      const statusStopped = await runStatus({ worktreePath: mainDir, registry: { stateDir } });
      expect(statusStopped.workspaces.find((w) => w.slug === "feat-alpha")?.health).toBe("stopped");
      const envStopped = await runEnv({ worktreePath: wtAlpha, registry: { stateDir } });
      expect(envStopped.registered).toBe(false);
      await expect(
        prepareExecContext({ worktreePath: wtAlpha, registry: { stateDir }, autoUp: false }),
      ).rejects.toThrow(/stopped/i);

      const checkAKept = new DatabaseSync(alphaDbPath, { readOnly: true });
      expect(checkAKept.prepare("SELECT label FROM items ORDER BY id").all()).toEqual([
        { label: "seed-from-wal" },
        { label: "kept-across-down" },
      ]);
      checkAKept.close();

      // Re-up reuses kept DB and restores active state; normal `down` removes target DB + -wal/-shm.
      const resumedAlpha = await runUp({ worktreePath: wtAlpha, registry: { stateDir } });
      expect(resumedAlpha.slug).toBe(upAlpha.slug);
      await writeFile(`${alphaDbPath}-wal`, "wal", "utf8");
      await writeFile(`${alphaDbPath}-shm`, "shm", "utf8");
      const downFull = await runDown({ worktreePath: wtAlpha, registry: { stateDir } });
      expect(downFull.workspaceState).toBe("removed");
      expect(downFull.tornDownResources.local?.path).toBe(alphaDbPath);
      await expect(access(alphaDbPath)).rejects.toThrow();
      await expect(access(`${alphaDbPath}-wal`)).rejects.toThrow();
      await expect(access(`${alphaDbPath}-shm`)).rejects.toThrow();

      // Clean up beta directly from `stopped` state (down --keep-state -> down).
      await runDown({ worktreePath: wtBeta, registry: { stateDir }, keepState: true });
      const betaFinalDown = await runDown({ worktreePath: wtBeta, registry: { stateDir } });
      expect(betaFinalDown.workspaceState).toBe("removed");
      expect(betaFinalDown.tornDownResources.local?.path).toBe(betaDbPath);
      await expect(access(betaDbPath)).rejects.toThrow();
      const regFinal = await readRegistry({ stateDir });
      expect(Object.keys(regFinal.workspaces)).toHaveLength(0);
    } finally {
      primaryWriter.close();
    }
  });
});

if (REQUIRE_CONTAINERS && !HAS_CONTAINERS) {
  describe("M2 real PostgreSQL 16 + Redis 7 container tests (required in CI)", () => {
    it("requires WTLANE_TEST_POSTGRES_URL and WTLANE_TEST_REDIS_URL to be set", () => {
      throw new Error(
        "WTLANE_REQUIRE_CONTAINER_TESTS=1 is set, but WTLANE_TEST_POSTGRES_URL and/or WTLANE_TEST_REDIS_URL are missing!",
      );
    });
  });
}

describe.skipIf(!HAS_CONTAINERS)(
  "M2 real PostgreSQL 16 + Redis 7 + SQLite container integration tests",
  () => {
    const tempDirs: string[] = [];
    const runSuffix = Math.random().toString(16).slice(2, 8);
    const templateDbName = `wtlane_tpl_${runSuffix}`;
    const schemaHostDbName = `wtlane_sch_${runSuffix}`;

    beforeAll(async () => {
      // Create a dedicated template DB and a dedicated schema-mode host DB for this test run.
      await withPgClient(PG_TEST_URL, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${templateDbName}" WITH (FORCE)`);
        await client.query(`CREATE DATABASE "${templateDbName}"`);
        await client.query(`DROP DATABASE IF EXISTS "${schemaHostDbName}" WITH (FORCE)`);
        await client.query(`CREATE DATABASE "${schemaHostDbName}"`);
      });

      // Seed the template DB with a table & seed row.
      await withPgClient(replacePgDb(PG_TEST_URL, templateDbName), async (client) => {
        await client.query(
          "CREATE TABLE notes (id SERIAL PRIMARY KEY, label TEXT NOT NULL); INSERT INTO notes (label) VALUES ('from-pg-template');",
        );
      });

      // Seed the schema host DB's `public` schema with a sentinel row.
      await withPgClient(replacePgDb(PG_TEST_URL, schemaHostDbName), async (client) => {
        await client.query(
          "CREATE TABLE public.sentinel (v TEXT NOT NULL); INSERT INTO public.sentinel (v) VALUES ('public-untouched');",
        );
      });
    });

    afterAll(async () => {
      await withPgClient(PG_TEST_URL, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${templateDbName}" WITH (FORCE)`);
        await client.query(`DROP DATABASE IF EXISTS "${schemaHostDbName}" WITH (FORCE)`);
      });
    });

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

    async function createRepoWithWorktrees(
      tomlContent: string,
      baseEnvContent: string,
      branches: readonly string[],
    ): Promise<{
      root: string;
      stateDir: string;
      mainDir: string;
      worktrees: Record<string, string>;
    }> {
      const root = await makeTempDir("wtlane-m2-ci-");
      const stateDir = await makeTempDir("wtlane-m2-ci-state-");
      const mainDir = path.join(root, "main");
      await mkdir(mainDir, { recursive: true });
      await git(mainDir, ["init", "-b", "main"]);
      await writeFile(path.join(mainDir, "wtlane.toml"), tomlContent, "utf8");
      await writeFile(path.join(mainDir, ".env"), baseEnvContent, "utf8");
      await git(mainDir, ["add", "wtlane.toml", ".env"]);
      await git(mainDir, ["commit", "-m", "init"]);

      const worktrees: Record<string, string> = {};
      for (const branch of branches) {
        const dir = path.join(root, `wt-${branch.replace(/[^a-z0-9]/gi, "-")}`);
        await git(mainDir, ["worktree", "add", "-b", branch, dir]);
        worktrees[branch] = await realpath(dir);
      }

      return { root, stateDir, mainDir: await realpath(mainDir), worktrees };
    }

    it("isolates PostgreSQL 16, SQLite WAL, and Redis 7 across two parallel git worktrees with zero password leaks in registry.json", async () => {
      const templateUrl = replacePgDb(PG_TEST_URL, templateDbName);
      const { mainDir, stateDir, worktrees } = await createRepoWithWorktrees(
        `
version = 1
[project]
name = "fullstack"
[ports]
pool = [51000, 51999]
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
DATABASE_URL = "{{state.db.url}}"
PG_DB_NAME = "{{state.db.database}}"
SQLITE_URL = "{{state.local.url}}"
REDIS_URL = "{{state.cache.url}}"
REDIS_DB_INDEX = "{{state.cache.db}}"
[state.db]
driver = "postgres"
strategy = "template"
template = "${templateDbName}"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
db_range = [1, 15]
`,
        `DATABASE_URL=${templateUrl}\nWTLANE_PG_ADMIN_URL=${PG_TEST_URL}\nREDIS_URL=${REDIS_TEST_URL}\n`,
        ["feat/alpha", "feat/beta"],
      );

      // Seed SQLite WAL source DB and Redis DB 0 primary sentinel.
      const { DatabaseSync } = await import("node:sqlite");
      const sqliteSource = path.join(mainDir, "dev.db");
      const sqlitePrimary = new DatabaseSync(sqliteSource);
      sqlitePrimary.exec(
        "PRAGMA journal_mode = WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('origin', 'primary-wal');",
      );

      await withRedisClient(REDIS_TEST_URL, 0, async (r) => {
        await r.command(["SET", `wtlane_primary_${runSuffix}`, "primary-db0-intact"]);
      });

      const wtAlpha = requireDefined(worktrees["feat/alpha"], "wtAlpha");
      const wtBeta = requireDefined(worktrees["feat/beta"], "wtBeta");

      try {
        // Provision both worktrees concurrently!
        const [upA, upB] = await Promise.all([
          runUp({ worktreePath: wtAlpha, registry: { stateDir } }),
          runUp({ worktreePath: wtBeta, registry: { stateDir } }),
        ]);

        // Verify distinct PG DBs, SQLite paths, and Redis DB indices (never 0).
        const pgDbA = requireDefined(upA.resources.db?.database, "pgDbA");
        const pgDbB = requireDefined(upB.resources.db?.database, "pgDbB");
        expect(pgDbA).toMatch(/^wtlane_/);
        expect(pgDbB).toMatch(/^wtlane_/);
        expect(pgDbA).not.toBe(pgDbB);

        const redisDbA = requireDefined(upA.resources.cache?.db, "redisDbA");
        const redisDbB = requireDefined(upB.resources.cache?.db, "redisDbB");
        expect(redisDbA).toBeGreaterThanOrEqual(1);
        expect(redisDbB).toBeGreaterThanOrEqual(1);
        expect(redisDbA).not.toBe(redisDbB);

        const dbUrlA = requireDefined(upA.env.DATABASE_URL, "upA DATABASE_URL");
        const dbUrlB = requireDefined(upB.env.DATABASE_URL, "upB DATABASE_URL");
        const sqlitePathA = requireDefined(upA.resources.local?.path, "sqlitePathA");
        const sqlitePathB = requireDefined(upB.resources.local?.path, "sqlitePathB");

        // Write distinct data in Alpha and Beta across PG, SQLite, and Redis!
        await withPgClient(dbUrlA, async (c) => {
          await c.query("INSERT INTO notes (label) VALUES ('alpha-pg')");
        });
        await withPgClient(dbUrlB, async (c) => {
          await c.query("INSERT INTO notes (label) VALUES ('beta-pg')");
        });

        const sqA = new DatabaseSync(sqlitePathA);
        sqA.exec("INSERT INTO kv VALUES ('who', 'alpha-sqlite');");
        sqA.close();
        const sqB = new DatabaseSync(sqlitePathB);
        sqB.exec("INSERT INTO kv VALUES ('who', 'beta-sqlite');");
        sqB.close();

        await withRedisClient(REDIS_TEST_URL, redisDbA, async (r) => {
          await r.command(["SET", "owner", "alpha-redis"]);
        });
        await withRedisClient(REDIS_TEST_URL, redisDbB, async (r) => {
          await r.command(["SET", "owner", "beta-redis"]);
        });

        // Verify strict mutual isolation + untouched primary across all 3 engines!
        const pgRowsA = await withPgClient(dbUrlA, async (c) =>
          (await c.query("SELECT label FROM notes ORDER BY id")).rows.map((r) => r.label),
        );
        const pgRowsB = await withPgClient(dbUrlB, async (c) =>
          (await c.query("SELECT label FROM notes ORDER BY id")).rows.map((r) => r.label),
        );
        const pgRowsTpl = await withPgClient(templateUrl, async (c) =>
          (await c.query("SELECT label FROM notes ORDER BY id")).rows.map((r) => r.label),
        );
        expect(pgRowsA).toEqual(["from-pg-template", "alpha-pg"]);
        expect(pgRowsB).toEqual(["from-pg-template", "beta-pg"]);
        expect(pgRowsTpl).toEqual(["from-pg-template"]);

        const sqReadA = new DatabaseSync(sqlitePathA, { readOnly: true });
        expect(sqReadA.prepare("SELECT v FROM kv WHERE k = 'who'").get()).toEqual({
          v: "alpha-sqlite",
        });
        sqReadA.close();

        const sqReadB = new DatabaseSync(sqlitePathB, { readOnly: true });
        expect(sqReadB.prepare("SELECT v FROM kv WHERE k = 'who'").get()).toEqual({
          v: "beta-sqlite",
        });
        sqReadB.close();

        expect(sqlitePrimary.prepare("SELECT v FROM kv WHERE k = 'who'").get()).toBeUndefined();

        expect(
          await withRedisClient(REDIS_TEST_URL, redisDbA, (r) => r.command(["GET", "owner"])),
        ).toBe("alpha-redis");
        expect(
          await withRedisClient(REDIS_TEST_URL, redisDbB, (r) => r.command(["GET", "owner"])),
        ).toBe("beta-redis");
        expect(
          await withRedisClient(REDIS_TEST_URL, 0, (r) =>
            r.command(["GET", `wtlane_primary_${runSuffix}`]),
          ),
        ).toBe("primary-db0-intact");

        // Verify `env`, `exec`, and `status` render state cleanly without creating extra DBs.
        const envA = await runEnv({ worktreePath: wtAlpha, registry: { stateDir } });
        expect(envA.rendered.mergedVars.PG_DB_NAME).toBe(pgDbA);
        expect(envA.rendered.mergedVars.REDIS_DB_INDEX).toBe(String(redisDbA));

        const execA = await prepareExecContext({ worktreePath: wtAlpha, registry: { stateDir } });
        expect(execA.autoUpped).toBe(false);
        expect(execA.childEnv.DATABASE_URL).toBe(dbUrlA);

        const status = await runStatus({ worktreePath: mainDir, registry: { stateDir } });
        expect(status.workspaces).toHaveLength(2);

        // Security audit: registry.json passes assertRegistrySafe() and contains ZERO passwords!
        const parsedReg = await readRegistry({ stateDir });
        expect(() => assertRegistrySafe(parsedReg)).not.toThrow();
        const rawRegistryText = await readFile(path.join(stateDir, "registry.json"), "utf8");
        const pgPassword = new URL(PG_TEST_URL).password;
        if (pgPassword) {
          expect(rawRegistryText).not.toContain(pgPassword);
        }
        const redisPassword = new URL(REDIS_TEST_URL).password;
        if (redisPassword) {
          expect(rawRegistryText).not.toContain(redisPassword);
        }
        expect(rawRegistryText).not.toContain("postgres://");
        expect(rawRegistryText).not.toContain("redis://");

        // Tear down Alpha: verify ONLY Alpha's PG DB, SQLite file, and Redis DB are cleaned;
        // Beta's data and primary DB 0 remain completely intact!
        await runDown({ worktreePath: wtAlpha, registry: { stateDir } });

        const alphaStillInPg = await withPgClient(
          PG_TEST_URL,
          async (c) =>
            (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [pgDbA])).rowCount,
        );
        expect(alphaStillInPg).toBe(0);
        expect(
          await withRedisClient(REDIS_TEST_URL, redisDbA, (r) => r.command(["GET", "owner"])),
        ).toBeNull();
        expect(
          await withRedisClient(REDIS_TEST_URL, redisDbB, (r) => r.command(["GET", "owner"])),
        ).toBe("beta-redis");
        expect(
          await withRedisClient(REDIS_TEST_URL, 0, (r) =>
            r.command(["GET", `wtlane_primary_${runSuffix}`]),
          ),
        ).toBe("primary-db0-intact");

        // Tear down Beta as well.
        await runDown({ worktreePath: wtBeta, registry: { stateDir } });
        const betaStillInPg = await withPgClient(
          PG_TEST_URL,
          async (c) =>
            (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [pgDbB])).rowCount,
        );
        expect(betaStillInPg).toBe(0);
      } finally {
        sqlitePrimary.close();
        await withRedisClient(REDIS_TEST_URL, 0, async (r) => {
          await r.command(["DEL", `wtlane_primary_${runSuffix}`]);
        }).catch(() => {});
      }
    });

    it("drops an active PostgreSQL 16 isolated DB with an open client connection via WITH (FORCE)", async () => {
      const templateUrl = replacePgDb(PG_TEST_URL, templateDbName);
      const { stateDir, worktrees } = await createRepoWithWorktrees(
        `
version = 1
[project]
name = "pg-force-drop"
[ports]
pool = [52000, 52999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
[state.db]
driver = "postgres"
strategy = "template"
template = "${templateDbName}"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
`,
        `DATABASE_URL=${templateUrl}\nWTLANE_PG_ADMIN_URL=${PG_TEST_URL}\n`,
        ["feat/active-conn"],
      );

      const wt = requireDefined(worktrees["feat/active-conn"], "wt active-conn");
      const up = await runUp({ worktreePath: wt, registry: { stateDir } });
      const isolatedDb = requireDefined(up.resources.db?.database, "isolatedDb");

      // Hold a live pg.Client connection open against the isolated database!
      const liveClient = new pg.Client({ connectionString: up.env.DATABASE_URL });
      // Suppress expected termination error event when PG WITH (FORCE) terminates backend.
      liveClient.on("error", () => {});
      await liveClient.connect();
      const ping = await liveClient.query("SELECT current_database() AS db");
      expect(ping.rows[0]?.db).toBe(isolatedDb);

      try {
        // `wtlane down` MUST succeed cleanly via PG 16 `DROP DATABASE ... WITH (FORCE)`!
        const down = await runDown({ worktreePath: wt, registry: { stateDir } });
        expect(down.removed).toBe(true);
        expect(down.tornDownResources.db?.database).toBe(isolatedDb);

        const exists = await withPgClient(
          PG_TEST_URL,
          async (c) =>
            (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [isolatedDb])).rowCount,
        );
        expect(exists).toBe(0);
      } finally {
        await liveClient.end().catch(() => {});
      }
    });

    it("refuses terminating active template DB connections on 55006 by default and succeeds with --force-terminate", async () => {
      const templateUrl = replacePgDb(PG_TEST_URL, templateDbName);
      const { stateDir, worktrees } = await createRepoWithWorktrees(
        `
version = 1
[project]
name = "pg-tpl-55006"
[ports]
pool = [53000, 53999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
[state.db]
driver = "postgres"
strategy = "template"
template = "${templateDbName}"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
`,
        `DATABASE_URL=${templateUrl}\nWTLANE_PG_ADMIN_URL=${PG_TEST_URL}\n`,
        ["feat/tpl-lock"],
      );

      const wt = requireDefined(worktrees["feat/tpl-lock"], "wt tpl-lock");

      // Hold an active client connected to the template database!
      const blocker = new pg.Client({ connectionString: templateUrl });
      blocker.on("error", () => {});
      await blocker.connect();
      await blocker.query("SELECT 1");

      try {
        // 1. Default `up` MUST fail with PG_TEMPLATE_IN_USE (55006) without killing blocker!
        let caught: unknown;
        try {
          await runUp({ worktreePath: wt, registry: { stateDir } });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DriverError);
        expect((caught as DriverError).code).toBe("PG_TEMPLATE_IN_USE");
        expect((caught as DriverError).message).toContain("55006");
        expect((caught as DriverError).message).toContain("--force-terminate");

        // Blocker connection MUST still be alive!
        const stillAlive = await blocker.query("SELECT 1 AS alive");
        expect(stillAlive.rows[0]?.alive).toBe(1);

        // 2. With `forceTerminate: true`, terminates blocker and creates isolated DB cleanly!
        const forcedUp = await runUp({
          worktreePath: wt,
          registry: { stateDir },
          forceTerminate: true,
        });
        expect(forcedUp.resources.db?.database).toMatch(/^wtlane_/);

        // Cleanup
        await runDown({ worktreePath: wt, registry: { stateDir } });
      } finally {
        await blocker.end().catch(() => {});
      }
    });

    it("supports PostgreSQL schema strategy preserving query params and isolating tables per worktree", async () => {
      const schemaBaseUrl = `${replacePgDb(PG_TEST_URL, schemaHostDbName)}?sslmode=disable&connect_timeout=5`;
      const { stateDir, worktrees } = await createRepoWithWorktrees(
        `
version = 1
[project]
name = "pg-schema"
[ports]
pool = [54000, 54999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
[state.db]
driver = "postgres"
strategy = "schema"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
`,
        `DATABASE_URL=${schemaBaseUrl}\nWTLANE_PG_ADMIN_URL=${replacePgDb(PG_TEST_URL, schemaHostDbName)}\n`,
        ["feat/schema-a", "feat/schema-b"],
      );

      const wtA = requireDefined(worktrees["feat/schema-a"], "wtA");
      const wtB = requireDefined(worktrees["feat/schema-b"], "wtB");

      const upA = await runUp({ worktreePath: wtA, registry: { stateDir } });
      const upB = await runUp({ worktreePath: wtB, registry: { stateDir } });

      const schemaA = requireDefined(upA.resources.db?.schema, "schemaA");
      const schemaB = requireDefined(upB.resources.db?.schema, "schemaB");
      const dbUrlA = requireDefined(upA.env.DATABASE_URL, "schema dbUrlA");
      const dbUrlB = requireDefined(upB.env.DATABASE_URL, "schema dbUrlB");

      expect(schemaA).toMatch(/^wtlane_/);
      expect(schemaB).toMatch(/^wtlane_/);
      expect(schemaA).not.toBe(schemaB);

      expect(dbUrlA).toContain("sslmode=disable");
      expect(dbUrlA).toContain("connect_timeout=5");
      expect(dbUrlA).toContain(`options=-csearch_path%3D${schemaA}`);

      try {
        await withPgClient(dbUrlA, async (c) => {
          await c.query("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('from-schema-a');");
        });
        await withPgClient(dbUrlB, async (c) => {
          await c.query("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('from-schema-b');");
        });

        const rowsA = await withPgClient(dbUrlA, async (c) =>
          (await c.query("SELECT v FROM items")).rows.map((r) => r.v),
        );
        const rowsB = await withPgClient(dbUrlB, async (c) =>
          (await c.query("SELECT v FROM items")).rows.map((r) => r.v),
        );
        expect(rowsA).toEqual(["from-schema-a"]);
        expect(rowsB).toEqual(["from-schema-b"]);
      } finally {
        await runDown({ worktreePath: wtA, registry: { stateDir } });
        await runDown({ worktreePath: wtB, registry: { stateDir } });
      }

      // Verify both isolated schemas are dropped while `public.sentinel` remains untouched!
      await withPgClient(replacePgDb(PG_TEST_URL, schemaHostDbName), async (c) => {
        const remaining = await c.query(
          "SELECT schema_name FROM information_schema.schemata WHERE schema_name IN ($1, $2)",
          [schemaA, schemaB],
        );
        expect(remaining.rows).toHaveLength(0);
        const sentinel = await c.query("SELECT v FROM public.sentinel");
        expect(sentinel.rows[0]?.v).toBe("public-untouched");
      });
    });

    it("enforces Redis 7 db_range exhaustion hints, PG rollback on failure, up --reset-state, and down --keep-state", async () => {
      const templateUrl = replacePgDb(PG_TEST_URL, templateDbName);
      const { stateDir, worktrees } = await createRepoWithWorktrees(
        `
version = 1
[project]
name = "lifecycle"
[ports]
pool = [55000, 55999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
[state.db]
driver = "postgres"
strategy = "template"
template = "${templateDbName}"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
db_range = [1, 2]
`,
        `DATABASE_URL=${templateUrl}\nWTLANE_PG_ADMIN_URL=${PG_TEST_URL}\nREDIS_URL=${REDIS_TEST_URL}\n`,
        ["feat/r1", "feat/r2", "feat/r3"],
      );

      const wt1 = requireDefined(worktrees["feat/r1"], "wt1");
      const wt2 = requireDefined(worktrees["feat/r2"], "wt2");
      const wt3 = requireDefined(worktrees["feat/r3"], "wt3");

      const up1 = await runUp({ worktreePath: wt1, registry: { stateDir } });
      const up2 = await runUp({ worktreePath: wt2, registry: { stateDir } });

      try {
        expect(new Set([up1.resources.cache?.db, up2.resources.cache?.db])).toEqual(
          new Set([1, 2]),
        );

        // 3rd worktree hits Redis db_range [1, 2] exhaustion -> hints `wtlane gc` AND rolls back PG DB!
        let exhausted: unknown;
        try {
          await runUp({ worktreePath: wt3, registry: { stateDir } });
        } catch (error) {
          exhausted = error;
        }
        expect(exhausted).toBeInstanceOf(DriverError);
        expect((exhausted as DriverError).code).toBe("REDIS_DB_EXHAUSTED");
        expect((exhausted as DriverError).message).toContain("wtlane gc");

        // Confirm wt3's newly created PG DB was rolled back and not leaked in pg_database.
        const leakedWt3Dbs = await withPgClient(
          PG_TEST_URL,
          async (c) =>
            (
              await c.query(
                "SELECT datname FROM pg_database WHERE datname LIKE 'wtlane_lifecycle_feat_r3_%'",
              )
            ).rows,
        );
        expect(leakedWt3Dbs).toHaveLength(0);

        // Write worktree-specific data into wt1 PG & Redis.
        const db1 = requireDefined(up1.resources.cache?.db, "wt1 redis db");
        const up1DbUrl = requireDefined(up1.env.DATABASE_URL, "up1 DATABASE_URL");
        await withPgClient(up1DbUrl, async (c) => {
          await c.query("INSERT INTO notes (label) VALUES ('before-reset')");
        });
        await withRedisClient(REDIS_TEST_URL, db1, async (r) => {
          await r.command(["SET", "temp_key", "before-reset"]);
        });

        // `up --reset-state` resets PG DB to template AND flushes Redis DB while keeping same lease!
        const resetUp1 = await runUp({
          worktreePath: wt1,
          registry: { stateDir },
          resetState: true,
        });
        const resetDbUrl1 = requireDefined(resetUp1.env.DATABASE_URL, "resetUp1 DATABASE_URL");
        expect(resetUp1.resources.cache?.db).toBe(db1);
        const pgAfterReset = await withPgClient(resetDbUrl1, async (c) =>
          (await c.query("SELECT label FROM notes ORDER BY id")).rows.map((r) => r.label),
        );
        expect(pgAfterReset).toEqual(["from-pg-template"]);
        expect(
          await withRedisClient(REDIS_TEST_URL, db1, (r) => r.command(["GET", "temp_key"])),
        ).toBeNull();

        // Write new data, then `down --keep-state` preserves BOTH PG DB and Redis DB data!
        await withPgClient(resetDbUrl1, async (c) => {
          await c.query("INSERT INTO notes (label) VALUES ('kept-after-down')");
        });
        await withRedisClient(REDIS_TEST_URL, db1, async (r) => {
          await r.command(["SET", "keep_key", "still-here"]);
        });

        const downKeep = await runDown({
          worktreePath: wt1,
          registry: { stateDir },
          keepState: true,
        });
        expect(downKeep.keepState).toBe(true);
        expect(downKeep.keptResources.db?.database).toBe(resetUp1.resources.db?.database);
        expect(downKeep.keptResources.cache?.db).toBe(db1);
        expect(downKeep.tornDownResources).toEqual({});

        const pgStillKept = await withPgClient(resetDbUrl1, async (c) =>
          (await c.query("SELECT label FROM notes ORDER BY id")).rows.map((r) => r.label),
        );
        expect(pgStillKept).toEqual(["from-pg-template", "kept-after-down"]);
        expect(
          await withRedisClient(REDIS_TEST_URL, db1, (r) => r.command(["GET", "keep_key"])),
        ).toBe("still-here");

        // Re-up wt1 and then full `down` to leave zero residue.
        await runUp({ worktreePath: wt1, registry: { stateDir } });
      } finally {
        await runDown({ worktreePath: wt1, registry: { stateDir } }).catch(() => {});
        await runDown({ worktreePath: wt2, registry: { stateDir } }).catch(() => {});
      }
    });

    it("keeps stopped workspace resources and Redis db_index leases across down --keep-state while releasing ports and supporting teardown from stopped", async () => {
      const templateUrl = replacePgDb(PG_TEST_URL, templateDbName);
      // 1-slot port pool in a safe non-ephemeral band proves stopped entries release ports for other worktrees!
      const [singleSlotStart, singleSlotEnd] = await findFreePortBlock(10, {
        rangeStart: 25000,
        rangeEnd: 25999,
        step: 10,
      });
      const { mainDir, stateDir, worktrees } = await createRepoWithWorktrees(
        `
version = 1
[project]
name = "keep-state-lease"
[ports]
pool = [${singleSlotStart}, ${singleSlotEnd}]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
[state.db]
driver = "postgres"
strategy = "template"
template = "${templateDbName}"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
db_range = [1, 4]
`,
        `DATABASE_URL=${templateUrl}\nWTLANE_PG_ADMIN_URL=${PG_TEST_URL}\nREDIS_URL=${REDIS_TEST_URL}\n`,
        ["feat/wt1", "feat/wt2"],
      );

      const { DatabaseSync } = await import("node:sqlite");
      const srcDb = new DatabaseSync(path.join(mainDir, "dev.db"));
      srcDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT);");
      srcDb.close();

      const wt1 = requireDefined(worktrees["feat/wt1"], "wt1");
      const wt2 = requireDefined(worktrees["feat/wt2"], "wt2");

      try {
        // 1. Provision wt1 -> occupies sole port slot 0, PG DB, SQLite, and Redis DB 1.
        const up1 = await runUp({ worktreePath: wt1, registry: { stateDir } });
        const wt1PgDb = requireDefined(up1.resources.db?.database, "wt1 PG db");
        const wt1SqlitePath = requireDefined(up1.resources.local?.path, "wt1 SQLite path");
        const wt1RedisDb = requireDefined(up1.resources.cache?.db, "wt1 Redis db");
        const wt1DbUrl = requireDefined(up1.env.DATABASE_URL, "wt1 DATABASE_URL");

        await withPgClient(wt1DbUrl, async (c) => {
          await c.query("INSERT INTO notes (label) VALUES ('wt1-persisted')");
        });
        const sq1 = new DatabaseSync(wt1SqlitePath);
        sq1.exec("INSERT INTO kv VALUES ('k', 'wt1-sqlite-kept');");
        sq1.close();
        await withRedisClient(REDIS_TEST_URL, wt1RedisDb, async (r) => {
          await r.command(["SET", "lease_guard", "wt1-redis-kept"]);
        });

        // 2. `down --keep-state` on wt1 -> registry retains `state: "stopped"`, clears ports/routes, keeps all 3 resources.
        const downKeep = await runDown({
          worktreePath: wt1,
          registry: { stateDir },
          keepState: true,
        });
        expect(downKeep.workspaceState).toBe("stopped");
        expect(downKeep.releasedSlot).toBe(0);

        const regStopped = await readRegistry({ stateDir });
        const wt1Record = Object.values(regStopped.workspaces).find((w) => w.worktree_path === wt1);
        expect(wt1Record?.state).toBe("stopped");
        expect(wt1Record?.ports).toEqual({});
        expect(wt1Record?.routes).toEqual({});
        expect(wt1Record?.resources.db?.database).toBe(wt1PgDb);
        expect(wt1Record?.resources.local?.path).toBe(wt1SqlitePath);
        expect(wt1Record?.resources.cache?.db).toBe(wt1RedisDb);

        const statusStopped = await runStatus({ worktreePath: mainDir, registry: { stateDir } });
        const wt1Status = statusStopped.workspaces.find((w) => w.slug === up1.slug);
        expect(wt1Status?.health).toBe("stopped");
        expect(wt1Status?.resources.cache?.db).toBe(wt1RedisDb);

        // 3. Provision wt2 while wt1 is stopped:
        //    - wt2 MUST be able to allocate port slot 0 (proving stopped released ports!)
        //    - wt2 MUST NOT steal wt1's reserved Redis db_index!
        const up2 = await runUp({ worktreePath: wt2, registry: { stateDir } });
        expect(up2.slot).toBe(0);
        expect(up2.resources.cache?.db).not.toBe(wt1RedisDb);

        // Clean up wt2 so slot 0 is free again.
        await runDown({ worktreePath: wt2, registry: { stateDir } });

        // 4. Re-run `up` on stopped wt1 -> reuses original slug, PG DB, SQLite, and Redis DB 1, restores `active`.
        const reUp1 = await runUp({ worktreePath: wt1, registry: { stateDir } });
        expect(reUp1.slug).toBe(up1.slug);
        expect(reUp1.resources.db?.database).toBe(wt1PgDb);
        expect(reUp1.resources.local?.path).toBe(wt1SqlitePath);
        expect(reUp1.resources.cache?.db).toBe(wt1RedisDb);
        expect(
          await withRedisClient(REDIS_TEST_URL, wt1RedisDb, (r) =>
            r.command(["GET", "lease_guard"]),
          ),
        ).toBe("wt1-redis-kept");

        // 5. Enter `stopped` once more, then run normal `down` directly on stopped wt1 -> destroys ALL resources & removes entry.
        await runDown({ worktreePath: wt1, registry: { stateDir }, keepState: true });
        const finalDown = await runDown({ worktreePath: wt1, registry: { stateDir } });
        expect(finalDown.removed).toBe(true);
        expect(finalDown.workspaceState).toBe("removed");
        expect(finalDown.tornDownResources.db?.database).toBe(wt1PgDb);
        expect(finalDown.tornDownResources.local?.path).toBe(wt1SqlitePath);
        expect(finalDown.tornDownResources.cache?.db).toBe(wt1RedisDb);

        const pgRemaining = await withPgClient(
          PG_TEST_URL,
          async (c) =>
            (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [wt1PgDb])).rowCount,
        );
        expect(pgRemaining).toBe(0);
        await expect(access(wt1SqlitePath)).rejects.toThrow();
        expect(
          await withRedisClient(REDIS_TEST_URL, wt1RedisDb, (r) =>
            r.command(["GET", "lease_guard"]),
          ),
        ).toBeNull();
        const finalReg = await readRegistry({ stateDir });
        expect(Object.keys(finalReg.workspaces)).toHaveLength(0);
      } finally {
        await runDown({ worktreePath: wt1, registry: { stateDir } }).catch(() => {});
        await runDown({ worktreePath: wt2, registry: { stateDir } }).catch(() => {});
      }
    });
  },
);
