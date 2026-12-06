import { execFile } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/program.js";
import { loadWtlaneConfig } from "../../src/config/loader.js";
import { runGc } from "../../src/core/gc.js";
import { runDown, runUp } from "../../src/core/orchestrator.js";
import { readRegistry, updateRegistry } from "../../src/core/registry.js";
import {
  assertPgSnapDbAllowed,
  cleanupOrphanPgSnapshotDbs,
  cleanupWorkspaceSnapshots,
  deleteLaneSnapshot,
  listLaneSnapshots,
  listWorkspaceSnapshotsReadOnly,
  restoreLaneSnapshot,
  saveLaneSnapshot,
} from "../../src/core/snapshot.js";
import { detectWorktree } from "../../src/core/worktree.js";
import type {
  PgToolRunner,
  PostgresClientFactory,
  PostgresClientLike,
} from "../../src/drivers/postgres.js";
import { backupSqliteDatabaseSafe } from "../../src/drivers/sqlite.js";
import { createDefaultProxyManager } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const noopProxy = createDefaultProxyManager();

function createSqliteDb(filePath: string, initialValue: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, val TEXT NOT NULL);");
    db.exec("DELETE FROM items;");
    db.prepare("INSERT INTO items (val) VALUES (?)").run(initialValue);
  } finally {
    db.close();
  }
}

function readSqliteItems(filePath: string): string[] {
  const db = new DatabaseSync(filePath);
  try {
    const rows = db.prepare("SELECT val FROM items ORDER BY id").all() as Array<{ val: string }>;
    return rows.map((r) => r.val);
  } finally {
    db.close();
  }
}

function updateSqliteItems(filePath: string, value: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec("DELETE FROM items;");
    db.prepare("INSERT INTO items (val) VALUES (?)").run(value);
  } finally {
    db.close();
  }
}

async function setupSqliteRepoFixture(): Promise<{
  readonly rootDir: string;
  readonly primaryWt: string;
  readonly linkedWt: string;
  readonly stateDir: string;
  readonly configDir: string;
  readonly primaryDbPath: string;
  readonly env: NodeJS.ProcessEnv;
}> {
  const rootDir = await makeTempDir("wtlane-m3-snap-");
  const primaryWt = path.join(rootDir, "repo");
  const linkedWt = path.join(rootDir, "repo-feat");
  const stateDir = path.join(rootDir, "state");
  const configDir = path.join(rootDir, "config");

  await mkdir(primaryWt, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(configDir, { recursive: true });

  await execFileAsync("git", ["init", "-b", "main"], { cwd: primaryWt });
  await execFileAsync("git", ["config", "user.email", "test@wtlane.dev"], { cwd: primaryWt });
  await execFileAsync("git", ["config", "user.name", "wtlane-test"], { cwd: primaryWt });

  await mkdir(path.join(primaryWt, "data"), { recursive: true });
  const primaryDbPath = path.join(primaryWt, "data", "app.sqlite");
  createSqliteDb(primaryDbPath, "primary-v1");

  const configToml = [
    "version = 1",
    "[project]",
    'name = "snap-demo"',
    "[ports]",
    "pool = [17100, 17999]",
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
  ].join("\n");

  await writeFile(path.join(primaryWt, "wtlane.toml"), configToml, "utf8");
  await writeFile(path.join(primaryWt, ".gitignore"), ".wtlane/\n", "utf8");
  await execFileAsync("git", ["add", "wtlane.toml", ".gitignore", "data/app.sqlite"], {
    cwd: primaryWt,
  });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: primaryWt });
  await execFileAsync("git", ["worktree", "add", linkedWt, "-b", "feat/snap"], { cwd: primaryWt });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WTLANE_STATE_DIR: stateDir,
    WTLANE_CONFIG_DIR: configDir,
  };

  await runUp({
    worktreePath: linkedWt,
    env,
    registry: { stateDir, env },
    configDir,
    proxyManager: noopProxy,
    noProxy: true,
    skipBootstrap: true,
  });

  return { rootDir, primaryWt, linkedWt, stateDir, configDir, primaryDbPath, env };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M3 — Database Time Machine (wtlane snap)", () => {
  it("saves, lists, restores (with sidecar cleanup & pre-restore safety snap), and deletes SQLite snapshots without touching primary DB", async () => {
    const fx = await setupSqliteRepoFixture();
    const linkedDbPath = path.join(fx.linkedWt, ".wtlane", "app.sqlite");
    expect(readSqliteItems(linkedDbPath)).toEqual(["primary-v1"]);

    // Mutate linked DB and save a named manual snapshot
    updateSqliteItems(linkedDbPath, "feature-state-1");
    const saved = await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      name: "before-migration",
      kind: "manual",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    expect(saved.skipped).toBe(false);
    expect(saved.snapshot?.name).toBe("before-migration");
    expect(saved.snapshot?.kind).toBe("manual");
    expect(saved.snapshot?.drivers).toHaveLength(1);

    // Verify 0o700 directory & 0o600 metadata permissions in $WTLANE_STATE_DIR
    const wtInfo = await detectWorktree(fx.linkedWt);
    const snapDir = path.join(fx.stateDir, "workspaces", wtInfo.workspaceId, "snapshots");
    const dirStat = await lstat(snapDir);
    expect(dirStat.mode & 0o777).toBe(0o700);
    const indexStat = await lstat(path.join(snapDir, "index.json"));
    expect(indexStat.mode & 0o777).toBe(0o600);

    // Mutate linked DB again AND plant stale WAL/SHM/journal sidecars
    updateSqliteItems(linkedDbPath, "broken-migration-state");
    await writeFile(`${linkedDbPath}-wal`, "corrupt-wal-bytes", "utf8");
    await writeFile(`${linkedDbPath}-shm`, "corrupt-shm-bytes", "utf8");
    await writeFile(`${linkedDbPath}-journal`, "corrupt-journal-bytes", "utf8");

    // Restore named snapshot -> should auto-save a pre_restore safety snapshot first AND clean sidecars
    const restored = await restoreLaneSnapshot({
      worktreePath: fx.linkedWt,
      target: "before-migration",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    expect(restored.restored.name).toBe("before-migration");
    expect(restored.safetySnapshot).toBeDefined();
    expect(restored.safetySnapshot?.trigger).toBe("pre_restore");
    expect(readSqliteItems(linkedDbPath)).toEqual(["feature-state-1"]);

    // Verify primary DB was NEVER modified
    expect(readSqliteItems(fx.primaryDbPath)).toEqual(["primary-v1"]);

    // Undo the restore using the automatically captured pre_restore safety snapshot!
    const undone = await restoreLaneSnapshot({
      worktreePath: fx.linkedWt,
      target: restored.safetySnapshot?.id,
      skipSafetySnapshot: true,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    expect(undone.restored.id).toBe(restored.safetySnapshot?.id);
    expect(readSqliteItems(linkedDbPath)).toEqual(["broken-migration-state"]);

    // List and delete snapshot cleanly
    const listed = await listLaneSnapshots({
      worktreePath: fx.linkedWt,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
    });
    expect(listed.snapshots.length).toBeGreaterThanOrEqual(2);

    const deleted = await deleteLaneSnapshot({
      worktreePath: fx.linkedWt,
      target: "before-migration",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
    });
    expect(deleted.deleted.name).toBe("before-migration");

    const afterDelete = await listLaneSnapshots({
      worktreePath: fx.linkedWt,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
    });
    expect(afterDelete.snapshots.some((s) => s.name === "before-migration")).toBe(false);
  });

  it("retains strictly <= 3 rolling auto snapshots without ever deleting manual snapshots", async () => {
    const fx = await setupSqliteRepoFixture();
    const linkedDbPath = path.join(fx.linkedWt, ".wtlane", "app.sqlite");

    // Save 2 manual snapshots first
    await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      name: "manual-keep-1",
      kind: "manual",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      name: "manual-keep-2",
      kind: "manual",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });

    // Save 5 rolling auto snapshots -> oldest 2 must be pruned, manual snapshots untouched
    for (let i = 1; i <= 5; i++) {
      updateSqliteItems(linkedDbPath, `auto-${i}`);
      await saveLaneSnapshot({
        worktreePath: fx.linkedWt,
        name: `auto-snap-${i}`,
        kind: "auto",
        trigger: "pre_migrate",
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
        configDir: fx.configDir,
      });
    }

    const listed = await listLaneSnapshots({
      worktreePath: fx.linkedWt,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
    });
    const manualSnaps = listed.snapshots.filter((s) => s.kind === "manual");
    const autoSnaps = listed.snapshots.filter((s) => s.kind === "auto");

    expect(manualSnaps.map((s) => s.name).sort()).toEqual(["manual-keep-1", "manual-keep-2"]);
    expect(autoSnaps).toHaveLength(3);
    expect(autoSnaps.map((s) => s.name)).toContain("auto-snap-5");
    expect(autoSnaps.map((s) => s.name)).not.toContain("auto-snap-1");
    expect(autoSnaps.map((s) => s.name)).not.toContain("auto-snap-2");
  });

  it("automatically saves a pre-reset safety snapshot during runUp({ resetState: true })", async () => {
    const fx = await setupSqliteRepoFixture();
    const linkedDbPath = path.join(fx.linkedWt, ".wtlane", "app.sqlite");
    updateSqliteItems(linkedDbPath, "unsaved-work-before-reset");

    await runUp({
      worktreePath: fx.linkedWt,
      resetState: true,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
      proxyManager: noopProxy,
      noProxy: true,
      skipBootstrap: true,
    });

    // Reset recreated fresh copy of primary DB
    expect(readSqliteItems(linkedDbPath)).toEqual(["primary-v1"]);

    // Safety snapshot exists and can undo the reset!
    const listed = await listLaneSnapshots({
      worktreePath: fx.linkedWt,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
    });
    const safety = listed.snapshots.find((s) => s.trigger === "pre_reset");
    expect(safety).toBeDefined();

    await restoreLaneSnapshot({
      worktreePath: fx.linkedWt,
      target: safety?.id,
      skipSafetySnapshot: true,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    expect(readSqliteItems(linkedDbPath)).toEqual(["unsaved-work-before-reset"]);
  });

  it("hard-blocks save/restore/delete on primary worktree (PRIMARY_LANE_FORBIDDEN) and rejects invalid names / symlinked snapshots dir", async () => {
    const fx = await setupSqliteRepoFixture();

    await expect(
      saveLaneSnapshot({
        worktreePath: fx.primaryWt,
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
      }),
    ).rejects.toThrow(/PRIMARY_LANE_FORBIDDEN|primary/i);

    await expect(
      restoreLaneSnapshot({
        worktreePath: fx.primaryWt,
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
      }),
    ).rejects.toThrow(/PRIMARY_LANE_FORBIDDEN|primary/i);

    // Primary lane forbidden via CLI --json
    let out = "";
    let code = 0;
    await runCli(["node", "wtlane", "snap", "save", "--worktree", fx.primaryWt, "--json"], {
      env: fx.env,
      stdout: (s) => {
        out += s;
      },
      onExitCode: (c) => {
        code = c;
      },
    });
    expect(code).not.toBe(0);
    const parsed = JSON.parse(out) as { ok: boolean; error: { code: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("PRIMARY_LANE_FORBIDDEN");

    // Path traversal / SQL injection snapshot name rejected
    for (const badName of ["../escape", "bad; DROP TABLE x;", "has space", "ctrl\u0007name"]) {
      await expect(
        saveLaneSnapshot({
          worktreePath: fx.linkedWt,
          name: badName,
          env: fx.env,
          registry: { stateDir: fx.stateDir, env: fx.env },
        }),
      ).rejects.toThrow(/invalid|Invalid/i);
    }

    // Symlinked snapshots/ dir rejected fail-closed
    const wtInfo = await detectWorktree(fx.linkedWt);
    const wsDir = path.join(fx.stateDir, "workspaces", wtInfo.workspaceId);
    const outsideDir = path.join(fx.rootDir, "outside-snaps");
    await mkdir(outsideDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });
    await rm(path.join(wsDir, "snapshots"), { recursive: true, force: true });
    await symlink(outsideDir, path.join(wsDir, "snapshots"));

    await expect(
      saveLaneSnapshot({
        worktreePath: fx.linkedWt,
        name: "safe-name",
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
      }),
    ).rejects.toThrow(/symlink|symbolic link|security|escape/i);
  });

  it("cleans workspace snapshot files on runDown and runs CLI snap save/list/restore/delete end-to-end", async () => {
    const fx = await setupSqliteRepoFixture();
    const wtInfo = await detectWorktree(fx.linkedWt);
    const snapDir = path.join(fx.stateDir, "workspaces", wtInfo.workspaceId, "snapshots");

    let saveOut = "";
    let saveErr = "";
    let saveCode = -1;
    await runCli(["node", "wtlane", "snap", "save", "cli-snap", "--worktree", fx.linkedWt], {
      env: { ...fx.env, NO_COLOR: "1" },
      stdout: (s) => {
        saveOut += s;
      },
      stderr: (s) => {
        saveErr += s;
      },
      onExitCode: (c) => {
        saveCode = c;
      },
    });
    expect(saveCode).toBe(0);
    expect(saveErr + saveOut).toContain("cli-snap");
    expect(saveErr + saveOut).not.toContain("!");

    await expect(access(path.join(snapDir, "index.json"))).resolves.toBeUndefined();

    // Teardown with runDown removes snapshots/ directory cleanly
    await runDown({
      worktreePath: fx.linkedWt,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
      proxyManager: noopProxy,
    });
    await expect(access(snapDir)).rejects.toThrow();
  });

  it("handles Postgres template 2-phase atomic swap, PG < 13 safety (no WITH FORCE), >500MB auto-skip, and orphan wtlane_snap_* GC", async () => {
    const rootDir = await makeTempDir("wtlane-m3-pg-");
    const primaryWt = path.join(rootDir, "repo");
    const linkedWt = path.join(rootDir, "repo-pg");
    const stateDir = path.join(rootDir, "state");
    const configDir = path.join(rootDir, "config");

    await mkdir(primaryWt, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.email", "test@wtlane.dev"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.name", "wtlane-test"], { cwd: primaryWt });
    const configPath = path.join(primaryWt, "wtlane.toml");
    await writeFile(
      configPath,
      [
        "version = 1",
        "[project]",
        'name = "pg-demo"',
        "[env]",
        'output_mode = "none"',
        "[proxy]",
        'mode = "off"',
        "[state.db]",
        'driver = "postgres"',
        'strategy = "template"',
        'prefix = "wtlane_"',
        'url_env = "DATABASE_URL"',
        "",
      ].join("\n"),
      "utf8",
    );
    await execFileAsync("git", ["add", "wtlane.toml"], { cwd: primaryWt });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: primaryWt });
    await execFileAsync("git", ["worktree", "add", linkedWt, "-b", "feat/pg"], { cwd: primaryWt });

    const wtInfo = await detectWorktree(linkedWt);
    const loadedCfg = await loadWtlaneConfig(configPath);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
      DATABASE_URL: "postgres://dev:secret@127.0.0.1:5432/wtlane_pg_demo_lane",
    };

    await updateRegistry(
      (reg) => ({
        ...reg,
        workspaces: {
          ...reg.workspaces,
          [wtInfo.workspaceId]: {
            workspace_id: wtInfo.workspaceId,
            repo_common_dir: wtInfo.gitCommonDir,
            worktree_path: wtInfo.path,
            slug: "feat-pg",
            slot: 1,
            ports: { web: 14010 },
            resources: {
              db: {
                driver: "postgres",
                kind: "postgres",
                strategy: "template",
                database: "wtlane_pg_demo_lane",
              },
            },
            routes: {},
            aliases: [],
            state: "active",
            updated_at: new Date().toISOString(),
          },
        },
      }),
      { stateDir, env },
    );

    const executedSql: string[] = [];
    let mockDbSizeBytes = 12 * 1024 * 1024;
    let failOnTmpCreate = false;
    const orphanSnapDbs = ["wtlane_snap_deadbeef_11223344"];

    const mockClient: PostgresClientLike = {
      async connect() {},
      async query(sql: string) {
        executedSql.push(sql);
        if (sql.includes("server_version_num")) {
          // Simulate PG 12 (< 13) to prove WITH (FORCE) is NEVER emitted
          return { rows: [{ server_version_num: "120009" }] };
        }
        if (sql.includes("pg_database_size")) {
          return { rows: [{ size_bytes: String(mockDbSizeBytes) }] };
        }
        if (sql.includes("FROM pg_database WHERE datname LIKE")) {
          return { rows: orphanSnapDbs.map((datname) => ({ datname })) };
        }
        if (sql.includes("CREATE DATABASE") && sql.includes("wtlane_tmp_") && failOnTmpCreate) {
          throw new Error("simulated disk full during temp clone");
        }
        if (sql.includes("DROP DATABASE")) {
          expect(sql).not.toMatch(/WITH\s*\(\s*FORCE\s*\)/i);
        }
        return { rows: [] };
      },
      async end() {},
    };
    const pgClientFactory: PostgresClientFactory = () => mockClient;

    // 1. > 500 MB auto-snapshot is skipped cleanly
    mockDbSizeBytes = 600 * 1024 * 1024;
    const skipped = await saveLaneSnapshot({
      worktreePath: linkedWt,
      kind: "auto",
      trigger: "pre_migrate",
      force: false,
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory,
    });
    expect(skipped.skipped).toBe(true);
    expect(skipped.pgOver500MbSkip).toBe(true);
    expect(skipped.skippedSizeMb).toBe(600);

    // 2. Normal (< 500 MB) template snapshot creates ALLOW_CONNECTIONS false DB under advisory lock
    mockDbSizeBytes = 24 * 1024 * 1024;
    executedSql.length = 0;
    const saved = await saveLaneSnapshot({
      worktreePath: linkedWt,
      name: "pg-clean",
      kind: "manual",
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory,
    });
    expect(saved.skipped).toBe(false);
    expect(saved.snapshot?.drivers[0]?.driver).toBe("postgres");
    expect(executedSql.some((q) => q.includes("pg_advisory_lock"))).toBe(true);
    expect(executedSql.some((q) => q.includes("ALLOW_CONNECTIONS false"))).toBe(true);
    expect(executedSql.every((q) => !/WITH\s*\(\s*FORCE\s*\)/i.test(q))).toBe(true);

    // 3. Failure during temp clone does NOT rename/drop the target DB (zero-loss rollback)
    executedSql.length = 0;
    failOnTmpCreate = true;
    await expect(
      restoreLaneSnapshot({
        worktreePath: linkedWt,
        target: "pg-clean",
        skipSafetySnapshot: true,
        env,
        registry: { stateDir, env },
        configDir,
        pgClientFactory,
      }),
    ).rejects.toThrow(/simulated disk full/i);
    expect(executedSql.some((q) => q.includes("RENAME TO"))).toBe(false);

    // 4. Successful restore executes 2-phase atomic swap (CREATE tmp -> RENAME target->old -> RENAME tmp->target -> DROP old)
    executedSql.length = 0;
    failOnTmpCreate = false;
    await restoreLaneSnapshot({
      worktreePath: linkedWt,
      target: "pg-clean",
      skipSafetySnapshot: true,
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory,
    });
    const createTmpIdx = executedSql.findIndex(
      (q) => q.includes("CREATE DATABASE") && q.includes("WITH TEMPLATE"),
    );
    const renameOldIdx = executedSql.findIndex(
      (q) => q.includes("ALTER DATABASE") && q.includes("RENAME TO") && q.includes("wtlane_tmp_"),
    );
    const renameTargetIdx = executedSql.findIndex(
      (q) => q.includes("ALTER DATABASE") && q.includes('RENAME TO "wtlane_pg_demo_lane"'),
    );
    const dropOldIdx = executedSql.findIndex(
      (q) => q.includes("DROP DATABASE IF EXISTS") && q.includes("wtlane_tmp_"),
    );
    expect(createTmpIdx).toBeGreaterThanOrEqual(0);
    expect(renameOldIdx).toBeGreaterThan(createTmpIdx);
    expect(renameTargetIdx).toBeGreaterThan(renameOldIdx);
    expect(dropOldIdx).toBeGreaterThan(renameTargetIdx);
    expect(executedSql.every((q) => !/WITH\s*\(\s*FORCE\s*\)/i.test(q))).toBe(true);

    // 5. Orphan PG snapshot DB cleanup drops detached wtlane_snap_* without WITH (FORCE)
    executedSql.length = 0;
    const orphanRes = await cleanupOrphanPgSnapshotDbs({
      activeWorkspaceIds: [wtInfo.workspaceId],
      config: loadedCfg,
      baseVars: {},
      hostEnv: env,
      pgClientFactory,
    });
    expect(orphanRes.dropped).toEqual(["wtlane_snap_deadbeef_11223344"]);
    expect(executedSql.every((q) => !/WITH\s*\(\s*FORCE\s*\)/i.test(q))).toBe(true);

    // Verify allowlist guard rejects non-wtlane_snap_ DB names
    expect(() => assertPgSnapDbAllowed("postgres")).toThrow();
    expect(() => assertPgSnapDbAllowed("prod_main")).toThrow();
  });

  it("handles Postgres schema strategy via pg_dump/pg_restore with PGPASSWORD in env only and WTLANE_DIRECTIVE_FILE stripped", async () => {
    const rootDir = await makeTempDir("wtlane-m3-pg-schema-");
    const primaryWt = path.join(rootDir, "repo");
    const linkedWt = path.join(rootDir, "repo-schema");
    const stateDir = path.join(rootDir, "state");
    const configDir = path.join(rootDir, "config");

    await mkdir(primaryWt, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.email", "test@wtlane.dev"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.name", "wtlane-test"], { cwd: primaryWt });
    await writeFile(
      path.join(primaryWt, "wtlane.toml"),
      [
        "version = 1",
        "[project]",
        'name = "pg-schema-demo"',
        "[env]",
        'output_mode = "none"',
        "[proxy]",
        'mode = "off"',
        "[state.db]",
        'driver = "postgres"',
        'strategy = "schema"',
        'prefix = "wtlane_"',
        'url_env = "DATABASE_URL"',
        "",
      ].join("\n"),
      "utf8",
    );
    await execFileAsync("git", ["add", "wtlane.toml"], { cwd: primaryWt });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: primaryWt });
    await execFileAsync("git", ["worktree", "add", linkedWt, "-b", "feat/schema"], {
      cwd: primaryWt,
    });

    const wtInfo = await detectWorktree(linkedWt);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
      WTLANE_DIRECTIVE_FILE: "/tmp/should-be-stripped",
      DATABASE_URL:
        "postgres://pguser:SuperSecretPgPass99@127.0.0.1:5432/appdb?schema=wtlane_feat_schema",
    };

    await updateRegistry(
      (reg) => ({
        ...reg,
        workspaces: {
          ...reg.workspaces,
          [wtInfo.workspaceId]: {
            workspace_id: wtInfo.workspaceId,
            repo_common_dir: wtInfo.gitCommonDir,
            worktree_path: wtInfo.path,
            slug: "feat-schema",
            slot: 2,
            ports: { web: 14020 },
            resources: {
              db: {
                driver: "postgres",
                kind: "postgres",
                strategy: "schema",
                database: "appdb",
                schema: "wtlane_feat_schema",
              },
            },
            routes: {},
            aliases: [],
            state: "active",
            updated_at: new Date().toISOString(),
          },
        },
      }),
      { stateDir, env },
    );

    const calls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const pgToolRunner: PgToolRunner = async (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
      if (file === "pg_dump") {
        const fIdx = args.indexOf("-f");
        const fileFlagIdx = fIdx >= 0 ? fIdx : args.indexOf("--file");
        const outPath = fileFlagIdx >= 0 ? args[fileFlagIdx + 1] : undefined;
        if (outPath) {
          await writeFile(outPath, "PGDMP-MOCK-SCHEMA-DUMP", "utf8");
        }
      }
      return { stdout: "", stderr: "" };
    };
    const mockClient: PostgresClientLike = {
      async connect() {},
      async query(sql: string) {
        if (sql.includes("pg_total_relation_size")) {
          return { rows: [{ size_bytes: "4096" }] };
        }
        return { rows: [] };
      },
      async end() {},
    };

    const saved = await saveLaneSnapshot({
      worktreePath: linkedWt,
      name: "schema-v1",
      kind: "manual",
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory: () => mockClient,
      pgToolRunner,
    });
    expect(saved.skipped).toBe(false);
    expect(saved.snapshot?.drivers[0]?.strategy).toBe("pg-schema");

    await restoreLaneSnapshot({
      worktreePath: linkedWt,
      target: "schema-v1",
      skipSafetySnapshot: true,
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory: () => mockClient,
      pgToolRunner,
    });

    const dumpCall = calls.find((c) => c.file === "pg_dump");
    const restoreCall = calls.find((c) => c.file === "pg_restore");
    expect(dumpCall).toBeDefined();
    expect(restoreCall).toBeDefined();
    for (const c of [dumpCall, restoreCall]) {
      expect(c?.args.join(" ")).not.toContain("SuperSecretPgPass99");
      expect(c?.env.PGPASSWORD).toBe("SuperSecretPgPass99");
      expect(c?.env.WTLANE_DIRECTIVE_FILE).toBeUndefined();
    }

    // Verify orphan GC cleans local SQLite snapshots and updates stats.json when a worktree dir is deleted
    const sqliteFx = await setupSqliteRepoFixture();
    const sqliteInfo = await detectWorktree(sqliteFx.linkedWt);
    await saveLaneSnapshot({
      worktreePath: sqliteFx.linkedWt,
      name: "orphan-snap",
      kind: "manual",
      env: sqliteFx.env,
      registry: { stateDir: sqliteFx.stateDir, env: sqliteFx.env },
      configDir: sqliteFx.configDir,
    });
    const orphanSnapDir = path.join(
      sqliteFx.stateDir,
      "workspaces",
      sqliteInfo.workspaceId,
      "snapshots",
    );
    await expect(access(path.join(orphanSnapDir, "index.json"))).resolves.toBeUndefined();

    await rm(sqliteFx.linkedWt, { recursive: true, force: true });
    const regBefore = await readRegistry({ stateDir: sqliteFx.stateDir, env: sqliteFx.env });
    expect(regBefore.workspaces[sqliteInfo.workspaceId]).toBeDefined();
    const gcRes = await runGc({
      all: true,
      registry: { stateDir: sqliteFx.stateDir, env: sqliteFx.env },
      env: sqliteFx.env,
      proxyManager: noopProxy,
    });
    expect(gcRes.cleanedWorkspaces.some((w) => w.workspace_id === sqliteInfo.workspaceId)).toBe(
      true,
    );
    await expect(access(orphanSnapDir)).rejects.toThrow();
    const statsContent = await readFile(path.join(sqliteFx.stateDir, "stats.json"), "utf8");
    expect(JSON.parse(statsContent).total.orphans_reclaimed).toBeGreaterThanOrEqual(1);
  });

  it("P0-1: restores Postgres schema via pg_namespace check -> RENAME -> CREATE SCHEMA -> pg_restore -> DROP old (and handles missing schema + failure rollback)", async () => {
    const rootDir = await makeTempDir("wtlane-m3-p01-pg-schema-");
    const primaryWt = path.join(rootDir, "repo");
    const linkedWt = path.join(rootDir, "repo-schema");
    const stateDir = path.join(rootDir, "state");
    const configDir = path.join(rootDir, "config");

    await mkdir(primaryWt, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.email", "test@wtlane.dev"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.name", "wtlane-test"], { cwd: primaryWt });
    await writeFile(
      path.join(primaryWt, "wtlane.toml"),
      [
        "version = 1",
        "[project]",
        'name = "pg-schema-atomic"',
        "[env]",
        'output_mode = "none"',
        "[proxy]",
        'mode = "off"',
        "[state.db]",
        'driver = "postgres"',
        'strategy = "schema"',
        'prefix = "wtlane_"',
        'url_env = "DATABASE_URL"',
        "",
      ].join("\n"),
      "utf8",
    );
    await execFileAsync("git", ["add", "wtlane.toml"], { cwd: primaryWt });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: primaryWt });
    await execFileAsync("git", ["worktree", "add", linkedWt, "-b", "feat/schema-atomic"], {
      cwd: primaryWt,
    });

    const wtInfo = await detectWorktree(linkedWt);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
      DATABASE_URL: "postgres://pguser:secret@127.0.0.1:5432/appdb?schema=wtlane_feat_atomic",
    };

    await updateRegistry(
      (reg) => ({
        ...reg,
        workspaces: {
          ...reg.workspaces,
          [wtInfo.workspaceId]: {
            workspace_id: wtInfo.workspaceId,
            repo_common_dir: wtInfo.gitCommonDir,
            worktree_path: wtInfo.path,
            slug: "feat-atomic",
            slot: 2,
            ports: { web: 14020 },
            resources: {
              db: {
                driver: "postgres",
                kind: "postgres",
                strategy: "schema",
                database: "appdb",
                schema: "wtlane_feat_atomic",
              },
            },
            routes: {},
            aliases: [],
            state: "active",
            updated_at: new Date().toISOString(),
          },
        },
      }),
      { stateDir, env },
    );

    const events: string[] = [];
    let failRestore = false;
    let schemaExists = true;
    let failDropOld = false;
    const pgToolRunner: PgToolRunner = async (file, args) => {
      events.push(`${file}:${args.join(" ")}`);
      if (file === "pg_dump") {
        const fIdx = args.indexOf("-f");
        if (fIdx >= 0 && args[fIdx + 1]) {
          await writeFile(args[fIdx + 1] as string, "PGDMP-SCHEMA", "utf8");
        }
      }
      if (file === "pg_restore" && failRestore) {
        throw new Error("simulated pg_restore failure");
      }
      return { stdout: "", stderr: "" };
    };
    const mockClient: PostgresClientLike = {
      async connect() {},
      async query(sql: string) {
        events.push(`sql:${sql}`);
        if (sql.includes("pg_total_relation_size")) {
          return { rows: [{ size_bytes: "2048" }] };
        }
        if (sql.includes("FROM pg_namespace WHERE nspname = $1")) {
          return { rows: schemaExists ? [{ "?column?": 1 }] : [] };
        }
        if (failDropOld && sql.includes('DROP SCHEMA IF EXISTS "wtlane_old_')) {
          throw new Error("simulated drop old schema warning");
        }
        return { rows: [] };
      },
      async end() {},
    };

    await saveLaneSnapshot({
      worktreePath: linkedWt,
      name: "schema-good",
      kind: "manual",
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory: () => mockClient,
      pgToolRunner,
    });

    // 1. Success path (existing schema): lock -> pg_namespace check -> RENAME target->old -> CREATE SCHEMA target -> pg_restore --schema target -> DROP old -> unlock
    events.length = 0;
    failRestore = false;
    schemaExists = true;
    failDropOld = false;
    await restoreLaneSnapshot({
      worktreePath: linkedWt,
      target: "schema-good",
      skipSafetySnapshot: true,
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory: () => mockClient,
      pgToolRunner,
    });

    const lockIdx = events.findIndex((e) => e.includes("pg_advisory_lock"));
    const checkNsIdx = events.findIndex((e) => e.includes("FROM pg_namespace WHERE nspname = $1"));
    const renameAsideIdx = events.findIndex((e) =>
      e.includes('ALTER SCHEMA "wtlane_feat_atomic" RENAME TO "wtlane_old_'),
    );
    const createSchemaIdx = events.findIndex((e) =>
      e.includes('CREATE SCHEMA "wtlane_feat_atomic"'),
    );
    const pgRestoreIdx = events.findIndex((e) => e.startsWith("pg_restore:"));
    const dropOldIdx = events.findIndex((e) => e.includes('DROP SCHEMA IF EXISTS "wtlane_old_'));
    const unlockIdx = events.findIndex((e) => e.includes("pg_advisory_unlock"));

    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(checkNsIdx).toBeGreaterThan(lockIdx);
    expect(renameAsideIdx).toBeGreaterThan(checkNsIdx);
    expect(createSchemaIdx).toBeGreaterThan(renameAsideIdx);
    expect(pgRestoreIdx).toBeGreaterThan(createSchemaIdx);
    expect(events[pgRestoreIdx]).toContain("--schema wtlane_feat_atomic");
    expect(dropOldIdx).toBeGreaterThan(pgRestoreIdx);
    expect(unlockIdx).toBeGreaterThan(dropOldIdx);

    // 2. Failure path (existing schema): pg_restore throws -> drops empty/partial targetSchema + renames oldSchema BACK to targetSchema + unlocks
    events.length = 0;
    failRestore = true;
    schemaExists = true;
    await expect(
      restoreLaneSnapshot({
        worktreePath: linkedWt,
        target: "schema-good",
        skipSafetySnapshot: true,
        env,
        registry: { stateDir, env },
        configDir,
        pgClientFactory: () => mockClient,
        pgToolRunner,
      }),
    ).rejects.toThrow(/simulated pg_restore failure/i);

    const dropPartialIdx = events.findIndex((e) =>
      e.includes('DROP SCHEMA IF EXISTS "wtlane_feat_atomic" CASCADE'),
    );
    const rollbackRenameIdx = events.findIndex((e) => e.includes('RENAME TO "wtlane_feat_atomic"'));
    const unlockOnFailIdx = events.findIndex((e) => e.includes("pg_advisory_unlock"));
    expect(dropPartialIdx).toBeGreaterThan(0);
    expect(rollbackRenameIdx).toBeGreaterThan(dropPartialIdx);
    expect(unlockOnFailIdx).toBeGreaterThan(rollbackRenameIdx);

    // 3. Missing schema path (dropped by a bad migration): skips RENAME, runs CREATE SCHEMA -> pg_restore, no DROP old
    events.length = 0;
    failRestore = false;
    schemaExists = false;
    await restoreLaneSnapshot({
      worktreePath: linkedWt,
      target: "schema-good",
      skipSafetySnapshot: true,
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory: () => mockClient,
      pgToolRunner,
    });
    expect(events.some((e) => e.includes("RENAME TO"))).toBe(false);
    expect(events.some((e) => e.includes('CREATE SCHEMA "wtlane_feat_atomic"'))).toBe(true);
    expect(events.some((e) => e.includes('DROP SCHEMA IF EXISTS "wtlane_old_'))).toBe(false);

    // 4. Phase 3 cleanup error never fails an already succeeded restore (surfaces warning instead)
    events.length = 0;
    failRestore = false;
    schemaExists = true;
    failDropOld = true;
    const resWithCleanupWarn = await restoreLaneSnapshot({
      worktreePath: linkedWt,
      target: "schema-good",
      skipSafetySnapshot: true,
      env,
      registry: { stateDir, env },
      configDir,
      pgClientFactory: () => mockClient,
      pgToolRunner,
    });
    expect(resWithCleanupWarn.restored.name).toBe("schema-good");
    expect(resWithCleanupWarn.warnings.some((w) => w.includes("temporary backup schema"))).toBe(
      true,
    );

    // 5. Cross-version PG 17+ client -> PG 16 server fallback strips `SET transaction_timeout = 0;` and applies atomically via psql
    events.length = 0;
    failRestore = false;
    schemaExists = true;
    failDropOld = false;
    let capturedPsqlInput = "";
    const crossVersionRunner: PgToolRunner = async (file, args, opts) => {
      events.push(`${file}:${args.join(" ")}`);
      if (file === "pg_restore" && args.includes("-d")) {
        throw new Error(
          'pg_restore failed: pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"\nCommand was: SET transaction_timeout = 0;',
        );
      }
      if (file === "pg_restore") {
        expect(args).toContain("-f");
        expect(args).toContain("-");
        return {
          stdout: [
            "SET statement_timeout = 0;",
            "SET transaction_timeout = 0;",
            "SET client_encoding = 'UTF8';",
            "CREATE TABLE wtlane_feat_atomic.notes (id int);",
            "",
          ].join("\n"),
          stderr: "",
        };
      }
      if (file === "psql") {
        capturedPsqlInput = opts.input ?? "";
        expect(opts.env.PGPASSWORD).toBe("secret");
        expect(opts.env.WTLANE_DIRECTIVE_FILE).toBeUndefined();
      }
      return { stdout: "", stderr: "" };
    };
    const crossRes = await restoreLaneSnapshot({
      worktreePath: linkedWt,
      target: "schema-good",
      skipSafetySnapshot: true,
      env: { ...env, WTLANE_DIRECTIVE_FILE: "/tmp/should-not-leak" },
      registry: { stateDir, env },
      configDir,
      pgClientFactory: () => mockClient,
      pgToolRunner: crossVersionRunner,
    });
    expect(crossRes.restored.name).toBe("schema-good");
    expect(events.some((e) => e.startsWith("psql:") && e.includes("--single-transaction"))).toBe(
      true,
    );
    expect(capturedPsqlInput).not.toContain("SET transaction_timeout = 0;");
    expect(capturedPsqlInput).toContain("CREATE TABLE wtlane_feat_atomic.notes");
  });

  it("P0-2: restoring oldest auto-1 when max_auto_snapshots=3 preserves auto-1, saves pre_restore, and prunes only oldest non-protected auto-2", async () => {
    const fx = await setupSqliteRepoFixture();
    const linkedDb = path.join(fx.linkedWt, ".wtlane", "app.sqlite");

    // Create 3 rolling auto snapshots with distinct timestamps
    updateSqliteItems(linkedDb, "auto-state-1");
    const a1 = await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      kind: "auto",
      trigger: "pre_migrate",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    await new Promise((r) => setTimeout(r, 15));

    updateSqliteItems(linkedDb, "auto-state-2");
    const a2 = await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      kind: "auto",
      trigger: "pre_migrate",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    await new Promise((r) => setTimeout(r, 15));

    updateSqliteItems(linkedDb, "auto-state-3");
    const a3 = await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      kind: "auto",
      trigger: "pre_migrate",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    await new Promise((r) => setTimeout(r, 15));

    // Mutate DB and restore the OLDEST auto snapshot (a1)
    updateSqliteItems(linkedDb, "current-mutated-state");
    const a1Id = a1.snapshot?.id as string;
    const a2Id = a2.snapshot?.id as string;
    const a3Id = a3.snapshot?.id as string;

    const restored = await restoreLaneSnapshot({
      worktreePath: fx.linkedWt,
      target: a1Id,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });

    // Target a1 restored cleanly and pre_restore safety snapshot was saved
    expect(readSqliteItems(linkedDb)).toEqual(["auto-state-1"]);
    expect(restored.restored.id).toBe(a1Id);
    expect(restored.safetySnapshot?.trigger).toBe("pre_restore");

    const listed = await listLaneSnapshots({
      worktreePath: fx.linkedWt,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
    });
    const autoIds = listed.snapshots.filter((s) => s.kind === "auto").map((s) => s.id);
    expect(autoIds).toHaveLength(3);
    expect(autoIds).toContain(a1Id);
    expect(autoIds).toContain(a3Id);
    expect(autoIds).toContain(restored.safetySnapshot?.id);
    expect(autoIds).not.toContain(a2Id);
  });

  it("P1-1, P1-3 & P2: cleanupOrphanPgSnapshotDbs connects to postgres (never template1), sweeps wtlane_tmp_* + wtlane_snap_*, and gc --all works outside git repo", async () => {
    const rootDir = await makeTempDir("wtlane-m3-p11-p13-");
    const primaryWt = path.join(rootDir, "repo");
    const linkedWt = path.join(rootDir, "repo-lane");
    const outsideDir = path.join(rootDir, "outside-git");
    const stateDir = path.join(rootDir, "state");
    const configDir = path.join(rootDir, "config");

    await mkdir(primaryWt, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.email", "test@wtlane.dev"], { cwd: primaryWt });
    await execFileAsync("git", ["config", "user.name", "wtlane-test"], { cwd: primaryWt });
    await writeFile(
      path.join(primaryWt, "wtlane.toml"),
      [
        "version = 1",
        "[project]",
        'name = "pg-p11"',
        "[env]",
        'output_mode = "none"',
        "[proxy]",
        'mode = "off"',
        "[state.db]",
        'driver = "postgres"',
        'strategy = "template"',
        'prefix = "wtlane_"',
        'url_env = "DATABASE_URL"',
        "",
      ].join("\n"),
      "utf8",
    );
    await execFileAsync("git", ["add", "wtlane.toml"], { cwd: primaryWt });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: primaryWt });
    await execFileAsync("git", ["worktree", "add", linkedWt, "-b", "feat/pg-p11"], {
      cwd: primaryWt,
    });

    const wtInfo = await detectWorktree(linkedWt);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
      DATABASE_URL: "postgres://pguser:secret@127.0.0.1:5432/appdb",
    };
    const loadedCfg = await loadWtlaneConfig(path.join(primaryWt, "wtlane.toml"));

    await updateRegistry(
      (reg) => ({
        ...reg,
        workspaces: {
          ...reg.workspaces,
          [wtInfo.workspaceId]: {
            workspace_id: wtInfo.workspaceId,
            repo_common_dir: wtInfo.gitCommonDir,
            worktree_path: wtInfo.path,
            slug: "feat-pg-p11",
            slot: 1,
            ports: { web: 14010 },
            resources: {
              db: {
                driver: "postgres",
                kind: "postgres",
                strategy: "template",
                database: "wtlane_pg_p11_lane",
              },
            },
            routes: {},
            aliases: [],
            state: "active",
            updated_at: new Date().toISOString(),
          },
        },
      }),
      { stateDir, env },
    );

    const connectedUrls: string[] = [];
    const droppedSqls: string[] = [];
    const pgClientFactory: PostgresClientFactory = (connectionString) => {
      connectedUrls.push(connectionString);
      return {
        async connect() {},
        async query(sql: string) {
          if (sql.includes("server_version_num")) {
            return { rows: [{ server_version_num: "150000" }] };
          }
          if (sql.includes("FROM pg_database WHERE")) {
            return {
              rows: [
                { datname: "wtlane_snap_deadbeef_11223344" },
                { datname: "wtlane_tmp_deadbeef_55667788" },
              ],
            };
          }
          if (sql.includes("DROP DATABASE")) {
            droppedSqls.push(sql);
          }
          return { rows: [] };
        },
        async end() {},
      };
    };

    // P1-1 + P1-3: connects to /postgres (never /template1) and sweeps both wtlane_snap_* and wtlane_tmp_*
    const orphanRes = await cleanupOrphanPgSnapshotDbs({
      activeWorkspaceIds: [wtInfo.workspaceId],
      config: loadedCfg,
      baseVars: {},
      hostEnv: env,
      pgClientFactory,
    });
    expect(connectedUrls.length).toBeGreaterThan(0);
    for (const url of connectedUrls) {
      expect(new URL(url).pathname).toBe("/postgres");
    }
    expect(orphanRes.dropped).toEqual([
      "wtlane_snap_deadbeef_11223344",
      "wtlane_tmp_deadbeef_55667788",
    ]);

    // P2: gc --all invoked outside a git directory still scans known repos and drops orphan PG snapshot/tmp DBs
    connectedUrls.length = 0;
    droppedSqls.length = 0;
    await runGc({
      cwd: outsideDir,
      all: true,
      registry: { stateDir, env },
      env,
      configDir,
      proxyManager: noopProxy,
      pgClientFactory,
    });
    expect(connectedUrls.some((u) => new URL(u).pathname === "/postgres")).toBe(true);
    expect(droppedSqls.some((q) => q.includes("wtlane_snap_deadbeef_11223344"))).toBe(true);
    expect(droppedSqls.some((q) => q.includes("wtlane_tmp_deadbeef_55667788"))).toBe(true);

    // P1-3: cleanupWorkspaceSnapshots sweeps detached wtlane_tmp_<wsHash8>_* too
    const wsHash8 = (await import("node:crypto"))
      .createHash("sha256")
      .update(wtInfo.workspaceId)
      .digest("hex")
      .slice(0, 8);
    const detachedTmpDb = `wtlane_tmp_${wsHash8}_aabbccdd`;
    const cleanupRes = await cleanupWorkspaceSnapshots({
      workspaceId: wtInfo.workspaceId,
      entry: (await readRegistry({ stateDir, env })).workspaces[wtInfo.workspaceId],
      config: loadedCfg,
      baseVars: {},
      hostEnv: env,
      registryOptions: { stateDir, env },
      pgClientFactory: () => ({
        async connect() {},
        async query(sql: string) {
          if (sql.includes("server_version_num"))
            return { rows: [{ server_version_num: "150000" }] };
          if (sql.includes("FROM pg_database WHERE")) return { rows: [{ datname: detachedTmpDb }] };
          return { rows: [] };
        },
        async end() {},
      }),
    });
    expect(cleanupRes.droppedPgDbs).toContain(detachedTmpDb);
  });

  it("P1-2, P1-4 & P2: respects per-state auto_snapshot_before_migrate=false, fails closed on corrupt/future index.json, enforces SQLite size limit, ID name collision & -shm check", async () => {
    const fx = await setupSqliteRepoFixture();
    const linkedInfo = await detectWorktree(fx.linkedWt);
    const linkedDb = path.join(fx.linkedWt, ".wtlane", "app.sqlite");

    // P1-2: opt out single SQLite state from auto_snapshot_before_migrate
    await writeFile(
      path.join(fx.linkedWt, "wtlane.toml"),
      [
        "version = 1",
        "[project]",
        'name = "snap-demo"',
        "[ports.services]",
        "web = 0",
        "[env]",
        'output_mode = "file"',
        'target = ".env.local"',
        "[proxy]",
        'mode = "off"',
        "[state.db]",
        'driver = "sqlite"',
        'mode = "copy"',
        'source = "dev.sqlite"',
        'target = ".wtlane/app.sqlite"',
        'url_env = "DATABASE_URL"',
        "auto_snapshot_before_migrate = false",
        "",
      ].join("\n"),
      "utf8",
    );
    const optedOut = await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      kind: "auto",
      trigger: "pre_migrate",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    expect(optedOut.skipped).toBe(true);
    expect(optedOut.snapshot).toBeNull();

    // Manual snapshot still succeeds and duplicate name matching existing snapshot ID is rejected
    const manualSnap = await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      name: "manual-ok",
      kind: "manual",
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    expect(manualSnap.snapshot).not.toBeNull();
    await expect(
      saveLaneSnapshot({
        worktreePath: fx.linkedWt,
        name: manualSnap.snapshot?.id,
        kind: "manual",
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
        configDir: fx.configDir,
      }),
    ).rejects.toThrow(/already exists/i);

    // P2: SQLite snapshot_max_mb guard (manual fails without force, auto skips cleanly)
    await expect(
      saveLaneSnapshot({
        worktreePath: fx.linkedWt,
        name: "too-big-manual",
        kind: "manual",
        maxMb: 0.0001,
        force: false,
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
        configDir: fx.configDir,
      }),
    ).rejects.toThrow(/exceeds/i);

    const autoTooBig = await saveLaneSnapshot({
      worktreePath: fx.linkedWt,
      kind: "auto",
      trigger: "pre_restore",
      maxMb: 0.0001,
      force: false,
      env: fx.env,
      registry: { stateDir: fx.stateDir, env: fx.env },
      configDir: fx.configDir,
    });
    expect(autoTooBig.skipped).toBe(true);
    expect(autoTooBig.snapshot).toBeNull();

    // P2: SQLite Tier 3 refuses static copy when -shm sidecar exists
    const shmTestDir = await makeTempDir("wtlane-shm-");
    const shmDb = path.join(shmTestDir, "app.sqlite");
    await writeFile(shmDb, "SQLite mock", "utf8");
    await writeFile(`${shmDb}-shm`, "shm-header", "utf8");
    await expect(
      backupSqliteDatabaseSafe(shmDb, path.join(shmTestDir, "copy.sqlite"), {
        stateName: "db",
        ficloneBackup: null,
        nodeSqliteBackup: null,
        cliBackup: null,
      }),
    ).rejects.toThrow(/WAL\/journal/i);

    // P1-4: Corrupt JSON index.json fails closed on save/restore/delete without overwriting
    const indexPath = path.join(
      fx.stateDir,
      "workspaces",
      linkedInfo.workspaceId,
      "snapshots",
      "index.json",
    );
    const corruptContent = "{not-valid-json";
    await writeFile(indexPath, corruptContent, "utf8");

    await expect(
      saveLaneSnapshot({
        worktreePath: fx.linkedWt,
        name: "after-corrupt",
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
        configDir: fx.configDir,
      }),
    ).rejects.toThrow(/corrupted/i);
    await expect(
      restoreLaneSnapshot({
        worktreePath: fx.linkedWt,
        target: "latest",
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
        configDir: fx.configDir,
      }),
    ).rejects.toThrow(/corrupted/i);
    await expect(
      deleteLaneSnapshot({
        worktreePath: fx.linkedWt,
        target: "manual-ok",
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
        configDir: fx.configDir,
      }),
    ).rejects.toThrow(/corrupted/i);
    expect(await readFile(indexPath, "utf8")).toBe(corruptContent);
    // Read-only listing stays lenient
    expect(
      await listWorkspaceSnapshotsReadOnly(linkedInfo.workspaceId, {
        stateDir: fx.stateDir,
        env: fx.env,
      }),
    ).toEqual([]);

    // Unsupported future version also fails closed without overwriting
    const futureContent = JSON.stringify({
      version: 99,
      workspace_id: linkedInfo.workspaceId,
      snapshots: [],
      updated_at: new Date().toISOString(),
    });
    await writeFile(indexPath, futureContent, "utf8");
    await expect(
      saveLaneSnapshot({
        worktreePath: fx.linkedWt,
        name: "after-future",
        env: fx.env,
        registry: { stateDir: fx.stateDir, env: fx.env },
        configDir: fx.configDir,
      }),
    ).rejects.toThrow(/unsupported version/i);
    expect(await readFile(indexPath, "utf8")).toBe(futureContent);
    expect(readSqliteItems(linkedDb)).toEqual(["primary-v1"]);
  });
});
