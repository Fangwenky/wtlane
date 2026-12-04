import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { EnvPathSecurityError, resolvePathInsideAllowedRoots } from "../../src/config/index.js";
import {
  createEmptyRegistry,
  detectWorktree,
  runDown,
  runGc,
  runInit,
  runUp,
} from "../../src/core/index.js";
import {
  assertSqliteTeardownAllowed,
  type ComposeCommandRunner,
  cleanupComposeOverrideFile,
  DockerComposeDriver,
  DriverError,
  hasComposeManagedHeader,
  isComposeVersionSupported,
  parseComposeVersion,
  SqliteDriver,
  writeComposeOverrideFile,
} from "../../src/drivers/index.js";
import {
  buildRepoKey,
  resolveRepoSidecarConfigPath,
  resolveWorkspaceArtifactDir,
} from "../../src/utils/index.js";

const execFileAsync = promisify(execFile);
const REQUIRE_DOCKER_TESTS = process.env.WTLANE_REQUIRE_DOCKER_TESTS === "1";

async function checkDockerComposeAvailable(): Promise<{ ok: boolean; reason?: string }> {
  try {
    await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const { stdout } = await execFileAsync("docker", ["compose", "version", "--short"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const parsed = parseComposeVersion(stdout);
    if (!parsed || !isComposeVersionSupported(parsed)) {
      return { ok: false, reason: `Docker Compose >= 2.20.0 required, got "${stdout.trim()}"` };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

const DOCKER_STATUS = await checkDockerComposeAvailable();

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function assertGitClean(repoDir: string, label: string): Promise<void> {
  const status = await git(repoDir, ["status", "--porcelain"]);
  expect(status, `expected clean git status after ${label}`).toBe("");
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("Sidecar config & state-dir zero-pollution artifacts", () => {
  const tempDirs: string[] = [];
  const dockerProjectsToClean: string[] = [];

  afterEach(async () => {
    for (const proj of dockerProjectsToClean.splice(0)) {
      await execFileAsync("docker", ["compose", "-p", proj, "down", "-v", "--remove-orphans"], {
        timeout: 60_000,
      }).catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return realpath(dir);
  }

  async function initRepo(repoDir: string, files: Record<string, string>): Promise<string> {
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(repoDir, relPath);
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, "utf8");
    }
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "initial commit"]);
    return realpath(repoDir);
  }

  it("wtlane init --global writes only to $WTLANE_CONFIG_DIR/repos/<repoKey>.toml with 0o700 dir, respects --force, and keeps repo clean", async () => {
    const root = await makeTempDir("wtlane-sidecar-init-");
    const configDir = path.join(root, "cfg");
    const repoDir = await initRepo(path.join(root, "clean-oss"), {
      "README.md": "# clean oss\n",
      "package.json": JSON.stringify({ name: "clean-oss-app" }),
    });

    const wt = await detectWorktree(repoDir);
    const expectedRepoKey = buildRepoKey(wt.gitCommonDir);
    const expectedSidecar = resolveRepoSidecarConfigPath(expectedRepoKey, { configDir });

    const res = await runInit({ cwd: repoDir, global: true, configDir });
    expect(res.configSource).toBe("sidecar");
    expect(res.artifactStorage).toBe("state-dir");
    expect(res.repoKey).toBe(expectedRepoKey);
    expect(res.configPath).toBe(expectedSidecar);
    expect(res.overwritten).toBe(false);
    expect(res.gitignoreSuggestions).toEqual([]);

    expect(await exists(expectedSidecar)).toBe(true);
    expect(await exists(path.join(repoDir, "wtlane.toml"))).toBe(false);
    expect((await stat(path.dirname(expectedSidecar))).mode & 0o777).toBe(0o700);
    await assertGitClean(repoDir, "init --global");

    // Without --force fails with FILE_EXISTS
    await expect(runInit({ cwd: repoDir, global: true, configDir })).rejects.toMatchObject({
      code: "FILE_EXISTS",
    });

    // With --force overwrites cleanly
    const forced = await runInit({ cwd: repoDir, global: true, force: true, configDir });
    expect(forced.overwritten).toBe(true);
    await assertGitClean(repoDir, "init --global --force");
  });

  it("isolates SQLite artifacts under <workspaceArtifactDir>/sqlite/ in sidecar mode, keeps repo 100% clean, preserves on --keep-state, and cleans on down & gc", async () => {
    const root = await makeTempDir("wtlane-sidecar-sqlite-");
    const configDir = path.join(root, "cfg");
    const stateDir = path.join(root, "state");

    const repoDir = await initRepo(path.join(root, "sqlite-repo"), {
      "README.md": "# sqlite\n",
      "data/dev.db": "initial-sqlite-bytes",
    });

    // Create a real SQLite DB in data/dev.db using node:sqlite if available (or valid empty copy)
    const { DatabaseSync } = await import("node:sqlite");
    const sourceDbPath = path.join(repoDir, "data", "dev.db");
    await rm(sourceDbPath, { force: true });
    const srcDb = new DatabaseSync(sourceDbPath);
    srcDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
    srcDb.exec("INSERT INTO items (name) VALUES ('from-main');");
    srcDb.close();
    await git(repoDir, ["add", "data/dev.db"]);
    await git(repoDir, ["commit", "-m", "add real sqlite db"]);

    const wtFeature = path.join(root, "wt-sqlite-feat");
    const wtOrphan = path.join(root, "wt-sqlite-orphan");
    await git(repoDir, ["worktree", "add", "-b", "feat/sqlite-sidecar", wtFeature]);
    await git(repoDir, ["worktree", "add", "-b", "feat/sqlite-orphan", wtOrphan]);

    // Write sidecar config with SQLite (no target specified -> defaults to <workspaceArtifactDir>/sqlite/local.sqlite)
    const wtMain = await detectWorktree(repoDir);
    const repoKey = buildRepoKey(wtMain.gitCommonDir);
    const sidecarPath = resolveRepoSidecarConfigPath(repoKey, { configDir });
    await mkdir(path.dirname(sidecarPath), { recursive: true, mode: 0o700 });
    await writeFile(
      sidecarPath,
      `
version = 1

[project]
name = "sqlite-sidecar"

[ports]
pool = [51000, 51999]
slot_size = 10

[ports.services]
web = 0

[env]
base_files = [".env"]
output_mode = "none"
protect_main_db = true

[env.vars]
PORT = "{{ports.web}}"
DATABASE_URL = "{{state.local.url}}"

[state.local]
driver = "sqlite"
mode = "copy"
source = "data/dev.db"
url_env = "DATABASE_URL"

[proxy]
mode = "off"
`,
      "utf8",
    );

    const env = { ...process.env, WTLANE_CONFIG_DIR: configDir, WTLANE_STATE_DIR: stateDir };

    // 1. Up linked worktree
    const upRes = await runUp({
      worktreePath: wtFeature,
      env,
      registry: { stateDir },
      configDir,
      noProxy: true,
    });
    expect(upRes.configSource).toBe("sidecar");
    expect(upRes.artifactStorage).toBe("state-dir");

    const artifactDir = resolveWorkspaceArtifactDir(upRes.worktree.workspaceId, { stateDir });
    const expectedDbPath = path.join(artifactDir, "sqlite", "local.sqlite");
    expect(upRes.resources.local?.path).toBe(expectedDbPath);
    expect(await exists(expectedDbPath)).toBe(true);
    expect((await stat(artifactDir)).mode & 0o777).toBe(0o700);
    await assertGitClean(wtFeature, "sidecar sqlite up");
    await assertGitClean(repoDir, "sidecar sqlite up (primary)");

    // Plant -wal and -shm files alongside isolated DB to verify full cleanup
    await writeFile(`${expectedDbPath}-wal`, "wal-data", "utf8");
    await writeFile(`${expectedDbPath}-shm`, "shm-data", "utf8");

    // 2. `down --keep-state` preserves `<workspaceArtifactDir>` and SQLite file
    const keptDown = await runDown({
      worktreePath: wtFeature,
      keepState: true,
      env,
      registry: { stateDir },
      configDir,
    });
    expect(keptDown.workspaceState).toBe("stopped");
    expect(await exists(artifactDir)).toBe(true);
    expect(await exists(expectedDbPath)).toBe(true);
    await assertGitClean(wtFeature, "sidecar sqlite down --keep-state");

    // 3. Normal `down` destroys SQLite + -wal/-shm AND removes `<workspaceArtifactDir>`
    const fullDown = await runDown({
      worktreePath: wtFeature,
      keepState: false,
      env,
      registry: { stateDir },
      configDir,
    });
    expect(fullDown.workspaceState).toBe("removed");
    expect(await exists(expectedDbPath)).toBe(false);
    expect(await exists(`${expectedDbPath}-wal`)).toBe(false);
    expect(await exists(`${expectedDbPath}-shm`)).toBe(false);
    expect(await exists(artifactDir)).toBe(false);
    await assertGitClean(wtFeature, "sidecar sqlite down");

    // 4. Orphan `rm -rf` + `gc` cleans up SQLite AND removes `<workspaceArtifactDir>`
    const orphanUp = await runUp({
      worktreePath: wtOrphan,
      env,
      registry: { stateDir },
      configDir,
      noProxy: true,
    });
    const orphanArtifactDir = resolveWorkspaceArtifactDir(orphanUp.worktree.workspaceId, {
      stateDir,
    });
    expect(await exists(path.join(orphanArtifactDir, "sqlite", "local.sqlite"))).toBe(true);
    await assertGitClean(wtOrphan, "sidecar sqlite orphan up");

    await rm(wtOrphan, { recursive: true, force: true });
    const gcRes = await runGc({ cwd: repoDir, env, registry: { stateDir } });
    expect(gcRes.failures).toEqual([]);
    expect(gcRes.cleanedWorkspaces).toHaveLength(1);
    expect(await exists(orphanArtifactDir)).toBe(false);
  });

  it("enforces multi-root path whitelist and rejects traversal & symlink escapes in state-dir and worktree modes", async () => {
    const root = await makeTempDir("wtlane-sec-whitelist-");
    const worktreeDir = path.join(root, "wt");
    const stateArtifactDir = path.join(root, "state-ws");
    const outsideDir = path.join(root, "outside");
    await mkdir(worktreeDir, { recursive: true });
    await mkdir(stateArtifactDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const outsideFile = path.join(outsideDir, "secret.db");
    await writeFile(outsideFile, "secret", "utf8");

    // Symlink inside stateArtifactDir escaping to outsideDir
    await symlink(outsideDir, path.join(stateArtifactDir, "escape-link"));

    // 1. resolvePathInsideAllowedRoots rejects outside paths, traversal, control chars, and symlink escapes
    await expect(
      resolvePathInsideAllowedRoots([worktreeDir, stateArtifactDir], outsideFile),
    ).rejects.toThrow(EnvPathSecurityError);
    await expect(
      resolvePathInsideAllowedRoots(
        [worktreeDir, stateArtifactDir],
        `${stateArtifactDir}/../outside/secret.db`,
      ),
    ).rejects.toThrow(EnvPathSecurityError);
    await expect(
      resolvePathInsideAllowedRoots([stateArtifactDir, worktreeDir], "escape-link/secret.db"),
    ).rejects.toThrow(EnvPathSecurityError);
    await expect(
      resolvePathInsideAllowedRoots([worktreeDir], path.join(stateArtifactDir, "sqlite/db.sqlite")),
    ).rejects.toThrow(EnvPathSecurityError);
    await expect(
      resolvePathInsideAllowedRoots([worktreeDir, stateArtifactDir], "bad\npath.db"),
    ).rejects.toThrow(EnvPathSecurityError);

    // 2. SqliteDriver & assertSqliteTeardownAllowed enforce whitelist strictly
    const sqlitePathInState = path.join(stateArtifactDir, "sqlite", "local.sqlite");
    await mkdir(path.dirname(sqlitePathInState), { recursive: true });
    await writeFile(sqlitePathInState, "db", "utf8");

    // In worktree mode, deleting a file inside stateArtifactDir is BLOCKED
    await expect(
      assertSqliteTeardownAllowed({
        targetPath: sqlitePathInState,
        registryMeta: { kind: "sqlite", path: sqlitePathInState },
        worktreePath: worktreeDir,
        primaryWorktreePath: worktreeDir,
        isPrimary: true,
        artifactStorage: "worktree",
      }),
    ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

    // In state-dir mode, deleting inside stateArtifactDir is ALLOWED while outside / symlink is BLOCKED
    await expect(
      assertSqliteTeardownAllowed({
        targetPath: sqlitePathInState,
        registryMeta: { kind: "sqlite", path: sqlitePathInState },
        worktreePath: worktreeDir,
        primaryWorktreePath: worktreeDir,
        isPrimary: true,
        artifactStorage: "state-dir",
        workspaceArtifactDir: stateArtifactDir,
      }),
    ).resolves.toBe(sqlitePathInState);

    const escapedSqlite = path.join(stateArtifactDir, "escape-link", "secret.db");
    await expect(
      assertSqliteTeardownAllowed({
        targetPath: escapedSqlite,
        registryMeta: { kind: "sqlite", path: escapedSqlite },
        worktreePath: worktreeDir,
        primaryWorktreePath: worktreeDir,
        isPrimary: true,
        artifactStorage: "state-dir",
        workspaceArtifactDir: stateArtifactDir,
      }),
    ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

    const sqliteDriver = new SqliteDriver();
    await expect(
      sqliteDriver.provision(
        "local",
        { driver: "sqlite", mode: "empty", target: "escape-link/evil.sqlite" },
        {
          projectName: "sec",
          workspaceId: "a".repeat(64),
          slug: "main",
          slot: 0,
          worktreePath: worktreeDir,
          primaryWorktreePath: worktreeDir,
          repoCommonDir: path.join(worktreeDir, ".git"),
          isPrimary: false,
          baseVars: {},
          hostEnv: {},
          registry: createEmptyRegistry(),
          artifactStorage: "state-dir",
          workspaceArtifactDir: stateArtifactDir,
        },
      ),
    ).rejects.toBeInstanceOf(DriverError);

    // 3. DockerComposeDriver in state-dir mode passes `--project-directory <worktreePath>` and writes override to `<workspaceArtifactDir>/docker-compose.<stateName>.override.yml`
    await writeFile(
      path.join(worktreeDir, "docker-compose.yml"),
      'services:\n  cache:\n    image: redis:7-alpine\n    ports:\n      - "6379:6379"\n',
      "utf8",
    );
    const composeCalls: Array<readonly string[]> = [];
    const mockRunner: ComposeCommandRunner = async (_cmd, args) => {
      composeCalls.push(args);
      if (args[0] === "compose" && args[1] === "version") {
        return { stdout: "v2.29.1\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const composeDriver = new DockerComposeDriver({ runner: mockRunner });
    const composeRes = await composeDriver.provision(
      "infra",
      {
        driver: "docker-compose",
        compose_files: ["docker-compose.yml"],
        project_name_prefix: "wtlane_sec_",
        override_file: ".wtlane/docker-compose.override.yml",
        up_args: [],
        profiles: [],
        volumes: { strategy: "project_scoped", external_policy: "warn", down_volumes: false },
        services: { cache: { ports: [{ container: 6379, port_ref: "cache" }] } },
      },
      {
        projectName: "sec",
        workspaceId: "b".repeat(64),
        slug: "feat-x",
        slot: 1,
        worktreePath: worktreeDir,
        primaryWorktreePath: worktreeDir,
        repoCommonDir: path.join(worktreeDir, ".git"),
        isPrimary: false,
        ports: { cache: 52010 },
        baseVars: {},
        hostEnv: {},
        registry: createEmptyRegistry(),
        artifactStorage: "state-dir",
        workspaceArtifactDir: stateArtifactDir,
      },
    );

    const expectedOverride = path.join(stateArtifactDir, "docker-compose.infra.override.yml");
    expect(composeRes.meta.override_file).toBe(expectedOverride);
    expect(await exists(expectedOverride)).toBe(true);
    expect(await exists(path.join(worktreeDir, ".wtlane"))).toBe(false);
    expect(hasComposeManagedHeader(await readFile(expectedOverride, "utf8"))).toBe(true);

    const upArgs = composeCalls.find((c) => c.includes("up"));
    expect(upArgs?.slice(0, 5)).toEqual([
      "compose",
      "--project-directory",
      worktreeDir,
      "-p",
      composeRes.meta.project_name,
    ]);
    expect(upArgs).toContain(expectedOverride);

    // Cleanup rejects symlink escape outside stateArtifactDir
    await expect(
      cleanupComposeOverrideFile({
        worktreePath: worktreeDir,
        overrideFile: path.join(stateArtifactDir, "escape-link", "secret.db"),
        stateName: "infra",
        artifactStorage: "state-dir",
        workspaceArtifactDir: stateArtifactDir,
      }),
    ).rejects.toMatchObject({ code: "COMPOSE_PATH_SECURITY" });
  });

  it("refuses writes and chmod when <stateDir>/workspaces, <stateDir>/workspaces/<workspaceId>, or sqlite subdir is a symlink to an external directory", async () => {
    const root = await makeTempDir("wtlane-driver-symlink-guard-");
    const worktreeDir = path.join(root, "wt");
    await mkdir(worktreeDir, { recursive: true });
    const wsId = "c".repeat(64);
    const sqliteDriver = new SqliteDriver();

    // Case 1: <stateDir>/workspaces replaced with symlink -> external dir
    const stateDir1 = path.join(root, "state-1");
    const outside1 = path.join(root, "outside-1");
    await mkdir(stateDir1, { recursive: true });
    await mkdir(outside1, { recursive: true, mode: 0o755 });
    await chmod(outside1, 0o755);
    await symlink(outside1, path.join(stateDir1, "workspaces"));
    const wsArtifactDir1 = resolveWorkspaceArtifactDir(wsId, { stateDir: stateDir1 });

    await expect(
      sqliteDriver.provision(
        "local",
        { driver: "sqlite", mode: "empty" },
        {
          projectName: "sym",
          workspaceId: wsId,
          slug: "main",
          slot: 0,
          worktreePath: worktreeDir,
          primaryWorktreePath: worktreeDir,
          repoCommonDir: path.join(worktreeDir, ".git"),
          isPrimary: false,
          baseVars: {},
          hostEnv: {},
          registry: createEmptyRegistry(),
          artifactStorage: "state-dir",
          workspaceArtifactDir: wsArtifactDir1,
        },
      ),
    ).rejects.toMatchObject({ code: "SQLITE_PATH_SECURITY" });

    await expect(
      writeComposeOverrideFile({
        worktreePath: worktreeDir,
        overrideFile: ".wtlane/docker-compose.override.yml",
        stateName: "infra",
        serviceNames: ["cache"],
        managedPortsByService: {},
        projectName: "wtlane_sym_main_cccc",
        workspaceId: wsId,
        artifactStorage: "state-dir",
        workspaceArtifactDir: wsArtifactDir1,
      }),
    ).rejects.toMatchObject({ code: "COMPOSE_PATH_SECURITY" });

    expect((await stat(outside1)).mode & 0o777).toBe(0o755);
    expect(await readdir(outside1)).toEqual([]);

    // Case 2: <stateDir>/workspaces/<workspaceId> replaced with symlink -> external dir
    const stateDir2 = path.join(root, "state-2");
    const outside2 = path.join(root, "outside-2");
    await mkdir(path.join(stateDir2, "workspaces"), { recursive: true });
    await mkdir(outside2, { recursive: true, mode: 0o755 });
    await chmod(outside2, 0o755);
    const wsArtifactDir2 = resolveWorkspaceArtifactDir(wsId, { stateDir: stateDir2 });
    await symlink(outside2, wsArtifactDir2);

    await expect(
      sqliteDriver.provision(
        "local",
        { driver: "sqlite", mode: "empty" },
        {
          projectName: "sym",
          workspaceId: wsId,
          slug: "main",
          slot: 0,
          worktreePath: worktreeDir,
          primaryWorktreePath: worktreeDir,
          repoCommonDir: path.join(worktreeDir, ".git"),
          isPrimary: false,
          baseVars: {},
          hostEnv: {},
          registry: createEmptyRegistry(),
          artifactStorage: "state-dir",
          workspaceArtifactDir: wsArtifactDir2,
        },
      ),
    ).rejects.toMatchObject({ code: "SQLITE_PATH_SECURITY" });

    await expect(
      writeComposeOverrideFile({
        worktreePath: worktreeDir,
        overrideFile: ".wtlane/docker-compose.override.yml",
        stateName: "infra",
        serviceNames: ["cache"],
        managedPortsByService: {},
        projectName: "wtlane_sym_main_cccc",
        workspaceId: wsId,
        artifactStorage: "state-dir",
        workspaceArtifactDir: wsArtifactDir2,
      }),
    ).rejects.toMatchObject({ code: "COMPOSE_PATH_SECURITY" });

    expect((await stat(outside2)).mode & 0o777).toBe(0o755);
    expect(await readdir(outside2)).toEqual([]);

    // Case 3: <stateDir>/workspaces/<workspaceId>/sqlite replaced with symlink -> external dir
    const stateDir3 = path.join(root, "state-3");
    const outside3 = path.join(root, "outside-3");
    const wsArtifactDir3 = resolveWorkspaceArtifactDir(wsId, { stateDir: stateDir3 });
    await mkdir(wsArtifactDir3, { recursive: true });
    await mkdir(outside3, { recursive: true, mode: 0o755 });
    await chmod(outside3, 0o755);
    await symlink(outside3, path.join(wsArtifactDir3, "sqlite"));

    await expect(
      sqliteDriver.provision(
        "local",
        { driver: "sqlite", mode: "empty" },
        {
          projectName: "sym",
          workspaceId: wsId,
          slug: "main",
          slot: 0,
          worktreePath: worktreeDir,
          primaryWorktreePath: worktreeDir,
          repoCommonDir: path.join(worktreeDir, ".git"),
          isPrimary: false,
          baseVars: {},
          hostEnv: {},
          registry: createEmptyRegistry(),
          artifactStorage: "state-dir",
          workspaceArtifactDir: wsArtifactDir3,
        },
      ),
    ).rejects.toMatchObject({ code: "SQLITE_PATH_SECURITY" });

    expect((await stat(outside3)).mode & 0o777).toBe(0o755);
    expect(await readdir(outside3)).toEqual([]);
  });

  const dockerIt = DOCKER_STATUS.ok || REQUIRE_DOCKER_TESTS ? it : it.skip;

  dockerIt(
    "runs real Docker Compose in sidecar state-dir mode with --project-directory relative bind mounts, zero repo untracked files, --keep-state preservation, and clean down/gc",
    async () => {
      if (!DOCKER_STATUS.ok) {
        throw new Error(
          `WTLANE_REQUIRE_DOCKER_TESTS=1 but Docker is unavailable: ${DOCKER_STATUS.reason}`,
        );
      }

      const root = await makeTempDir("wtlane-sidecar-docker-");
      const configDir = path.join(root, "cfg");
      const stateDir = path.join(root, "state");

      const repoDir = await initRepo(path.join(root, "compose-sidecar-repo"), {
        "README.md": "# compose sidecar\n",
        "mounted-data/marker.txt": "hello-from-worktree-bind-mount\n",
        "docker-compose.yml": [
          "services:",
          "  cache:",
          "    image: redis:7-alpine",
          "    volumes:",
          "      - ./mounted-data:/mnt/worktree-data:ro",
          "    ports:",
          '      - "6379:6379"',
        ].join("\n"),
      });

      const wtFeature = path.join(root, "wt-compose-feat");
      await git(repoDir, ["worktree", "add", "-b", "feat/compose-sidecar", wtFeature]);

      // Write a sidecar config enabling [state.infra] with docker-compose
      const wtMain = await detectWorktree(repoDir);
      const repoKey = buildRepoKey(wtMain.gitCommonDir);
      const sidecarPath = resolveRepoSidecarConfigPath(repoKey, { configDir });
      await mkdir(path.dirname(sidecarPath), { recursive: true, mode: 0o700 });
      await writeFile(
        sidecarPath,
        `
version = 1

[project]
name = "compose-sc"

[ports]
pool = [54000, 54999]
slot_size = 10

[ports.services]
cache = 0

[env]
output_mode = "none"
protect_main_db = true

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_sc_"

[[state.infra.services.cache.ports]]
container = 6379
port_ref = "cache"

[proxy]
mode = "off"
`,
        "utf8",
      );

      const env = { ...process.env, WTLANE_CONFIG_DIR: configDir, WTLANE_STATE_DIR: stateDir };

      // 1. Up linked worktree in sidecar state-dir mode
      const upRes = await runUp({
        worktreePath: wtFeature,
        env,
        registry: { stateDir },
        configDir,
        noProxy: true,
      });
      const projectName = upRes.resources.infra?.project_name;
      expect(projectName).toMatch(/^wtlane_sc_/);
      if (projectName) {
        dockerProjectsToClean.push(projectName);
      }

      const artifactDir = resolveWorkspaceArtifactDir(upRes.worktree.workspaceId, { stateDir });
      const overridePath = path.join(artifactDir, "docker-compose.infra.override.yml");
      expect(upRes.configSource).toBe("sidecar");
      expect(upRes.artifactStorage).toBe("state-dir");
      expect(upRes.resources.infra?.override_file).toBe(overridePath);
      expect(await exists(overridePath)).toBe(true);
      expect(await exists(path.join(wtFeature, ".wtlane"))).toBe(false);

      // Repo MUST stay 100% clean!
      await assertGitClean(wtFeature, "sidecar docker-compose up");
      await assertGitClean(repoDir, "sidecar docker-compose up (primary)");

      // Verify relative bind mount `./mounted-data` resolved against `--project-directory <wtFeature>`!
      const { stdout: mountedContent } = await execFileAsync(
        "docker",
        [
          "compose",
          "-p",
          String(projectName),
          "exec",
          "-T",
          "cache",
          "cat",
          "/mnt/worktree-data/marker.txt",
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(mountedContent.trim()).toBe("hello-from-worktree-bind-mount");

      // 2. `down --keep-state` preserves `<workspaceArtifactDir>` and containers
      const kept = await runDown({
        worktreePath: wtFeature,
        keepState: true,
        env,
        registry: { stateDir },
        configDir,
      });
      expect(kept.workspaceState).toBe("stopped");
      expect(await exists(artifactDir)).toBe(true);
      expect(await exists(overridePath)).toBe(true);

      // 3. Final `down` tears down Compose stack AND deletes `<workspaceArtifactDir>`
      const fullDown = await runDown({
        worktreePath: wtFeature,
        keepState: false,
        env,
        registry: { stateDir },
        configDir,
      });
      expect(fullDown.workspaceState).toBe("removed");
      expect(await exists(overridePath)).toBe(false);
      expect(await exists(artifactDir)).toBe(false);
      await assertGitClean(wtFeature, "sidecar docker-compose down");
    },
    120_000,
  );
});
