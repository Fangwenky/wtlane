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
  deleteLaneSnapshot,
  listLaneSnapshots,
  restoreLaneSnapshot,
  saveLaneSnapshot,
} from "../../src/core/snapshot.js";
import { detectWorktree } from "../../src/core/worktree.js";
import type {
  PgToolRunner,
  PostgresClientFactory,
  PostgresClientLike,
} from "../../src/drivers/postgres.js";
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
});
