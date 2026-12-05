import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BootstrapCommandRunner,
  compareLockfileHashes,
  detectWorktree,
  inspectNodeModulesBinSymlinks,
  isWsl9pPath,
  readRegistry,
  runBootstrap,
  runDoctor,
  runUp,
} from "../../src/core/index.js";
import { PortlessBackend, ProxyManager } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

function createUnusedPortlessManager(): ProxyManager {
  return new ProxyManager({
    portless: new PortlessBackend({
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "not installed" }),
    }),
  });
}

describe("M1 Module 2: Cross-platform safe worktree bootstrap", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
    const canonical = await realpath(raw);
    tempDirs.push(canonical);
    return canonical;
  }

  async function initRepoWithLinkedWorktree(
    root: string,
    trackedFiles: Record<string, string>,
  ): Promise<{ primaryDir: string; linkedDir: string }> {
    const primaryDir = path.join(root, "primary");
    const linkedDir = path.join(root, "wt-linked");
    await mkdir(primaryDir, { recursive: true });
    await git(primaryDir, ["init", "-b", "main"]);
    for (const [rel, content] of Object.entries(trackedFiles)) {
      const full = path.join(primaryDir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    }
    await git(primaryDir, ["add", "."]);
    await git(primaryDir, ["commit", "-m", "init"]);
    await git(primaryDir, ["worktree", "add", "-b", "feat/boot", linkedDir]);
    return {
      primaryDir: await realpath(primaryDir),
      linkedDir: await realpath(linkedDir),
    };
  }

  it("permanently skips primary worktree and runs only once on linked worktrees unless --force is passed", async () => {
    const root = await makeTempDir("wtlane-boot-primary-");
    const stateDir = await makeTempDir("wtlane-boot-state-");
    const { primaryDir, linkedDir } = await initRepoWithLinkedWorktree(root, {
      "wtlane.toml": `version = 1
[project]
name = "boot-demo"
[ports]
pool = [54200, 54299]
slot_size = 10
[ports.services]
web = 0
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "off"
copy_files = ["local-settings.json"]
`,
      ".gitignore": "local-settings.json\n",
    });
    await writeFile(path.join(primaryDir, "local-settings.json"), '{"theme":"light"}', "utf8");

    // 1. Primary worktree is permanently skipped
    const primaryRes = await runBootstrap({
      worktreePath: primaryDir,
      registry: { stateDir },
    });
    expect(primaryRes.status).toBe("skipped");
    expect(primaryRes.skippedReason).toBe("primary_worktree");

    // 2. First `wtlane up` on linked worktree runs bootstrap and records `bootstrapped_at` in registry.json
    const firstUp = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
    });
    expect(firstUp.bootstrap?.status).toBe("completed");
    expect(firstUp.bootstrap?.copiedFiles).toEqual(["local-settings.json"]);
    expect(await readFile(path.join(linkedDir, "local-settings.json"), "utf8")).toBe(
      '{"theme":"light"}',
    );

    const reg = await readRegistry({ stateDir });
    const entry = Object.values(reg.workspaces)[0];
    expect(entry?.bootstrapped_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // 3. Second `runBootstrap` without --force skips because `bootstrapped_at` is set
    const secondBoot = await runBootstrap({
      worktreePath: linkedDir,
      registry: { stateDir },
    });
    expect(secondBoot.status).toBe("skipped");
    expect(secondBoot.skippedReason).toBe("already_bootstrapped");

    // 4. With --force, runs again
    await rm(path.join(linkedDir, "local-settings.json"));
    const forcedBoot = await runBootstrap({
      worktreePath: linkedDir,
      force: true,
      registry: { stateDir },
    });
    expect(forcedBoot.status).toBe("completed");
    expect(forcedBoot.copiedFiles).toEqual(["local-settings.json"]);
  });

  it("compares lockfile SHA-256 hashes and refuses CoW on mismatch (skipping on cow, offline-installing on auto)", async () => {
    const root = await makeTempDir("wtlane-boot-lock-");
    const stateDir = await makeTempDir("wtlane-boot-lock-state-");
    const { primaryDir, linkedDir } = await initRepoWithLinkedWorktree(root, {
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters: {}\n",
      ".gitignore": "node_modules/\n",
      "wtlane.toml": `version = 1
[project]
name = "lock-demo"
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "cow"
`,
    });

    await mkdir(path.join(primaryDir, "node_modules"), { recursive: true });
    // Mutate lockfile in linked worktree
    await writeFile(
      path.join(linkedDir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\nimporters:\n  changed: true\n",
      "utf8",
    );

    const comparison = await compareLockfileHashes(primaryDir, linkedDir);
    expect(comparison.matched).toBe(false);
    expect(comparison.mismatchedLockfiles).toEqual(["pnpm-lock.yaml"]);
    expect(comparison.packageManager).toBe("pnpm");

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const mockRunner: BootstrapCommandRunner = async (cmd, args) => {
      calls.push({ cmd, args });
      return { stdout: "", stderr: "" };
    };

    // 1. deps = "cow": skips CoW and NEVER runs cp
    const cowRes = await runBootstrap({
      worktreePath: linkedDir,
      registry: { stateDir },
      platform: "darwin",
      commandRunner: mockRunner,
    });
    expect(cowRes.deps.action).toBe("skipped_lockfile_mismatch");
    expect(cowRes.warnings.some((w) => w.includes("Lockfile SHA-256 mismatch"))).toBe(true);
    expect(calls.some((c) => c.cmd === "cp")).toBe(false);

    // 2. deps = "auto": falls back to `pnpm install --offline --frozen-lockfile`
    await writeFile(
      path.join(linkedDir, "wtlane.toml"),
      `version = 1
[project]
name = "lock-demo"
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "auto"
`,
      "utf8",
    );
    const autoRes = await runBootstrap({
      worktreePath: linkedDir,
      force: true,
      registry: { stateDir },
      platform: "darwin",
      commandRunner: mockRunner,
    });
    expect(autoRes.deps.action).toBe("offline_installed");
    expect(autoRes.deps.packageManager).toBe("pnpm");
    expect(calls).toContainEqual({
      cmd: "pnpm",
      args: ["install", "--offline", "--frozen-lockfile"],
    });
  });

  it("enforces macOS APFS stat.dev volume check, Linux --reflink=always probe caching, atomic staging cleanup, and no silent physical copy", async () => {
    const root = await makeTempDir("wtlane-boot-cow-");
    const stateDir = await makeTempDir("wtlane-boot-cow-state-");
    const { primaryDir, linkedDir } = await initRepoWithLinkedWorktree(root, {
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".gitignore": "node_modules/\n",
      "wtlane.toml": `version = 1
[project]
name = "cow-demo"
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "cow"
`,
    });
    await mkdir(path.join(primaryDir, "node_modules", ".bin"), { recursive: true });

    // Case A: macOS different volume (`stat.dev` differs) -> refuse CoW, NEVER invoke `cp`
    const darwinDiffCalls: Array<readonly string[]> = [];
    const darwinDiff = await runBootstrap({
      worktreePath: linkedDir,
      registry: { stateDir },
      platform: "darwin",
      statFn: async (p) => ({
        dev: p.includes("primary") ? 101 : 202,
        isDirectory: () => true,
        isFile: () => false,
      }),
      commandRunner: async (cmd, args) => {
        darwinDiffCalls.push([cmd, ...args]);
        return { stdout: "", stderr: "" };
      },
    });
    expect(darwinDiff.deps.action).toBe("skipped_different_volume");
    expect(darwinDiffCalls.some((c) => c[0] === "cp")).toBe(false);

    // Case B: macOS same volume, `cp -cRP` fails -> cleans up staging dir cleanly
    let stagedPathSeen = "";
    const darwinFail = await runBootstrap({
      worktreePath: linkedDir,
      force: true,
      registry: { stateDir },
      platform: "darwin",
      statFn: async () => ({
        dev: 101,
        isDirectory: () => true,
        isFile: () => false,
      }),
      commandRunner: async (cmd, args) => {
        if (cmd === "cp" && args[0] === "-cRP") {
          stagedPathSeen = args[2] ?? "";
          await mkdir(stagedPathSeen, { recursive: true });
          throw new Error("simulated APFS clone error");
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(darwinFail.deps.action).toBe("skipped_unsupported_fs");
    expect(stagedPathSeen).toContain(".node_modules.wtlane-cow-");
    await expect(access(stagedPathSeen)).rejects.toThrow();

    // Case C: Linux ext4/WSL2 probe returns non-zero -> NEVER physically copies & caches by stat.dev
    const linuxCache = new Map<number, boolean>();
    let probeCount = 0;
    const linuxCalls: Array<readonly string[]> = [];
    const linuxUnsupported = await runBootstrap({
      worktreePath: linkedDir,
      force: true,
      registry: { stateDir },
      platform: "linux",
      reflinkCache: linuxCache,
      statFn: async () => ({
        dev: 777,
        isDirectory: () => true,
        isFile: () => false,
      }),
      commandRunner: async (cmd, args) => {
        linuxCalls.push([cmd, ...args]);
        if (cmd === "cp" && args[0] === "--reflink=always") {
          probeCount += 1;
          throw new Error("cp: failed to clone: Operation not supported");
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(linuxUnsupported.deps.action).toBe("skipped_unsupported_fs");
    expect(probeCount).toBe(1);
    expect(linuxCache.get(777)).toBe(false);
    // Must NEVER call `cp --reflink=always -a` or plain `cp -a`
    expect(linuxCalls.some((c) => c[0] === "cp" && c.includes("-a"))).toBe(false);

    // Second run on same stat.dev reuses cached probe result without re-probing
    await runBootstrap({
      worktreePath: linkedDir,
      force: true,
      registry: { stateDir },
      platform: "linux",
      reflinkCache: linuxCache,
      statFn: async () => ({
        dev: 777,
        isDirectory: () => true,
        isFile: () => false,
      }),
      commandRunner: async (cmd, _args) => {
        if (cmd === "cp") {
          probeCount += 1;
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(probeCount).toBe(1);

    // Case D: Linux Btrfs/XFS probe succeeds -> uses `cp --reflink=always -a` + atomic rename + `.bin` spot check
    const btrfsCache = new Map<number, boolean>();
    const btrfsCalls: Array<readonly string[]> = [];
    const btrfsRes = await runBootstrap({
      worktreePath: linkedDir,
      force: true,
      registry: { stateDir },
      platform: "linux",
      reflinkCache: btrfsCache,
      statFn: async () => ({
        dev: 888,
        isDirectory: () => true,
        isFile: () => false,
      }),
      commandRunner: async (cmd, args) => {
        btrfsCalls.push([cmd, ...args]);
        if (cmd === "cp" && args[0] === "--reflink=always" && args[1] === "-a") {
          const dst = args[3] ?? "";
          await mkdir(path.join(dst, ".bin"), { recursive: true });
          // Create 1 valid symlink and 1 broken symlink inside `.bin`
          await writeFile(path.join(dst, "real-cli.js"), "#!/usr/bin/env node\n", "utf8");
          await symlink("../real-cli.js", path.join(dst, ".bin", "good-bin"));
          await symlink("../missing-target.js", path.join(dst, ".bin", "broken-bin"));
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(btrfsRes.deps.action).toBe("cow_cloned");
    expect(btrfsRes.deps.binSymlinksChecked).toBe(2);
    expect(btrfsRes.deps.brokenBinSymlinks).toEqual(["broken-bin"]);
    expect(btrfsRes.warnings.some((w) => w.includes("broken-bin"))).toBe(true);
    expect(
      btrfsCalls.some((c) => c[0] === "cp" && c[1] === "--reflink=always" && c[2] === "-a"),
    ).toBe(true);
  });

  it("checks up to 5 .bin symlinks and detects WSL2 9P paths", async () => {
    const dir = await makeTempDir("wtlane-boot-bin-");
    const nmBin = path.join(dir, "node_modules", ".bin");
    await mkdir(nmBin, { recursive: true });
    for (let i = 1; i <= 7; i += 1) {
      await symlink(`../missing-${i}.js`, path.join(nmBin, `tool-${i}`));
    }
    const check = await inspectNodeModulesBinSymlinks(path.join(dir, "node_modules"), 5);
    expect(check.checked).toBe(5);
    expect(check.broken).toHaveLength(5);

    expect(isWsl9pPath("/mnt/c/Users/dev/app")).toBe(true);
    expect(isWsl9pPath("/mnt/d/repo")).toBe(true);
    expect(isWsl9pPath("/home/dev/repo")).toBe(false);

    // Verify WSL2 9P warning is emitted by runBootstrap when worktree paths match /mnt/c/...
    const wtFake = await detectWorktree(process.cwd());
    const wslRes = await runBootstrap({
      worktree: {
        ...wtFake,
        isPrimary: false,
        path: "/mnt/c/nonexistent-wtlane-wsl-test",
        primaryWorktreePath: "/mnt/c/nonexistent-wtlane-wsl-main",
      },
      config: {
        version: 1,
        project: { name: "wsl" },
        ports: { pool: [14000, 19999], slot_size: 10, services: {} },
        env: {
          base_files: [".env"],
          output_mode: "none",
          target: ".env.local",
          vars: {},
          protect_main_db: true,
        },
        state: {},
        proxy: { mode: "off", port: 1355, domain: "localhost" },
        routes: {},
        bootstrap: { respect_worktreeinclude: false, copy_files: [], deps: "off" },
      },
      configSource: "zero-config",
      repoKey: "wsl-12345678",
      existingBootstrappedAt: "",
      skipRegistryWrite: true,
    });
    expect(wslRes.warnings.some((w) => w.includes("/mnt/<drive>/"))).toBe(true);
  });

  it("blocks .venv copies, reports doctor error for .venv in .worktreeinclude, recommends uv sync, and excludes .env* & path escapes", async () => {
    const root = await makeTempDir("wtlane-boot-sec-");
    const outsideDir = await makeTempDir("wtlane-boot-outside-");
    const stateDir = await makeTempDir("wtlane-boot-sec-state-");
    const outsideSecret = path.join(outsideDir, "secret.txt");
    await writeFile(outsideSecret, "TOP_SECRET", "utf8");

    const { primaryDir, linkedDir } = await initRepoWithLinkedWorktree(root, {
      ".gitignore": [
        ".wtlane/",
        ".env",
        ".env.local",
        ".env.production",
        ".env.wtlane",
        ".venv/",
        "venv/",
        "local.cert.pem",
        "tracked-not-ignored.txt",
        "escape-link.txt",
      ]
        .filter((line) => line !== "tracked-not-ignored.txt")
        .join("\n"),
      ".worktreeinclude": [
        "# include ignored local certs",
        "local.cert.pem",
        ".env",
        ".env.local",
        ".env.production",
        ".venv",
        "venv/",
        "../outside/secret.txt",
        "escape-link.txt",
        "tracked-not-ignored.txt",
      ].join("\n"),
      "tracked-not-ignored.txt": "tracked-content\n",
      "pyproject.toml": '[project]\nname = "py-uv-app"\n',
      "uv.lock": "version = 1\n",
      "wtlane.toml": `version = 1
[project]
name = "sec-boot"
[env]
base_files = [".env", "config/base.env"]
output_mode = "none"
target = ".env.wtlane"
[proxy]
mode = "off"
[bootstrap]
respect_worktreeinclude = true
copy_files = [".venv", ".env.staging", "config/base.env", "../escape.txt"]
deps = "off"
`,
    });

    // Populate ignored files in primary worktree
    await writeFile(path.join(primaryDir, "local.cert.pem"), "CERT-DATA", "utf8");
    await writeFile(path.join(primaryDir, ".env"), "DATABASE_URL=postgres://primary\n", "utf8");
    await writeFile(path.join(primaryDir, ".env.local"), "DATABASE_URL=postgres://local\n", "utf8");
    await writeFile(path.join(primaryDir, ".env.production"), "SECRET=prod\n", "utf8");
    await writeFile(path.join(primaryDir, ".env.staging"), "SECRET=staging\n", "utf8");
    await mkdir(path.join(primaryDir, "config"), { recursive: true });
    await writeFile(path.join(primaryDir, "config/base.env"), "BASE=1\n", "utf8");
    await mkdir(path.join(primaryDir, ".venv/bin"), { recursive: true });
    await writeFile(path.join(primaryDir, ".venv/bin/python"), "fake-python", "utf8");
    await mkdir(path.join(primaryDir, "venv/bin"), { recursive: true });
    await writeFile(path.join(primaryDir, "venv/bin/python"), "fake-python", "utf8");
    await symlink(outsideSecret, path.join(primaryDir, "escape-link.txt"));

    const res = await runBootstrap({
      worktreePath: linkedDir,
      registry: { stateDir },
    });

    // Only safe gitignored file `local.cert.pem` is copied!
    expect(res.copiedFiles).toEqual(["local.cert.pem"]);
    expect(await readFile(path.join(linkedDir, "local.cert.pem"), "utf8")).toBe("CERT-DATA");

    // ALL forbidden files (.env*, base_files, .venv, venv, symlink escapes, traversal) MUST NOT exist in linkedDir!
    for (const forbidden of [
      ".env",
      ".env.local",
      ".env.production",
      ".env.staging",
      "config/base.env",
      ".venv",
      "venv",
      "escape-link.txt",
    ]) {
      await expect(access(path.join(linkedDir, forbidden))).rejects.toThrow();
    }

    // Must warn about .venv refusal and recommend `uv sync --frozen --offline`
    expect(res.warnings.some((w) => w.includes(".venv"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("uv sync --frozen --offline"))).toBe(true);

    // `wtlane doctor` MUST report `.worktreeinclude` containing `.venv` as `error`!
    const doctorRes = await runDoctor({
      worktreePath: linkedDir,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });
    const venvCheck = doctorRes.checks.find((c) => c.id === "git.worktreeinclude.venv");
    expect(venvCheck?.severity).toBe("error");
    expect(venvCheck?.fix_hint).toContain("uv sync --frozen --offline");
    const bootstrapVenvCheck = doctorRes.checks.find((c) => c.id === "git.bootstrap.venv");
    expect(bootstrapVenvCheck?.severity).toBe("error");
  });

  it("blocks intra-repo symlinks to .env/.venv (top-level & nested in copied dirs), excludes node_modules from copy, and pre-checks Linux cross-volume CoW", async () => {
    const root = await makeTempDir("wtlane-boot-p12-");
    const outsideDir = await makeTempDir("wtlane-boot-p12-outside-");
    const stateDir = await makeTempDir("wtlane-boot-p12-state-");
    const outsideFile = path.join(outsideDir, "outside-secret.txt");
    await writeFile(outsideFile, "OUTSIDE_SECRET", "utf8");

    const { primaryDir, linkedDir } = await initRepoWithLinkedWorktree(root, {
      ".gitignore": [
        ".env",
        ".venv/",
        "node_modules/",
        "packages/app/node_modules/",
        "sneaky-env-link.txt",
        "sneaky-venv-link",
        "local-assets/",
      ].join("\n"),
      ".worktreeinclude": [
        "sneaky-env-link.txt",
        "sneaky-venv-link",
        "local-assets",
        "node_modules",
        "packages/app/node_modules",
        "*",
      ].join("\n"),
      "wtlane.toml": `version = 1
[project]
name = "p12-boot"
[env]
base_files = [".env"]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
respect_worktreeinclude = true
copy_files = ["sneaky-env-link.txt", "sneaky-venv-link", "local-assets", "node_modules"]
deps = "cow"
`,
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    });

    // Populate primary files & intra-repo symlinks targeting .env and .venv
    await writeFile(path.join(primaryDir, ".env"), "DATABASE_URL=postgres://primary\n", "utf8");
    await mkdir(path.join(primaryDir, ".venv/bin"), { recursive: true });
    await writeFile(path.join(primaryDir, ".venv/bin/python"), "fake-py", "utf8");
    await mkdir(path.join(primaryDir, "node_modules/pkg"), { recursive: true });
    await writeFile(
      path.join(primaryDir, "node_modules/pkg/index.js"),
      "module.exports={};",
      "utf8",
    );
    await mkdir(path.join(primaryDir, "packages/app/node_modules/foo"), { recursive: true });
    await writeFile(path.join(primaryDir, "packages/app/node_modules/foo/index.js"), "1", "utf8");

    await symlink(".env", path.join(primaryDir, "sneaky-env-link.txt"));
    await symlink(".venv", path.join(primaryDir, "sneaky-venv-link"));

    await mkdir(path.join(primaryDir, "local-assets"), { recursive: true });
    await writeFile(path.join(primaryDir, "local-assets/good.txt"), "SAFE_DATA", "utf8");
    await symlink("../.env", path.join(primaryDir, "local-assets/nested-env-link.txt"));
    await symlink("../.venv", path.join(primaryDir, "local-assets/nested-venv-link"));
    await symlink(outsideFile, path.join(primaryDir, "local-assets/nested-outside-link.txt"));

    // P2-4: Linux cross-volume `stat.dev` mismatch MUST return skipped_different_volume BEFORE probing `cp --reflink=always`
    const linuxCrossVolCalls: Array<readonly string[]> = [];
    const res = await runBootstrap({
      worktreePath: linkedDir,
      registry: { stateDir },
      platform: "linux",
      reflinkCache: new Map<number, boolean>(),
      statFn: async (p) => ({
        dev: p.includes("primary") ? 111 : 222,
        isDirectory: () => true,
        isFile: () => false,
      }),
      commandRunner: async (cmd, args) => {
        linuxCrossVolCalls.push([cmd, ...args]);
        if (cmd === "git") {
          const { stdout, stderr } = await execFileAsync(cmd, [...args], {
            cwd: primaryDir,
            encoding: "utf8",
          });
          return { stdout, stderr };
        }
        return { stdout: "", stderr: "" };
      },
    });

    // Only legitimate file inside local-assets copied!
    expect(res.copiedFiles).toEqual(["local-assets/good.txt"]);
    expect(await readFile(path.join(linkedDir, "local-assets/good.txt"), "utf8")).toBe("SAFE_DATA");

    // ALL intra-repo symlinks to .env/.venv, nested symlinks, and node_modules MUST NOT be copied!
    for (const blocked of [
      "sneaky-env-link.txt",
      "sneaky-venv-link",
      "local-assets/nested-env-link.txt",
      "local-assets/nested-venv-link",
      "local-assets/nested-outside-link.txt",
      "node_modules",
      "packages/app/node_modules",
    ]) {
      await expect(access(path.join(linkedDir, blocked))).rejects.toThrow();
    }

    // Warnings must mention symlink targets resolving to .env / .venv
    expect(res.warnings.some((w) => w.includes("sneaky-env-link.txt") && w.includes(".env"))).toBe(
      true,
    );
    expect(res.warnings.some((w) => w.includes("sneaky-venv-link") && w.includes(".venv"))).toBe(
      true,
    );
    expect(res.warnings.some((w) => w.includes("nested-env-link.txt"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("nested-venv-link"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("nested-outside-link.txt"))).toBe(true);

    // P2-4: Linux cross-volume skipped BEFORE calling `cp` at all!
    expect(res.deps.action).toBe("skipped_different_volume");
    expect(linuxCrossVolCalls.some((c) => c[0] === "cp")).toBe(false);
  });

  it("does not mark bootstrapped_at complete when post_create is skipped for untrusted repo hooks, allowing retry after wtlane trust without --force", async () => {
    const root = await makeTempDir("wtlane-boot-p22-");
    const stateDir = await makeTempDir("wtlane-boot-p22-state-");
    const markerFile = path.join(root, "post-create-ran.txt");
    const { primaryDir, linkedDir } = await initRepoWithLinkedWorktree(root, {
      "wtlane.toml": `version = 1
[project]
name = "p22-retry"
[ports]
pool = [54200, 54299]
slot_size = 10
[ports.services]
web = 0
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "off"
post_create = ${JSON.stringify(`printf ran > ${JSON.stringify(markerFile)}`)}
`,
    });

    // 1. First `runUp` without trust: post_create is skipped and bootstrapped_at MUST remain unset
    const firstUp = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });
    expect(firstUp.bootstrap?.postCreate?.executed).toBe(false);
    expect(firstUp.bootstrap?.bootstrappedAt).toBeNull();
    expect(firstUp.warnings.some((w) => w.includes('Run "wtlane trust"'))).toBe(true);
    await expect(access(markerFile)).rejects.toThrow();

    const regBeforeTrust = await readRegistry({ stateDir });
    expect(
      regBeforeTrust.workspaces[firstUp.worktree.workspaceId]?.bootstrapped_at,
    ).toBeUndefined();

    // 2. Approve repo hooks via `wtlane trust`
    const { runTrust } = await import("../../src/core/index.js");
    await runTrust({ worktreePath: primaryDir, stateDir });

    // 3. Simply re-run `runUp` (NO `--force` needed!): post_create now executes and sets bootstrapped_at
    const secondUp = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });
    expect(secondUp.bootstrap?.postCreate?.executed).toBe(true);
    expect(secondUp.bootstrap?.bootstrappedAt).toBeTruthy();
    expect(await readFile(markerFile, "utf8")).toBe("ran");

    const regAfterTrust = await readRegistry({ stateDir });
    expect(regAfterTrust.workspaces[secondUp.worktree.workspaceId]?.bootstrapped_at).toBeTruthy();
  });
});
