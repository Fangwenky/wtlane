import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { restoreLaneSnapshot, runDown, runUp, saveLaneSnapshot } from "../../src/core/index.js";
import { createDefaultProxyManager } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

const PG_TEST_URL = process.env.WTLANE_TEST_POSTGRES_URL?.trim() || "";
const REQUIRE_CONTAINERS = process.env.WTLANE_REQUIRE_CONTAINER_TESTS === "1";
const HAS_POSTGRES = PG_TEST_URL.length > 0;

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

if (REQUIRE_CONTAINERS && !HAS_POSTGRES) {
  describe("Real PostgreSQL 16 schema-mode snapshot integration (required in CI)", () => {
    it("requires WTLANE_TEST_POSTGRES_URL to be set", () => {
      throw new Error(
        "WTLANE_REQUIRE_CONTAINER_TESTS=1 is set, but WTLANE_TEST_POSTGRES_URL is missing!",
      );
    });
  });
}

describe.skipIf(!HAS_POSTGRES)(
  "Real PostgreSQL 16 schema-mode wtlane snap save/restore integration",
  () => {
    const tempDirs: string[] = [];
    const runSuffix = Math.random().toString(16).slice(2, 8);
    const schemaHostDbName = `wtlane_snap_sch_${runSuffix}`;
    const noopProxy = createDefaultProxyManager();

    beforeAll(async () => {
      await withPgClient(PG_TEST_URL, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${schemaHostDbName}" WITH (FORCE)`);
        await client.query(`CREATE DATABASE "${schemaHostDbName}"`);
      });

      await withPgClient(replacePgDb(PG_TEST_URL, schemaHostDbName), async (client) => {
        await client.query(
          "CREATE TABLE public.sentinel (v TEXT NOT NULL); INSERT INTO public.sentinel (v) VALUES ('public-untouched');",
        );
      });
    });

    afterAll(async () => {
      await withPgClient(PG_TEST_URL, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${schemaHostDbName}" WITH (FORCE)`);
      });
    });

    afterEach(async () => {
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
    });

    async function makeTempDir(prefix: string): Promise<string> {
      const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
      tempDirs.push(dir);
      return realpath(dir);
    }

    it("provisions schema lane, saves snapshot via real pg_dump, restores after DROP TABLE and after DROP SCHEMA CASCADE via real pg_restore", {
      timeout: 60_000,
    }, async () => {
      const root = await makeTempDir("wtlane-pg16-schema-snap-");
      const stateDir = await makeTempDir("wtlane-pg16-schema-state-");
      const configDir = await makeTempDir("wtlane-pg16-schema-cfg-");
      const mainDir = path.join(root, "main");
      const linkedWt = path.join(root, "wt-schema-snap");
      await mkdir(mainDir, { recursive: true });

      const hostDbUrl = replacePgDb(PG_TEST_URL, schemaHostDbName);
      await git(mainDir, ["init", "-b", "main"]);
      await writeFile(
        path.join(mainDir, "wtlane.toml"),
        `
version = 1
[project]
name = "pg16-schema-snap"
[ports]
pool = [56000, 56999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
[proxy]
mode = "off"
[state.db]
driver = "postgres"
strategy = "schema"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
`,
        "utf8",
      );
      await writeFile(
        path.join(mainDir, ".env"),
        `DATABASE_URL=${hostDbUrl}\nWTLANE_PG_ADMIN_URL=${hostDbUrl}\n`,
        "utf8",
      );
      await git(mainDir, ["add", "wtlane.toml", ".env"]);
      await git(mainDir, ["commit", "-m", "init"]);
      await git(mainDir, ["worktree", "add", "-b", "feat/schema-snap", linkedWt]);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };

      const up = await runUp({
        worktreePath: linkedWt,
        env,
        registry: { stateDir, env },
        configDir,
        proxyManager: noopProxy,
        noProxy: true,
        skipBootstrap: true,
      });

      const targetSchema = requireDefined(up.resources.db?.schema, "targetSchema");
      const laneDbUrl = requireDefined(up.env.DATABASE_URL, "lane DATABASE_URL");
      expect(targetSchema).toMatch(/^wtlane_/);

      try {
        // 1. Create schema tables, constraint, and seed data inside the isolated lane schema
        await withPgClient(laneDbUrl, async (c) => {
          await c.query(`
              CREATE TABLE notes (
                id SERIAL PRIMARY KEY,
                title TEXT NOT NULL UNIQUE,
                body TEXT NOT NULL
              );
              INSERT INTO notes (title, body) VALUES
                ('alpha', 'first-row'),
                ('beta', 'second-row');
            `);
        });

        // 2. Save real PostgreSQL 16 schema snapshot (uses real pg_dump -Fc --schema <targetSchema>)
        const saved = await saveLaneSnapshot({
          worktreePath: linkedWt,
          name: "pg16-good",
          kind: "manual",
          env,
          registry: { stateDir, env },
          configDir,
        });
        expect(saved.skipped).toBe(false);
        expect(saved.snapshot?.name).toBe("pg16-good");
        expect(saved.snapshot?.drivers[0]?.strategy).toBe("pg-schema");
        expect(saved.snapshot?.drivers[0]?.target_schema).toBe(targetSchema);
        expect(saved.snapshot?.drivers[0]?.size_bytes).toBeGreaterThan(0);

        // 3. Simulate destructive migration: DROP TABLE notes + add bad table
        await withPgClient(laneDbUrl, async (c) => {
          await c.query("DROP TABLE notes;");
          await c.query("CREATE TABLE broken_migration (id INT);");
        });

        // 4. Restore snapshot via real pg_restore --schema <targetSchema> (with pre-restore safety snap)
        const restored = await restoreLaneSnapshot({
          worktreePath: linkedWt,
          target: "pg16-good",
          env,
          registry: { stateDir, env },
          configDir,
        });
        expect(restored.restored.name).toBe("pg16-good");
        expect(restored.safetySnapshot?.trigger).toBe("pre_restore");

        // 5. Verify 100% full restoration of table + rows, removal of bad table, and zero leftover wtlane_old_* schemas
        await withPgClient(laneDbUrl, async (c) => {
          const rows = await c.query("SELECT title, body FROM notes ORDER BY id");
          expect(rows.rows).toEqual([
            { title: "alpha", body: "first-row" },
            { title: "beta", body: "second-row" },
          ]);
          const brokenExists = await c.query("SELECT to_regclass('broken_migration') AS reg");
          expect(brokenExists.rows[0]?.reg).toBeNull();
        });

        await withPgClient(hostDbUrl, async (c) => {
          const leftoverOld = await c.query(
            "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'wtlane_old_%'",
          );
          expect(leftoverOld.rows).toEqual([]);
          const sentinel = await c.query("SELECT v FROM public.sentinel");
          expect(sentinel.rows[0]?.v).toBe("public-untouched");
        });

        // 6. Simulate catastrophic migration that dropped the entire lane schema, then restore!
        await withPgClient(hostDbUrl, async (c) => {
          await c.query(`DROP SCHEMA "${targetSchema}" CASCADE`);
        });

        const recovered = await restoreLaneSnapshot({
          worktreePath: linkedWt,
          target: "pg16-good",
          skipSafetySnapshot: true,
          env,
          registry: { stateDir, env },
          configDir,
        });
        expect(recovered.restored.name).toBe("pg16-good");

        await withPgClient(laneDbUrl, async (c) => {
          const rows = await c.query("SELECT title, body FROM notes ORDER BY id");
          expect(rows.rows).toEqual([
            { title: "alpha", body: "first-row" },
            { title: "beta", body: "second-row" },
          ]);
        });
      } finally {
        await runDown({
          worktreePath: linkedWt,
          env,
          registry: { stateDir, env },
          configDir,
          proxyManager: noopProxy,
        });
      }
    });
  },
);
