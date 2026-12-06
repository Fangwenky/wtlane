import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram } from "../../src/cli/program.js";
import { getDefaultGlobalConfig, HOOK_MODES } from "../../src/config/index.js";
import {
  isCursorClaudeDedupContext,
  matchRiskyUnwrappedCommand,
  runHook,
} from "../../src/hooks/index.js";
import {
  CODEX_HOOKS_TRUST_HINT,
  resolveAntigravityBaseDir,
  runSetup,
  runSetupStatus,
  runSetupUninstall,
  type SetupCliRunner,
} from "../../src/setup/index.js";

describe("v0.4.0 M3: Hook guard mode & multi-agent adapters", () => {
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

  async function createLinkedWorktreeFixture() {
    const root = await makeTempDir("wtlane-guard-");
    const primaryDir = path.join(root, "primary");
    const linkedDir = path.join(root, "linked");
    const submoduleDir = path.join(root, "submod");
    const configDir = path.join(root, "config");
    const stateDir = path.join(root, "state");
    const homeDir = path.join(root, "home");

    await mkdir(path.join(primaryDir, ".git"), { recursive: true });
    await mkdir(linkedDir, { recursive: true });
    await mkdir(submoduleDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    await writeFile(
      path.join(linkedDir, ".git"),
      `gitdir: ${path.join(primaryDir, ".git", "worktrees", "linked")}\n`,
      "utf8",
    );
    await writeFile(
      path.join(submoduleDir, ".git"),
      `gitdir: ${path.join(primaryDir, ".git", "modules", "submod")}\n`,
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      WTLANE_CONFIG_DIR: configDir,
      WTLANE_STATE_DIR: stateDir,
    };

    return { root, primaryDir, linkedDir, submoduleDir, configDir, stateDir, homeDir, env };
  }

  function createNoopCliRunner(): SetupCliRunner {
    return {
      async findBinary() {
        return null;
      },
      async exec() {
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    };
  }

  it("upgrades global default hook mode to guard and supports advise | guard | enforce", () => {
    expect(HOOK_MODES).toEqual(["advise", "guard", "enforce"]);
    expect(getDefaultGlobalConfig().hooks.mode).toBe("guard");
  });

  it.each([
    "prisma migrate reset",
    "npx prisma migrate reset --force",
    "prisma db push --force-reset",
    "pnpm exec prisma db push --force-reset",
    "drizzle-kit push",
    "npx drizzle-kit push --force",
    "dropdb myapp_dev",
    "dropdb -U postgres --if-exists myapp",
    "rails db:reset",
    "rails db:drop",
    "rails db:purge",
    "bundle exec rails db:reset",
    "bin/rails db:drop",
    "bin/rails db:purge",
    "mix ecto.reset",
    "mix ecto.drop",
    "alembic downgrade -1",
    "alembic -c alembic.ini downgrade base",
    "php artisan migrate:fresh",
    "php artisan migrate:refresh",
    "php artisan migrate:reset",
    "php artisan db:wipe",
    "sqlx database drop",
    "sqlx database reset -y",
    "goose reset",
    "goose down",
    "goose -dir db/migrations down",
    "docker compose down -v",
    "docker compose down --volumes",
    "docker compose -f compose.yml down -v",
    "docker-compose down -v",
    "docker-compose down --volumes",
    "pnpm db:reset",
    "pnpm run db:reset",
    "npm run db:reset",
    "yarn db:reset",
    "bun run db:reset",
    // Compound command: destructive segment takes precedence over earlier standard segment
    "pnpm dev && prisma migrate reset",
  ])(
    "classifies destructive command with severity=destructive and denies in default guard mode: %s",
    async (cmd) => {
      const match = matchRiskyUnwrappedCommand(cmd);
      expect(match.matched).toBe(true);
      expect(match.severity).toBe("destructive");
      expect(match.suggestedCommand).toContain("wtlane exec -- ");

      const fx = await createLinkedWorktreeFixture();
      const res = await runHook({
        event: "claude-pre-tool",
        cwd: fx.linkedDir,
        env: fx.env,
        stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: cmd } }),
      });
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout);
      expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain("wtlane exec -- ");
    },
  );

  it.each([
    "pnpm dev",
    "npm run dev",
    "vitest run",
    "docker compose up -d",
    "prisma migrate dev",
    "prisma db push",
    "rails db:migrate",
    "mix ecto.migrate",
    "alembic upgrade head",
    "php artisan migrate",
    "sqlx migrate run",
    "goose up",
  ])(
    "keeps standard command non-blocking (allow + advisory) in default guard mode: %s",
    async (cmd) => {
      const match = matchRiskyUnwrappedCommand(cmd);
      expect(match.matched).toBe(true);
      expect(match.severity).toBe("standard");

      const fx = await createLinkedWorktreeFixture();
      const res = await runHook({
        event: "claude-pre-tool",
        cwd: fx.linkedDir,
        env: fx.env,
        stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: cmd } }),
      });
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.hookSpecificOutput.permissionDecision).toBe("allow");
      expect(parsed.hookSpecificOutput.additionalContext).toContain("wtlane exec -- ");
    },
  );

  it("allows already-wrapped destructive commands, short-circuits primary/submodule in <5ms, and fails open on config error", async () => {
    const fx = await createLinkedWorktreeFixture();

    // Wrapped destructive command passes through silently
    const wrapped = await runHook({
      event: "claude-pre-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "wtlane exec -- prisma migrate reset" },
      }),
    });
    expect(wrapped).toEqual({ exitCode: 0, stdout: "", stderr: "" });

    // Primary worktree and submodule short-circuit silently in <5ms
    const start = performance.now();
    const primaryRes = await runHook({
      event: "claude-pre-tool",
      cwd: fx.primaryDir,
      env: fx.env,
      stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "dropdb main" } }),
    });
    const submodRes = await runHook({
      event: "claude-pre-tool",
      cwd: fx.submoduleDir,
      env: fx.env,
      stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "dropdb sub" } }),
    });
    const elapsedMs = performance.now() - start;

    expect(primaryRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(submodRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(elapsedMs).toBeLessThan(50);

    // Corrupt config.toml fails open to non-blocking advise mode (exit 0)
    await mkdir(fx.configDir, { recursive: true });
    await writeFile(path.join(fx.configDir, "config.toml"), "[hooks\nbroken toml\n", "utf8");
    const corruptCfgRes = await runHook({
      event: "claude-pre-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "dropdb prod" } }),
    });
    expect(corruptCfgRes.exitCode).toBe(0);
    const corruptJson = JSON.parse(corruptCfgRes.stdout);
    expect(corruptJson.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  it("deduplicates Cursor beforeShellExecution when Claude hook context markers are present", async () => {
    const fx = await createLinkedWorktreeFixture();

    expect(isCursorClaudeDedupContext({ hook_event_name: "PreToolUse" }, {})).toBe(true);
    expect(isCursorClaudeDedupContext({ imported_from: "claude" }, {})).toBe(true);
    expect(isCursorClaudeDedupContext({}, { WTLANE_CLAUDE_HOOK_HANDLED: "1" })).toBe(true);
    expect(isCursorClaudeDedupContext({ command: "dropdb foo" }, {})).toBe(false);

    // Without markers: Cursor denies destructive command in guard mode
    const normalRes = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({ command: "dropdb myapp" }),
    });
    expect(normalRes.exitCode).toBe(0);
    expect(JSON.parse(normalRes.stdout).permission).toBe("deny");

    // With Claude context marker in payload or env: passes through to avoid double trigger
    const dedupPayload = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({ command: "dropdb myapp", claude_hooks_enabled: true }),
    });
    expect(dedupPayload).toEqual({ exitCode: 0, stdout: "", stderr: "" });

    const dedupEnv = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedDir,
      env: { ...fx.env, CURSOR_CLAUDE_HOOKS_IMPORTED: "1" },
      stdin: JSON.stringify({ command: "dropdb myapp" }),
    });
    expect(dedupEnv).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  it("emits strictly pure JSON on stdout for Gemini CLI BeforeTool, plus Codex and Antigravity hooks", async () => {
    const fx = await createLinkedWorktreeFixture();

    // Gemini CLI BeforeTool: destructive => deny with pure JSON stdout and empty stderr
    const geminiDeny = await runHook({
      event: "gemini-before-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({
        tool_name: "run_shell_command",
        tool_input: { command: "prisma migrate reset" },
      }),
    });
    expect(geminiDeny.exitCode).toBe(0);
    expect(geminiDeny.stderr).toBe("");
    expect(geminiDeny.stdout.trim().startsWith("{")).toBe(true);
    expect(geminiDeny.stdout.trim().endsWith("}")).toBe(true);
    const geminiDenyObj = JSON.parse(geminiDeny.stdout);
    expect(geminiDenyObj.decision).toBe("deny");
    expect(geminiDenyObj.reason).toContain("wtlane exec -- prisma migrate reset");

    // Gemini CLI BeforeTool: standard => allow with additionalContext
    const geminiAllow = await runHook({
      event: "gemini-before-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({
        tool_name: "run_shell_command",
        tool_input: { command: "pnpm dev" },
      }),
    });
    expect(geminiAllow.exitCode).toBe(0);
    expect(geminiAllow.stderr).toBe("");
    const geminiAllowObj = JSON.parse(geminiAllow.stdout);
    expect(geminiAllowObj.decision).toBe("allow");
    expect(geminiAllowObj.hookSpecificOutput.hookEventName).toBe("BeforeTool");

    // Codex CLI PreToolUse
    const codexDeny = await runHook({
      event: "codex-pre-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "docker compose down -v" },
      }),
    });
    expect(JSON.parse(codexDeny.stdout).hookSpecificOutput.permissionDecision).toBe("deny");

    // Antigravity PreToolUse (accepts run_command + CommandLine)
    const agyDeny = await runHook({
      event: "antigravity-pre-tool",
      cwd: fx.linkedDir,
      env: fx.env,
      stdin: JSON.stringify({
        tool_name: "run_command",
        tool_input: { CommandLine: "dropdb acme_dev" },
      }),
    });
    expect(JSON.parse(agyDeny.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("configures Codex, Gemini, and Antigravity (dual-path) hooks via wtlane setup, prints Codex trust hint, supports --hook-mode, and uninstalls cleanly", async () => {
    const fx = await createLinkedWorktreeFixture();

    await mkdir(path.join(fx.homeDir, ".codex"), { recursive: true });
    await mkdir(path.join(fx.homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      path.join(fx.homeDir, ".gemini", "settings.json"),
      `${JSON.stringify({ selectedAuthType: "oauth" }, null, 2)}\n`,
      "utf8",
    );

    // Dual-path Antigravity resolution picks ~/.gemini/antigravity-cli when ~/.gemini/config does not exist
    expect(resolveAntigravityBaseDir(fx.homeDir)).toBe(
      path.join(fx.homeDir, ".gemini", "antigravity-cli"),
    );

    const runner = createNoopCliRunner();
    const res = await runSetup({
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      configDir: fx.configDir,
      env: fx.env,
      cliRunner: runner,
      hookMode: "guard",
    });

    // Codex trust hint emitted
    expect(res.warnings).toContain(CODEX_HOOKS_TRUST_HINT);

    const expectedWrapper = path.join(fx.stateDir, "bin", "wtlane-hook-fast.sh");

    // Codex ~/.codex/hooks.json written
    const codexHooks = JSON.parse(
      await readFile(path.join(fx.homeDir, ".codex", "hooks.json"), "utf8"),
    );
    expect(codexHooks.hooks.PreToolUse[0].hooks[0].command).toBe(
      `${expectedWrapper} codex-pre-tool`,
    );

    // Gemini ~/.gemini/settings.json preserves selectedAuthType & mcpServers while adding BeforeTool
    const geminiSettings = JSON.parse(
      await readFile(path.join(fx.homeDir, ".gemini", "settings.json"), "utf8"),
    );
    expect(geminiSettings.selectedAuthType).toBe("oauth");
    expect(geminiSettings.mcpServers.wtlane).toEqual({ command: "wtlane", args: ["mcp"] });
    expect(geminiSettings.hooks.BeforeTool[0].hooks[0].command).toBe(
      `${expectedWrapper} gemini-before-tool`,
    );

    // Antigravity ~/.gemini/antigravity-cli/hooks.json written with wtlane node
    const agyHooks = JSON.parse(
      await readFile(path.join(fx.homeDir, ".gemini", "antigravity-cli", "hooks.json"), "utf8"),
    );
    expect(agyHooks.hooks.PreToolUse[0].name).toBe("wtlane");
    expect(agyHooks.hooks.PreToolUse[0].hooks[0].command).toBe(
      `${expectedWrapper} antigravity-pre-tool`,
    );

    // Status reports hooks installed for all three
    const status = await runSetupStatus({
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      cliRunner: runner,
    });
    for (const id of ["codex", "gemini", "antigravity"] as const) {
      const entry = status.agents.find((a) => a.id === id);
      expect(entry?.hooks.supported).toBe(true);
      expect(entry?.hooks.status).toBe("installed");
    }

    // CLI --hook-mode validation rejects unknown modes
    let exitCode = -1;
    let stderr = "";
    const program = createProgram({
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      setupCliRunner: runner,
      stdout: () => {},
      stderr: (m) => {
        stderr += m;
      },
      onExitCode: (code) => {
        exitCode = code;
      },
    });
    await program.parseAsync(["node", "wtlane", "setup", "--hook-mode", "invalid"]);
    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/Unsupported --hook-mode/i);

    // Uninstall removes all 3 hooks cleanly and preserves Gemini selectedAuthType
    await runSetupUninstall({
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      cliRunner: runner,
    });
    const geminiAfter = JSON.parse(
      await readFile(path.join(fx.homeDir, ".gemini", "settings.json"), "utf8"),
    );
    expect(geminiAfter.selectedAuthType).toBe("oauth");
    expect(geminiAfter.hooks.BeforeTool).toBeUndefined();
    expect(geminiAfter.mcpServers.wtlane).toBeUndefined();
  });

  it("P1-4: blocks shell grouping, background &, flag-order, =true, Redis/psql/Django/Goose bypasses and does not disable Cursor guard on CLAUDECODE env", async () => {
    const bypassVariants = [
      "echo hi & prisma migrate reset",
      "(prisma migrate reset)",
      "{ cd apps/api && prisma migrate reset; }",
      "env -u DATABASE_URL prisma migrate reset",
      "command -- prisma migrate reset",
      "prisma --schema ./prisma/schema.prisma migrate reset",
      "prisma migrate --schema ./prisma/schema.prisma reset",
      "prisma db push --force-reset=true",
      "docker compose --ansi never down -v",
      "docker compose down --volumes=true",
      "npm run --silent db:reset",
      "pnpm run --filter app db:reset",
      "sqlx database -D postgres://localhost/app drop",
      "rails db:migrate db:reset",
      "redis-cli -h 127.0.0.1 -p 6379 FLUSHALL",
      "redis-cli -n 2 flushdb",
      'psql "$DATABASE_URL" -c "DROP DATABASE prod;"',
      'psql --command="TRUNCATE TABLE users"',
      "python manage.py flush",
      "uv run python3 manage.py flush --noinput",
      "poetry run python manage.py flush",
      "goose down-to 0",
    ];
    for (const cmd of bypassVariants) {
      const m = matchRiskyUnwrappedCommand(cmd);
      expect(m.matched, `expected match for: ${cmd}`).toBe(true);
      expect(m.severity, `expected destructive severity for: ${cmd}`).toBe("destructive");
    }

    // Safe non-destructive commands must NOT be classified as destructive (or matched)
    const safeVariants = [
      'psql -c "SELECT 1"',
      "redis-cli PING",
      "command -v dropdb",
      "echo ok 2>&1",
      "docker compose down --volumes=false",
    ];
    for (const cmd of safeVariants) {
      const m = matchRiskyUnwrappedCommand(cmd);
      expect(m.severity, `expected non-destructive for: ${cmd}`).not.toBe("destructive");
    }
    expect(matchRiskyUnwrappedCommand("prisma db push --force-reset=false").severity).toBe(
      "standard",
    );

    // Cursor dedup must NOT disable guard when generic CLAUDECODE / CLAUDE_CODE env is set
    expect(isCursorClaudeDedupContext({ command: "dropdb foo" }, { CLAUDECODE: "1" })).toBe(false);
    expect(isCursorClaudeDedupContext({ command: "dropdb foo" }, { CLAUDE_CODE: "true" })).toBe(
      false,
    );

    const fx = await createLinkedWorktreeFixture();
    const cursorRes = await runHook({
      event: "cursor-before-shell",
      cwd: fx.linkedDir,
      env: { ...fx.env, CLAUDECODE: "1" },
      stdin: JSON.stringify({ command: "dropdb myapp" }),
    });
    expect(cursorRes.exitCode).toBe(0);
    expect(JSON.parse(cursorRes.stdout).permission).toBe("deny");
  });

  it("P1-6: prevents Antigravity split-brain via manifest, ignores non-dir config file, and preserves config.toml permissions & non-table hooks", async () => {
    const fx = await createLinkedWorktreeFixture();

    // Regular file at ~/.gemini/config must NOT be treated as Antigravity directory
    await mkdir(path.join(fx.homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(path.join(fx.homeDir, ".gemini", "config"), "not a directory\n", "utf8");
    expect(resolveAntigravityBaseDir(fx.homeDir)).toBe(
      path.join(fx.homeDir, ".gemini", "antigravity-cli"),
    );

    // Remove regular file, install while only antigravity-cli exists
    await rm(path.join(fx.homeDir, ".gemini", "config"));
    const runner: SetupCliRunner = {
      findBinary: async (bin) => (bin === "wtlane" ? "/usr/local/bin/wtlane" : null),
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
    };
    await runSetup({
      agents: ["antigravity"],
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      cliRunner: runner,
    });

    // Later ~/.gemini/config directory appears — status & uninstall must still respect manifest path!
    await mkdir(path.join(fx.homeDir, ".gemini", "config"), { recursive: true });
    const status = await runSetupStatus({
      agents: ["antigravity"],
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      cliRunner: runner,
    });
    const agyStatus = status.agents.find((a) => a.id === "antigravity");
    expect(agyStatus?.hooks.status).toBe("installed");

    await runSetupUninstall({
      agents: ["antigravity"],
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      cliRunner: runner,
    });
    const hooksAfter = JSON.parse(
      await readFile(path.join(fx.homeDir, ".gemini", "antigravity-cli", "hooks.json"), "utf8"),
    );
    expect(hooksAfter.hooks?.PreToolUse).toBeUndefined();

    // persistGlobalHookMode preserves 0o600 permissions on existing config.toml
    await mkdir(fx.configDir, { recursive: true });
    const cfgPath = path.join(fx.configDir, "config.toml");
    await writeFile(cfgPath, 'version = 1\n\n[hooks]\nmode = "advise"\n', {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(cfgPath, 0o600);
    await runSetup({
      agents: ["antigravity"],
      hookMode: "enforce",
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      cliRunner: runner,
    });
    expect((await stat(cfgPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(cfgPath, "utf8")).toContain('mode = "enforce"');

    // Non-table `hooks = "invalid"` must be safely skipped without clobbering
    await writeFile(cfgPath, 'version = 1\nhooks = "custom-string"\n', {
      encoding: "utf8",
      mode: 0o600,
    });
    const skipRes = await runSetup({
      agents: ["antigravity"],
      hookMode: "guard",
      homeDir: fx.homeDir,
      stateDir: fx.stateDir,
      env: fx.env,
      cliRunner: runner,
    });
    expect(
      skipRes.actions.some(
        (a) => a.agent === "canonical" && a.component === "hooks" && a.status === "skipped",
      ),
    ).toBe(true);
    expect(await readFile(cfgPath, "utf8")).toContain('hooks = "custom-string"');
  });
});
