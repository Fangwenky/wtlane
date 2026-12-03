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
  EXIT_NOT_IMPLEMENTED,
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

  it("registers all 9 expected subcommands", () => {
    const program = createProgram();
    const names = program.commands.map((cmd) => cmd.name());
    expect(names).toEqual(["init", "up", "down", "status", "env", "exec", "proxy", "gc", "doctor"]);
  });

  it("prints package version for --version", async () => {
    const res = await runCliBinary(cliBundlePath, ["--version"]);
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe(pkg.version);
    expect(res.stderr).toBe("");
  });

  it("prints top-level --help listing all 9 subcommands", async () => {
    const res = await runCliBinary(cliBundlePath, ["--help"]);
    expect(res.code).toBe(0);
    for (const sub of CLI_SUBCOMMANDS) {
      expect(res.stdout).toContain(sub.name);
    }
  });

  it.each(CLI_SUBCOMMANDS.map((s) => s.name))("supports %s --help", async (subcommand) => {
    const helpRes = await runCliBinary(cliBundlePath, [subcommand, "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain(`Usage: wtlane ${subcommand}`);
  });

  it.each(UNIMPLEMENTED_SUBCOMMANDS)(
    "exits with EXIT_NOT_IMPLEMENTED when unimplemented subcommand %s is invoked",
    async (subcommand) => {
      let stderr = "";
      let exitCode: number | undefined;
      const program = createProgram({
        stderr: (msg) => {
          stderr += msg;
        },
        onExitCode: (code) => {
          exitCode = code;
        },
      });
      await program.parseAsync(["node", "wtlane", subcommand]);
      expect(exitCode).toBe(EXIT_NOT_IMPLEMENTED);
      expect(stderr).toContain(`wtlane ${subcommand}: not implemented yet`);
    },
  );

  it("returns exit code 2 from the spawned CLI binary on an unimplemented subcommand", async () => {
    const res = await runCliBinary(cliBundlePath, ["doctor"]);
    expect(res.code).toBe(EXIT_NOT_IMPLEMENTED);
    expect(res.stderr).toContain("wtlane doctor: not implemented yet");
  });

  it("supports proxy subcommand help flags", async () => {
    for (const sub of ["start", "stop", "status", "logs"]) {
      const res = await runCliBinary(cliBundlePath, ["proxy", sub, "--help"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`Usage: wtlane proxy ${sub}`);
    }
  });

  it("returns EXIT_ERROR (1) on unknown subcommands", async () => {
    const res = await runCliBinary(cliBundlePath, ["unknown-command"]);
    expect(res.code).toBe(EXIT_ERROR);
    expect(res.stderr).toContain("unknown command");
  });
});
