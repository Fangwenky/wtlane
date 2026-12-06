import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import {
  CORE_HELP_ROWS,
  HELP_EXAMPLES,
  HELP_PLUMBING_FOOTER,
  matchTopLevelHelpArgv,
  PLUMBING_HELP_ROWS,
  renderTopLevelHelp,
} from "../../src/cli/help.js";
import {
  createPickerState,
  formatPickerSelectionLine,
  fuzzyMatchLane,
  type PickerLaneItem,
  type PickerStdinLike,
  reducePickerKey,
  renderPickerLines,
  runInteractiveLanePicker,
} from "../../src/cli/picker.js";
import {
  CLI_SUBCOMMANDS,
  createProgram,
  EXIT_NOT_IMPLEMENTED,
  EXIT_OK,
  runCli,
} from "../../src/cli/program.js";
import { WTLANE_DIRECTIVE_FILE_ENV } from "../../src/cli/shell-init.js";
import { redactEnvValue, redactTextLine, sanitizeDiagnosticText } from "../../src/utils/redact.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

class MockTtyStdin extends EventEmitter implements PickerStdinLike {
  isTTY = true;
  isRaw = false;
  rawModeHistory: boolean[] = [];
  paused = false;

  setRawMode(mode: boolean): void {
    this.isRaw = mode;
    this.rawModeHistory.push(mode);
  }

  resume(): void {
    this.paused = false;
  }

  pause(): void {
    this.paused = true;
  }

  sendKey(key: string): void {
    this.emit("data", Buffer.from(key, "utf8"));
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M2 — 6-verb slim --help, bare picker, and redact fast-pruning", () => {
  describe("Default --help (6 verbs), --help --all, run alias, snap placeholder", () => {
    it("renders Designer 6-verb default help with 3 valid Examples and exact footer", () => {
      const text = renderTopLevelHelp({ all: false, color: false });
      expect(text).toContain(`wtlane ${pkg.version}`);
      expect(CORE_HELP_ROWS).toHaveLength(6);

      for (const verb of [
        "go <branch|->",
        "pr <num|url>",
        "run <cmd…>",
        "snap [save|restore]",
        "ui · top",
        "down",
      ]) {
        expect(text).toContain(verb);
      }
      expect(text).toContain(HELP_PLUMBING_FOOTER);
      expect(text).not.toContain("Plumbing\n");

      // Every Example must reference a real registered subcommand
      const program = createProgram();
      const registered = new Set(program.commands.map((c) => c.name()));
      for (const ex of HELP_EXAMPLES) {
        expect(text).toContain(ex.command);
        const tokens = ex.command.split(/\s+/);
        expect(tokens[0]).toBe("wtlane");
        expect(registered.has(tokens[1] ?? "")).toBe(true);
      }
    });

    it("renders all real plumbing commands on --help --all and preserves all 20 legacy commands", () => {
      const fullHelp = renderTopLevelHelp({ all: true, color: false });
      expect(fullHelp).toContain("Plumbing");
      expect(fullHelp).not.toContain(HELP_PLUMBING_FOOTER);

      const program = createProgram();
      const registeredNames = new Set(program.commands.map((c) => c.name()));
      const helpListedCommands = new Set<string>([
        "go",
        "pr",
        "snap",
        "ui",
        "top",
        "down",
        ...PLUMBING_HELP_ROWS.map((r) => r.command),
      ]);

      // Every registered top-level command must be visible in --help --all
      for (const name of registeredNames) {
        expect(helpListedCommands.has(name), `Command "${name}" missing from --help --all`).toBe(
          true,
        );
      }

      // Every plumbing row must be a real registered command
      for (const row of PLUMBING_HELP_ROWS) {
        expect(registeredNames.has(row.command)).toBe(true);
        expect(fullHelp).toContain(row.command);
      }

      // All 20 original commands remain registered
      const legacy20 = [
        "init",
        "up",
        "down",
        "status",
        "env",
        "exec",
        "proxy",
        "gc",
        "doctor",
        "mcp",
        "config",
        "setup",
        "hook",
        "wt",
        "top",
        "ui",
        "trust",
        "bootstrap",
        "ps",
        "logs",
      ];
      for (const cmd of legacy20) {
        expect(registeredNames.has(cmd)).toBe(true);
      }
      expect(CLI_SUBCOMMANDS.length).toBeGreaterThanOrEqual(24);
    });

    it("matches top-level --help / -h / --help --all argv fast paths accurately", () => {
      expect(matchTopLevelHelpArgv(["node", "wtlane", "--help"])).toEqual({
        matched: true,
        all: false,
      });
      expect(matchTopLevelHelpArgv(["node", "wtlane", "-h"])).toEqual({
        matched: true,
        all: false,
      });
      expect(matchTopLevelHelpArgv(["node", "wtlane", "--help", "--all"])).toEqual({
        matched: true,
        all: true,
      });
      expect(matchTopLevelHelpArgv(["node", "wtlane", "--all", "-h"])).toEqual({
        matched: true,
        all: true,
      });
      expect(matchTopLevelHelpArgv(["node", "wtlane", "go", "--help"])).toEqual({
        matched: false,
      });
    });

    it("registers run as an alias for exec with identical options", () => {
      const program = createProgram();
      const execCmd = program.commands.find((c) => c.name() === "exec");
      expect(execCmd).toBeDefined();
      expect(execCmd?.aliases()).toContain("run");
      expect(execCmd?.options.some((o) => o.long === "--no-port-inject")).toBe(true);
    });

    it("provides a friendly non-crashing M3 notice for wtlane snap (plain text and --json)", async () => {
      let stderr = "";
      let exitCode = -1;
      await runCli(["node", "wtlane", "snap", "save"], {
        stderr: (msg) => {
          stderr += msg;
        },
        onExitCode: (code) => {
          exitCode = code;
        },
      });
      expect(exitCode).toBe(EXIT_NOT_IMPLEMENTED);
      expect(stderr).toContain("v0.5.0 M3");

      let jsonOut = "";
      let jsonExit = -1;
      await runCli(["node", "wtlane", "snap", "--json"], {
        stdout: (msg) => {
          jsonOut += msg;
        },
        onExitCode: (code) => {
          jsonExit = code;
        },
      });
      expect(jsonExit).toBe(EXIT_NOT_IMPLEMENTED);
      const parsed = JSON.parse(jsonOut) as {
        ok: boolean;
        error: { code: string; message: string };
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe("NOT_IMPLEMENTED");
      expect(parsed.error.message).toContain("v0.5.0 M3");
    });

    it("degrades bare wtlane gracefully to slim --help in non-TTY / CI without blocking stdin", async () => {
      let stdout = "";
      let exitCode = -1;
      await runCli(["node", "wtlane"], {
        isTTY: false,
        stdout: (msg) => {
          stdout += msg;
        },
        onExitCode: (code) => {
          exitCode = code;
        },
      });
      expect(exitCode).toBe(EXIT_OK);
      expect(stdout).toContain(HELP_PLUMBING_FOOTER);
      expect(stdout).toContain("go <branch|->");
    });
  });

  describe("Inline interactive lane picker state machine, NO_COLOR, and TTY lifecycle", () => {
    const sampleLanes: PickerLaneItem[] = [
      {
        workspaceId: "a".repeat(64),
        slug: "main",
        branch: "main",
        worktreePath: "/tmp/repo",
        isPrimary: true,
        isCurrent: true,
        status: "active",
        primaryPort: 17000,
        routeHost: "main.localhost",
        tag: "primary",
      },
      {
        workspaceId: "b".repeat(64),
        slug: "feat-billing",
        branch: "feat/billing",
        worktreePath: "/tmp/repo.lanes/feat-billing",
        isPrimary: false,
        isCurrent: false,
        status: "active",
        primaryPort: 17010,
        routeHost: "feat-billing.localhost",
      },
      {
        workspaceId: "c".repeat(64),
        slug: "pr-142",
        branch: "wtlane-pr-142",
        worktreePath: "/tmp/repo.lanes/pr-142",
        isPrimary: false,
        isCurrent: false,
        status: "crashed",
        primaryPort: 17020,
        routeHost: "pr-142.localhost",
        tag: "PR #142",
      },
    ];

    it("supports arrow movement, fuzzy/substring filtering, backspace, Enter confirm, and Esc/Ctrl+C cancel", () => {
      let state = createPickerState("acme-web", sampleLanes);
      expect(state.selectedIndex).toBe(0);

      // Down arrow moves to feat-billing
      state = reducePickerKey(state, "\x1b[B");
      expect(state.selectedIndex).toBe(1);

      // Up arrow wraps cleanly
      state = reducePickerKey(state, "\x1b[A");
      expect(state.selectedIndex).toBe(0);
      state = reducePickerKey(state, "\x1b[A");
      expect(state.selectedIndex).toBe(2);

      // Instant typing filters lanes (fuzzy + substring)
      state = reducePickerKey(state, "b");
      state = reducePickerKey(state, "i");
      state = reducePickerKey(state, "l");
      expect(state.filter).toBe("bil");
      expect(state.filtered.map((l) => l.slug)).toEqual(["feat-billing"]);
      expect(state.selectedIndex).toBe(0);

      // Backspace widens filter back
      state = reducePickerKey(state, "\x7f");
      state = reducePickerKey(state, "\x7f");
      state = reducePickerKey(state, "\x7f");
      expect(state.filter).toBe("");
      expect(state.filtered).toHaveLength(3);

      const mainLane = sampleLanes[0];
      const billingLane = sampleLanes[1];
      if (!mainLane || !billingLane) throw new Error("expected sample lanes");

      // Fuzzy match works on non-contiguous characters (e.g. "fbl" -> feat-billing)
      expect(fuzzyMatchLane(billingLane, "fbl")).toBe(true);
      expect(fuzzyMatchLane(mainLane, "zzz")).toBe(false);

      // Enter confirms selected lane
      const confirmed = reducePickerKey(reducePickerKey(state, "\x1b[B"), "\r");
      expect(confirmed.done).toBe(true);
      expect(confirmed.outcome).toEqual({ kind: "select", lane: sampleLanes[1] });

      // Esc and Ctrl+C cancel safely
      expect(reducePickerKey(state, "\x1b").outcome).toEqual({ kind: "cancel" });
      expect(reducePickerKey(state, "\x03").outcome).toEqual({ kind: "cancel" });
    });

    it("uses strictly ANSI 16-color codes with ZERO background fills and respects NO_COLOR", () => {
      const state = createPickerState("acme-web", sampleLanes);

      const coloredLines = renderPickerLines(state, { color: true }).join("\n");
      // Must NOT emit any ANSI background fill (40-47, 48;..., 100-107)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: inspecting ANSI SGR output
      expect(coloredLines).not.toMatch(/\x1b\[(?:4[0-8]|10[0-7])(?:;|m)/);
      expect(coloredLines).toContain("feat-billing.localhost");
      expect(coloredLines).toContain(":17010");

      const plainLines = renderPickerLines(state, { color: false }).join("\n");
      // biome-ignore lint/suspicious/noControlCharactersInRegex: verifying zero ANSI sequences under NO_COLOR
      expect(plainLines).not.toMatch(/\x1b\[/);
      expect(plainLines).toContain("> * main");

      const billingLane = sampleLanes[1];
      if (!billingLane) throw new Error("expected billing lane");
      const receiptPlain = formatPickerSelectionLine(billingLane, false);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: verifying zero ANSI sequences under NO_COLOR
      expect(receiptPlain).not.toMatch(/\x1b\[/);
      expect(receiptPlain).toBe("-> feat-billing  /tmp/repo.lanes/feat-billing\n");
    });

    it("restores raw mode and cursor, clears picker area, prints 1-line receipt, and writes WTLANE_DIRECTIVE_FILE", async () => {
      const tmp = await makeTempDir("wtlane-picker-tty-");
      const targetLaneDir = await makeTempDir("wtlane-picker-lane-");
      const directivePath = path.join(tmp, "wtlane-cd.picker1");
      await writeFile(directivePath, "", { mode: 0o600 });
      await chmod(directivePath, 0o600);

      const stdin = new MockTtyStdin();
      let stderr = "";
      const mainLane = sampleLanes[0];
      const billingLane = sampleLanes[1];
      if (!mainLane || !billingLane) throw new Error("expected sample lanes");
      const laneItems: PickerLaneItem[] = [
        { ...mainLane, worktreePath: tmp },
        { ...billingLane, worktreePath: targetLaneDir },
      ];

      const pickerPromise = runInteractiveLanePicker({
        stdin,
        isTTY: true,
        env: { ...process.env, NO_COLOR: "1", [WTLANE_DIRECTIVE_FILE_ENV]: directivePath },
        writeStderr: (chunk) => {
          stderr += chunk;
        },
        itemsOverride: laneItems,
        repoNameOverride: "acme-web",
      });

      // Navigate down to feat-billing and press Enter
      stdin.sendKey("\x1b[B");
      stdin.sendKey("\r");

      const res = await pickerPromise;
      expect(res.outcome).toEqual({ kind: "select", lane: laneItems[1] });
      expect(res.directiveWritten).toBe(true);
      expect((await readFile(directivePath, "utf8")).trim()).toBe(targetLaneDir);

      // Raw mode entered then restored, cursor shown again, 1-line selection receipt emitted
      expect(stdin.rawModeHistory).toEqual([true, false]);
      expect(stdin.paused).toBe(true);
      expect(stderr).toContain("\x1b[?25h");
      expect(stderr.endsWith(`-> feat-billing  ${targetLaneDir}\n`)).toBe(true);
    });
  });

  describe("redact.ts `://` fast-pruning O(n²) backtracking regression", () => {
    it("processes a 200,000-char pure-letter line in milliseconds while still redacting credential URIs", () => {
      const longAlpha = "a".repeat(200_000);

      const t0 = performance.now();
      expect(redactTextLine(longAlpha)).toBe(longAlpha);
      expect(redactEnvValue("APP_NOTE", longAlpha)).toEqual({
        value: longAlpha,
        redacted: false,
      });
      expect(sanitizeDiagnosticText(longAlpha)).toBe(longAlpha);
      const elapsedMs = performance.now() - t0;

      // Without `://` fast-pruning, O(n²) regex backtracking takes several seconds;
      // with pruning it completes in low single-digit milliseconds.
      expect(elapsedMs).toBeLessThan(200);

      // Real credential URIs remain strictly redacted
      expect(redactTextLine("connect postgres://admin:s3cr3t@127.0.0.1:5432/app")).toBe(
        "connect postgres://***:***@127.0.0.1:5432/app",
      );
      expect(redactEnvValue("DATABASE_URL", "postgres://admin:s3cr3t@127.0.0.1:5432/app")).toEqual({
        value: "postgres://***:***@127.0.0.1:5432/app",
        redacted: true,
      });
    });
  });
});
