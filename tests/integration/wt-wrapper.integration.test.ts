import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram } from "../../src/cli/program.js";
import { readRegistry } from "../../src/core/registry.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function runCliInProcess(
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; stateDir: string },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  let exitCode = 0;

  const program = createProgram({
    cwd: opts.cwd,
    env: opts.env,
    stateDir: opts.stateDir,
    stdout: (msg) => {
      stdout += msg;
    },
    stderr: (msg) => {
      stderr += msg;
    },
    onExitCode: (code) => {
      exitCode = code;
    },
  });

  await program.parseAsync(["node", "wtlane", ...args]);
  return { exitCode, stdout, stderr };
}

describe("wtlane wt add / remove integration", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function setupGitRepo(options: { withPrimaryDbEnv?: boolean } = {}): Promise<{
    root: string;
    repoDir: string;
    stateDir: string;
    configDir: string;
    env: NodeJS.ProcessEnv;
  }> {
    const rawRoot = await mkdtemp(path.join(os.tmpdir(), "wtlane-wt-wrap-"));
    tempDirs.push(rawRoot);
    const root = await realpath(rawRoot);
    const repoDir = path.join(root, "demo-app");
    const stateDir = path.join(root, "state");
    const configDir = path.join(root, "config");
    const homeDir = path.join(root, "home");

    await mkdir(repoDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await mkdir(configDir, { recursive: true });

    // Disable proxy in isolated global config so tests never touch port 1355 daemon.
    await writeFile(
      path.join(configDir, "config.toml"),
      'version = 1\n\n[proxy]\nmode = "off"\n',
      "utf8",
    );

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "demo-app", scripts: { dev: "next dev" } }, null, 2),
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "initial commit"]);

    if (options.withPrimaryDbEnv) {
      await writeFile(
        path.join(repoDir, ".env"),
        "DATABASE_URL=postgres://user:pass@localhost:5432/primary_dev_db\n",
        "utf8",
      );
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
    };

    return { root, repoDir, stateDir, configDir, env };
  }

  it("creates a worktree with -b and auto-runs Zero-Config up, then cleanly removes it with auto down", async () => {
    const fx = await setupGitRepo();
    const wtPath = path.join(fx.root, "wt-feat-a");

    const addRes = await runCliInProcess(["wt", "add", wtPath, "-b", "feat/a", "--json"], {
      cwd: fx.repoDir,
      env: fx.env,
      stateDir: fx.stateDir,
    });

    expect(addRes.exitCode).toBe(0);
    const addJson = JSON.parse(addRes.stdout);
    expect(addJson.ok).toBe(true);
    expect(addJson.data.worktree_created).toBe(true);
    expect(addJson.data.up_skipped).toBe(false);
    expect(addJson.data.config_source).toBe("zero-config");
    expect(addJson.data.artifact_storage).toBe("state-dir");
    expect(typeof addJson.data.ports.web).toBe("number");
    expect(await exists(wtPath)).toBe(true);
    expect(await git(wtPath, ["status", "--porcelain"])).toBe("");

    // Registry contains the new workspace
    const regBefore = await readRegistry({ stateDir: fx.stateDir });
    expect(Object.keys(regBefore.workspaces)).toHaveLength(1);

    // Remove worktree -> auto runs down + git worktree remove
    const removeRes = await runCliInProcess(["wt", "remove", wtPath, "--json"], {
      cwd: fx.repoDir,
      env: fx.env,
      stateDir: fx.stateDir,
    });
    expect(removeRes.exitCode).toBe(0);
    const removeJson = JSON.parse(removeRes.stdout);
    expect(removeJson.ok).toBe(true);
    expect(removeJson.data.removed).toBe(true);
    expect(removeJson.data.down_removed).toBe(true);
    expect(await exists(wtPath)).toBe(false);

    const regAfter = await readRegistry({ stateDir: fx.stateDir });
    expect(Object.keys(regAfter.workspaces)).toHaveLength(0);
  });

  it("supports --no-up on add, gently skips down on remove for unregistered worktrees, and supports --keep-state and --force", async () => {
    const fx = await setupGitRepo();
    const noUpPath = path.join(fx.root, "wt-no-up");

    const addNoUp = await runCliInProcess(
      ["wt", "add", "--no-up", noUpPath, "-b", "feat/no-up", "--json"],
      {
        cwd: fx.repoDir,
        env: fx.env,
        stateDir: fx.stateDir,
      },
    );
    expect(addNoUp.exitCode).toBe(0);
    const addNoUpJson = JSON.parse(addNoUp.stdout);
    expect(addNoUpJson.data.up_skipped).toBe(true);
    expect(await exists(noUpPath)).toBe(true);

    const regAfterNoUp = await readRegistry({ stateDir: fx.stateDir });
    expect(Object.keys(regAfterNoUp.workspaces)).toHaveLength(0);

    // Dirty the unregistered worktree and remove with --force
    await writeFile(path.join(noUpPath, "dirty.txt"), "untracked", "utf8");
    const rmNoUp = await runCliInProcess(["wt", "remove", noUpPath, "--force", "--json"], {
      cwd: fx.repoDir,
      env: fx.env,
      stateDir: fx.stateDir,
    });
    expect(rmNoUp.exitCode).toBe(0);
    expect(await exists(noUpPath)).toBe(false);

    // Test --keep-state on a provisioned worktree
    const keepPath = path.join(fx.root, "wt-keep");
    const addKeep = await runCliInProcess(["wt", "add", keepPath, "-b", "feat/keep", "--json"], {
      cwd: fx.repoDir,
      env: fx.env,
      stateDir: fx.stateDir,
    });
    expect(addKeep.exitCode).toBe(0);

    const rmKeep = await runCliInProcess(["wt", "remove", keepPath, "--keep-state", "--json"], {
      cwd: fx.repoDir,
      env: fx.env,
      stateDir: fx.stateDir,
    });
    expect(rmKeep.exitCode).toBe(0);
    const rmKeepJson = JSON.parse(rmKeep.stdout);
    expect(rmKeepJson.data.keep_state).toBe(true);
    expect(rmKeepJson.data.removed).toBe(true);
    expect(await exists(keepPath)).toBe(false);
  });

  it("preserves the newly created worktree when Primary-State Fuse trips during automatic up", async () => {
    const fx = await setupGitRepo({ withPrimaryDbEnv: true });
    const fusePath = path.join(fx.root, "wt-fuse");

    const addRes = await runCliInProcess(["wt", "add", fusePath, "-b", "feat/fuse", "--json"], {
      cwd: fx.repoDir,
      env: fx.env,
      stateDir: fx.stateDir,
    });

    expect(addRes.exitCode).toBe(1);
    const parsed = JSON.parse(addRes.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("PRIMARY_DB_FUSE");
    expect(parsed.data.worktree_created).toBe(true);
    expect(parsed.data.up_blocked_by_fuse).toBe(true);
    // Crucial safety requirement: newly created worktree MUST NOT be deleted!
    expect(await exists(fusePath)).toBe(true);
  });

  it("rejects control characters / NUL in worktree path or gitArgs", async () => {
    const fx = await setupGitRepo();

    const badPathRes = await runCliInProcess(["wt", "add", "bad\u0000path", "--json"], {
      cwd: fx.repoDir,
      env: fx.env,
      stateDir: fx.stateDir,
    });
    expect(badPathRes.exitCode).toBe(1);
    expect(JSON.parse(badPathRes.stdout).error.code).toBe("INVALID_ARGUMENT");

    const badArgRes = await runCliInProcess(
      ["wt", "add", path.join(fx.root, "wt-bad-arg"), "-b", "feat\nnewline", "--json"],
      {
        cwd: fx.repoDir,
        env: fx.env,
        stateDir: fx.stateDir,
      },
    );
    expect(badArgRes.exitCode).toBe(1);
    expect(JSON.parse(badArgRes.stdout).error.code).toBe("INVALID_ARGUMENT");
  });
});
