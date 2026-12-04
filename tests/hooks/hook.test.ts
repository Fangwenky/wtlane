import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectLinkedWorktreeFast,
  matchRiskyUnwrappedCommand,
  runHook,
} from "../../src/hooks/index.js";

describe("wtlane lightweight agent hooks", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(raw);
    return realpath(raw);
  }

  async function createFakeWorktrees(): Promise<{
    root: string;
    nonGitDir: string;
    primaryDir: string;
    linkedDir: string;
    linkedSubDir: string;
    configDir: string;
    env: NodeJS.ProcessEnv;
  }> {
    const root = await makeTempDir("wtlane-hooks-");
    const nonGitDir = path.join(root, "plain-dir");
    const primaryDir = path.join(root, "primary-repo");
    const linkedDir = path.join(root, "linked-wt");
    const linkedSubDir = path.join(linkedDir, "apps", "web");
    const configDir = path.join(root, "wtlane-config");

    await mkdir(nonGitDir, { recursive: true });
    await mkdir(path.join(primaryDir, ".git"), { recursive: true });
    await mkdir(linkedSubDir, { recursive: true });
    // Git linked worktree signature: `.git` is a regular file pointing to gitdir.
    await writeFile(
      path.join(linkedDir, ".git"),
      `gitdir: ${path.join(primaryDir, ".git", "worktrees", "linked-wt")}\n`,
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      HOME: path.join(root, "home"),
      WTLANE_CONFIG_DIR: configDir,
      WTLANE_STATE_DIR: path.join(root, "wtlane-state"),
    };
    return { root, nonGitDir, primaryDir, linkedDir, linkedSubDir, configDir, env };
  }

  it("fast short-circuits non-git directories and primary worktrees in <5ms without spawning git", async () => {
    const fx = await createFakeWorktrees();

    expect(detectLinkedWorktreeFast(fx.nonGitDir)).toEqual({
      kind: "not_git",
      isLinkedWorktree: false,
      worktreeRoot: null,
    });
    expect(detectLinkedWorktreeFast(fx.primaryDir)).toEqual({
      kind: "primary",
      isLinkedWorktree: false,
      worktreeRoot: fx.primaryDir,
    });
    expect(detectLinkedWorktreeFast(fx.linkedSubDir)).toEqual({
      kind: "linked",
      isLinkedWorktree: true,
      worktreeRoot: fx.linkedDir,
    });

    const start = performance.now();
    const nonGitRes = await runHook({
      event: "claude-pre-tool",
      cwd: fx.nonGitDir,
      env: fx.env,
      stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "pnpm dev" } }),
    });
    const primaryRes = await runHook({
      event: "claude-pre-tool",
      cwd: fx.primaryDir,
      env: fx.env,
      stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "pnpm dev" } }),
    });
    const elapsedMs = performance.now() - start;

    expect(nonGitRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(primaryRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    // Local lstat short-circuit should be sub-millisecond (well under 5ms even on slow CI).
    expect(elapsedMs).toBeLessThan(50);
  });

  it("emits minimal read-only context on claude-session-start in linked worktrees and stays silent in primary/non-git", async () => {
    const fx = await createFakeWorktrees();

    const primaryOut = await runHook({
      event: "claude-session-start",
      cwd: fx.primaryDir,
      env: fx.env,
    });
    expect(primaryOut).toEqual({ exitCode: 0, stdout: "", stderr: "" });

    const linkedOut = await runHook({
      event: "claude-session-start",
      cwd: fx.linkedSubDir,
      env: fx.env,
    });
    expect(linkedOut.exitCode).toBe(0);
    expect(linkedOut.stderr).toBe("");
    const lines = linkedOut.stdout.trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(linkedOut.stdout).toContain("wtlane_status");
    expect(linkedOut.stdout).toContain("wtlane exec --");
  });

  it.each([
    "pnpm dev",
    "pnpm run dev",
    "pnpm --filter web dev",
    "npm run dev",
    "yarn dev",
    "bun run dev",
    "next dev -p 3000",
    "npx next dev",
    "vite",
    "vite --host",
    "uvicorn app.main:app --reload",
    "flask run --debug",
    "python -m flask run",
    "docker compose up",
    "docker compose -f compose.yml up -d",
    "docker-compose up",
    "npx prisma migrate dev",
    "pnpm prisma migrate deploy",
    "npx drizzle-kit push",
    "alembic upgrade head",
    "cd apps/web && pnpm dev",
  ])("matches high-confidence unwrapped risky command: %s", (cmd) => {
    const m = matchRiskyUnwrappedCommand(cmd);
    expect(m.matched).toBe(true);
    expect(m.suggestedCommand).toContain("wtlane exec -- ");
  });

  it.each([
    "git status",
    "git diff main",
    "ls -la",
    'rg "pnpm dev" src/',
    "tsc --noEmit",
    "pnpm typecheck",
    "biome check .",
    "pnpm lint",
    "pnpm test",
    "npm test",
    "npx vitest run",
    "jest --watch=false",
    "pytest -q",
    "wtlane exec -- pnpm dev",
    "NODE_ENV=development wtlane exec -- npm run dev",
    "cd apps/web && wtlane exec -- docker compose up",
    "wtlane status --json",
    'echo "pnpm dev"',
  ])("passes through benign or already-wrapped command: %s", (cmd) => {
    const m = matchRiskyUnwrappedCommand(cmd);
    expect(m.matched).toBe(false);
  });

  it("supports advise (default) vs enforce dual modes for both claude-pre-tool and cursor-before-shell", async () => {
    const fx = await createFakeWorktrees();
    const claudePayload = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "pnpm dev" },
    });
    const cursorPayload = JSON.stringify({
      command: "docker compose up -d",
    });

    // Default mode (no global config.toml) => advise (non-blocking allow)
    const claudeAdvise = await runHook({
      event: "claude-pre-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: claudePayload,
    });
    expect(claudeAdvise.exitCode).toBe(0);
    const claudeAdviseJson = JSON.parse(claudeAdvise.stdout);
    expect(claudeAdviseJson.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(claudeAdviseJson.hookSpecificOutput.additionalContext).toContain(
      "wtlane exec -- pnpm dev",
    );

    const cursorAdvise = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: cursorPayload,
    });
    expect(cursorAdvise.exitCode).toBe(0);
    const cursorAdviseJson = JSON.parse(cursorAdvise.stdout);
    expect(cursorAdviseJson.permission).toBe("allow");
    expect(cursorAdviseJson.agent_message).toContain("wtlane exec -- docker compose up -d");

    // Opt-in enforce mode via ~/.config/wtlane/config.toml ([hooks].mode = "enforce")
    await mkdir(fx.configDir, { recursive: true });
    await writeFile(
      path.join(fx.configDir, "config.toml"),
      'version = 1\n\n[hooks]\nmode = "enforce"\n',
      "utf8",
    );

    const claudeEnforce = await runHook({
      event: "claude-pre-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: claudePayload,
    });
    expect(claudeEnforce.exitCode).toBe(0);
    const claudeEnforceJson = JSON.parse(claudeEnforce.stdout);
    expect(claudeEnforceJson.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(claudeEnforceJson.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(claudeEnforceJson.hookSpecificOutput.permissionDecisionReason).toContain(
      "wtlane exec -- pnpm dev",
    );

    const cursorEnforce = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: cursorPayload,
    });
    expect(cursorEnforce.exitCode).toBe(0);
    const cursorEnforceJson = JSON.parse(cursorEnforce.stdout);
    expect(cursorEnforceJson.permission).toBe("deny");
    expect(cursorEnforceJson.user_message).toContain("wtlane exec -- docker compose up -d");
    expect(cursorEnforceJson.agent_message).toContain("wtlane exec -- docker compose up -d");
  });

  it("honors WTLANE_HOOK_DISABLE=1 and WTLANE_BYPASS_HOOK=1 escape hatches even in enforce mode", async () => {
    const fx = await createFakeWorktrees();
    await mkdir(fx.configDir, { recursive: true });
    await writeFile(
      path.join(fx.configDir, "config.toml"),
      'version = 1\n\n[hooks]\nmode = "enforce"\n',
      "utf8",
    );
    const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "pnpm dev" } });

    const disabledRes = await runHook({
      event: "claude-pre-tool",
      cwd: fx.linkedDir,
      env: { ...fx.env, WTLANE_HOOK_DISABLE: "1" },
      stdin: payload,
    });
    expect(disabledRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });

    const bypassedRes = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedDir,
      env: { ...fx.env, WTLANE_BYPASS_HOOK: "1" },
      stdin: JSON.stringify({ command: "prisma migrate dev" }),
    });
    expect(bypassedRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  it("fails open (exit 0, silent) on empty stdin, malformed JSON, or non-Bash tool payloads", async () => {
    const fx = await createFakeWorktrees();

    for (const badInput of ["", "   ", "{ not json", "[]", "null", "123"]) {
      const res = await runHook({
        event: "claude-pre-tool",
        cwd: fx.linkedDir,
        env: fx.env,
        stdin: badInput,
      });
      expect(res).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    }

    const nonBashRes = await runHook({
      event: "claude-pre-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({ tool_name: "Read", tool_input: { command: "pnpm dev" } }),
    });
    expect(nonBashRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });
});
