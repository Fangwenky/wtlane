import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonEnvelope } from "../../src/cli/output.js";
import { createProgram, EXIT_ERROR, EXIT_OK } from "../../src/cli/program.js";
import {
  checkPathAccess,
  type GcFailureItem,
  readRegistry,
  runDown,
  runGc,
  runUp,
  updateRegistry,
  writeRegistry,
} from "../../src/core/index.js";
import {
  createDefaultDriverRegistry,
  DriverError,
  isComposeVersionSupported,
  parseComposeVersion,
  RespRedisClient,
  type StateDriver,
} from "../../src/drivers/index.js";
import { BuiltinProxyBackend } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

const REQUIRE_DOCKER_TESTS = process.env.WTLANE_REQUIRE_DOCKER_TESTS === "1";
const TEST_REDIS_URL = process.env.WTLANE_TEST_REDIS_URL?.trim();
const TEST_POSTGRES_URL = process.env.WTLANE_TEST_POSTGRES_URL?.trim();

async function checkDockerComposeAvailable(): Promise<{ ok: boolean; reason?: string }> {
  try {
    await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch (error) {
    return {
      ok: false,
      reason: `Docker daemon unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  try {
    const { stdout } = await execFileAsync("docker", ["compose", "version", "--short"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const parsed = parseComposeVersion(stdout);
    if (!parsed || !isComposeVersionSupported(parsed)) {
      return {
        ok: false,
        reason: `Docker Compose >= 2.20.0 required, got "${stdout.trim()}"`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `Docker Compose unavailable: ${error instanceof Error ? error.message : String(error)}`,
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

async function dockerCmd(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    ...(cwd ? { cwd } : {}),
    encoding: "utf8",
    timeout: 60_000,
  });
  return stdout.trim();
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen({ host: "127.0.0.1", port: 0 }, () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpGet(
  port: number,
  hostHeader: string,
  reqPath = "/",
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: reqPath,
        headers: { Host: hostHeader, Accept: "application/json" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function runCliCommand(
  args: string[],
  options: { cwd: string; stateDir: string; env?: NodeJS.ProcessEnv },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  const program = createProgram({
    cwd: options.cwd,
    stateDir: options.stateDir,
    env: {
      ...(options.env ?? process.env),
      WTLANE_STATE_DIR: options.stateDir,
    },
    stdout: (m) => {
      stdout += m;
    },
    stderr: (m) => {
      stderr += m;
    },
    onExitCode: (code) => {
      exitCode = code;
    },
  });
  await program.parseAsync(["node", "wtlane", ...args]);
  return { exitCode, stdout, stderr };
}

describe("wtlane gc — orphan detection, teardown, dry-run, and failure policies", () => {
  const tempDirs: string[] = [];
  const stateDirsToStop: string[] = [];
  const composeProjectsToCleanup: string[] = [];
  const builtinBackend = new BuiltinProxyBackend();

  afterEach(async () => {
    for (const proj of composeProjectsToCleanup.splice(0)) {
      await dockerCmd(["compose", "-p", proj, "down", "-v", "--remove-orphans"]).catch(() => {});
    }
    for (const stateDir of stateDirsToStop.splice(0)) {
      await builtinBackend.stop({ stateDir }).catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    const realDir = await realpath(dir);
    tempDirs.push(realDir);
    return realDir;
  }

  async function makeShortStateDir(): Promise<string> {
    const dir = await mkdtemp(path.join("/tmp", "wtl-gc-"));
    const realDir = await realpath(dir);
    tempDirs.push(realDir);
    stateDirsToStop.push(realDir);
    return realDir;
  }

  it("recovers active and stopped orphaned worktrees across repos (--all), supports --dry-run, and reloads built-in proxy", async () => {
    const root = await makeTempDir("wtlane-gc-nodocker-");
    const stateDir = await makeShortStateDir();
    const proxyPort = await allocateFreePort();

    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });

    const tomlA = `
version = 1
[project]
name = "gc-repo-a"
[ports]
pool = [50100, 50199]
slot_size = 10
[ports.services]
web = 0
[state.local_db]
driver = "sqlite"
mode = "empty"
target = ".wtlane/dev.sqlite"
[proxy]
mode = "builtin"
port = ${proxyPort}
[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`;

    await git(repoA, ["init", "-b", "main"]);
    await writeFile(path.join(repoA, "wtlane.toml"), tomlA, "utf8");
    await git(repoA, ["add", "."]);
    await git(repoA, ["commit", "-m", "init A"]);

    const wtActiveOrphan = path.join(root, "wt-active-orphan");
    const wtStoppedOrphan = path.join(root, "wt-stopped-orphan");
    await git(repoA, ["worktree", "add", "-b", "feat/active-orphan", wtActiveOrphan]);
    await git(repoA, ["worktree", "add", "-b", "feat/stopped-orphan", wtStoppedOrphan]);

    await runUp({ worktreePath: wtActiveOrphan, registry: { stateDir } });
    await runUp({ worktreePath: wtStoppedOrphan, registry: { stateDir } });
    // Stop second worktree with --keep-state (remains in registry as `stopped` with sqlite resource)
    await runDown({ worktreePath: wtStoppedOrphan, registry: { stateDir }, keepState: true });

    // Repo B with an active orphan
    const tomlB = `
version = 1
[project]
name = "gc-repo-b"
[ports]
pool = [50200, 50299]
slot_size = 10
[ports.services]
web = 0
[state.local_db]
driver = "sqlite"
mode = "empty"
target = ".wtlane/b.sqlite"
[proxy]
mode = "off"
`;
    await git(repoB, ["init", "-b", "main"]);
    await writeFile(path.join(repoB, "wtlane.toml"), tomlB, "utf8");
    await git(repoB, ["add", "."]);
    await git(repoB, ["commit", "-m", "init B"]);
    const wtBOrphan = path.join(root, "wt-b-orphan");
    await git(repoB, ["worktree", "add", "-b", "feat/repo-b-orphan", wtBOrphan]);
    await runUp({ worktreePath: wtBOrphan, registry: { stateDir } });

    // Verify route is currently registered in built-in proxy (502 because no upstream listening, NOT 404)
    const beforeGcHttp = await httpGet(proxyPort, `feat-active-orphan.localhost:${proxyPort}`);
    expect(beforeGcHttp.statusCode).toBe(502);

    // Delete all 3 worktree directories directly with rm -rf to create orphans!
    await rm(wtActiveOrphan, { recursive: true, force: true });
    await rm(wtStoppedOrphan, { recursive: true, force: true });
    await rm(wtBOrphan, { recursive: true, force: true });

    // 1. Repo-scoped `wtlane gc --dry-run --json` inside repoA sees only repoA's 2 orphans (active + stopped) and leaves registry untouched
    const dryRunRes = await runCliCommand(["gc", "--dry-run", "--json"], {
      cwd: repoA,
      stateDir,
    });
    expect(dryRunRes.exitCode).toBe(EXIT_OK);
    const dryEnv = JSON.parse(dryRunRes.stdout) as JsonEnvelope<{
      scope: string;
      dry_run: boolean;
      orphans: Array<{ slug: string; state: string; reason: string }>;
      cleaned: unknown[];
    }>;
    expect(dryEnv.ok).toBe(true);
    expect(dryEnv.data?.scope).toBe("repo");
    expect(dryEnv.data?.dry_run).toBe(true);
    expect(dryEnv.data?.orphans.map((o) => o.slug)).toEqual([
      "feat-active-orphan",
      "feat-stopped-orphan",
    ]);
    expect(dryEnv.data?.cleaned).toHaveLength(0);

    // Registry still has all 3 workspaces after dry-run
    const regAfterDry = await readRegistry({ stateDir });
    expect(Object.keys(regAfterDry.workspaces)).toHaveLength(3);

    // 2. Repo-scoped `wtlane gc --json` cleans repoA's 2 orphans and reloads built-in proxy
    const gcRepoA = await runCliCommand(["gc", "--json"], { cwd: repoA, stateDir });
    expect(gcRepoA.exitCode).toBe(EXIT_OK);
    const gcRepoAEnv = JSON.parse(gcRepoA.stdout) as JsonEnvelope<{
      cleaned: Array<{ slug: string }>;
      proxy_reloaded: boolean;
    }>;
    expect(gcRepoAEnv.ok).toBe(true);
    expect(gcRepoAEnv.data?.cleaned.map((c) => c.slug)).toEqual([
      "feat-active-orphan",
      "feat-stopped-orphan",
    ]);
    expect(gcRepoAEnv.data?.proxy_reloaded).toBe(true);

    // Built-in proxy must now return 404 for the collected orphan route!
    const afterGcHttp = await httpGet(proxyPort, `feat-active-orphan.localhost:${proxyPort}`);
    expect(afterGcHttp.statusCode).toBe(404);

    // Repo B orphan is still intact until `--all` is run
    const regAfterRepoA = await readRegistry({ stateDir });
    expect(Object.keys(regAfterRepoA.workspaces)).toHaveLength(1);

    // 3. Global `wtlane gc --all --json` (even from a non-git directory like /tmp!) cleans repoB's orphan
    const gcAll = await runCliCommand(["gc", "--all", "--json"], { cwd: root, stateDir });
    expect(gcAll.exitCode).toBe(EXIT_OK);
    const gcAllEnv = JSON.parse(gcAll.stdout) as JsonEnvelope<{
      scope: string;
      cleaned: Array<{ slug: string }>;
    }>;
    expect(gcAllEnv.ok).toBe(true);
    expect(gcAllEnv.data?.scope).toBe("all");
    expect(gcAllEnv.data?.cleaned.map((c) => c.slug)).toEqual(["feat-repo-b-orphan"]);

    const regFinal = await readRegistry({ stateDir });
    expect(Object.keys(regFinal.workspaces)).toHaveLength(0);
  });

  it("retains failed orphan entries in registry.json by default (non-zero exit) and continues cleaning remaining resources/orphans under --force", async () => {
    const root = await makeTempDir("wtlane-gc-failpolicy-");
    const stateDir = await makeShortStateDir();
    const now = new Date().toISOString();

    const missingWt1 = path.join(root, "deleted-wt-1");
    const missingWt2 = path.join(root, "deleted-wt-2");

    const seedRegistry = async (): Promise<void> => {
      await writeRegistry(
        {
          version: 1,
          updated_at: now,
          workspaces: {
            "ws-fail-1": {
              workspace_id: "ws-fail-1",
              repo_common_dir: path.join(root, "repo/.git"),
              worktree_path: missingWt1,
              slug: "orphan-a",
              state: "active",
              slot: 0,
              ports: { web: 50300 },
              resources: {
                failing_db: {
                  kind: "postgres",
                  strategy: "template",
                  database: "wtlane_fail_1",
                  host: "127.0.0.1",
                  port: 5432,
                },
                good_cache: {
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
            "ws-ok-2": {
              workspace_id: "ws-ok-2",
              repo_common_dir: path.join(root, "repo/.git"),
              worktree_path: missingWt2,
              slug: "orphan-b",
              state: "active",
              slot: 1,
              ports: { web: 50310 },
              resources: {
                good_cache_2: {
                  kind: "redis",
                  strategy: "db_index",
                  host: "127.0.0.1",
                  port: 6379,
                  db: 3,
                },
              },
              routes: {},
              updated_at: now,
            },
          },
        },
        { stateDir },
      );
    };

    const tornDownCalls: string[] = [];
    const fakePgDriver: StateDriver = {
      kind: "postgres",
      validateConfig() {},
      async provision() {
        throw new Error("unused");
      },
      async reset() {
        throw new Error("unused");
      },
      async teardown(name) {
        tornDownCalls.push(`pg:${name}`);
        throw new DriverError("PG_DROP_FAILED", "postgres", "simulated PG connection refused", {
          stateName: name,
        });
      },
      async healthcheck() {
        return { healthy: false };
      },
      async resolveTemplateVars() {
        return {};
      },
    };
    const fakeRedisDriver: StateDriver = {
      kind: "redis",
      validateConfig() {},
      async provision() {
        throw new Error("unused");
      },
      async reset() {
        throw new Error("unused");
      },
      async teardown(name) {
        tornDownCalls.push(`redis:${name}`);
        return undefined;
      },
      async healthcheck() {
        return { healthy: true };
      },
      async resolveTemplateVars() {
        return {};
      },
    };
    const mockDriverRegistry = createDefaultDriverRegistry();
    mockDriverRegistry.register(fakePgDriver);
    mockDriverRegistry.register(fakeRedisDriver);

    // Case 1: Default (without --force) stops on failure and retains BOTH ws-fail-1 (with its uncleaned resources) and ws-ok-2
    await seedRegistry();
    const defaultResult = await runGc({
      cwd: root,
      all: true,
      force: false,
      registry: { stateDir },
      driverRegistry: mockDriverRegistry,
    });
    expect(defaultResult.failures).toHaveLength(1);
    expect(defaultResult.failures[0]?.slug).toBe("orphan-a");
    expect(defaultResult.failures[0]?.target).toBe("failing_db");
    expect(defaultResult.cleanedWorkspaces).toHaveLength(0);
    expect(defaultResult.retainedWorkspaces).toHaveLength(1);
    expect(tornDownCalls).toEqual(["pg:failing_db"]);

    const regAfterDefault = await readRegistry({ stateDir });
    expect(regAfterDefault.workspaces["ws-fail-1"]?.resources.failing_db).toBeDefined();
    expect(regAfterDefault.workspaces["ws-ok-2"]).toBeDefined();

    // Case 2: With `--force`, continues cleaning good_cache on orphan-a AND all of orphan-b, removes orphan-b from registry,
    // retains ONLY failing_db on orphan-a, and reports full failure details!
    tornDownCalls.length = 0;
    await seedRegistry();
    const forceResult = await runGc({
      cwd: root,
      all: true,
      force: true,
      registry: { stateDir },
      driverRegistry: mockDriverRegistry,
    });
    expect(forceResult.failures).toHaveLength(1);
    expect(forceResult.failures[0]?.target).toBe("failing_db");
    expect(forceResult.cleanedWorkspaces.map((w) => w.slug)).toEqual(["orphan-b"]);
    expect(forceResult.retainedWorkspaces).toEqual([
      {
        workspace_id: "ws-fail-1",
        slug: "orphan-a",
        worktree_path: missingWt1,
        cleaned_resources: ["good_cache"],
        retained_resources: ["failing_db"],
        retained_aliases: [],
      },
    ]);
    expect(tornDownCalls).toEqual(["pg:failing_db", "redis:good_cache", "redis:good_cache_2"]);

    const regAfterForce = await readRegistry({ stateDir });
    // orphan-b completely removed; orphan-a kept with ONLY failing_db so it cannot silently leak
    expect(regAfterForce.workspaces["ws-ok-2"]).toBeUndefined();
    expect(Object.keys(regAfterForce.workspaces["ws-fail-1"]?.resources ?? {})).toEqual([
      "failing_db",
    ]);

    // Case 3: Verify CLI returns non-zero exit code + structured JSON failure list when a real teardown fails (e.g. missing PG URL)
    const cliFailStateDir = await makeShortStateDir();
    await writeRegistry(
      {
        version: 1,
        updated_at: now,
        workspaces: {
          "ws-cli-fail": {
            workspace_id: "ws-cli-fail",
            repo_common_dir: path.join(root, "repo/.git"),
            worktree_path: missingWt1,
            slug: "orphan-pg-missing-url",
            state: "active",
            slot: 0,
            ports: {},
            resources: {
              db: {
                kind: "postgres",
                strategy: "template",
                database: "wtlane_missing_url_db",
                host: "127.0.0.1",
                port: 5432,
              },
            },
            routes: {},
            updated_at: now,
          },
        },
      },
      { stateDir: cliFailStateDir },
    );

    const cliFailRes = await runCliCommand(["gc", "--all", "--force", "--json"], {
      cwd: root,
      stateDir: cliFailStateDir,
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(cliFailRes.exitCode).toBe(EXIT_ERROR);
    const cliFailEnv = JSON.parse(cliFailRes.stdout) as JsonEnvelope<{
      failures: GcFailureItem[];
      retained: Array<{ slug: string }>;
    }>;
    expect(cliFailEnv.ok).toBe(false);
    expect(cliFailEnv.error?.code).toBe("GC_PARTIAL_FAILURE");
    expect(cliFailEnv.data?.failures).toHaveLength(1);
    expect(cliFailEnv.data?.failures[0]?.slug).toBe("orphan-pg-missing-url");
    expect(cliFailEnv.data?.retained).toHaveLength(1);

    // Entry was NOT dropped from registry.json
    const regAfterCliFail = await readRegistry({ stateDir: cliFailStateDir });
    expect(regAfterCliFail.workspaces["ws-cli-fail"]).toBeDefined();
  });

  it("skips git-locked worktrees, conservatively skips non-ENOENT access errors (EACCES), and protects concurrently updated entries via Phase 2 CAS", async () => {
    const root = await makeTempDir("wtlane-gc-hardening-");
    const stateDir = await makeShortStateDir();
    const repoDir = path.join(root, "repo");
    await mkdir(repoDir, { recursive: true });

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `
version = 1
[project]
name = "gc-hardening"
[ports]
pool = [50400, 50499]
slot_size = 10
[ports.services]
web = 0
[state.local_db]
driver = "sqlite"
mode = "empty"
target = ".wtlane/dev.sqlite"
[proxy]
mode = "off"
`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    // 1. Locked worktree whose directory is removed (simulating removable drive) must be skipped with warning!
    const lockedWt = path.join(root, "wt-locked");
    await git(repoDir, ["worktree", "add", "-b", "feat/locked-wt", lockedWt]);
    const lockedUp = await runUp({ worktreePath: lockedWt, registry: { stateDir } });
    await git(repoDir, ["worktree", "lock", "--reason", "on removable disk", lockedWt]);
    await rm(lockedWt, { recursive: true, force: true });

    const lockedGc = await runGc({ cwd: repoDir, registry: { stateDir } });
    expect(lockedGc.orphans).toHaveLength(0);
    expect(lockedGc.cleanedWorkspaces).toHaveLength(0);
    expect(lockedGc.warnings.some((w) => /locked/i.test(w))).toBe(true);
    const regAfterLocked = await readRegistry({ stateDir });
    expect(regAfterLocked.workspaces[lockedUp.worktree.workspaceId]).toBeDefined();

    // Unlock and verify clean state for next assertion
    await git(repoDir, ["worktree", "unlock", lockedWt]);

    // 2. Non-ENOENT access error (EACCES) must warn and conservatively skip (NOT treat as orphan!)
    const eaccesWt = path.join(root, "wt-eacces");
    await git(repoDir, ["worktree", "add", "-b", "feat/eacces-wt", eaccesWt]);
    const eaccesUp = await runUp({ worktreePath: eaccesWt, registry: { stateDir } });

    const eaccesGc = await runGc({
      cwd: repoDir,
      registry: { stateDir },
      pathChecker: async (filePath) => {
        if (filePath === eaccesUp.worktree.path) {
          return { state: "error", code: "EACCES", message: "EACCES: permission denied" };
        }
        return checkPathAccess(filePath);
      },
    });
    expect(eaccesGc.orphans.some((o) => o.workspace_id === eaccesUp.worktree.workspaceId)).toBe(
      false,
    );
    expect(eaccesGc.warnings.some((w) => w.includes("EACCES"))).toBe(true);
    const regAfterEacces = await readRegistry({ stateDir });
    expect(regAfterEacces.workspaces[eaccesUp.worktree.workspaceId]).toBeDefined();

    // 3. Phase 2 CAS protection: concurrent `wtlane up` modifies entry `updated_at` during unlocked teardown
    const casStateDir = await makeShortStateDir();
    const casMissingPath = path.join(root, "cas-missing-wt");
    const initialUpdatedAt = "2026-01-01T00:00:00.000Z";
    const concurrentUpdatedAt = "2026-01-01T00:05:00.000Z";
    await writeRegistry(
      {
        version: 1,
        updated_at: initialUpdatedAt,
        workspaces: {
          "ws-cas-race": {
            workspace_id: "ws-cas-race",
            repo_common_dir: path.join(repoDir, ".git"),
            worktree_path: casMissingPath,
            slug: "cas-race-wt",
            state: "active",
            slot: 0,
            ports: { web: 50450 },
            resources: {
              cache: {
                kind: "redis",
                strategy: "db_index",
                host: "127.0.0.1",
                port: 6379,
                db: 4,
              },
            },
            routes: {},
            updated_at: initialUpdatedAt,
          },
        },
      },
      { stateDir: casStateDir },
    );

    const casDrivers = createDefaultDriverRegistry();
    casDrivers.register({
      kind: "redis",
      validateConfig() {},
      async provision() {
        throw new Error("unused");
      },
      async reset() {
        throw new Error("unused");
      },
      async teardown() {
        // Simulate a concurrent `wtlane up` rebuilding the workspace with a new updated_at!
        await updateRegistry(
          (current) => ({
            ...current,
            workspaces: {
              ...current.workspaces,
              "ws-cas-race": {
                ...(current.workspaces["ws-cas-race"] as NonNullable<
                  (typeof current.workspaces)[string]
                >),
                ports: { web: 50460 },
                updated_at: concurrentUpdatedAt,
              },
            },
            updated_at: concurrentUpdatedAt,
          }),
          { stateDir: casStateDir },
        );
        return undefined;
      },
      async healthcheck() {
        return { healthy: true };
      },
      async resolveTemplateVars() {
        return {};
      },
    });

    const casGc = await runGc({
      cwd: repoDir,
      all: true,
      registry: { stateDir: casStateDir },
      driverRegistry: casDrivers,
    });
    expect(casGc.cleanedWorkspaces).toHaveLength(0);
    expect(casGc.warnings.some((w) => /modified concurrently/i.test(w))).toBe(true);

    // Concurrently recreated entry MUST remain intact in registry.json!
    const regAfterCas = await readRegistry({ stateDir: casStateDir });
    expect(regAfterCas.workspaces["ws-cas-race"]?.updated_at).toBe(concurrentUpdatedAt);
    expect(regAfterCas.workspaces["ws-cas-race"]?.ports.web).toBe(50460);
  });

  const dockerIt = DOCKER_STATUS.ok || REQUIRE_DOCKER_TESTS ? it : it.skip;

  dockerIt(
    "end-to-end gc reclaims orphaned Docker Compose containers/volumes, SQLite, optional Redis/PG, and built-in proxy routes while leaving manual non-wtlane Compose projects untouched",
    async () => {
      if (!DOCKER_STATUS.ok) {
        throw new Error(
          `WTLANE_REQUIRE_DOCKER_TESTS=1 is set, but Docker Compose is unavailable: ${DOCKER_STATUS.reason}`,
        );
      }

      const root = await makeTempDir("wtlane-gc-docker-e2e-");
      const stateDir = await makeShortStateDir();
      const proxyPort = await allocateFreePort();
      const suffix = randomBytes(3).toString("hex");
      const manualProjectName = `manual_canary_${suffix}`;
      composeProjectsToCleanup.push(manualProjectName);

      // 1. Start a manual non-wtlane Docker Compose canary project to prove gc NEVER touches it!
      const manualDir = path.join(root, "manual-canary");
      await mkdir(manualDir, { recursive: true });
      await writeFile(
        path.join(manualDir, "docker-compose.yml"),
        `services:
  canary:
    image: redis:7-alpine
    volumes:
      - canary_data:/data
volumes:
  canary_data:
`,
        "utf8",
      );
      await dockerCmd(["compose", "-p", manualProjectName, "up", "-d"], manualDir);
      const manualIdsBefore = (
        await dockerCmd([
          "ps",
          "-aq",
          "--filter",
          `label=com.docker.compose.project=${manualProjectName}`,
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      expect(manualIdsBefore.length).toBe(1);

      // 2. Create a real git repo with Docker Compose + SQLite (+ Redis/PG when available in CI) + built-in proxy
      const mainRepo = path.join(root, "main-repo");
      await mkdir(mainRepo, { recursive: true });
      await git(mainRepo, ["init", "-b", "main"]);

      await writeFile(
        path.join(mainRepo, "docker-compose.yml"),
        `services:
  cache:
    image: redis:7-alpine
    ports:
      - "6379:6379"
    volumes:
      - cache_data:/data
volumes:
  cache_data:
`,
        "utf8",
      );

      const extraStateSections: string[] = [];
      const extraEnvVars: Record<string, string> = {};
      if (TEST_REDIS_URL) {
        extraStateSections.push(`
[state.shared_redis]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
db_min = 1
db_max = 15
`);
        extraEnvVars.REDIS_URL = TEST_REDIS_URL;
      }
      if (TEST_POSTGRES_URL) {
        extraStateSections.push(`
[state.pg_db]
driver = "postgres"
mode = "template"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
prefix = "wtlane_gc_"
template = "template1"
`);
        extraEnvVars.WTLANE_PG_ADMIN_URL = TEST_POSTGRES_URL;
      }

      const wtlaneToml = `
version = 1

[project]
name = "gc-e2e-${suffix}"

[ports]
pool = [51100, 51199]
slot_size = 10

[ports.services]
web = 0
cache = 1

[env]
output_mode = "file"
target = ".env.wtlane"
protect_main_db = false

[env.vars]
PORT = "{{ports.web}}"
APP_URL = "{{routes.web.url}}"

[state.sqlite_local]
driver = "sqlite"
mode = "empty"
target = ".wtlane/orphan.sqlite"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_gce2e_"
up_args = ["--remove-orphans"]

[state.infra.volumes]
strategy = "project_scoped"
down_volumes = true

[[state.infra.services.cache.ports]]
container = 6379
port_ref = "cache"
${extraStateSections.join("\n")}

[proxy]
mode = "builtin"
port = ${proxyPort}

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`;

      await writeFile(path.join(mainRepo, "wtlane.toml"), wtlaneToml, "utf8");
      await git(mainRepo, ["add", "."]);
      await git(mainRepo, ["commit", "-m", "initial"]);

      const orphanWt = path.join(root, `wt-orphan-${suffix}`);
      await git(mainRepo, ["worktree", "add", "-b", `feat/gc-${suffix}`, orphanWt]);

      const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...extraEnvVars,
        WTLANE_STATE_DIR: stateDir,
      };

      const upRes = await runUp({
        worktreePath: orphanWt,
        registry: { stateDir },
        env: testEnv,
      });

      const composeProject = upRes.resources.infra?.project_name;
      expect(composeProject).toBeDefined();
      if (!composeProject) {
        throw new Error("Expected compose project_name");
      }
      composeProjectsToCleanup.push(composeProject);

      // If Redis container is configured, write a marker key to verify FLUSHDB during gc!
      const leasedRedisDb = upRes.resources.shared_redis?.db;
      if (TEST_REDIS_URL && leasedRedisDb !== undefined) {
        const parsedRedis = new URL(TEST_REDIS_URL);
        const client = new RespRedisClient({
          host: parsedRedis.hostname || "127.0.0.1",
          port: parsedRedis.port ? Number.parseInt(parsedRedis.port, 10) : 6379,
          tls: parsedRedis.protocol === "rediss:",
          timeoutMs: 5_000,
        });
        await client.connect();
        await client.select(leasedRedisDb);
        await client.command(["SET", "gc_orphan_key", "should_be_flushed"]);
        await client.close();
      }

      // Verify Compose container + volume exist and proxy route is active
      const wtlaneContainersBefore = (
        await dockerCmd([
          "ps",
          "-aq",
          "--filter",
          `label=com.docker.compose.project=${composeProject}`,
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      expect(wtlaneContainersBefore.length).toBe(1);

      const wtlaneVolumesBefore = (
        await dockerCmd([
          "volume",
          "ls",
          "-q",
          "--filter",
          `label=com.docker.compose.project=${composeProject}`,
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      expect(wtlaneVolumesBefore.length).toBeGreaterThanOrEqual(1);

      const routeBefore = await httpGet(proxyPort, `${upRes.slug}.localhost:${proxyPort}`);
      expect(routeBefore.statusCode).toBe(502); // route registered (no web server started yet)

      // 3. Delete the worktree directory manually via `rm -rf` to create a real orphan!
      await rm(orphanWt, { recursive: true, force: true });

      // 4. `wtlane gc --dry-run --json` detects orphan & all resources/routes with ZERO side effects
      const dryRunCli = await runCliCommand(["gc", "--dry-run", "--json"], {
        cwd: mainRepo,
        stateDir,
        env: testEnv,
      });
      expect(dryRunCli.exitCode).toBe(EXIT_OK);
      const dryRunEnv = JSON.parse(dryRunCli.stdout) as JsonEnvelope<{
        dry_run: boolean;
        orphans: Array<{
          slug: string;
          reason: string;
          resources: Record<string, unknown>;
          routes: Record<string, unknown>;
        }>;
      }>;
      expect(dryRunEnv.ok).toBe(true);
      expect(dryRunEnv.data?.dry_run).toBe(true);
      expect(dryRunEnv.data?.orphans).toHaveLength(1);
      expect(dryRunEnv.data?.orphans[0]?.slug).toBe(upRes.slug);
      expect(dryRunEnv.data?.orphans[0]?.resources.infra).toBeDefined();
      expect(dryRunEnv.data?.orphans[0]?.resources.sqlite_local).toBeDefined();
      expect(dryRunEnv.data?.orphans[0]?.routes.web).toBeDefined();

      // Confirm zero side effects after --dry-run
      const containersStillUp = (
        await dockerCmd([
          "ps",
          "-aq",
          "--filter",
          `label=com.docker.compose.project=${composeProject}`,
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      expect(containersStillUp.length).toBe(1);

      // 5. Real `wtlane gc --json` cleans 100% of Compose containers/volumes, SQLite/Redis/PG, proxy route & registry
      const gcCli = await runCliCommand(["gc", "--json"], {
        cwd: mainRepo,
        stateDir,
        env: testEnv,
      });
      expect(gcCli.exitCode).toBe(EXIT_OK);
      const gcEnv = JSON.parse(gcCli.stdout) as JsonEnvelope<{
        cleaned: Array<{ slug: string; torn_down_resources: Record<string, unknown> }>;
        failures: unknown[];
        proxy_reloaded: boolean;
      }>;
      expect(gcEnv.ok).toBe(true);
      expect(gcEnv.data?.failures).toEqual([]);
      expect(gcEnv.data?.cleaned).toHaveLength(1);
      expect(gcEnv.data?.cleaned[0]?.slug).toBe(upRes.slug);
      expect(gcEnv.data?.proxy_reloaded).toBe(true);

      // Verify 0 residual wtlane Compose containers AND 0 residual volumes!
      const wtlaneContainersAfter = (
        await dockerCmd([
          "ps",
          "-aq",
          "--filter",
          `label=com.docker.compose.project=${composeProject}`,
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      expect(wtlaneContainersAfter).toEqual([]);

      const wtlaneVolumesAfter = (
        await dockerCmd([
          "volume",
          "ls",
          "-q",
          "--filter",
          `label=com.docker.compose.project=${composeProject}`,
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      expect(wtlaneVolumesAfter).toEqual([]);

      // Verify Redis DB flushed if CI Redis was configured
      if (TEST_REDIS_URL && leasedRedisDb !== undefined) {
        const parsedRedis = new URL(TEST_REDIS_URL);
        const client = new RespRedisClient({
          host: parsedRedis.hostname || "127.0.0.1",
          port: parsedRedis.port ? Number.parseInt(parsedRedis.port, 10) : 6379,
          tls: parsedRedis.protocol === "rediss:",
          timeoutMs: 5_000,
        });
        await client.connect();
        await client.select(leasedRedisDb);
        const val = await client.command(["GET", "gc_orphan_key"]);
        await client.close();
        expect(val).toBeNull();
      }

      // Verify registry.json is completely empty and built-in proxy now returns 404!
      const regAfterGc = await readRegistry({ stateDir });
      expect(Object.keys(regAfterGc.workspaces)).toHaveLength(0);
      const routeAfter = await httpGet(proxyPort, `${upRes.slug}.localhost:${proxyPort}`);
      expect(routeAfter.statusCode).toBe(404);

      // 6. Verify the unrelated manual non-wtlane Docker Compose canary project is 100% UNTOUCHED!
      const manualIdsAfter = (
        await dockerCmd([
          "ps",
          "-aq",
          "--filter",
          `label=com.docker.compose.project=${manualProjectName}`,
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean);
      expect(manualIdsAfter).toEqual(manualIdsBefore);
    },
    90_000,
  );
});
