import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import {
  CLI_SUBCOMMANDS,
  createProgram,
  EXIT_ERROR,
  UNIMPLEMENTED_SUBCOMMANDS,
} from "../../src/cli/program.js";

function runCliBinary(
  cliPath: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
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

describe("wtlane CLI skeleton", () => {
  let cliBundleDir: string;
  let cliBundlePath: string;

  beforeAll(async () => {
    cliBundleDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-cli-test-"));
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

  it("registers all 24 expected subcommands with none left unimplemented", () => {
    const program = createProgram();
    const names = program.commands.map((cmd) => cmd.name());
    expect(names).toEqual([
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
      "go",
      "pr",
      "snap",
      "shell-init",
    ]);
    expect(UNIMPLEMENTED_SUBCOMMANDS).toEqual([]);
  });

  it("prints package version for --version", async () => {
    const res = await runCliBinary(cliBundlePath, ["--version"]);
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe(pkg.version);
    expect(res.stderr).toBe("");
  });

  it("prints slim 6-verb top-level --help and lists all subcommands on --help --all", async () => {
    const res = await runCliBinary(cliBundlePath, ["--help"]);
    expect(res.code).toBe(0);
    for (const verb of ["go", "pr", "run", "snap", "ui · top", "down"]) {
      expect(res.stdout).toContain(verb);
    }
    expect(res.stdout).toContain("Run wtlane --help --all for 14 plumbing commands");

    const allRes = await runCliBinary(cliBundlePath, ["--help", "--all"]);
    expect(allRes.code).toBe(0);
    for (const sub of CLI_SUBCOMMANDS) {
      expect(allRes.stdout).toContain(sub.name);
    }
  });

  it.each(CLI_SUBCOMMANDS.map((s) => s.name))("supports %s --help", async (subcommand) => {
    const helpRes = await runCliBinary(cliBundlePath, [subcommand, "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain(`Usage: wtlane ${subcommand}`);
  });

  it("supports proxy, config, setup, hook, and wt subcommand help flags", async () => {
    for (const sub of ["start", "stop", "status", "logs"]) {
      const res = await runCliBinary(cliBundlePath, ["proxy", sub, "--help"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`Usage: wtlane proxy ${sub}`);
    }
    const configShowRes = await runCliBinary(cliBundlePath, ["config", "show", "--help"]);
    expect(configShowRes.code).toBe(0);
    expect(configShowRes.stdout).toContain("Usage: wtlane config show");
    const initHelpRes = await runCliBinary(cliBundlePath, ["init", "--help"]);
    expect(initHelpRes.code).toBe(0);
    expect(initHelpRes.stdout).toContain("--auto-isolate");
    expect(initHelpRes.stdout).toContain("--global");
    const mcpHelpRes = await runCliBinary(cliBundlePath, ["mcp", "--help"]);
    expect(mcpHelpRes.code).toBe(0);
    expect(mcpHelpRes.stdout).toContain("--allow-up");
    const setupHelpRes = await runCliBinary(cliBundlePath, ["setup", "--help"]);
    expect(setupHelpRes.code).toBe(0);
    expect(setupHelpRes.stdout).toContain("--no-hooks");
    expect(setupHelpRes.stdout).toContain("--with-hooks");
    expect(setupHelpRes.stdout).toContain("--uninstall");
    for (const hookSub of ["claude-session-start", "claude-pre-tool", "cursor-before-shell"]) {
      const res = await runCliBinary(cliBundlePath, ["hook", hookSub, "--help"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`Usage: wtlane hook ${hookSub}`);
    }
    for (const wtSub of ["add", "remove"]) {
      const res = await runCliBinary(cliBundlePath, ["wt", wtSub, "--help"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`Usage: wtlane wt ${wtSub}`);
    }
    const topHelpRes = await runCliBinary(cliBundlePath, ["top", "--help"]);
    expect(topHelpRes.code).toBe(0);
    expect(topHelpRes.stdout).toContain("--interval");
    expect(topHelpRes.stdout).toContain("--once");
    expect(topHelpRes.stdout).toContain("--repo");
    expect(topHelpRes.stdout).toContain("--json");
    const uiHelpRes = await runCliBinary(cliBundlePath, ["ui", "--help"]);
    expect(uiHelpRes.code).toBe(0);
    expect(uiHelpRes.stdout).toContain("--port");
    expect(uiHelpRes.stdout).toContain("--no-open");
    expect(uiHelpRes.stdout).toContain("--foreground");
    expect(uiHelpRes.stdout).toContain("--stop");
    expect(uiHelpRes.stdout).toContain("--json");
  });

  it("returns EXIT_ERROR (1) on unknown subcommands", async () => {
    const res = await runCliBinary(cliBundlePath, ["unknown-command"]);
    expect(res.code).toBe(EXIT_ERROR);
    expect(res.stderr).toContain("unknown command");
  });
});
