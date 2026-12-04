import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseWtlaneConfig } from "../../src/config/index.js";
import {
  createEmptyRegistry,
  prepareExecContext,
  readRegistry,
  runDown,
  runUp,
} from "../../src/core/index.js";
import {
  type ComposeCommandRunner,
  DockerComposeDriver,
  type DriverContext,
  DriverRegistry,
  type PostgresClientLike,
  PostgresDriver,
  type RedisClientLike,
  RedisDriver,
  SqliteDriver,
} from "../../src/drivers/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

describe("P0-2: ctx.isPrimary guard protects primary worktree state on up/exec/down", () => {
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

  it("skips external mutation on all 4 drivers when ctx.isPrimary === true (provision, reset, teardown)", async () => {
    const root = await makeTempDir("wtlane-primary-drivers-");
    const primaryDbPath = path.join(root, "dev.db");
    await writeFile(primaryDbPath, "primary-sqlite-content", "utf8");
    await writeFile(
      path.join(root, "docker-compose.yml"),
      'services:\n  cache:\n    image: redis:7\n    ports:\n      - "6379:6379"\n',
      "utf8",
    );

    let pgCalled = false;
    const pgClient: PostgresClientLike = {
      connect: async () => {
        pgCalled = true;
      },
      query: async () => {
        pgCalled = true;
        return { rows: [], rowCount: 0 };
      },
      end: async () => {},
    };
    let redisCalled = false;
    const redisClient: RedisClientLike = {
      connect: async () => {
        redisCalled = true;
      },
      ping: async () => {
        redisCalled = true;
        return "PONG";
      },
      select: async () => {
        redisCalled = true;
        return "OK";
      },
      flushdb: async () => {
        redisCalled = true;
        return "OK";
      },
      close: async () => {},
    };
    let composeCalled = false;
    const composeRunner: ComposeCommandRunner = async () => {
      composeCalled = true;
      return { stdout: "", stderr: "" };
    };

    const pgDriver = new PostgresDriver({ clientFactory: () => pgClient });
    const sqliteDriver = new SqliteDriver();
    const redisDriver = new RedisDriver({ clientFactory: () => redisClient });
    const composeDriver = new DockerComposeDriver({ runner: composeRunner });

    const baseCtx: DriverContext = {
      projectName: "primary-app",
      workspaceId: "a".repeat(64),
      slug: "main",
      slot: 0,
      worktreePath: root,
      primaryWorktreePath: root,
      repoCommonDir: path.join(root, ".git"),
      isPrimary: true,
      ports: { cache: 14000 },
      baseVars: {
        DATABASE_URL: "postgres://dev:pw@127.0.0.1:5432/main_db",
        REDIS_URL: "redis://127.0.0.1:6379/0",
        SQLITE_URL: "file:./dev.db",
        COMPOSE_PROJECT_NAME: "primary_stack",
      },
      hostEnv: {},
      registry: createEmptyRegistry(),
    };

    const parsed = parseWtlaneConfig(`
version = 1
[project]
name = "primary-app"
[ports.services]
cache = 0
[state.pg]
driver = "postgres"
strategy = "template"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
url_env = "SQLITE_URL"
[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
`);

    const pgCfg = parsed.state.pg;
    const sqliteCfg = parsed.state.local;
    const redisCfg = parsed.state.cache;
    const composeCfg = parsed.state.infra;
    if (
      pgCfg?.driver !== "postgres" ||
      sqliteCfg?.driver !== "sqlite" ||
      redisCfg?.driver !== "redis" ||
      composeCfg?.driver !== "docker-compose"
    ) {
      throw new Error("Expected all 4 state drivers");
    }

    // 1. Postgres: preserves primary DB URL, zero client calls on provision/reset/teardown
    const pgRes = await pgDriver.provision("pg", pgCfg, baseCtx);
    expect(pgRes.created).toBe(false);
    expect(pgRes.meta.database).toBe("main_db");
    expect(pgRes.templateVars.url).toBe("postgres://dev:pw@127.0.0.1:5432/main_db");
    await pgDriver.reset("pg", pgCfg, pgRes.meta, baseCtx);
    await pgDriver.teardown("pg", pgCfg, pgRes.meta, baseCtx);
    expect(pgCalled).toBe(false);

    // 2. SQLite: preserves primary dev.db untouched, never creates .wtlane/dev.db or deletes dev.db
    const sqliteRes = await sqliteDriver.provision("local", sqliteCfg, baseCtx);
    expect(sqliteRes.created).toBe(false);
    expect(sqliteRes.meta.path).toBe(primaryDbPath);
    await expect(access(path.join(root, ".wtlane", "dev.db"))).rejects.toThrow();
    await sqliteDriver.reset("local", sqliteCfg, sqliteRes.meta, baseCtx);
    await sqliteDriver.teardown("local", sqliteCfg, sqliteRes.meta, baseCtx);
    expect(await readFile(primaryDbPath, "utf8")).toBe("primary-sqlite-content");

    // 3. Redis: stays on DB 0, zero client calls on provision/reset/teardown
    const redisRes = await redisDriver.provision("cache", redisCfg, baseCtx);
    expect(redisRes.created).toBe(false);
    expect(redisRes.meta.db).toBe(0);
    expect(redisRes.templateVars.url).toBe("redis://127.0.0.1:6379/0");
    await redisDriver.reset("cache", redisCfg, redisRes.meta, baseCtx);
    await redisDriver.teardown("cache", redisCfg, redisRes.meta, baseCtx);
    expect(redisCalled).toBe(false);

    // 4. Docker Compose: keeps primary project name, never writes override or runs docker
    const composeRes = await composeDriver.provision("infra", composeCfg, baseCtx);
    expect(composeRes.created).toBe(false);
    expect(composeRes.meta.project_name).toBe("primary_stack");
    await expect(access(path.join(root, ".wtlane"))).rejects.toThrow();
    await composeDriver.reset("infra", composeCfg, composeRes.meta, baseCtx);
    await composeDriver.teardown("infra", composeCfg, composeRes.meta, baseCtx);
    expect(composeCalled).toBe(false);
  });

  it("preserves primary state in orchestrator runUp/prepareExecContext/runDown while strictly isolating linked worktrees", async () => {
    const root = await makeTempDir("wtlane-primary-orch-");
    const stateDir = await makeTempDir("wtlane-primary-orch-state-");
    const mainDir = path.join(root, "main");
    const linkedDir = path.join(root, "linked");
    await mkdir(mainDir, { recursive: true });

    await git(mainDir, ["init", "-b", "main"]);
    const { DatabaseSync } = await import("node:sqlite");
    const srcDb = new DatabaseSync(path.join(mainDir, "dev.db"));
    srcDb.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('primary-row');");
    srcDb.close();

    await writeFile(
      path.join(mainDir, ".env"),
      [
        "DATABASE_URL=postgres://dev:secret@127.0.0.1:5432/primary_db",
        "REDIS_URL=redis://127.0.0.1:6379/0",
        "SQLITE_URL=file:./dev.db",
        "COMPOSE_PROJECT_NAME=primary_compose_proj",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(mainDir, "docker-compose.yml"),
      'services:\n  cache:\n    image: redis:7\n    ports:\n      - "6379:6379"\n',
      "utf8",
    );
    await writeFile(
      path.join(mainDir, "wtlane.toml"),
      `
version = 1
[project]
name = "guard-demo"
[ports]
pool = [57100, 57199]
slot_size = 10
[ports.services]
web = 0
cache = 1
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
protect_main_db = true
[env.vars]
PORT = "{{ports.web}}"
DATABASE_URL = "{{state.pg.url}}"
REDIS_URL = "{{state.cache.url}}"
SQLITE_URL = "{{state.local.url}}"
[state.pg]
driver = "postgres"
strategy = "template"
[state.local]
driver = "sqlite"
mode = "copy"
source = "dev.db"
target = ".wtlane/dev.db"
url_env = "SQLITE_URL"
[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
db_range = [1, 5]
[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
[[state.infra.services.cache.ports]]
container = 6379
port_ref = "cache"
[proxy]
mode = "off"
`,
      "utf8",
    );
    await git(mainDir, ["add", "."]);
    await git(mainDir, ["commit", "-m", "init"]);
    await git(mainDir, ["worktree", "add", "-b", "feat/linked", linkedDir]);

    const pgSql: string[] = [];
    const redisSelects: number[] = [];
    const redisFlushes: number[] = [];
    const composeCalls: Array<readonly string[]> = [];

    const driverRegistry = new DriverRegistry()
      .register(
        new PostgresDriver({
          clientFactory: () => ({
            connect: async () => {},
            query: async (sql: string) => {
              pgSql.push(sql);
              if (sql === "SHOW server_version_num") {
                return { rows: [{ server_version_num: "160004" }], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            },
            end: async () => {},
          }),
        }),
      )
      .register(new SqliteDriver())
      .register(
        new RedisDriver({
          clientFactory: () => ({
            connect: async () => {},
            ping: async () => "PONG",
            select: async (db: number) => {
              redisSelects.push(db);
              return "OK";
            },
            flushdb: async () => {
              redisFlushes.push(redisSelects[redisSelects.length - 1] ?? -1);
              return "OK";
            },
            close: async () => {},
          }),
        }),
      )
      .register(
        new DockerComposeDriver({
          runner: async (_cmd, args) => {
            composeCalls.push(args);
            if (args[0] === "compose" && args[1] === "version") {
              return { stdout: "v2.29.1\n", stderr: "" };
            }
            return { stdout: "", stderr: "" };
          },
        }),
      );

    // 1. Primary worktree `up`: allocates ports, skips state isolation, keeps primary URLs & DB 0
    const primaryUp = await runUp({
      worktreePath: mainDir,
      registry: { stateDir },
      driverRegistry,
      noProxy: true,
    });
    expect(primaryUp.ports.web).toBeGreaterThanOrEqual(57100);
    expect(primaryUp.resources).toEqual({});
    expect(primaryUp.env.DATABASE_URL).toBe("postgres://dev:secret@127.0.0.1:5432/primary_db");
    expect(primaryUp.env.REDIS_URL).toBe("redis://127.0.0.1:6379/0");
    expect(primaryUp.env.SQLITE_URL).toBe("file:./dev.db");
    expect(primaryUp.env.COMPOSE_PROJECT_NAME).toBe("primary_compose_proj");
    expect(pgSql).toEqual([]);
    expect(redisSelects).toEqual([]);
    expect(composeCalls).toEqual([]);
    await expect(access(path.join(mainDir, ".wtlane", "dev.db"))).rejects.toThrow();

    // `prepareExecContext` on primary preserves primary DB URLs
    const primaryExec = await prepareExecContext({
      worktreePath: mainDir,
      registry: { stateDir },
      driverRegistry,
    });
    expect(primaryExec.childEnv.DATABASE_URL).toBe(
      "postgres://dev:secret@127.0.0.1:5432/primary_db",
    );
    expect(primaryExec.childEnv.REDIS_URL).toBe("redis://127.0.0.1:6379/0");

    // 2. Linked worktree `up`: strictly isolates Postgres, SQLite, Redis (gets DB 1 since primary didn't steal it!), and Compose
    const linkedUp = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
      driverRegistry,
      noProxy: true,
    });
    expect(linkedUp.resources.pg?.database).toMatch(/^wtlane_/);
    expect(linkedUp.resources.local?.path).toBe(path.join(linkedDir, ".wtlane", "dev.db"));
    expect(linkedUp.resources.cache?.db).toBe(1);
    expect(linkedUp.resources.infra?.project_name).toMatch(/^wtlane_/);
    expect(pgSql.some((s) => s.includes("CREATE DATABASE"))).toBe(true);
    expect(redisSelects).toEqual([1]);
    expect(composeCalls.some((a) => a.includes("up"))).toBe(true);

    // 3. Primary worktree `down`: cleans registry/env only, NEVER drops/flushes/deletes primary state
    pgSql.length = 0;
    redisFlushes.length = 0;
    composeCalls.length = 0;
    const primaryDown = await runDown({
      worktreePath: mainDir,
      registry: { stateDir },
      driverRegistry,
    });
    expect(primaryDown.removed).toBe(true);
    expect(primaryDown.tornDownResources).toEqual({});
    expect(pgSql).toEqual([]);
    expect(redisFlushes).toEqual([]);
    expect(composeCalls).toEqual([]);
    // Primary dev.db is completely untouched!
    await expect(access(path.join(mainDir, "dev.db"))).resolves.toBeUndefined();

    // Linked workspace entry is still intact in registry
    const regAfterPrimaryDown = await readRegistry({ stateDir });
    expect(Object.keys(regAfterPrimaryDown.workspaces)).toHaveLength(1);
  });
});
