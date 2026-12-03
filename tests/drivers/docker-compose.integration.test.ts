import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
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
  DockerComposeDriver,
  type DockerComposeResourceMeta,
  isComposeVersionSupported,
  parseComposeVersion,
  RespRedisClient,
} from "../../src/drivers/index.js";

const execFileAsync = promisify(execFile);

const REQUIRE_DOCKER_TESTS = process.env.WTLANE_REQUIRE_DOCKER_TESTS === "1";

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

async function dockerCmd(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    ...(cwd ? { cwd } : {}),
    encoding: "utf8",
    timeout: 60_000,
  });
  return stdout.trim();
}

async function waitForRedisPort(port: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    const client = new RespRedisClient({
      host: "127.0.0.1",
      port,
      tls: false,
      timeoutMs: 2_000,
    });
    try {
      await client.connect();
      await client.ping();
      await client.close();
      return;
    } catch (error) {
      lastErr = error;
      await client.close().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(
    `Timed out waiting for Redis on 127.0.0.1:${port}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

async function withRedisPort<T>(
  port: number,
  fn: (client: RespRedisClient) => Promise<T>,
): Promise<T> {
  const client = new RespRedisClient({
    host: "127.0.0.1",
    port,
    tls: false,
    timeoutMs: 5_000,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

async function listContainersByProject(projectName: string): Promise<string[]> {
  const out = await dockerCmd([
    "ps",
    "-aq",
    "--filter",
    `label=com.docker.compose.project=${projectName}`,
  ]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function listContainersByWtlaneProject(projectName: string): Promise<string[]> {
  const out = await dockerCmd(["ps", "-aq", "--filter", `label=com.wtlane.project=${projectName}`]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function listVolumesByProject(projectName: string): Promise<string[]> {
  const out = await dockerCmd([
    "volume",
    "ls",
    "-q",
    "--filter",
    `label=com.docker.compose.project=${projectName}`,
  ]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

const HARDCODED_REDIS_COMPOSE = `services:
  cache:
    image: redis:7-alpine
    command: ["redis-server", "--save", "60", "1", "--appendonly", "yes"]
    ports:
      - "6379:6379"
    volumes:
      - cache_data:/data
volumes:
  cache_data: {}
`;

const WTLANE_COMPOSE_TOML = `version = 1

[project]
name = "compose-e2e"

[ports]
pool = [52000, 52999]
slot_size = 10

[ports.services]
cache = 0

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
protect_main_db = true

[env.vars]
REDIS_PORT = "{{state.infra.ports.cache}}"
REDIS_PORT_EXPLICIT = "{{state.infra.ports.cache_6379}}"
COMPOSE_OVERRIDE = "{{state.infra.override_file}}"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_e2e_"
override_file = ".wtlane/docker-compose.override.yml"
up_args = ["--remove-orphans"]

[state.infra.volumes]
strategy = "project_scoped"
external_policy = "warn"
down_volumes = true

[[state.infra.services.cache.ports]]
container = 6379
port_ref = "cache"
`;

const describeDocker = REQUIRE_DOCKER_TESTS || DOCKER_STATUS.ok ? describe : describe.skip;

describeDocker("M3 real Docker Compose multi-worktree integration tests", () => {
  const tempDirs: string[] = [];
  const projectsToCleanup = new Set<string>();

  beforeAll(() => {
    if (REQUIRE_DOCKER_TESTS && !DOCKER_STATUS.ok) {
      throw new Error(
        `WTLANE_REQUIRE_DOCKER_TESTS=1 is set, but Docker Compose >= 2.20.0 is unavailable: ${DOCKER_STATUS.reason ?? "unknown error"}`,
      );
    }
  });

  afterEach(async () => {
    for (const projectName of Array.from(projectsToCleanup)) {
      projectsToCleanup.delete(projectName);
      await dockerCmd(["compose", "-p", projectName, "down", "-v", "--remove-orphans"]).catch(
        () => {},
      );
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

  async function createRepoWithWorktrees(
    prefix: string,
    branchNames: string[],
  ): Promise<{ root: string; stateDir: string; mainDir: string; worktrees: string[] }> {
    const root = await makeTempDir(prefix);
    const stateDir = await makeTempDir(`${prefix}state-`);
    const mainDir = path.join(root, "main");
    await mkdir(mainDir, { recursive: true });

    await git(mainDir, ["init", "-b", "main"]);
    await writeFile(path.join(mainDir, ".gitignore"), ".wtlane/\n.env.wtlane\n", "utf8");
    await writeFile(
      path.join(mainDir, ".env"),
      "COMPOSE_PROJECT_NAME=primary_manual_stack\n",
      "utf8",
    );
    await writeFile(path.join(mainDir, "docker-compose.yml"), HARDCODED_REDIS_COMPOSE, "utf8");
    await writeFile(path.join(mainDir, "wtlane.toml"), WTLANE_COMPOSE_TOML, "utf8");
    await git(mainDir, ["add", ".gitignore", ".env", "docker-compose.yml", "wtlane.toml"]);
    await git(mainDir, ["commit", "-m", "init compose repo"]);

    const worktrees: string[] = [];
    for (const branch of branchNames) {
      const wtPath = path.join(root, `wt-${branch}`);
      await git(mainDir, ["worktree", "add", "-b", branch, wtPath]);
      worktrees.push(wtPath);
    }

    return { root, stateDir, mainDir, worktrees };
  }

  it("isolates hardcoded-port docker-compose stacks across two parallel git worktrees with zero port conflict, clean git status, and isolated data", async () => {
    const { stateDir, worktrees } = await createRepoWithWorktrees("wtlane-m3-parallel-", [
      "alpha",
      "beta",
    ]);
    const wtAlpha = requireDefined(worktrees[0], "wtAlpha");
    const wtBeta = requireDefined(worktrees[1], "wtBeta");

    const [upAlpha, upBeta] = await Promise.all([
      runUp({ worktreePath: wtAlpha, registry: { stateDir } }),
      runUp({ worktreePath: wtBeta, registry: { stateDir } }),
    ]);

    const alphaMeta = requireDefined(
      upAlpha.resources.infra as DockerComposeResourceMeta | undefined,
      "alpha infra meta",
    );
    const betaMeta = requireDefined(
      upBeta.resources.infra as DockerComposeResourceMeta | undefined,
      "beta infra meta",
    );
    projectsToCleanup.add(alphaMeta.project_name);
    projectsToCleanup.add(betaMeta.project_name);

    // Distinct project names & distinct host ports (zero collision despite hardcoded "6379:6379").
    expect(alphaMeta.project_name).not.toBe(betaMeta.project_name);
    expect(upAlpha.ports.cache).not.toBe(upBeta.ports.cache);
    expect(upAlpha.env.REDIS_PORT).toBe(String(upAlpha.ports.cache));
    expect(upAlpha.env.REDIS_PORT_EXPLICIT).toBe(String(upAlpha.ports.cache));
    expect(upAlpha.env.COMPOSE_PROJECT_NAME).toBe(alphaMeta.project_name);
    expect(upBeta.env.COMPOSE_PROJECT_NAME).toBe(betaMeta.project_name);

    // Original docker-compose.yml must be untouched and git status completely clean in both worktrees.
    expect(await git(wtAlpha, ["status", "--porcelain"])).toBe("");
    expect(await git(wtBeta, ["status", "--porcelain"])).toBe("");
    expect(await readFile(path.join(wtAlpha, "docker-compose.yml"), "utf8")).toBe(
      HARDCODED_REDIS_COMPOSE,
    );
    expect(await readFile(path.join(wtBeta, "docker-compose.yml"), "utf8")).toBe(
      HARDCODED_REDIS_COMPOSE,
    );

    // Both isolated Redis instances are reachable and completely isolated in data.
    const alphaPort = requireDefined(upAlpha.ports.cache, "alpha cache port");
    const betaPort = requireDefined(upBeta.ports.cache, "beta cache port");
    await Promise.all([waitForRedisPort(alphaPort), waitForRedisPort(betaPort)]);

    await withRedisPort(alphaPort, async (c) => {
      await c.command(["SET", "owner", "alpha-worktree"]);
      await c.command(["SET", "alpha_only", "secret_a"]);
    });
    await withRedisPort(betaPort, async (c) => {
      await c.command(["SET", "owner", "beta-worktree"]);
      await c.command(["SET", "beta_only", "secret_b"]);
    });

    await withRedisPort(alphaPort, async (c) => {
      expect(await c.command(["GET", "owner"])).toBe("alpha-worktree");
      expect(await c.command(["GET", "beta_only"])).toBeNull();
    });
    await withRedisPort(betaPort, async (c) => {
      expect(await c.command(["GET", "owner"])).toBe("beta-worktree");
      expect(await c.command(["GET", "alpha_only"])).toBeNull();
    });

    // Verify healthcheck, env, exec, status, and registry safety.
    const driver = new DockerComposeDriver();
    const health = await driver.healthcheck("infra", undefined, alphaMeta, {
      projectName: "compose-e2e",
      workspaceId: upAlpha.worktree.workspaceId,
      slug: upAlpha.slug,
      slot: upAlpha.slot,
      worktreePath: wtAlpha,
      primaryWorktreePath: upAlpha.worktree.primaryWorktreePath,
      repoCommonDir: upAlpha.worktree.gitCommonDir,
      isPrimary: false,
      baseVars: {},
      hostEnv: process.env,
      registry: await readRegistry({ stateDir }),
    });
    expect(health.healthy).toBe(true);

    const envRes = await runEnv({ worktreePath: wtAlpha, registry: { stateDir } });
    expect(envRes.rendered.mergedVars.COMPOSE_PROJECT_NAME).toBe(alphaMeta.project_name);

    const execCtx = await prepareExecContext({ worktreePath: wtAlpha, registry: { stateDir } });
    expect(execCtx.childEnv.COMPOSE_PROJECT_NAME).toBe(alphaMeta.project_name);

    const statusRes = await runStatus({ worktreePath: wtAlpha, registry: { stateDir } });
    expect(statusRes.workspaces).toHaveLength(2);
    const reg = await readRegistry({ stateDir });
    expect(() => assertRegistrySafe(reg)).not.toThrow();

    // Verify `up --reset-state` tears down volumes and wipes persisted Redis data.
    await runUp({ worktreePath: wtAlpha, registry: { stateDir }, resetState: true });
    await waitForRedisPort(alphaPort);
    await withRedisPort(alphaPort, async (c) => {
      expect(await c.command(["GET", "owner"])).toBeNull();
    });

    // Tear down both worktrees cleanly.
    await runDown({ worktreePath: wtAlpha, registry: { stateDir } });
    await runDown({ worktreePath: wtBeta, registry: { stateDir } });
    expect(await listContainersByWtlaneProject(alphaMeta.project_name)).toEqual([]);
    expect(await listContainersByWtlaneProject(betaMeta.project_name)).toEqual([]);
    expect(await listVolumesByProject(alphaMeta.project_name)).toEqual([]);
    expect(await listVolumesByProject(betaMeta.project_name)).toEqual([]);
  }, 120_000);

  it("destroys only wtlane-managed project on down while leaving a manual non-wtlane Compose project untouched", async () => {
    const { stateDir, worktrees } = await createRepoWithWorktrees("wtlane-m3-manual-", [
      "isolated",
    ]);
    const wtDir = requireDefined(worktrees[0], "wtDir");
    const manualDir = await makeTempDir("wtlane-m3-manual-proj-");
    const manualProject = `manual_keep_${randomBytes(3).toString("hex")}`;

    await writeFile(
      path.join(manualDir, "docker-compose.yml"),
      `services:\n  manual_cache:\n    image: redis:7-alpine\n`,
      "utf8",
    );

    try {
      await dockerCmd([
        "compose",
        "-p",
        manualProject,
        "-f",
        path.join(manualDir, "docker-compose.yml"),
        "up",
        "-d",
      ]);
      const manualBefore = await listContainersByProject(manualProject);
      expect(manualBefore.length).toBe(1);

      const upRes = await runUp({ worktreePath: wtDir, registry: { stateDir } });
      const meta = requireDefined(
        upRes.resources.infra as DockerComposeResourceMeta | undefined,
        "infra meta",
      );
      projectsToCleanup.add(meta.project_name);

      expect((await listContainersByWtlaneProject(meta.project_name)).length).toBe(1);

      await runDown({ worktreePath: wtDir, registry: { stateDir } });

      // wtlane project and its volumes must be completely destroyed.
      expect(await listContainersByWtlaneProject(meta.project_name)).toEqual([]);
      expect(await listVolumesByProject(meta.project_name)).toEqual([]);

      // Manual non-wtlane Compose project must still be running untouched.
      const manualAfter = await listContainersByProject(manualProject);
      expect(manualAfter).toEqual(manualBefore);
    } finally {
      await dockerCmd(["compose", "-p", manualProject, "down", "-v", "--remove-orphans"]).catch(
        () => {},
      );
    }
  }, 120_000);

  it("preserves running containers on down --keep-state (stopped) and destroys them on subsequent down", async () => {
    const { stateDir, worktrees } = await createRepoWithWorktrees("wtlane-m3-keep-", ["keep"]);
    const wtDir = requireDefined(worktrees[0], "wtDir");

    const upRes = await runUp({ worktreePath: wtDir, registry: { stateDir } });
    const meta = requireDefined(
      upRes.resources.infra as DockerComposeResourceMeta | undefined,
      "infra meta",
    );
    projectsToCleanup.add(meta.project_name);

    const runningBefore = await listContainersByWtlaneProject(meta.project_name);
    expect(runningBefore.length).toBe(1);

    const keepDown = await runDown({
      worktreePath: wtDir,
      registry: { stateDir },
      keepState: true,
    });
    expect(keepDown.workspaceState).toBe("stopped");
    expect(keepDown.keptResources.infra?.project_name).toBe(meta.project_name);

    // Container must still be running and registry must retain stopped entry with project_name.
    expect(await listContainersByWtlaneProject(meta.project_name)).toEqual(runningBefore);
    const regAfterKeep = await readRegistry({ stateDir });
    const stoppedEntry = regAfterKeep.workspaces[upRes.worktree.workspaceId];
    expect(stoppedEntry?.state).toBe("stopped");
    expect(stoppedEntry?.resources.infra?.project_name).toBe(meta.project_name);

    // Subsequent normal `down` must completely destroy containers, volumes, and registry entry.
    const finalDown = await runDown({ worktreePath: wtDir, registry: { stateDir } });
    expect(finalDown.workspaceState).toBe("removed");
    expect(await listContainersByWtlaneProject(meta.project_name)).toEqual([]);
    expect(await listVolumesByProject(meta.project_name)).toEqual([]);

    const regAfterFinal = await readRegistry({ stateDir });
    expect(regAfterFinal.workspaces[upRes.worktree.workspaceId]).toBeUndefined();
  }, 120_000);

  it("tears down all containers and volumes even after the worktree directory is deleted with rm -rf (orphan gc simulation)", async () => {
    const { stateDir, worktrees } = await createRepoWithWorktrees("wtlane-m3-orphan-", ["orphan"]);
    const wtDir = requireDefined(worktrees[0], "wtDir");

    const upRes = await runUp({ worktreePath: wtDir, registry: { stateDir } });
    const meta = requireDefined(
      upRes.resources.infra as DockerComposeResourceMeta | undefined,
      "infra meta",
    );
    projectsToCleanup.add(meta.project_name);

    expect((await listContainersByWtlaneProject(meta.project_name)).length).toBe(1);

    const registryBeforeDelete = await readRegistry({ stateDir });

    // Simulate `rm -rf` of the entire worktree directory (including docker-compose.yml and override file).
    await rm(wtDir, { recursive: true, force: true });

    const driver = new DockerComposeDriver();
    await driver.teardown("infra", undefined, meta, {
      projectName: "compose-e2e",
      workspaceId: upRes.worktree.workspaceId,
      slug: upRes.slug,
      slot: upRes.slot,
      worktreePath: wtDir,
      primaryWorktreePath: upRes.worktree.primaryWorktreePath,
      repoCommonDir: upRes.worktree.gitCommonDir,
      isPrimary: false,
      baseVars: {},
      hostEnv: process.env,
      registry: registryBeforeDelete,
      existingMeta: meta,
    });

    expect(await listContainersByWtlaneProject(meta.project_name)).toEqual([]);
    expect(await listVolumesByProject(meta.project_name)).toEqual([]);
  }, 120_000);

  it("reports healthy: false in healthcheck when one container in a multi-service stack is stopped", async () => {
    const { stateDir, mainDir, worktrees } = await createRepoWithWorktrees("wtlane-m3-health-", [
      "health",
    ]);
    const wtDir = requireDefined(worktrees[0], "wtDir");

    // Add a second long-lived service so stopping one container leaves the other running
    // (verifying `ps -a` catches exited containers instead of falsely reporting healthy).
    const twoServiceCompose = `services:
  cache:
    image: redis:7-alpine
    ports:
      - "6379:6379"
  worker:
    image: redis:7-alpine
`;
    await writeFile(path.join(wtDir, "docker-compose.yml"), twoServiceCompose, "utf8");
    await writeFile(path.join(mainDir, "docker-compose.yml"), twoServiceCompose, "utf8");

    const upRes = await runUp({ worktreePath: wtDir, registry: { stateDir } });
    const meta = requireDefined(
      upRes.resources.infra as DockerComposeResourceMeta | undefined,
      "infra meta",
    );
    projectsToCleanup.add(meta.project_name);

    const driver = new DockerComposeDriver();
    const healthCtx = {
      projectName: "compose-e2e",
      workspaceId: upRes.worktree.workspaceId,
      slug: upRes.slug,
      slot: upRes.slot,
      worktreePath: wtDir,
      primaryWorktreePath: upRes.worktree.primaryWorktreePath,
      repoCommonDir: upRes.worktree.gitCommonDir,
      isPrimary: false,
      baseVars: {},
      hostEnv: process.env,
      registry: await readRegistry({ stateDir }),
    };

    const healthyBefore = await driver.healthcheck("infra", undefined, meta, healthCtx);
    expect(healthyBefore.healthy).toBe(true);
    expect(healthyBefore.message).toContain("2/2 containers running");

    // Stop only the `cache` container while `worker` keeps running.
    const cacheContainerId = await dockerCmd([
      "ps",
      "-aq",
      "--filter",
      `label=com.wtlane.project=${meta.project_name}`,
      "--filter",
      "label=com.docker.compose.service=cache",
    ]);
    expect(cacheContainerId.length).toBeGreaterThan(0);
    await dockerCmd(["stop", cacheContainerId]);

    const healthyAfterStop = await driver.healthcheck("infra", undefined, meta, healthCtx);
    expect(healthyAfterStop.healthy).toBe(false);
    expect(healthyAfterStop.message).toContain("1/2 containers healthy");
    expect(healthyAfterStop.message).toContain("exited");

    await runDown({ worktreePath: wtDir, registry: { stateDir } });
    expect(await listContainersByWtlaneProject(meta.project_name)).toEqual([]);
  }, 120_000);
});
