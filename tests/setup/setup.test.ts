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

    // First run (default: Skill + MCP only, NO hooks)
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

    // Default setup MUST NOT touch settings.json or hooks.json
    expect(await exists(path.join(sb.homeDir, ".claude", "settings.json"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".cursor", "hooks.json"))).toBe(false);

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

    // Second run is strictly idempotent (all unchanged, zero new backups)
    const second = await runSetup({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });
    expect(second.backups).toEqual([]);
    expect(second.actions.every((a) => a.status === "unchanged")).toBe(true);

    // --status accurately reports all 7 agents installed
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
      withHooks: true,
      dryRun: true,
    });

    expect(res.dryRun).toBe(true);
    expect(calls).toEqual([]);
    expect(res.actions.length).toBeGreaterThan(0);
    expect(res.actions.every((a) => a.status === "planned")).toBe(true);
    expect(await exists(path.join(sb.homeDir, ".agents"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".claude", "settings.json"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".cursor", "mcp.json"))).toBe(false);
    expect(await exists(path.join(sb.homeDir, ".cursor", "hooks.json"))).toBe(false);
    expect(await exists(resolveSetupManifestPath({ stateDir: sb.stateDir }))).toBe(false);
  });

  it("installs opt-in --with-hooks (never WorktreeCreate), warns on Claude+Cursor double trigger, and cleanly uninstalls hooks", async () => {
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
      withHooks: true,
    });

    // Double-trigger warning MUST be emitted when both Claude and Cursor hooks are installed
    expect(res.warnings.some((w) => /Cursor.*Claude Code|twice|third-party/i.test(w))).toBe(true);

    const claudeSettings = JSON.parse(
      await readFile(path.join(sb.homeDir, ".claude", "settings.json"), "utf8"),
    );
    // MUST NEVER register WorktreeCreate
    expect(claudeSettings.hooks.WorktreeCreate).toBeUndefined();
    expect(claudeSettings.permissions).toEqual({ allow: ["Read"] });
    expect(claudeSettings.hooks.SessionStart).toHaveLength(2);
    expect(claudeSettings.hooks.PreToolUse).toHaveLength(2);
    expect(claudeSettings.hooks.PreToolUse[1]).toEqual({
      matcher: "Bash",
      hooks: [{ type: "command", command: "wtlane hook claude-pre-tool" }],
    });

    const cursorHooks = JSON.parse(
      await readFile(path.join(sb.homeDir, ".cursor", "hooks.json"), "utf8"),
    );
    expect(cursorHooks.hooks.beforeShellExecution).toEqual([
      { command: "echo user-cursor-hook" },
      { command: "wtlane hook cursor-before-shell" },
    ]);

    // Uninstall removes only wtlane hook entries and keeps all user hooks intact
    await runSetupUninstall({
      homeDir: sb.homeDir,
      stateDir: sb.stateDir,
      env: sb.env,
      cliRunner: runner,
    });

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
    expect(
      parsed.data.detected_agents
        .filter((a: { detected: boolean }) => a.detected)
        .map((a: { id: string }) => a.id),
    ).toEqual(["antigravity"]);
  });
});
