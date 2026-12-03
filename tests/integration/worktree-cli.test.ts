import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { JsonEnvelope } from "../../src/cli/output.js";
import { loadWtlaneConfig } from "../../src/config/index.js";
import { readRegistry } from "../../src/core/index.js";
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

function runCliBinary(
  cliPath: string,
  args: string[],
  options: { cwd: string; stateDir: string; extraEnv?: Record<string, string> },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: {
        ...process.env,
        WTLANE_STATE_DIR: options.stateDir,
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

async function initGitRepo(repoDir: string, files: Record<string, string>): Promise<string> {
  await git(repoDir, ["init", "-b", "main"]);
  for (const [relPath, content] of Object.entries(files)) {
    await writeFile(path.join(repoDir, relPath), content, "utf8");
  }
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "initial commit"]);
  return realpath(repoDir);
}

describe("wtlane M1 end-to-end git worktree & CLI integration", () => {
  let cliBundleDir: string;
  let cliBundlePath: string;
  const tempDirs: string[] = [];
  const proxyStateDirs: string[] = [];
  const builtinProxy = new BuiltinProxyBackend();

  beforeAll(async () => {
    cliBundleDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-m1-e2e-bin-"));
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
    // Keep proxy.sock path well under macOS 104-byte sun_path limit.
    const dir = await mkdtemp(path.join("/tmp", "wtl-m1-"));
    const realDir = await realpath(dir);
    tempDirs.push(realDir);
    proxyStateDirs.push(realDir);
    return realDir;
  }

  it("handles 3 concurrent git worktree ups with zero port collisions, deterministic re-up, status, orphaned detection, and clean down", async () => {
    const root = await makeTempDir("wtlane-e2e-parallel-");
    const stateDir = await makeShortStateDir();
    const mainDir = path.join(root, "repo-main");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(mainDir, { recursive: true });

    const wtlaneToml = `
version = 1

[project]
name = "parallel-demo"

[ports]
pool = [43000, 43999]
slot_size = 10

[ports.services]
web = 0
api = 1

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
protect_main_db = true

[env.vars]
PORT = "{{ports.web}}"
API_PORT = "{{ports.api}}"
APP_URL = "{{routes.web.url}}"
DATABASE_URL = "postgres://dev:pass@127.0.0.1:5432/wtlane_{{worktree.slug}}"

[proxy]
mode = "auto"
port = 1355

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"

[routes.api]
subdomain = "api-{{worktree.slug}}"
port_ref = "api"
path = "/api"
`;

    await initGitRepo(mainDir, {
      "wtlane.toml": wtlaneToml,
      ".env": "SHARED_FLAG=enabled\nDATABASE_URL=postgres://dev:pass@localhost:5432/main_dev\n",
    });

    const wtAlpha = path.join(root, "wt-alpha");
    const wtBeta = path.join(root, "wt-beta");
    const wtGamma = path.join(root, "wt-gamma");
    const wtPaths = [wtAlpha, wtBeta, wtGamma];
    await git(mainDir, ["worktree", "add", "-b", "feat/alpha", wtAlpha]);
    await git(mainDir, ["worktree", "add", "-b", "feat/beta", wtBeta]);
    await git(mainDir, ["worktree", "add", "-b", "feat/gamma", wtGamma]);

    // Run `wtlane up --json` concurrently across all 3 linked worktrees!
    const upRuns = await Promise.all(
      wtPaths.map((wtPath) =>
        runCliBinary(cliBundlePath, ["up", "--worktree", wtPath, "--json"], {
          cwd: mainDir,
          stateDir,
        }),
      ),
    );

    const parsedUps = upRuns.map((res, idx) => {
      expect(res.stderr, `wt ${idx} stderr`).toBe("");
      expect(res.code, `wt ${idx} code`).toBe(0);
      const env = JSON.parse(res.stdout) as JsonEnvelope<{
        slot: number;
        reused_slot: boolean;
        ports: { web: number; api: number };
        routes: { web: { url: string }; api: { url: string } };
        env_file: string;
      }>;
      expect(env.ok).toBe(true);
      expect(env.command).toBe("up");
      return env;
    });

    // All 3 worktrees must have strictly distinct slots and zero port collisions.
    const slots = new Set(parsedUps.map((u) => u.data?.slot));
    const allPorts = new Set(parsedUps.flatMap((u) => Object.values(u.data?.ports ?? {})));
    expect(slots.size).toBe(3);
    expect(allPorts.size).toBe(6);

    // Check generated `.env.wtlane` and untouched primary `.env`.
    const alphaEnvFile = await readFile(path.join(wtAlpha, ".env.wtlane"), "utf8");
    expect(alphaEnvFile).toContain(`PORT=${parsedUps[0]?.data?.ports.web}`);
    expect(alphaEnvFile).toContain("APP_URL=http://feat-alpha.localhost:1355");
    expect(alphaEnvFile).toContain("SHARED_FLAG=enabled");

    // Re-running `wtlane up` must preserve exact slots & ports (zero drift).
    const repeatRuns = await Promise.all(
      wtPaths.map((wtPath) =>
        runCliBinary(cliBundlePath, ["up", "--worktree", wtPath, "--json"], {
          cwd: mainDir,
          stateDir,
        }),
      ),
    );
    repeatRuns.forEach((res, idx) => {
      expect(res.code).toBe(0);
      const env = JSON.parse(res.stdout) as JsonEnvelope<{
        slot: number;
        reused_slot: boolean;
        ports: { web: number; api: number };
      }>;
      expect(env.data?.reused_slot).toBe(true);
      expect(env.data?.slot).toBe(parsedUps[idx]?.data?.slot);
      expect(env.data?.ports).toEqual(parsedUps[idx]?.data?.ports);
    });

    // `wtlane status --json` reports all 3 as `active` with preview URLs.
    const statusRes = await runCliBinary(cliBundlePath, ["status", "--json"], {
      cwd: mainDir,
      stateDir,
    });
    expect(statusRes.code).toBe(0);
    const statusEnv = JSON.parse(statusRes.stdout) as JsonEnvelope<{
      scope: string;
      workspaces: Array<{ slug: string; health: string; routes: { web: { url: string } } }>;
    }>;
    expect(statusEnv.ok).toBe(true);
    expect(statusEnv.data?.workspaces).toHaveLength(3);
    expect(statusEnv.data?.workspaces.every((w) => w.health === "active")).toBe(true);
    expect(statusEnv.data?.workspaces.map((w) => w.slug)).toEqual([
      "feat-alpha",
      "feat-beta",
      "feat-gamma",
    ]);

    // Remove wt-gamma directory on disk without `down` -> status must detect `orphaned`.
    await rm(wtGamma, { recursive: true, force: true });
    const orphanStatusRes = await runCliBinary(cliBundlePath, ["status", "--json"], {
      cwd: mainDir,
      stateDir,
    });
    expect(orphanStatusRes.code).toBe(0);
    const orphanEnv = JSON.parse(orphanStatusRes.stdout) as JsonEnvelope<{
      workspaces: Array<{ slug: string; health: string }>;
    }>;
    const gammaStatus = orphanEnv.data?.workspaces.find((w) => w.slug === "feat-gamma");
    expect(gammaStatus?.health).toBe("orphaned");

    // `wtlane down` on wt-alpha releases slot, removes `.env.wtlane`, and is idempotent.
    const downRes = await runCliBinary(cliBundlePath, ["down", "--worktree", wtAlpha, "--json"], {
      cwd: mainDir,
      stateDir,
    });
    expect(downRes.code).toBe(0);
    const downEnv = JSON.parse(downRes.stdout) as JsonEnvelope<{
      removed: boolean;
      released_slot: number;
      env_cleaned: boolean;
    }>;
    expect(downEnv.ok).toBe(true);
    expect(downEnv.data?.removed).toBe(true);
    expect(downEnv.data?.released_slot).toBe(parsedUps[0]?.data?.slot);
    expect(downEnv.data?.env_cleaned).toBe(true);
    await expect(access(path.join(wtAlpha, ".env.wtlane"))).rejects.toThrow();

    // Repeat `down` is idempotent.
    const repeatDownRes = await runCliBinary(
      cliBundlePath,
      ["down", "--worktree", wtAlpha, "--json"],
      { cwd: mainDir, stateDir },
    );
    expect(repeatDownRes.code).toBe(0);
    const repeatDownEnv = JSON.parse(repeatDownRes.stdout) as JsonEnvelope<{ removed: boolean }>;
    expect(repeatDownEnv.data?.removed).toBe(false);
  });

  it("enforces primary-db fuse across up, env, and exec while allowing primary worktree and --unsafe-allow-primary-state", async () => {
    const root = await makeTempDir("wtlane-e2e-fuse-");
    const stateDir = await makeTempDir("wtlane-e2e-fuse-state-");
    const mainDir = path.join(root, "main");
    const linkedDir = path.join(root, "linked");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(mainDir, { recursive: true });

    const secretPw = "MegaSecretDbPassword_12345";
    await initGitRepo(mainDir, {
      "wtlane.toml": `
version = 1
[project]
name = "fuse-cli-test"
[ports]
pool = [44000, 44999]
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
`,
      ".env": `DATABASE_URL=postgres://admin:${secretPw}@localhost:5432/prod_local\n`,
    });

    await git(mainDir, ["worktree", "add", "-b", "feat/unsafe", linkedDir]);

    // 1. Primary worktree is NOT fused.
    const primaryUp = await runCliBinary(cliBundlePath, ["up", "--worktree", mainDir, "--json"], {
      cwd: mainDir,
      stateDir,
    });
    expect(primaryUp.code).toBe(0);
    const primaryEnv = JSON.parse(primaryUp.stdout) as JsonEnvelope;
    expect(primaryEnv.ok).toBe(true);

    // 2. Linked worktree IS fused on `up`, writes NO env file, leaves NO registry entry, and redacts password.
    const linkedUp = await runCliBinary(cliBundlePath, ["up", "--worktree", linkedDir, "--json"], {
      cwd: linkedDir,
      stateDir,
    });
    expect(linkedUp.code).toBe(1);
    const linkedUpEnv = JSON.parse(linkedUp.stdout) as JsonEnvelope;
    expect(linkedUpEnv.ok).toBe(false);
    expect(linkedUpEnv.error?.code).toBe("PRIMARY_DB_FUSE");
    expect(linkedUp.stdout).not.toContain(secretPw);
    expect(linkedUp.stderr).not.toContain(secretPw);
    await expect(access(path.join(linkedDir, ".env.wtlane"))).rejects.toThrow();

    const regAfterFuse = await readRegistry({ stateDir });
    expect(Object.keys(regAfterFuse.workspaces)).toHaveLength(1); // Only primary exists!

    // 3. `exec` refuses to run child command when fuse trips.
    const markerPath = path.join(linkedDir, "should-not-exist.txt");
    const fusedExec = await runCliBinary(
      cliBundlePath,
      [
        "exec",
        "--worktree",
        linkedDir,
        "--",
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "ran")`,
      ],
      { cwd: linkedDir, stateDir },
    );
    expect(fusedExec.code).toBe(1);
    expect(fusedExec.stderr).not.toContain(secretPw);
    await expect(access(markerPath)).rejects.toThrow();

    // 4. `--unsafe-allow-primary-state` bypasses fuse with stderr warning + JSON warnings array.
    const bypassedUp = await runCliBinary(
      cliBundlePath,
      ["up", "--worktree", linkedDir, "--unsafe-allow-primary-state", "--json"],
      { cwd: linkedDir, stateDir },
    );
    expect(bypassedUp.code).toBe(0);
    expect(bypassedUp.stderr).toContain("--unsafe-allow-primary-state");
    expect(bypassedUp.stderr).not.toContain(secretPw);
    const bypassedEnv = JSON.parse(bypassedUp.stdout) as JsonEnvelope;
    expect(bypassedEnv.ok).toBe(true);
    expect(bypassedEnv.warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(bypassedEnv)).not.toContain(secretPw);
  });

  it("supports wtlane env shell formats (round-tripping special chars in sh) and wtlane exec with auto-up, --no-auto-up, and exit code passthrough", async () => {
    const root = await makeTempDir("wtlane-e2e-exec-");
    const stateDir = await makeTempDir("wtlane-e2e-exec-state-");
    const mainDir = path.join(root, "main");
    const linkedDir = path.join(root, "linked");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(mainDir, { recursive: true });

    await initGitRepo(mainDir, {
      "wtlane.toml": `
version = 1
[project]
name = "exec-env-test"
[ports]
pool = [45000, 45999]
slot_size = 10
[ports.services]
web = 0
[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"
[env.vars]
PORT = "{{ports.web}}"
WT_SLUG = "{{worktree.slug}}"
SPECIAL_VAL = "it's a #value with $literal and spaces"
`,
      ".env": "BASE_KEY=hello_base\n",
    });

    await git(mainDir, ["worktree", "add", "-b", "feat/exec-test", linkedDir]);

    // 1. `--no-auto-up` fails on uninitialized worktree.
    const noAutoUp = await runCliBinary(
      cliBundlePath,
      [
        "exec",
        "--worktree",
        linkedDir,
        "--no-auto-up",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { cwd: linkedDir, stateDir },
    );
    expect(noAutoUp.code).toBe(1);
    expect(noAutoUp.stderr).toContain("not initialized");

    // 2. Default `exec` auto-ups, injects isolated env vars, and passes through child exit code 42.
    const execRes = await runCliBinary(
      cliBundlePath,
      [
        "exec",
        "--worktree",
        linkedDir,
        "--",
        process.execPath,
        "-e",
        "console.log(JSON.stringify({port: process.env.PORT, slug: process.env.WT_SLUG, special: process.env.SPECIAL_VAL})); process.exit(42);",
      ],
      { cwd: linkedDir, stateDir },
    );
    expect(execRes.code).toBe(42);
    const childPayload = JSON.parse(execRes.stdout.trim()) as {
      port: string;
      slug: string;
      special: string;
    };
    expect(Number(childPayload.port)).toBeGreaterThanOrEqual(45000);
    expect(childPayload.slug).toBe("feat-exec-test");
    expect(childPayload.special).toBe("it's a #value with $literal and spaces");
    // Parent process env was never mutated.
    expect(process.env.WT_SLUG).toBeUndefined();

    // 3. `wtlane env` formats: bash, fish, dotenv, json, and `--json` envelope.
    const envBash = await runCliBinary(
      cliBundlePath,
      ["env", "--worktree", linkedDir, "--shell", "bash"],
      { cwd: linkedDir, stateDir },
    );
    expect(envBash.code).toBe(0);
    expect(envBash.stdout).toContain(`export PORT='${childPayload.port}'`);

    // Verify `eval "$(wtlane env)"` actually evaluates cleanly in real POSIX `sh`!
    const shEval = await execFileAsync(
      "sh",
      ["-c", `eval "$1" && printf '%s|%s' "$WT_SLUG" "$SPECIAL_VAL"`, "--", envBash.stdout],
      { encoding: "utf8" },
    );
    expect(shEval.stdout).toBe("feat-exec-test|it's a #value with $literal and spaces");

    const envFish = await runCliBinary(
      cliBundlePath,
      ["env", "--worktree", linkedDir, "--shell", "fish"],
      { cwd: linkedDir, stateDir },
    );
    expect(envFish.code).toBe(0);
    expect(envFish.stdout).toContain(`set -gx PORT '${childPayload.port}'`);

    const envJson = await runCliBinary(cliBundlePath, ["env", "--worktree", linkedDir, "--json"], {
      cwd: linkedDir,
      stateDir,
    });
    expect(envJson.code).toBe(0);
    const parsedEnvJson = JSON.parse(envJson.stdout) as JsonEnvelope<{
      env: Record<string, string>;
    }>;
    expect(parsedEnvJson.ok).toBe(true);
    expect(parsedEnvJson.command).toBe("env");
    expect(parsedEnvJson.data?.env.PORT).toBe(childPayload.port);
  });

  it("generates a valid wtlane.toml via wtlane init with --with-wt, --force, and --json contract, and handles detached HEAD & cross-repo --all", async () => {
    const root = await makeTempDir("wtlane-e2e-init-");
    const stateDir = await makeShortStateDir();
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });

    await writeFile(
      path.join(repoA, "package.json"),
      JSON.stringify({ name: "@acme/web-portal", dependencies: { fastify: "^5.0.0" } }),
      "utf8",
    );
    await writeFile(path.join(repoA, ".env.example"), "PORT=3000\nAPI_PORT=3001\n", "utf8");
    await writeFile(path.join(repoA, "docker-compose.yml"), "services: {}\n", "utf8");

    // 1. `wtlane init --with-wt --json`
    const initRes = await runCliBinary(cliBundlePath, ["init", "--with-wt", "--json"], {
      cwd: repoA,
      stateDir,
    });
    expect(initRes.code).toBe(0);
    const initEnv = JSON.parse(initRes.stdout) as JsonEnvelope<{
      config_path: string;
      gitignore_suggestions: string[];
      wt_hooks: string;
      detected: { project_name: string; compose_file: string; services: string[] };
    }>;
    expect(initEnv.ok).toBe(true);
    expect(initEnv.command).toBe("init");
    expect(initEnv.data?.detected.project_name).toBe("acme-web-portal");
    expect(initEnv.data?.detected.compose_file).toBe("docker-compose.yml");
    expect(initEnv.data?.detected.services).toEqual(["web", "api"]);
    expect(initEnv.data?.gitignore_suggestions).toContain(".wtlane/");
    expect(initEnv.data?.gitignore_suggestions).toContain(".env.wtlane");
    expect(initEnv.data?.wt_hooks).toContain('post-create = "wtlane up"');
    expect(initEnv.data?.wt_hooks).toContain('pre-remove = "wtlane down"');

    // Verify generated `wtlane.toml` parses cleanly through schema validation.
    const loadedCfg = await loadWtlaneConfig(path.join(repoA, "wtlane.toml"));
    expect(loadedCfg.project.name).toBe("acme-web-portal");

    // 2. Re-running `init` without `--force` refuses overwrite with FILE_EXISTS.
    const dupInit = await runCliBinary(cliBundlePath, ["init", "--json"], {
      cwd: repoA,
      stateDir,
    });
    expect(dupInit.code).toBe(1);
    const dupEnv = JSON.parse(dupInit.stdout) as JsonEnvelope;
    expect(dupEnv.ok).toBe(false);
    expect(dupEnv.error?.code).toBe("FILE_EXISTS");

    // 3. Re-running with `--force` succeeds.
    const forceInit = await runCliBinary(cliBundlePath, ["init", "--force", "--json"], {
      cwd: repoA,
      stateDir,
    });
    expect(forceInit.code).toBe(0);

    // 4. Cross-repo same-branch collision + detached HEAD + `status --all`.
    await git(repoA, ["init", "-b", "main"]);
    await git(repoA, ["add", "."]);
    await git(repoA, ["commit", "-m", "init repoA"]);

    await initGitRepo(repoB, {
      "wtlane.toml": `
version = 1
[project]
name = "repo-b"
[ports]
pool = [46000, 46999]
slot_size = 10
[ports.services]
web = 0
[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`,
    });

    const upA = await runCliBinary(cliBundlePath, ["up", "--json"], { cwd: repoA, stateDir });
    const upB = await runCliBinary(cliBundlePath, ["up", "--json"], { cwd: repoB, stateDir });
    expect(upA.code).toBe(0);
    expect(upB.code).toBe(0);
    const envA = JSON.parse(upA.stdout) as JsonEnvelope;
    const envB = JSON.parse(upB.stdout) as JsonEnvelope;
    expect(envA.workspace?.slug).toBe("main");
    // Repo B also on branch `main` must get a deterministic hash suffix!
    expect(envB.workspace?.slug).toMatch(/^main-[a-f0-9]{4}$/);

    // Detached HEAD worktree in repoB
    const detachedDir = path.join(root, "repo-b-detached");
    await git(repoB, ["worktree", "add", "--detach", detachedDir]);
    const shortSha = await git(detachedDir, ["rev-parse", "--short", "HEAD"]);
    const upDetached = await runCliBinary(
      cliBundlePath,
      ["up", "--worktree", detachedDir, "--json"],
      { cwd: repoB, stateDir },
    );
    expect(upDetached.code).toBe(0);
    const envDetached = JSON.parse(upDetached.stdout) as JsonEnvelope;
    expect(envDetached.workspace?.slug).toBe(shortSha.toLowerCase());

    // `status` scoped to repoB shows 2 entries; `status --all` shows all 3 across repoA + repoB.
    const statusB = await runCliBinary(cliBundlePath, ["status", "--json"], {
      cwd: repoB,
      stateDir,
    });
    const statusAll = await runCliBinary(cliBundlePath, ["status", "--all", "--json"], {
      cwd: repoB,
      stateDir,
    });
    expect(
      (JSON.parse(statusB.stdout) as JsonEnvelope<{ workspaces: unknown[] }>).data?.workspaces,
    ).toHaveLength(2);
    expect(
      (JSON.parse(statusAll.stdout) as JsonEnvelope<{ workspaces: unknown[] }>).data?.workspaces,
    ).toHaveLength(3);

    // P2-1: When repoA tears down and frees "main", repoB re-running `up` must keep its
    // existing disambiguated slug (`main-<hash4>`) with zero slug drift.
    const repoBOriginalSlug = envB.workspace?.slug;
    const downA = await runCliBinary(cliBundlePath, ["down", "--json"], { cwd: repoA, stateDir });
    expect(downA.code).toBe(0);

    const reUpB = await runCliBinary(cliBundlePath, ["up", "--json"], { cwd: repoB, stateDir });
    expect(reUpB.code).toBe(0);
    const reEnvB = JSON.parse(reUpB.stdout) as JsonEnvelope;
    expect(reEnvB.workspace?.slug).toBe(repoBOriginalSlug);
  });

  it("blocks unmanaged file overwrite/deletion in file mode via CLI and surfaces down warnings in stderr and JSON", async () => {
    const root = await makeTempDir("wtlane-e2e-unmanaged-");
    const stateDir = await makeTempDir("wtlane-e2e-unmanaged-state-");
    const mainDir = path.join(root, "main");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(mainDir, { recursive: true });

    const handWritten = "# My custom env\nCUSTOM_SECRET=keep_safe\n";
    await initGitRepo(mainDir, {
      "wtlane.toml": `
version = 1
[project]
name = "unmanaged-cli"
[ports]
pool = [47000, 47999]
slot_size = 10
[ports.services]
web = 0
[env]
output_mode = "file"
target = ".env.local"
[env.vars]
PORT = "{{ports.web}}"
`,
      ".env.local": handWritten,
    });

    // `up` refuses to overwrite unmanaged `.env.local` and preserves content.
    const upRes = await runCliBinary(cliBundlePath, ["up", "--json"], { cwd: mainDir, stateDir });
    expect(upRes.code).toBe(1);
    const upEnv = JSON.parse(upRes.stdout) as JsonEnvelope;
    expect(upEnv.ok).toBe(false);
    expect(upEnv.error?.code).toBe("UNMANAGED_ENV_FILE");
    expect(await readFile(path.join(mainDir, ".env.local"), "utf8")).toBe(handWritten);

    // `down` skips deleting unmanaged `.env.local`, preserves content, and reports warning in stderr + JSON.
    const downRes = await runCliBinary(cliBundlePath, ["down", "--json"], {
      cwd: mainDir,
      stateDir,
    });
    expect(downRes.code).toBe(0);
    expect(downRes.stderr).toContain("Skipped deleting unmanaged file");
    const downEnv = JSON.parse(downRes.stdout) as JsonEnvelope<{ env_cleaned: boolean }>;
    expect(downEnv.ok).toBe(true);
    expect(downEnv.data?.env_cleaned).toBe(false);
    expect(downEnv.warnings).toHaveLength(1);
    expect(downEnv.warnings[0]).toContain("Skipped deleting unmanaged file");
    expect(await readFile(path.join(mainDir, ".env.local"), "utf8")).toBe(handWritten);
  });

  it("enforces primary-db fuse on inherited host shell env in wtlane exec (PGHOST/PGDATABASE, REDIS_HOST/REDIS_DB, COMPOSE_PROJECT_NAME)", async () => {
    const root = await makeTempDir("wtlane-e2e-exec-host-fuse-");
    const stateDir = await makeTempDir("wtlane-e2e-exec-host-fuse-state-");
    const mainDir = path.join(root, "main-app");
    const linkedDir = path.join(root, "linked-app");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(mainDir, { recursive: true });

    await initGitRepo(mainDir, {
      "wtlane.toml": `
version = 1
[project]
name = "exec-host-fuse"
[ports]
pool = [48000, 48999]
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
`,
      ".env": "APP_NAME=demo\n",
    });

    await git(mainDir, ["worktree", "add", "-b", "feat/host-leak", linkedDir]);

    // First initialize worktree cleanly (without dirty host env).
    const cleanUp = await runCliBinary(cliBundlePath, ["up", "--worktree", linkedDir, "--json"], {
      cwd: linkedDir,
      stateDir,
    });
    expect(cleanUp.code).toBe(0);

    const leakCases: Array<{ name: string; extraEnv: Record<string, string> }> = [
      {
        name: "inherited PGHOST/PGDATABASE",
        extraEnv: { PGHOST: "localhost", PGDATABASE: "main_prod" },
      },
      {
        name: "inherited REDIS_HOST/REDIS_DB",
        extraEnv: { REDIS_HOST: "127.0.0.1", REDIS_DB: "0" },
      },
      {
        name: "inherited COMPOSE_PROJECT_NAME",
        extraEnv: { COMPOSE_PROJECT_NAME: "main-app" },
      },
    ];

    for (const leak of leakCases) {
      const marker = path.join(linkedDir, `ran-${leak.name.replace(/[^a-z0-9]/gi, "_")}.txt`);
      const blocked = await runCliBinary(
        cliBundlePath,
        [
          "exec",
          "--worktree",
          linkedDir,
          "--",
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`,
        ],
        { cwd: linkedDir, stateDir, extraEnv: leak.extraEnv },
      );
      expect(blocked.code, `${leak.name} must be blocked`).toBe(1);
      expect(blocked.stderr, `${leak.name} stderr`).toContain("Primary database safety fuse");
      await expect(access(marker)).rejects.toThrow();

      // With `--unsafe-allow-primary-state`, prints warning to stderr and runs child.
      const allowed = await runCliBinary(
        cliBundlePath,
        [
          "exec",
          "--worktree",
          linkedDir,
          "--unsafe-allow-primary-state",
          "--",
          process.execPath,
          "-e",
          "console.log('bypassed-ok')",
        ],
        { cwd: linkedDir, stateDir, extraEnv: leak.extraEnv },
      );
      expect(allowed.code, `${leak.name} with --unsafe-allow-primary-state`).toBe(0);
      expect(allowed.stdout.trim()).toBe("bypassed-ok");
      expect(allowed.stderr).toContain("--unsafe-allow-primary-state");
    }
  });
});
