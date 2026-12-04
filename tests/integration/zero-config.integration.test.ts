import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { JsonEnvelope } from "../../src/cli/output.js";
import { PRIMARY_FUSE_SIDECAR_HINT } from "../../src/core/index.js";
import { BuiltinProxyBackend } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function assertGitClean(repoDir: string, stepLabel: string): Promise<void> {
  const porcelain = await git(repoDir, ["status", "--porcelain"]);
  expect(porcelain, `expected clean git status after ${stepLabel} in ${repoDir}`).toBe("");
}

function runCliBinary(
  cliPath: string,
  args: string[],
  options: {
    cwd: string;
    stateDir: string;
    configDir: string;
    extraEnv?: Record<string, string>;
  },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: {
        ...process.env,
        WTLANE_STATE_DIR: options.stateDir,
        WTLANE_CONFIG_DIR: options.configDir,
        ...(options.extraEnv ?? {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("Zero-Config end-to-end integration & CLI contract", () => {
  let cliBundleDir = "";
  let cliBundlePath = "";
  const tempDirs: string[] = [];
  const proxyStateDirs: string[] = [];
  const builtinProxy = new BuiltinProxyBackend();

  beforeAll(async () => {
    cliBundleDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-zero-e2e-bin-"));
    await build({
      entry: { cli: path.resolve("src/cli/index.ts") },
      outDir: cliBundleDir,
      format: ["esm"],
      target: "node22",
      platform: "node",
      noExternal: ["commander", "smol-toml", "yaml", "zod"],
      outExtension: () => ({ js: ".mjs" }),
      config: false,
      clean: false,
      dts: false,
      sourcemap: false,
      splitting: false,
      silent: true,
      banner: {
        js: '#!/usr/bin/env node\nimport { createRequire as __wtlaneCreateRequire } from "node:module";\nconst require = __wtlaneCreateRequire(import.meta.url);',
      },
    });
    cliBundlePath = path.join(cliBundleDir, "cli.mjs");
  });

  afterAll(async () => {
    if (cliBundleDir) {
      await rm(cliBundleDir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    for (const stateDir of proxyStateDirs.splice(0)) {
      await builtinProxy.stop({ stateDir }).catch(() => {});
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

  async function makeShortStateDir(): Promise<string> {
    const dir = await mkdtemp(path.join("/tmp", "wtl-zc-"));
    const realDir = await realpath(dir);
    tempDirs.push(realDir);
    proxyStateDirs.push(realDir);
    return realDir;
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

  it("runs full up -> env -> exec -> status -> doctor -> down -> gc lifecycle on a bare git repo with ZERO untracked files at every step", async () => {
    const root = await makeTempDir("wtlane-zero-lifecycle-");
    const stateDir = await makeShortStateDir();
    const configDir = path.join(root, "config");
    await mkdir(configDir, { recursive: true });

    // Bare git repo without wtlane.toml, containing a compose.yml (must NOT start Docker in zero-config)
    const mainDir = await initRepo(path.join(root, "oss-app"), {
      "README.md": "# Zero-Config OSS App\n",
      "package.json": JSON.stringify({
        name: "@oss/demo-web",
        dependencies: { fastify: "^5.0.0" },
      }),
      "compose.yml": "services:\n  cache:\n    image: redis:7-alpine\n",
    });

    const wtFeature = path.join(root, "wt-feature");
    const wtOrphan = path.join(root, "wt-orphan");
    await git(mainDir, ["worktree", "add", "-b", "feat/zero-demo", wtFeature]);
    await git(mainDir, ["worktree", "add", "-b", "feat/orphan-demo", wtOrphan]);

    await assertGitClean(mainDir, "initial");
    await assertGitClean(wtFeature, "initial");

    // 1. `up` on primary and linked worktrees (using --no-proxy so we don't depend on port 1355 availability)
    const upMain = await runCliBinary(cliBundlePath, ["up", "--no-proxy", "--json"], {
      cwd: mainDir,
      stateDir,
      configDir,
    });
    expect(upMain.code, upMain.stderr).toBe(0);
    const upMainEnv = JSON.parse(upMain.stdout) as JsonEnvelope<{
      config_source: string;
      config_path: string | null;
      artifact_storage: string;
      output_mode: string;
      env_file: string | null;
      ports: { web: number; api: number };
      resources: Record<string, unknown>;
    }>;
    expect(upMainEnv.ok).toBe(true);
    expect(upMainEnv.data?.config_source).toBe("zero-config");
    expect(upMainEnv.data?.config_path).toBeNull();
    expect(upMainEnv.data?.artifact_storage).toBe("state-dir");
    expect(upMainEnv.data?.output_mode).toBe("none");
    expect(upMainEnv.data?.env_file).toBeNull();
    expect(upMainEnv.data?.resources).toEqual({}); // Conservative: NEVER ran docker compose up!
    await assertGitClean(mainDir, "up (primary)");

    const upFeature = await runCliBinary(cliBundlePath, ["up", "--no-proxy", "--json"], {
      cwd: wtFeature,
      stateDir,
      configDir,
    });
    expect(upFeature.code, upFeature.stderr).toBe(0);
    const upFeatureEnv = JSON.parse(upFeature.stdout) as JsonEnvelope<{
      config_source: string;
      artifact_storage: string;
      ports: { web: number; api: number };
    }>;
    expect(upFeatureEnv.data?.config_source).toBe("zero-config");
    expect(upFeatureEnv.data?.artifact_storage).toBe("state-dir");
    expect(upFeatureEnv.data?.ports.web).not.toBe(upMainEnv.data?.ports.web);
    expect(upFeatureEnv.data?.ports.api).not.toBe(upMainEnv.data?.ports.api);
    await assertGitClean(wtFeature, "up (linked)");

    // Also up orphan worktree for later gc verification
    const upOrphan = await runCliBinary(cliBundlePath, ["up", "--no-proxy", "--json"], {
      cwd: wtOrphan,
      stateDir,
      configDir,
    });
    expect(upOrphan.code, upOrphan.stderr).toBe(0);
    await assertGitClean(wtOrphan, "up (orphan)");

    // 2. `env`
    const envRes = await runCliBinary(cliBundlePath, ["env", "--json"], {
      cwd: wtFeature,
      stateDir,
      configDir,
    });
    expect(envRes.code, envRes.stderr).toBe(0);
    const envPayload = JSON.parse(envRes.stdout) as JsonEnvelope<{
      config_source: string;
      artifact_storage: string;
      env: Record<string, string>;
    }>;
    expect(envPayload.data?.config_source).toBe("zero-config");
    expect(envPayload.data?.artifact_storage).toBe("state-dir");
    expect(envPayload.data?.env.PORT).toBe(String(upFeatureEnv.data?.ports.web));
    expect(envPayload.data?.env.API_PORT).toBe(String(upFeatureEnv.data?.ports.api));
    expect(envPayload.data?.env.COMPOSE_PROJECT_NAME).toBe("wtlane_oss_demo_web_feat-zero-demo");
    await assertGitClean(wtFeature, "env");

    // 3. `exec`
    const execRes = await runCliBinary(
      cliBundlePath,
      [
        "exec",
        "--",
        process.execPath,
        "-e",
        "console.log(JSON.stringify({port: process.env.PORT, apiPort: process.env.API_PORT, compose: process.env.COMPOSE_PROJECT_NAME}))",
      ],
      { cwd: wtFeature, stateDir, configDir },
    );
    expect(execRes.code, execRes.stderr).toBe(0);
    const childOut = JSON.parse(execRes.stdout.trim()) as {
      port: string;
      apiPort: string;
      compose: string;
    };
    expect(childOut.port).toBe(String(upFeatureEnv.data?.ports.web));
    expect(childOut.apiPort).toBe(String(upFeatureEnv.data?.ports.api));
    expect(childOut.compose).toBe("wtlane_oss_demo_web_feat-zero-demo");
    await assertGitClean(wtFeature, "exec");

    // 4. `status --json` includes config_source and artifact_storage
    const statusRes = await runCliBinary(cliBundlePath, ["status", "--json"], {
      cwd: wtFeature,
      stateDir,
      configDir,
    });
    expect(statusRes.code, statusRes.stderr).toBe(0);
    const statusEnv = JSON.parse(statusRes.stdout) as JsonEnvelope<{
      scope: string;
      config_source: string;
      artifact_storage: string;
      workspaces: Array<{
        slug: string;
        config_source?: string;
        artifact_storage?: string;
      }>;
    }>;
    expect(statusEnv.ok).toBe(true);
    expect(statusEnv.data?.config_source).toBe("zero-config");
    expect(statusEnv.data?.artifact_storage).toBe("state-dir");
    expect(statusEnv.data?.workspaces).toHaveLength(3);
    expect(statusEnv.data?.workspaces.every((w) => w.config_source === "zero-config")).toBe(true);
    expect(statusEnv.data?.workspaces.every((w) => w.artifact_storage === "state-dir")).toBe(true);
    await assertGitClean(wtFeature, "status");

    // 5. `doctor --json` passes `.gitignore` check cleanly in zero-pollution mode without modifying .gitignore
    const doctorRes = await runCliBinary(cliBundlePath, ["doctor", "--json"], {
      cwd: wtFeature,
      stateDir,
      configDir,
    });
    expect(doctorRes.code, doctorRes.stderr).toBe(0);
    const doctorEnv = JSON.parse(doctorRes.stdout) as JsonEnvelope<{
      config_source: string;
      artifact_storage: string;
      checks: Array<{ id: string; severity: string; message: string }>;
      summary: { error: number };
    }>;
    expect(doctorEnv.ok).toBe(true);
    expect(doctorEnv.data?.config_source).toBe("zero-config");
    expect(doctorEnv.data?.artifact_storage).toBe("state-dir");
    expect(doctorEnv.data?.summary.error).toBe(0);
    const ignoreCheck = doctorEnv.data?.checks.find((c) => c.id === "git.ignore.wtlane");
    expect(ignoreCheck?.severity).toBe("pass");
    expect(ignoreCheck?.message).toContain("Zero-pollution mode");
    await assertGitClean(wtFeature, "doctor");

    // 6. `down`
    const downRes = await runCliBinary(cliBundlePath, ["down", "--json"], {
      cwd: wtFeature,
      stateDir,
      configDir,
    });
    expect(downRes.code, downRes.stderr).toBe(0);
    const downEnv = JSON.parse(downRes.stdout) as JsonEnvelope<{ removed: boolean }>;
    expect(downEnv.ok).toBe(true);
    expect(downEnv.data?.removed).toBe(true);
    await assertGitClean(wtFeature, "down");

    // 7. Delete orphan worktree and run `gc`
    await rm(wtOrphan, { recursive: true, force: true });
    const gcRes = await runCliBinary(cliBundlePath, ["gc", "--json"], {
      cwd: mainDir,
      stateDir,
      configDir,
    });
    expect(gcRes.code, gcRes.stderr).toBe(0);
    const gcEnv = JSON.parse(gcRes.stdout) as JsonEnvelope<{
      cleaned: Array<{ slug: string }>;
    }>;
    expect(gcEnv.ok).toBe(true);
    expect(gcEnv.data?.cleaned.map((c) => c.slug)).toEqual(["feat-orphan-demo"]);
    await assertGitClean(mainDir, "gc");
    await assertGitClean(wtFeature, "gc");

    // Clean up main
    await runCliBinary(cliBundlePath, ["down", "--json"], { cwd: mainDir, stateDir, configDir });
    await assertGitClean(mainDir, "final down");
  });

  it("trips Primary-State Fuse in Zero-Config when linked worktree .env points to primary Postgres/Redis, shows init --global guidance, and allows --unsafe-allow-primary-state", async () => {
    const root = await makeTempDir("wtlane-zero-fuse-");
    const stateDir = await makeTempDir("wtlane-zero-fuse-state-");
    const configDir = path.join(root, "config");
    await mkdir(configDir, { recursive: true });

    const pgSecret = "PgSuperSecret_4242";
    const redisSecret = "RedisSuperSecret_8888";

    const mainDir = await initRepo(path.join(root, "db-repo"), {
      "README.md": "# DB repo\n",
      ".env": [
        `DATABASE_URL=postgres://dev:${pgSecret}@localhost:5432/main_dev`,
        `REDIS_URL=redis://:${redisSecret}@127.0.0.1:6379/0`,
      ].join("\n"),
    });

    const linkedDir = path.join(root, "wt-linked");
    await git(mainDir, ["worktree", "add", "-b", "feat/db-fuse", linkedDir]);

    // 1. Linked worktree MUST be blocked on `up`, `env`, and `exec` with exact guidance and redacted passwords.
    const blockedUp = await runCliBinary(cliBundlePath, ["up", "--no-proxy", "--json"], {
      cwd: linkedDir,
      stateDir,
      configDir,
    });
    expect(blockedUp.code).toBe(1);
    const blockedUpEnv = JSON.parse(blockedUp.stdout) as JsonEnvelope;
    expect(blockedUpEnv.ok).toBe(false);
    expect(blockedUpEnv.error?.code).toBe("PRIMARY_DB_FUSE");
    expect(blockedUpEnv.error?.message).toContain(PRIMARY_FUSE_SIDECAR_HINT);
    expect(blockedUpEnv.error?.message).toContain("wtlane init --global --auto-isolate");
    expect(
      (blockedUpEnv.error?.details as { next_steps?: string[] } | undefined)?.next_steps?.[0],
    ).toBe("wtlane init --global --auto-isolate");
    expect(blockedUp.stdout).not.toContain(pgSecret);
    expect(blockedUp.stdout).not.toContain(redisSecret);
    expect(blockedUp.stderr).not.toContain(pgSecret);
    await assertGitClean(linkedDir, "fused up");

    const blockedEnv = await runCliBinary(cliBundlePath, ["env", "--json"], {
      cwd: linkedDir,
      stateDir,
      configDir,
    });
    expect(blockedEnv.code).toBe(1);
    const blockedEnvParsed = JSON.parse(blockedEnv.stdout) as JsonEnvelope;
    expect(blockedEnvParsed.error?.code).toBe("PRIMARY_DB_FUSE");
    expect(blockedEnvParsed.error?.message).toContain('Run "wtlane init --global --auto-isolate"');

    // 2. `--unsafe-allow-primary-state` bypasses with warning and still leaves repo clean!
    const allowedUp = await runCliBinary(
      cliBundlePath,
      ["up", "--no-proxy", "--unsafe-allow-primary-state", "--json"],
      { cwd: linkedDir, stateDir, configDir },
    );
    expect(allowedUp.code, allowedUp.stderr).toBe(0);
    expect(allowedUp.stderr).toContain("--unsafe-allow-primary-state");
    expect(allowedUp.stderr).not.toContain(pgSecret);
    const allowedEnv = JSON.parse(allowedUp.stdout) as JsonEnvelope;
    expect(allowedEnv.ok).toBe(true);
    expect(allowedEnv.warnings.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(allowedEnv)).not.toContain(pgSecret);
    expect(JSON.stringify(allowedEnv)).not.toContain(redisSecret);
    await assertGitClean(linkedDir, "bypassed up");

    // 3. Running `wtlane init --global --auto-isolate` from linkedDir generates a clean
    //    sidecar config with zero plaintext secrets so `wtlane env` passes Primary-State Fuse!
    const autoIso = await runCliBinary(
      cliBundlePath,
      ["init", "--global", "--auto-isolate", "--json"],
      {
        cwd: linkedDir,
        stateDir,
        configDir,
      },
    );
    expect(autoIso.code, autoIso.stderr).toBe(0);
    const autoIsoEnv = JSON.parse(autoIso.stdout) as JsonEnvelope<{
      config_path: string;
      auto_isolated: boolean;
      isolated_states: Array<{ name: string; driver: string; strategy: string; url_env?: string }>;
    }>;
    expect(autoIsoEnv.ok).toBe(true);
    expect(autoIsoEnv.data?.auto_isolated).toBe(true);
    expect(autoIsoEnv.data?.isolated_states).toEqual([
      { name: "db", driver: "postgres", strategy: "schema", url_env: "DATABASE_URL" },
      { name: "cache", driver: "redis", strategy: "db-index", url_env: "REDIS_URL" },
    ]);
    expect(autoIso.stdout).not.toContain(pgSecret);
    expect(autoIso.stdout).not.toContain(redisSecret);
    await assertGitClean(linkedDir, "init --global --auto-isolate");
    await assertGitClean(mainDir, "init --global --auto-isolate (primary)");

    // Now `wtlane env --json` succeeds with isolated Postgres schema & Redis DB (no bypass flag needed!)
    const unblockedEnv = await runCliBinary(cliBundlePath, ["env", "--json"], {
      cwd: linkedDir,
      stateDir,
      configDir,
    });
    expect(unblockedEnv.code, unblockedEnv.stderr).toBe(0);
    const unblockedParsed = JSON.parse(unblockedEnv.stdout) as JsonEnvelope<{
      config_source: string;
      env: Record<string, string>;
    }>;
    expect(unblockedParsed.ok).toBe(true);
    expect(unblockedParsed.data?.config_source).toBe("sidecar");
    expect(unblockedParsed.data?.env.DATABASE_URL).toContain("search_path%3Dwtlane_");
    expect(unblockedParsed.data?.env.REDIS_URL).toMatch(/\/1$/);
  });

  it("reports accurate config_source, config_path, artifact_storage, global_config_path, and repo_key in wtlane config show --json across zero-config, sidecar, and repo sources", async () => {
    const root = await makeTempDir("wtlane-config-show-");
    const stateDir = await makeTempDir("wtlane-config-show-state-");
    const configDir = path.join(root, "config");
    await mkdir(configDir, { recursive: true });

    const repoDir = await initRepo(path.join(root, "cfg-show-repo"), {
      "README.md": "# config show\n",
    });

    // 1. zero-config
    const zRes = await runCliBinary(cliBundlePath, ["config", "show", "--json"], {
      cwd: repoDir,
      stateDir,
      configDir,
    });
    expect(zRes.code, zRes.stderr).toBe(0);
    const zEnv = JSON.parse(zRes.stdout) as JsonEnvelope<{
      config_source: string;
      config_path: string | null;
      artifact_storage: string;
      global_config_path: string;
      repo_key: string;
      config: { project: { name: string } };
    }>;
    expect(zEnv.ok).toBe(true);
    expect(zEnv.command).toBe("config show");
    expect(zEnv.data?.config_source).toBe("zero-config");
    expect(zEnv.data?.config_path).toBeNull();
    expect(zEnv.data?.artifact_storage).toBe("state-dir");
    expect(zEnv.data?.global_config_path).toBe(path.join(configDir, "config.toml"));
    expect(zEnv.data?.repo_key).toMatch(/^cfg-show-repo-[a-f0-9]{8}$/);
    expect(zEnv.data?.config.project.name).toBe("cfg-show-repo");

    // 2. sidecar via `wtlane init --global`
    const initGlobal = await runCliBinary(cliBundlePath, ["init", "--global", "--json"], {
      cwd: repoDir,
      stateDir,
      configDir,
    });
    expect(initGlobal.code, initGlobal.stderr).toBe(0);
    await assertGitClean(repoDir, "init --global");

    const sRes = await runCliBinary(cliBundlePath, ["config", "show", "--json"], {
      cwd: repoDir,
      stateDir,
      configDir,
    });
    expect(sRes.code, sRes.stderr).toBe(0);
    const sEnv = JSON.parse(sRes.stdout) as JsonEnvelope<{
      config_source: string;
      config_path: string;
      artifact_storage: string;
      repo_key: string;
    }>;
    expect(sEnv.data?.config_source).toBe("sidecar");
    expect(sEnv.data?.config_path).toBe(
      path.join(configDir, "repos", `${sEnv.data?.repo_key}.toml`),
    );
    expect(sEnv.data?.artifact_storage).toBe("state-dir");

    // 3. repo wtlane.toml overrides sidecar
    const repoToml = path.join(repoDir, "wtlane.toml");
    await writeFile(repoToml, `version = 1\n[project]\nname = "explicit-repo-proj"\n`, "utf8");
    const rRes = await runCliBinary(cliBundlePath, ["config", "show", "--json"], {
      cwd: repoDir,
      stateDir,
      configDir,
    });
    expect(rRes.code, rRes.stderr).toBe(0);
    const rEnv = JSON.parse(rRes.stdout) as JsonEnvelope<{
      config_source: string;
      config_path: string;
      artifact_storage: string;
      config: { project: { name: string } };
    }>;
    expect(rEnv.data?.config_source).toBe("repo");
    expect(rEnv.data?.config_path).toBe(repoToml);
    expect(rEnv.data?.artifact_storage).toBe("worktree");
    expect(rEnv.data?.config.project.name).toBe("explicit-repo-proj");
  });
});
