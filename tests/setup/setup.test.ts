import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/output.js";
import { createProgram } from "../../src/cli/program.js";
import {
  type CliRunResult,
  CODEX_MANAGED_END,
  CODEX_MANAGED_START,
  runSetup,
  runSetupStatus,
  runSetupUninstall,
  type SetupCliRunner,
} from "../../src/setup/index.js";
import { resolveBackupDir, resolveSetupManifestPath } from "../../src/utils/xdg.js";

interface FakeCliCall {
  readonly binary: string;
  readonly args: readonly string[];
}

function createFakeCliRunner(
  options: {
    readonly binaries?: Readonly<Record<string, string>>;
    readonly handler?: (binary: string, args: readonly string[]) => CliRunResult;
  } = {},
): { runner: SetupCliRunner; calls: FakeCliCall[] } {
  const calls: FakeCliCall[] = [];
  const binaries = options.binaries ?? {};
  const runner: SetupCliRunner = {
    async findBinary(name: string): Promise<string | null> {
      return binaries[name] ?? null;
    },
    async exec(binary: string, args: readonly string[]): Promise<CliRunResult> {
      calls.push({ binary, args: [...args] });
      if (options.handler) {
        return options.handler(binary, args);
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
  };
  return { runner, calls };
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("wtlane setup (isolated sandbox)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function createSandbox(): Promise<{
    root: string;
    homeDir: string;
    stateDir: string;
    configDir: string;
    env: NodeJS.ProcessEnv;
  }> {
    const rawRoot = await mkdtemp(path.join(os.tmpdir(), "wtlane-setup-sandbox-"));
    tempDirs.push(rawRoot);
    const root = await realpath(rawRoot);
    const homeDir = path.join(root, "home");
    const stateDir = path.join(root, "state");
    const configDir = path.join(root, "config");
    await mkdir(homeDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: "",
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
    };
    return { root, homeDir, stateDir, configDir, env };
  }

  it("enforces detect-only: creates zero agent directories when no agents are detected", async () => {
    const sb = await createSandbox();
    const { runner, calls } = createFakeCliRunner();

    const result = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

    expect(result.detectedAgents.every((a) => !a.detected)).toBe(true);
    expect(result.actions).toEqual([]);
    expect(calls).toEqual([]);
    expect(await readdir(sb.homeDir)).toEqual([]);
    expect(await exists(path.join(sb.homeDir, ".claude"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".codex"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".cursor"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".gemini"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".config"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".codeium"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".agents"))).toBe(false);
  });

  it("rejects conflicting flags (--skills-only + --mcp-only) and unknown agent names", async () => {
    const sb = await createSandbox();
    const { runner } = createFakeCliRunner();

    await expect(
      runSetup({
        homeDir: sb.homeDir,
        stateDir: sb.stateDir,
        env: sb.env,
        cliRunner: runner,
        skillsOnly: true,
        mcpOnly: true,
      }),
    ).rejects.toThrow(CliError);

    await expect(
      runSetup({
        homeDir: sb.homeDir,
        stateDir: sb.stateDir,
        env: sb.env,
        cliRunner: runner,
        withHooks: true,
        noHooks: true,
      }),
    ).rejects.toThrow(CliError);

    await expect(
      runSetup({
        homeDir: sb.homeDir,
        stateDir: sb.stateDir,
        env: sb.env,
        cliRunner: runner,
        agents: ["claude,unknown-agent"],
      }),
    ).rejects.toThrow(CliError);
  });

  it("installs all 7 agents (file fallback mode), preserves existing config/comments, backs up files, and is idempotent on rerun", async () => {
    const sb = await createSandbox();
    const { runner } = createFakeCliRunner();

    // Pre-populate all 7 agent directories + existing user config files
    await mkdir(path.join(sb.homeDir, ".claude"), { recursive: true });
    await writeFile(
      path.join(sb.homeDir, ".claude.json"),
      `${JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "foo", args: [] } } }, null, 2)}\n`,
      "utf8",
    );

    await mkdir(path.join(sb.homeDir, ".codex"), { recursive: true });
    const initialCodexToml = [
      "# User personal Codex configuration",
      'model = "o3"',
      "",
      "# Keep this comment intact",
      "[mcp_servers.other]",
      'command = "other-mcp"',
      "",
    ].join("\n");
    await writeFile(path.join(sb.homeDir, ".codex", "config.toml"), initialCodexToml, "utf8");

    await mkdir(path.join(sb.homeDir, ".cursor"), { recursive: true });
    await writeFile(
      path.join(sb.homeDir, ".cursor", "mcp.json"),
      `${JSON.stringify({ mcpServers: { github: { command: "gh-mcp", args: [] } } }, null, 2)}\n`,
      "utf8",
    );

    await mkdir(path.join(sb.homeDir, ".gemini"), { recursive: true });
    await writeFile(
      path.join(sb.homeDir, ".gemini", "settings.json"),
      `${JSON.stringify({ selectedAuthType: "oauth", mcpServers: { existing: { command: "x", args: [] } } }, null, 2)}\n`,
      "utf8",
    );

    await mkdir(path.join(sb.homeDir, ".gemini", "config"), { recursive: true });
    await mkdir(path.join(sb.homeDir, ".config", "opencode"), { recursive: true });
    await mkdir(path.join(sb.homeDir, ".codeium", "windsurf"), { recursive: true });

    // First run (default: Skill + MCP + non-blocking advise hooks for Claude & Cursor)
    const first = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

    expect(first.detectedAgents.filter((a) => a.detected).map((a) => a.id)).toEqual([
      "claude",
      "codex",
      "cursor",
      "gemini",
      "antigravity",
      "opencode",
      "windsurf",
    ]);

    // Default setup installs non-blocking advise hooks for Claude & Cursor (and NEVER WorktreeCreate)
    expect(await exists(path.join(sb.homeDir, ".claude", "settings.json"))).toBe(true);
    expect(await exists(path.join(sb.homeDir, ".cursor", "hooks.json"))).toBe(true);
    const defaultClaudeSettings = JSON.parse(
      await readFile(path.join(sb.homeDir, ".claude", "settings.json"), "utf8"),
    );
    expect(defaultClaudeSettings.hooks.WorktreeCreate).toBeUndefined();
    expect(defaultClaudeSettings.hooks.SessionStart).toHaveLength(1);
    expect(defaultClaudeSettings.hooks.PreToolUse).toHaveLength(1);
    expect(first.warnings.some((w) => /Cursor.*Claude Code|twice|third-party/i.test(w))).toBe(true);
    expect(first.restartHint).toMatch(/new agent session|restart/i);

    // Canonical skill written & symlinked for all 7 agents
    const canonicalDir = path.join(sb.homeDir, ".agents", "skills", "wtlane");
    expect(await exists(path.join(canonicalDir, "SKILL.md"))).toBe(true);

    const skillTargets = [
      path.join(sb.homeDir, ".claude", "skills", "wtlane"),
      path.join(sb.homeDir, ".codex", "skills", "wtlane"),
      path.join(sb.homeDir, ".cursor", "skills", "wtlane"),
      path.join(sb.homeDir, ".gemini", "skills", "wtlane"),
      path.join(sb.homeDir, ".gemini", "config", "skills", "wtlane"),
      path.join(sb.homeDir, ".config", "opencode", "skills", "wtlane"),
      path.join(sb.homeDir, ".codeium", "windsurf", "skills", "wtlane"),
    ];
    for (const target of skillTargets) {
      const info = await lstat(target);
      expect(info.isSymbolicLink()).toBe(true);
      const linkTarget = await readlink(target);
      expect(path.resolve(path.dirname(target), linkTarget)).toBe(canonicalDir);
    }

    // Claude JSON preserved existing keys
    const claudeJson = JSON.parse(await readFile(path.join(sb.homeDir, ".claude.json"), "utf8"));
    expect(claudeJson.theme).toBe("dark");
    expect(claudeJson.mcpServers.existing).toEqual({ command: "foo", args: [] });
    expect(claudeJson.mcpServers.wtlane).toEqual({ command: "wtlane", args: ["mcp"] });

    // Codex TOML preserved comments & other tables and used Managed Block
    const codexToml = await readFile(path.join(sb.homeDir, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain("# User personal Codex configuration");
    expect(codexToml).toContain("# Keep this comment intact");
    expect(codexToml).toContain("[mcp_servers.other]");
    expect(codexToml).toContain(CODEX_MANAGED_START);
    expect(codexToml).toContain("[mcp_servers.wtlane]");
    expect(codexToml).toContain(CODEX_MANAGED_END);

    // OpenCode used top-level `"mcp".wtlane` with `{ type: "local", command: ["wtlane", "mcp"] }`
    const opencodeJson = JSON.parse(
      await readFile(path.join(sb.homeDir, ".config", "opencode", "opencode.json"), "utf8"),
    );
    expect(opencodeJson.mcp.wtlane).toEqual({
      type: "local",
      command: ["wtlane", "mcp"],
    });

    // Antigravity & Windsurf & Cursor & Gemini MCP configs
    const antigravityJson = JSON.parse(
      await readFile(path.join(sb.homeDir, ".gemini", "config", "mcp_config.json"), "utf8"),
    );
    expect(antigravityJson.mcpServers.wtlane).toEqual({ command: "wtlane", args: ["mcp"] });

    const windsurfJson = JSON.parse(
      await readFile(path.join(sb.homeDir, ".codeium", "windsurf", "mcp_config.json"), "utf8"),
    );
    expect(windsurfJson.mcpServers.wtlane).toEqual({ command: "wtlane", args: ["mcp"] });

    // Backups created in $WTLANE_STATE_DIR/backups/ with 0o700 dir
    const backupDir = resolveBackupDir({ stateDir: sb.stateDir });
    expect((await stat(backupDir)).mode & 0o777).toBe(0o700);
    expect(first.backups.length).toBeGreaterThanOrEqual(4);
    for (const bak of first.backups) {
      expect(path.dirname(bak)).toBe(backupDir);
      expect(await exists(bak)).toBe(true);
    }

    // Manifest written
    expect(await exists(resolveSetupManifestPath({ stateDir: sb.stateDir }))).toBe(true);

    // Second run is strictly idempotent (all unchanged, zero new backups, no restartHint)
    const second = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });
    expect(second.backups).toEqual([]);
    expect(second.actions.every((a) => a.status === "unchanged")).toBe(true);
    expect(second.restartHint).toBeUndefined();

    // --status accurately reports all 7 agents installed (including default hooks for Claude & Cursor)
    const status = await runSetupStatus({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: createFakeCliRunner({ binaries: { wtlane: "/usr/local/bin/wtlane" } }).runner,
    });
    expect(status.wtlaneInPath).toBe(true);
    expect(status.canonicalSkill.exists).toBe(true);
    expect(status.canonicalSkill.inSync).toBe(true);
    for (const agent of status.agents) {
      expect(agent.detected).toBe(true);
      expect(agent.skill.status).toBe("installed");
      expect(agent.skill.mode).toBe("symlink");
      expect(agent.mcp.status).toBe("installed");
      if (agent.id === "claude" || agent.id === "cursor") {
        expect(agent.hooks.status).toBe("installed");
      }
    }

    // --uninstall cleanly removes all wtlane items while preserving every user key & comment
    const uninstalled = await runSetupUninstall({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });
    expect(uninstalled.mode).toBe("uninstall");
    expect(await exists(canonicalDir)).toBe(false);
    for (const target of skillTargets) {
      expect(await exists(target)).toBe(false);
    }

    const claudeAfter = JSON.parse(await readFile(path.join(sb.homeDir, ".claude.json"), "utf8"));
    expect(claudeAfter.theme).toBe("dark");
    expect(claudeAfter.mcpServers.existing).toEqual({ command: "foo", args: [] });
    expect(claudeAfter.mcpServers.wtlane).toBeUndefined();

    const codexAfter = await readFile(path.join(sb.homeDir, ".codex", "config.toml"), "utf8");
    expect(codexAfter).toContain("# User personal Codex configuration");
    expect(codexAfter).toContain("# Keep this comment intact");
    expect(codexAfter).toContain("[mcp_servers.other]");
    expect(codexAfter).not.toContain(CODEX_MANAGED_START);
    expect(codexAfter).not.toContain("[mcp_servers.wtlane]");

    const opencodeAfter = JSON.parse(
      await readFile(path.join(sb.homeDir, ".config", "opencode", "opencode.json"), "utf8"),
    );
    expect(opencodeAfter.mcp.wtlane).toBeUndefined();
  });

  it("prefers official CLIs for Claude, Codex, and Gemini (with exact CLI syntax including no `--` for gemini) and uninstalls via CLI", async () => {
    const sb = await createSandbox();
    const { runner, calls } = createFakeCliRunner({
      binaries: {
        claude: "/fake/bin/claude",
        codex: "/fake/bin/codex",
        gemini: "/fake/bin/gemini",
        wtlane: "/fake/bin/wtlane",
      },
    });

    const installRes = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

    expect(installRes.detectedAgents.filter((a) => a.detected).map((a) => a.id)).toEqual([
      "claude",
      "codex",
      "gemini",
    ]);

    expect(calls).toEqual([
      {
        binary: "/fake/bin/claude",
        args: ["mcp", "add", "--scope", "user", "wtlane", "--", "wtlane", "mcp"],
      },
      {
        binary: "/fake/bin/codex",
        args: ["mcp", "add", "wtlane", "--", "wtlane", "mcp"],
      },
      {
        binary: "/fake/bin/gemini",
        // Crucially NO `--` for Gemini CLI!
        args: ["mcp", "add", "--scope", "user", "wtlane", "wtlane", "mcp"],
      },
    ]);

    // Uninstalled agents must still NOT have directories created
    expect(await exists(path.join(sb.homeDir, ".cursor"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".codeium"))).toBe(false);

    // Uninstall calls the official remove commands
    calls.length = 0;
    await runSetupUninstall({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

    expect(calls).toEqual([
      {
        binary: "/fake/bin/claude",
        args: ["mcp", "remove", "--scope", "user", "wtlane"],
      },
      {
        binary: "/fake/bin/codex",
        args: ["mcp", "remove", "wtlane"],
      },
      {
        binary: "/fake/bin/gemini",
        args: ["mcp", "remove", "--scope", "user", "wtlane"],
      },
    ]);
  });

  it("never overwrites corrupted JSON, JSONC with comments, or hand-written Codex [mcp_servers.wtlane]", async () => {
    const sb = await createSandbox();
    const { runner } = createFakeCliRunner();

    // Corrupted JSON for Cursor
    await mkdir(path.join(sb.homeDir, ".cursor"), { recursive: true });
    const brokenCursor = "{ broken json,,,\n";
    await writeFile(path.join(sb.homeDir, ".cursor", "mcp.json"), brokenCursor, "utf8");

    // JSONC with comments for OpenCode
    await mkdir(path.join(sb.homeDir, ".config", "opencode"), { recursive: true });
    const jsoncOpencode = '{\n  // user comment in JSONC\n  "theme": "tokyo"\n}\n';
    await writeFile(
      path.join(sb.homeDir, ".config", "opencode", "opencode.json"),
      jsoncOpencode,
      "utf8",
    );

    // Hand-written [mcp_servers.wtlane] outside managed block for Codex
    await mkdir(path.join(sb.homeDir, ".codex"), { recursive: true });
    const manualCodex = [
      "# custom hand-written config",
      "[mcp_servers.wtlane]",
      'command = "/custom/path/wtlane"',
      'args = ["mcp", "--allow-up"]',
      "",
    ].join("\n");
    await writeFile(path.join(sb.homeDir, ".codex", "config.toml"), manualCodex, "utf8");

    const res = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

    const mcpActions = new Map(
      res.actions.filter((a) => a.component === "mcp").map((a) => [a.agent, a]),
    );
    expect(mcpActions.get("cursor")?.status).toBe("skipped");
    expect(mcpActions.get("cursor")?.manualSnippet).toContain("mcpServers");
    expect(mcpActions.get("opencode")?.status).toBe("skipped");
    expect(mcpActions.get("opencode")?.manualSnippet).toContain('"type": "local"');
    expect(mcpActions.get("codex")?.status).toBe("skipped");

    // Original files MUST remain byte-for-byte untouched
    expect(await readFile(path.join(sb.homeDir, ".cursor", "mcp.json"), "utf8")).toBe(brokenCursor);
    expect(
      await readFile(path.join(sb.homeDir, ".config", "opencode", "opencode.json"), "utf8"),
    ).toBe(jsoncOpencode);
    expect(await readFile(path.join(sb.homeDir, ".codex", "config.toml"), "utf8")).toBe(
      manualCodex,
    );
  });

  it("supports --dry-run with zero filesystem writes and zero mutating CLI calls", async () => {
    const sb = await createSandbox();
    await mkdir(path.join(sb.homeDir, ".claude"), { recursive: true });
    await mkdir(path.join(sb.homeDir, ".cursor"), { recursive: true });
    const { runner, calls } = createFakeCliRunner({
      binaries: { claude: "/fake/bin/claude" },
    });

    const res = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
      dryRun: true,
    });

    expect(res.dryRun).toBe(true);
    expect(res.restartHint).toBeUndefined();
    expect(calls).toEqual([]);
    expect(res.actions.length).toBeGreaterThan(0);
    expect(res.actions.every((a) => a.status === "planned")).toBe(true);
    expect(res.actions.some((a) => a.agent === "claude" && a.component === "hooks")).toBe(true);
    expect(res.actions.some((a) => a.agent === "cursor" && a.component === "hooks")).toBe(true);
    expect(await exists(path.join(sb.homeDir, ".agents"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".claude", "settings.json"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".cursor", "mcp.json"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".cursor", "hooks.json"))).toBe(false);
    expect(await exists(resolveSetupManifestPath({ stateDir: sb.stateDir }))).toBe(false);
  });

  it("installs default advise hooks (never WorktreeCreate), warns on Claude+Cursor double trigger, and cleanly uninstalls hooks", async () => {
    const sb = await createSandbox();
    await mkdir(path.join(sb.homeDir, ".claude"), { recursive: true });
    await mkdir(path.join(sb.homeDir, ".cursor"), { recursive: true });

    // Pre-existing user hooks in both Claude and Cursor
    await writeFile(
      path.join(sb.homeDir, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          permissions: { allow: ["Read"] },
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo user-start" }] }],
            PreToolUse: [
              { matcher: "Write", hooks: [{ type: "command", command: "echo user-write" }] },
            ],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(
      path.join(sb.homeDir, ".cursor", "hooks.json"),
      `${JSON.stringify(
        {
          version: 1,
          hooks: {
            beforeShellExecution: [{ command: "echo user-cursor-hook" }],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const { runner } = createFakeCliRunner();
    const res = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

    // Double-trigger warning MUST be emitted when both Claude and Cursor hooks are installed
    expect(res.warnings.some((w) => /Cursor.*Claude Code|twice|third-party/i.test(w))).toBe(true);
    expect(res.restartHint).toMatch(/new agent session|restart/i);

    const claudeSettings = JSON.parse(
      await readFile(path.join(sb.homeDir, ".claude", "settings.json"), "utf8"),
    );
    // MUST NEVER register WorktreeCreate
    expect(claudeSettings.hooks.WorktreeCreate).toBeUndefined();
    expect(claudeSettings.permissions).toEqual({ allow: ["Read"] });
    expect(claudeSettings.hooks.SessionStart).toHaveLength(2);
    expect(claudeSettings.hooks.PreToolUse).toHaveLength(2);
    const expectedWrapper = path.join(sb.stateDir, "bin", "wtlane-hook-fast.sh");
    expect(claudeSettings.hooks.PreToolUse[1]).toEqual({
      matcher: "Bash",
      hooks: [{ type: "command", command: `${expectedWrapper} claude-pre-tool` }],
    });

    const cursorHooks = JSON.parse(
      await readFile(path.join(sb.homeDir, ".cursor", "hooks.json"), "utf8"),
    );
    expect(cursorHooks.hooks.beforeShellExecution).toEqual([
      { command: "echo user-cursor-hook" },
      { command: `${expectedWrapper} cursor-before-shell` },
    ]);

    // Uninstall removes only wtlane hook entries and keeps all user hooks intact
    const uninstallRes = await runSetupUninstall({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });
    expect(uninstallRes.restartHint).toBeUndefined();

    const claudeAfter = JSON.parse(
      await readFile(path.join(sb.homeDir, ".claude", "settings.json"), "utf8"),
    );
    expect(claudeAfter.permissions).toEqual({ allow: ["Read"] });
    expect(claudeAfter.hooks.SessionStart).toEqual([
      { hooks: [{ type: "command", command: "echo user-start" }] },
    ]);
    expect(claudeAfter.hooks.PreToolUse).toEqual([
      { matcher: "Write", hooks: [{ type: "command", command: "echo user-write" }] },
    ]);

    const cursorAfter = JSON.parse(
      await readFile(path.join(sb.homeDir, ".cursor", "hooks.json"), "utf8"),
    );
    expect(cursorAfter.hooks.beforeShellExecution).toEqual([{ command: "echo user-cursor-hook" }]);
  });

  it("skips hooks cleanly with --no-hooks, --skills-only, and --mcp-only without touching settings.json or hooks.json", async () => {
    // Sub-case A: --no-hooks installs Skill + MCP only and never touches hooks files
    const sbNoHooks = await createSandbox();
    await mkdir(path.join(sbNoHooks.homeDir, ".claude"), { recursive: true });
    await mkdir(path.join(sbNoHooks.homeDir, ".cursor"), { recursive: true });
    const { runner: runnerA } = createFakeCliRunner();

    const noHooksRes = await runSetup({
      homeDir: sbNoHooks.homeDir,
      stateDir: sbNoHooks.stateDir,
      env: sbNoHooks.env,
      cliRunner: runnerA,
      noHooks: true,
    });

    expect(noHooksRes.actions.some((a) => a.component === "hooks")).toBe(false);
    expect(
      noHooksRes.actions.some((a) => a.component === "skill" && a.status === "installed"),
    ).toBe(true);
    expect(noHooksRes.actions.some((a) => a.component === "mcp" && a.status === "installed")).toBe(
      true,
    );
    expect(await exists(path.join(sbNoHooks.homeDir, ".claude", "settings.json"))).toBe(false);
    expect(await exists(path.join(sbNoHooks.homeDir, ".cursor", "hooks.json"))).toBe(false);
    expect(noHooksRes.restartHint).toMatch(/Skill and MCP server/);

    // Sub-case B: --skills-only installs only Skills (no MCP, no Hooks)
    const sbSkills = await createSandbox();
    await mkdir(path.join(sbSkills.homeDir, ".claude"), { recursive: true });
    await mkdir(path.join(sbSkills.homeDir, ".cursor"), { recursive: true });
    const { runner: runnerB } = createFakeCliRunner();

    const skillsRes = await runSetup({
      homeDir: sbSkills.homeDir,
      stateDir: sbSkills.stateDir,
      env: sbSkills.env,
      cliRunner: runnerB,
      skillsOnly: true,
    });
    expect(skillsRes.actions.every((a) => a.component === "skill")).toBe(true);
    expect(await exists(path.join(sbSkills.homeDir, ".claude", "settings.json"))).toBe(false);
    expect(await exists(path.join(sbSkills.homeDir, ".cursor", "hooks.json"))).toBe(false);
    expect(await exists(path.join(sbSkills.homeDir, ".cursor", "mcp.json"))).toBe(false);

    // Sub-case C: --mcp-only installs only MCP (no Skills, no Hooks)
    const sbMcp = await createSandbox();
    await mkdir(path.join(sbMcp.homeDir, ".claude"), { recursive: true });
    await mkdir(path.join(sbMcp.homeDir, ".cursor"), { recursive: true });
    const { runner: runnerC } = createFakeCliRunner();

    const mcpRes = await runSetup({
      homeDir: sbMcp.homeDir,
      stateDir: sbMcp.stateDir,
      env: sbMcp.env,
      cliRunner: runnerC,
      mcpOnly: true,
    });
    expect(mcpRes.actions.every((a) => a.component === "mcp")).toBe(true);
    expect(await exists(path.join(sbMcp.homeDir, ".claude", "settings.json"))).toBe(false);
    expect(await exists(path.join(sbMcp.homeDir, ".cursor", "hooks.json"))).toBe(false);
    expect(await exists(path.join(sbMcp.homeDir, ".agents"))).toBe(false);
  });

  it("supports CLI --with-hooks backward compatibility, rejects --with-hooks --no-hooks conflict, and prints restart hint", async () => {
    const sb = await createSandbox();
    await mkdir(path.join(sb.homeDir, ".claude"), { recursive: true });
    const { runner } = createFakeCliRunner();

    const runCli = async (args: string[]) => {
      let stdout = "";
      let stderr = "";
      let exitCode = -1;
      const program = createProgram({
        homeDir: sb.homeDir,
        stateDir: sb.stateDir,
        env: sb.env,
        setupCliRunner: runner,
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
      return { stdout, stderr, exitCode };
    };

    // Conflict: --with-hooks + --no-hooks in both flag orders
    const conflictA = await runCli(["setup", "--with-hooks", "--no-hooks"]);
    expect(conflictA.exitCode).toBe(1);
    expect(conflictA.stderr).toMatch(/Cannot combine --with-hooks and --no-hooks/i);

    const conflictB = await runCli(["setup", "--no-hooks", "--with-hooks", "--json"]);
    expect(conflictB.exitCode).toBe(1);
    const conflictJson = JSON.parse(conflictB.stdout);
    expect(conflictJson.ok).toBe(false);
    expect(conflictJson.error.code).toBe("INVALID_ARGUMENT");
    expect(conflictJson.error.message).toMatch(/--with-hooks.*--no-hooks/i);

    // --dry-run must NOT emit restart hint
    const dryRunRes = await runCli(["setup", "--dry-run"]);
    expect(dryRunRes.exitCode).toBe(0);
    expect(dryRunRes.stdout).not.toMatch(/new agent session|restart/i);

    // Backward-compatible --with-hooks succeeds and emits restart hint in human output
    const withHooksRes = await runCli(["setup", "--with-hooks"]);
    expect(withHooksRes.exitCode).toBe(0);
    expect(withHooksRes.stdout).toMatch(/new agent session|restart/i);
    expect(await exists(path.join(sb.homeDir, ".claude", "settings.json"))).toBe(true);

    // --status must NOT emit restart hint
    const statusRes = await runCli(["setup", "--status"]);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).not.toMatch(/new agent session|restart/i);

    // --uninstall must NOT emit restart hint
    const uninstallRes = await runCli(["setup", "--uninstall"]);
    expect(uninstallRes.exitCode).toBe(0);
    expect(uninstallRes.stdout).not.toMatch(/new agent session|restart/i);

    // CLI --no-hooks works and does not create settings.json
    const sbClean = await createSandbox();
    await mkdir(path.join(sbClean.homeDir, ".claude"), { recursive: true });
    let cleanOut = "";
    let cleanExit = -1;
    const cleanProgram = createProgram({
      homeDir: sbClean.homeDir,
      stateDir: sbClean.stateDir,
      env: sbClean.env,
      setupCliRunner: runner,
      stdout: (m) => {
        cleanOut += m;
      },
      stderr: () => {},
      onExitCode: (code) => {
        cleanExit = code;
      },
    });
    await cleanProgram.parseAsync(["node", "wtlane", "setup", "--no-hooks"]);
    expect(cleanExit).toBe(0);
    expect(cleanOut).toMatch(/new agent session|restart/i);
    expect(await exists(path.join(sbClean.homeDir, ".claude", "settings.json"))).toBe(false);
  });

  it("falls back to physical copy when symlink creation fails and records mode='copy' in manifest", async () => {
    const sb = await createSandbox();
    await mkdir(path.join(sb.homeDir, ".cursor"), { recursive: true });
    const { runner } = createFakeCliRunner();

    const res = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
      symlinkFn: async () => {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });

    const skillAction = res.actions.find((a) => a.agent === "cursor" && a.component === "skill");
    expect(skillAction?.status).toBe("installed");
    expect(skillAction?.method).toBe("copy");

    const targetDir = path.join(sb.homeDir, ".cursor", "skills", "wtlane");
    const info = await lstat(targetDir);
    expect(info.isSymbolicLink()).toBe(false);
    expect(info.isDirectory()).toBe(true);
    expect(await exists(path.join(targetDir, "SKILL.md"))).toBe(true);

    const manifest = JSON.parse(
      await readFile(resolveSetupManifestPath({ stateDir: sb.stateDir }), "utf8"),
    );
    expect(manifest.agents.cursor.skill.mode).toBe("copy");

    await runSetupUninstall({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });
    expect(await exists(targetDir)).toBe(false);
  });

  it("detects Antigravity via ~/.gemini/antigravity-cli and supports CLI --json output", async () => {
    const sb = await createSandbox();
    await mkdir(path.join(sb.homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    const { runner } = createFakeCliRunner();

    let stdout = "";
    let stderr = "";
    let exitCode = -1;
    const program = createProgram({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      setupCliRunner: runner,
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

    await program.parseAsync(["node", "wtlane", "setup", "--json"]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("setup");
    expect(parsed.data.restart_required).toBe(true);
    expect(parsed.data.next_step).toMatch(/new agent session|restart/i);
    expect(
      parsed.data.detected_agents
        .filter((a: { detected: boolean }) => a.detected)
        .map((a: { id: string }) => a.id),
    ).toEqual(["antigravity"]);
  });

  it("refuses to delete arbitrary external paths when setup-manifest.json is tampered", async () => {
    const sb = await createSandbox();
    await mkdir(path.join(sb.homeDir, ".cursor"), { recursive: true });
    const { runner } = createFakeCliRunner();

    // Install cursor skill in copy mode
    const installRes = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
      symlinkFn: async () => {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });
    expect(
      installRes.actions.find((a) => a.agent === "cursor" && a.component === "skill")?.method,
    ).toBe("copy");

    // Create an external directory completely outside the sandbox HOME
    const externalDir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "wtlane-setup-external-")),
    );
    tempDirs.push(externalDir);
    const sentinelFile = path.join(externalDir, "precious.txt");
    await writeFile(sentinelFile, "do-not-delete\n", "utf8");

    // Tamper setup-manifest.json so cursor's copy skill path (and canonical dir) point to externalDir
    const manifestPath = resolveSetupManifestPath({ stateDir: sb.stateDir });
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.agents.cursor.skill.path = externalDir;
    manifest.canonicalSkill.dir = externalDir;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const uninstallRes = await runSetupUninstall({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

    const cursorSkillAction = uninstallRes.actions.find(
      (a) => a.agent === "cursor" && a.component === "skill",
    );
    expect(cursorSkillAction?.status).toBe("skipped");
    expect(uninstallRes.warnings.some((w) => /security warning/i.test(w))).toBe(true);

    // External directory and its file MUST remain 100% intact
    expect(await exists(externalDir)).toBe(true);
    expect(await readFile(sentinelFile, "utf8")).toBe("do-not-delete\n");
  });

  it("refuses recursive deletion when canonicalSkillDir or copy-mode agent skill dir is swapped with a symlink before uninstall", async () => {
    // Sub-case A: canonicalSkillDir (~/.agents/skills/wtlane) swapped with symlink to external dir
    const sbCanonical = await createSandbox();
    await mkdir(path.join(sbCanonical.homeDir, ".claude"), { recursive: true });
    const { runner: runnerA } = createFakeCliRunner();

    await runSetup({
      homeDir: sbCanonical.homeDir,
      stateDir: sbCanonical.stateDir,
      env: sbCanonical.env,
      cliRunner: runnerA,
    });

    const externalCanonicalTarget = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "wtlane-setup-ext-canonical-")),
    );
    tempDirs.push(externalCanonicalTarget);
    const canonicalSentinel = path.join(externalCanonicalTarget, "keep-me.txt");
    await writeFile(canonicalSentinel, "canonical-external-intact\n", "utf8");

    const canonicalDir = path.join(sbCanonical.homeDir, ".agents", "skills", "wtlane");
    await rm(canonicalDir, { recursive: true, force: true });
    await symlink(externalCanonicalTarget, canonicalDir, "dir");

    const uninstallCanonical = await runSetupUninstall({
      homeDir: sbCanonical.homeDir,
      stateDir: sbCanonical.stateDir,
      env: sbCanonical.env,
      cliRunner: runnerA,
    });

    const canonicalAction = uninstallCanonical.actions.find(
      (a) => a.agent === "canonical" && a.component === "skill",
    );
    expect(canonicalAction?.status).toBe("skipped");
    expect(uninstallCanonical.warnings.some((w) => /security warning|symbolic link/i.test(w))).toBe(
      true,
    );
    expect(await exists(externalCanonicalTarget)).toBe(true);
    expect(await readFile(canonicalSentinel, "utf8")).toBe("canonical-external-intact\n");

    // Sub-case B: copy-mode agent skill target (~/.cursor/skills/wtlane) swapped with symlink to external dir
    const sbCopy = await createSandbox();
    await mkdir(path.join(sbCopy.homeDir, ".cursor"), { recursive: true });
    const { runner: runnerB } = createFakeCliRunner();

    await runSetup({
      homeDir: sbCopy.homeDir,
      stateDir: sbCopy.stateDir,
      env: sbCopy.env,
      cliRunner: runnerB,
      symlinkFn: async () => {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });

    const externalCopyTarget = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "wtlane-setup-ext-copy-")),
    );
    tempDirs.push(externalCopyTarget);
    const copySentinel = path.join(externalCopyTarget, "important.txt");
    await writeFile(copySentinel, "copy-external-intact\n", "utf8");

    const cursorSkillDir = path.join(sbCopy.homeDir, ".cursor", "skills", "wtlane");
    await rm(cursorSkillDir, { recursive: true, force: true });
    await symlink(externalCopyTarget, cursorSkillDir, "dir");

    const uninstallCopy = await runSetupUninstall({
      homeDir: sbCopy.homeDir,
      stateDir: sbCopy.stateDir,
      env: sbCopy.env,
      cliRunner: runnerB,
    });

    const copyAction = uninstallCopy.actions.find(
      (a) => a.agent === "cursor" && a.component === "skill",
    );
    expect(copyAction?.status).toBe("skipped");
    expect(uninstallCopy.warnings.some((w) => /security warning|symbolic link/i.test(w))).toBe(
      true,
    );
    expect(await exists(externalCopyTarget)).toBe(true);
    expect(await readFile(copySentinel, "utf8")).toBe("copy-external-intact\n");

    // Sub-case C: parent directory (~/.agents/skills) swapped with symlink to external parent dir
    const sbParent = await createSandbox();
    await mkdir(path.join(sbParent.homeDir, ".claude"), { recursive: true });
    const { runner: runnerC } = createFakeCliRunner();

    await runSetup({
      homeDir: sbParent.homeDir,
      stateDir: sbParent.stateDir,
      env: sbParent.env,
      cliRunner: runnerC,
    });

    const externalParentDir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "wtlane-setup-ext-parent-")),
    );
    tempDirs.push(externalParentDir);
    await mkdir(path.join(externalParentDir, "wtlane"), { recursive: true });
    const parentSentinel = path.join(externalParentDir, "wtlane", "secret.txt");
    await writeFile(parentSentinel, "parent-external-intact\n", "utf8");

    const agentsSkillsDir = path.join(sbParent.homeDir, ".agents", "skills");
    await rm(agentsSkillsDir, { recursive: true, force: true });
    await symlink(externalParentDir, agentsSkillsDir, "dir");

    const uninstallParent = await runSetupUninstall({
      homeDir: sbParent.homeDir,
      stateDir: sbParent.stateDir,
      env: sbParent.env,
      cliRunner: runnerC,
    });

    const parentCanonicalAction = uninstallParent.actions.find(
      (a) => a.agent === "canonical" && a.component === "skill",
    );
    expect(parentCanonicalAction?.status).toBe("skipped");
    expect(uninstallParent.warnings.some((w) => /security warning|symbolic link/i.test(w))).toBe(
      true,
    );
    expect(await readFile(parentSentinel, "utf8")).toBe("parent-external-intact\n");
  });

  it("protects unmanaged user-authored skill directories and rejects symlinked ~/.agents/skills during setup", async () => {
    // Sub-case A: Pre-existing hand-written ~/.claude/skills/wtlane/SKILL.md not tracked in manifest
    const sbUser = await createSandbox();
    const userSkillDir = path.join(sbUser.homeDir, ".claude", "skills", "wtlane");
    await mkdir(userSkillDir, { recursive: true });
    const userSkillContent = "# Hand-written custom wtlane skill\nDo not overwrite me!\n";
    const userSkillFile = path.join(userSkillDir, "SKILL.md");
    await writeFile(userSkillFile, userSkillContent, "utf8");
    const { runner: runnerA } = createFakeCliRunner();

    const userRes = await runSetup({
      homeDir: sbUser.homeDir,
      stateDir: sbUser.stateDir,
      env: sbUser.env,
      cliRunner: runnerA,
    });

    const claudeSkillAction = userRes.actions.find(
      (a) => a.agent === "claude" && a.component === "skill",
    );
    expect(claudeSkillAction?.status).toBe("skipped");
    expect(claudeSkillAction?.message).toMatch(/not managed by wtlane|preserving user content/i);

    // User-authored directory and SKILL.md MUST remain 100% untouched and NOT be a symlink
    expect((await lstat(userSkillDir)).isSymbolicLink()).toBe(false);
    expect(await readFile(userSkillFile, "utf8")).toBe(userSkillContent);

    // Must NOT be recorded as wtlane-managed in setup-manifest.json
    const manifest = JSON.parse(
      await readFile(resolveSetupManifestPath({ stateDir: sbUser.stateDir }), "utf8"),
    );
    expect(manifest.agents.claude?.skill).toBeUndefined();

    // Sub-case B: ~/.agents/skills pre-replaced with symlink pointing to an external directory
    const sbSymlink = await createSandbox();
    await mkdir(path.join(sbSymlink.homeDir, ".claude"), { recursive: true });
    await mkdir(path.join(sbSymlink.homeDir, ".agents"), { recursive: true });

    const externalTarget = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "wtlane-setup-ext-write-")),
    );
    tempDirs.push(externalTarget);
    await symlink(externalTarget, path.join(sbSymlink.homeDir, ".agents", "skills"), "dir");

    const { runner: runnerB } = createFakeCliRunner();
    const symlinkRes = await runSetup({
      homeDir: sbSymlink.homeDir,
      stateDir: sbSymlink.stateDir,
      env: sbSymlink.env,
      cliRunner: runnerB,
    });

    const canonicalAction = symlinkRes.actions.find(
      (a) => a.agent === "canonical" && a.component === "skill",
    );
    expect(canonicalAction?.status).toBe("skipped");
    expect(symlinkRes.warnings.some((w) => /security warning|symbolic link/i.test(w))).toBe(true);

    // Agent skill must also be skipped rather than symlinking into an unsafe canonical path
    const claudeSkipped = symlinkRes.actions.find(
      (a) => a.agent === "claude" && a.component === "skill",
    );
    expect(claudeSkipped?.status).toBe("skipped");

    // External directory MUST have ZERO writes
    expect(await readdir(externalTarget)).toEqual([]);
  });
});
