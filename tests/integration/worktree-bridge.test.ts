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
import { createProgram } from "../../src/cli/program.js";
import {
  CLAUDE_WORKTREE_CREATE_CMD,
  CLAUDE_WORKTREE_REMOVE_CMD,
  mergeClaudeLocalWorktreeHooks,
  runClaudeWorktreeCreate,
  runClaudeWorktreeRemove,
  validateSafeWorktreeName,
} from "../../src/hooks/index.js";
import { CURSOR_WORKTREE_SETUP_CMD, mergeCursorWorktreesConfig } from "../../src/setup/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

describe("v0.4.0 M3: Claude Code WorktreeCreate/Remove & Cursor .cursor/worktrees.json", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    const real = await realpath(dir);
    tempDirs.push(real);
    return real;
  }

  async function initRepo(name = "bridge-repo") {
    const root = await makeTempDir("wtlane-bridge-");
    const repoDir = path.join(root, name);
    const stateDir = path.join(root, "state");
    const configDir = path.join(root, "config");
    const homeDir = path.join(root, "home");

    await mkdir(repoDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name, scripts: { dev: "node index.js" } }),
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `
version = 1
[project]
name = "${name}"
[ports]
pool = [48200, 48299]
slot_size = 10
[ports.services]
web = 0
[env]
output_mode = "file"
target = ".env.wtlane"
[proxy]
mode = "off"
port = 1355
[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
    };

    return { root, repoDir: await realpath(repoDir), stateDir, configDir, homeDir, env };
  }

  it("enforces pure single-line absolute path stdout contract on claude-worktree-create and cleans up on claude-worktree-remove", async () => {
    const fx = await initRepo("claude-bridge-app");

    const createRes = await runClaudeWorktreeCreate({
      stdin: JSON.stringify({ cwd: fx.repoDir, name: "feat-bridge" }),
      env: fx.env,
      registry: { stateDir: fx.stateDir },
      configDir: fx.configDir,
      homeDir: fx.homeDir,
    });

    expect(createRes.exitCode).toBe(0);
    // Strict pure stdout contract: exactly ONE line ending with \n, absolute path, zero ANSI/logs!
    expect(createRes.stdout.endsWith("\n")).toBe(true);
    const stdoutLines = createRes.stdout.slice(0, -1).split("\n");
    expect(stdoutLines).toHaveLength(1);
    const createdPath = stdoutLines[0] ?? "";
    expect(path.isAbsolute(createdPath)).toBe(true);
    expect(createdPath).toBe(
      await realpath(path.join(fx.repoDir, ".claude", "worktrees", "feat-bridge")),
    );
    // Zero ANSI escapes on stdout
    // biome-ignore lint/suspicious/noControlCharactersInRegex: verify stdout contains no ANSI escape sequences
    expect(/\x1b\[/.test(createRes.stdout)).toBe(false);
    // All diagnostic logs go to stderr
    expect(createRes.stderr).toContain("Provisioned lane");
    // `.env.wtlane` was provisioned by `wtlane up` inside the new worktree
    expect(await exists(path.join(createdPath, ".env.wtlane"))).toBe(true);

    // Remove via claude-worktree-remove
    const removeRes = await runClaudeWorktreeRemove({
      stdin: JSON.stringify({ worktree_path: createdPath, cwd: fx.repoDir }),
      env: fx.env,
      registry: { stateDir: fx.stateDir },
      configDir: fx.configDir,
      homeDir: fx.homeDir,
    });
    expect(removeRes.exitCode).toBe(0);
    expect(removeRes.stdout).toBe("");
    expect(removeRes.stderr).toContain("Torn down lane");
    expect(await exists(createdPath)).toBe(false);
  });

  it("exits non-zero with completely empty stdout on invalid input, traversal names, or missing cwd", async () => {
    const fx = await initRepo("claude-err-app");

    const badPayloads = [
      "",
      "{ broken json",
      JSON.stringify({ cwd: fx.repoDir, name: "../escape" }),
      JSON.stringify({ cwd: fx.repoDir, name: "--orphan" }),
      JSON.stringify({ cwd: fx.repoDir, name: "bad..name" }),
      JSON.stringify({ cwd: path.join(fx.root, "does-not-exist"), name: "valid" }),
    ];

    for (const payload of badPayloads) {
      const res = await runClaudeWorktreeCreate({
        stdin: payload,
        env: fx.env,
        registry: { stateDir: fx.stateDir },
      });
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("ERROR:");
    }
  });

  it("merges .claude/settings.local.json non-destructively via wtlane init --with-claude and never touches ~/.claude/settings.json", async () => {
    const fx = await initRepo("claude-init-app");
    const localSettingsPath = path.join(fx.repoDir, ".claude", "settings.local.json");
    await mkdir(path.dirname(localSettingsPath), { recursive: true });
    await writeFile(
      localSettingsPath,
      `${JSON.stringify(
        {
          permissions: { allow: ["Bash(git status)"] },
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo keep-me" }] }],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    let exitCode = -1;
    let stdout = "";
    const program = createProgram({
      cwd: fx.repoDir,
      env: fx.env,
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      stdout: (m) => {
        stdout += m;
      },
      stderr: () => {},
      onExitCode: (code) => {
        exitCode = code;
      },
    });
    await program.parseAsync(["node", "wtlane", "init", "--with-claude", "--json"]);
    expect(exitCode).toBe(0);
    const out = JSON.parse(stdout);
    expect(out.ok).toBe(true);
    expect(out.data.claude_worktree_hooks.status).toBe("updated");

    // Global ~/.claude/settings.json MUST NOT be created or modified
    expect(await exists(path.join(fx.homeDir, ".claude", "settings.json"))).toBe(false);

    // Local settings preserved existing keys & added WorktreeCreate + WorktreeRemove
    const merged = JSON.parse(await readFile(localSettingsPath, "utf8"));
    expect(merged.permissions).toEqual({ allow: ["Bash(git status)"] });
    expect(merged.hooks.SessionStart).toHaveLength(1);
    expect(merged.hooks.WorktreeCreate[0].hooks[0].command).toBe(CLAUDE_WORKTREE_CREATE_CMD);
    expect(merged.hooks.WorktreeRemove[0].hooks[0].command).toBe(CLAUDE_WORKTREE_REMOVE_CMD);

    // Idempotent second run
    const second = await mergeClaudeLocalWorktreeHooks({ projectRoot: fx.repoDir });
    expect(second.status).toBe("unchanged");

    // Refuses to overwrite invalid JSON
    await writeFile(localSettingsPath, "{ invalid json,,\n", "utf8");
    await expect(mergeClaudeLocalWorktreeHooks({ projectRoot: fx.repoDir })).rejects.toThrow(
      /Refusing to overwrite invalid JSON/i,
    );
    expect(await readFile(localSettingsPath, "utf8")).toBe("{ invalid json,,\n");
  });

  it("merges .cursor/worktrees.json idempotently via wtlane init --with-cursor and refuses corrupt JSON", async () => {
    const fx = await initRepo("cursor-init-app");
    const cursorPath = path.join(fx.repoDir, ".cursor", "worktrees.json");
    await mkdir(path.dirname(cursorPath), { recursive: true });
    await writeFile(
      cursorPath,
      `${JSON.stringify(
        {
          "setup-worktree-unix": ["pnpm install --frozen-lockfile"],
          "setup-worktree-windows": ["pnpm install"],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    let exitCode = -1;
    let stdout = "";
    const program = createProgram({
      cwd: fx.repoDir,
      env: fx.env,
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      stdout: (m) => {
        stdout += m;
      },
      stderr: () => {},
      onExitCode: (code) => {
        exitCode = code;
      },
    });
    await program.parseAsync(["node", "wtlane", "init", "--with-cursor", "--json"]);
    expect(exitCode).toBe(0);
    const out = JSON.parse(stdout);
    expect(out.data.cursor_worktrees.status).toBe("updated");

    const merged = JSON.parse(await readFile(cursorPath, "utf8"));
    expect(merged["setup-worktree-windows"]).toEqual(["pnpm install"]);
    expect(merged["setup-worktree-unix"]).toEqual([
      "pnpm install --frozen-lockfile",
      CURSOR_WORKTREE_SETUP_CMD,
    ]);

    // Second run is strictly idempotent (no duplicate appended)
    const second = await mergeCursorWorktreesConfig({ projectRoot: fx.repoDir });
    expect(second.status).toBe("unchanged");
    const afterSecond = JSON.parse(await readFile(cursorPath, "utf8"));
    expect(afterSecond["setup-worktree-unix"]).toEqual([
      "pnpm install --frozen-lockfile",
      CURSOR_WORKTREE_SETUP_CMD,
    ]);

    // Corrupt JSON is strictly refused without overwrite
    await writeFile(cursorPath, "{ broken,,,\n", "utf8");
    await expect(mergeCursorWorktreesConfig({ projectRoot: fx.repoDir })).rejects.toThrow(
      /Refusing to overwrite invalid JSON/i,
    );
    expect(await readFile(cursorPath, "utf8")).toBe("{ broken,,,\n");
  });

  it("P0-1: blocks intermediate directory symlink escapes in claude-worktree-create and opt-in bridge mergers", async () => {
    const fx = await initRepo("symlink-escape-app");
    const outsideDir = path.join(fx.root, "outside");
    await mkdir(outsideDir, { recursive: true });

    // 1. .claude/worktrees -> outsideDir must be blocked by runClaudeWorktreeCreate
    await mkdir(path.join(fx.repoDir, ".claude"), { recursive: true });
    await symlink(outsideDir, path.join(fx.repoDir, ".claude", "worktrees"), "dir");

    const createRes = await runClaudeWorktreeCreate({
      stdin: JSON.stringify({ cwd: fx.repoDir, name: "escape-wt" }),
      env: fx.env,
      registry: { stateDir: fx.stateDir },
      homeDir: fx.homeDir,
    });
    expect(createRes.exitCode).toBe(1);
    expect(createRes.stdout).toBe("");
    expect(await exists(path.join(outsideDir, "escape-wt"))).toBe(false);

    // 2. .claude -> outsideClaude must be rejected by mergeClaudeLocalWorktreeHooks
    await rm(path.join(fx.repoDir, ".claude"), { recursive: true, force: true });
    const outsideClaude = path.join(fx.root, "outside-claude");
    await mkdir(outsideClaude, { recursive: true });
    await symlink(outsideClaude, path.join(fx.repoDir, ".claude"), "dir");
    await expect(mergeClaudeLocalWorktreeHooks({ projectRoot: fx.repoDir })).rejects.toThrow(
      /outside project root/i,
    );
    expect(await exists(path.join(outsideClaude, "settings.local.json"))).toBe(false);

    // 3. .cursor -> outsideCursor must be rejected by mergeCursorWorktreesConfig
    const outsideCursor = path.join(fx.root, "outside-cursor");
    await mkdir(outsideCursor, { recursive: true });
    await symlink(outsideCursor, path.join(fx.repoDir, ".cursor"), "dir");
    await expect(mergeCursorWorktreesConfig({ projectRoot: fx.repoDir })).rejects.toThrow(
      /outside project root/i,
    );
    expect(await exists(path.join(outsideCursor, "worktrees.json"))).toBe(false);
  });

  it("P0-2: runClaudeWorktreeRemove enforces repo ownership, rejects subdirectories, primary worktree, foreign repo, and non-git cwd", async () => {
    const fxA = await initRepo("repo-a");
    const fxB = await initRepo("repo-b");

    // Create valid linked worktree in repo A and repo B
    const createA = await runClaudeWorktreeCreate({
      stdin: JSON.stringify({ cwd: fxA.repoDir, name: "wt-a" }),
      env: fxA.env,
      registry: { stateDir: fxA.stateDir },
      homeDir: fxA.homeDir,
    });
    expect(createA.exitCode).toBe(0);
    const wtAPath = createA.stdout.trim();

    const createB = await runClaudeWorktreeCreate({
      stdin: JSON.stringify({ cwd: fxB.repoDir, name: "wt-b" }),
      env: fxB.env,
      registry: { stateDir: fxB.stateDir },
      homeDir: fxB.homeDir,
    });
    expect(createB.exitCode).toBe(0);
    const wtBPath = createB.stdout.trim();

    // 1. Subdirectory inside linked worktree must be refused (leaves worktree intact)
    const subDir = path.join(wtAPath, "nested-dir");
    await mkdir(subDir, { recursive: true });
    const subRes = await runClaudeWorktreeRemove({
      stdin: JSON.stringify({ cwd: fxA.repoDir, worktree_path: subDir }),
      env: fxA.env,
      registry: { stateDir: fxA.stateDir },
      homeDir: fxA.homeDir,
    });
    expect(subRes.exitCode).toBe(1);
    expect(subRes.stdout).toBe("");
    expect(await exists(wtAPath)).toBe(true);

    // 2. Foreign repository worktree must be refused when cwd is repo A
    const foreignRes = await runClaudeWorktreeRemove({
      stdin: JSON.stringify({ cwd: fxA.repoDir, worktree_path: wtBPath }),
      env: fxA.env,
      registry: { stateDir: fxA.stateDir },
      homeDir: fxA.homeDir,
    });
    expect(foreignRes.exitCode).toBe(1);
    expect(foreignRes.stdout).toBe("");
    expect(await exists(wtBPath)).toBe(true);

    // 3. Primary worktree must be refused
    const primaryRes = await runClaudeWorktreeRemove({
      stdin: JSON.stringify({ cwd: wtAPath, worktree_path: fxA.repoDir }),
      env: fxA.env,
      registry: { stateDir: fxA.stateDir },
      homeDir: fxA.homeDir,
    });
    expect(primaryRes.exitCode).toBe(1);
    expect(await exists(fxA.repoDir)).toBe(true);

    // 4. Non-git cwd must fail-closed
    const nonGit = path.join(fxA.root, "not-a-repo");
    await mkdir(nonGit, { recursive: true });
    const nonGitRes = await runClaudeWorktreeRemove({
      stdin: JSON.stringify({ cwd: nonGit, worktree_path: wtAPath }),
      env: fxA.env,
      registry: { stateDir: fxA.stateDir },
      homeDir: fxA.homeDir,
    });
    expect(nonGitRes.exitCode).toBe(1);
    expect(await exists(wtAPath)).toBe(true);

    // 5. Exact linked worktree root of same repo succeeds cleanly
    const okRes = await runClaudeWorktreeRemove({
      stdin: JSON.stringify({ cwd: fxA.repoDir, worktree_path: wtAPath }),
      env: fxA.env,
      registry: { stateDir: fxA.stateDir },
      homeDir: fxA.homeDir,
    });
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout).toBe("");
    expect(await exists(wtAPath)).toBe(false);
  });

  it("P1-6 & P2-3: rolls back newly created worktree and branch when runUp fails, and rejects reserved name HEAD", async () => {
    expect(validateSafeWorktreeName("HEAD").valid).toBe(false);
    expect(validateSafeWorktreeName("head").valid).toBe(false);

    const fx = await initRepo("rollback-app");
    // Corrupt wtlane.toml so git worktree add succeeds, then runUp fails
    await writeFile(path.join(fx.repoDir, "wtlane.toml"), "version = [broken toml\n", "utf8");
    await git(fx.repoDir, ["add", "wtlane.toml"]);
    await git(fx.repoDir, ["commit", "-m", "add invalid toml"]);

    const res = await runClaudeWorktreeCreate({
      stdin: JSON.stringify({ cwd: fx.repoDir, name: "feat/rollback-branch" }),
      env: fx.env,
      registry: { stateDir: fx.stateDir },
      homeDir: fx.homeDir,
    });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(/Rolled back/i);

    // Neither the worktree dir nor the newly created branch may remain
    const wtDir = path.join(fx.repoDir, ".claude", "worktrees", "feat-rollback-branch");
    expect(await exists(wtDir)).toBe(false);
    const branches = await git(fx.repoDir, ["branch", "--list", "feat/rollback-branch"]);
    expect(branches).toBe("");
  });
});
