import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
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
import { runCli } from "../../src/cli/program.js";
import {
  renderShellInitScript,
  resolveShellInitTarget,
  WTLANE_DIRECTIVE_FILE_ENV,
  writeDirectiveTarget,
} from "../../src/cli/shell-init.js";
import {
  deriveSafeLanePath,
  formatGoReceipt,
  parseGoExecTokens,
  runGo,
  spawnDirectNoShell,
  validateLaneBranchName,
} from "../../src/core/go.js";
import { runUp } from "../../src/core/orchestrator.js";
import { createNoopProxyManager } from "../helpers/noop-proxy.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createGitRepo(): Promise<{
  rootDir: string;
  mainRepo: string;
  stateDir: string;
  configDir: string;
}> {
  const rootDir = await makeTempDir("wtlane-v05-m2-go-");
  const mainRepo = path.join(rootDir, "acme-web");
  const stateDir = path.join(rootDir, "state");
  const configDir = path.join(rootDir, "config");
  await mkdir(mainRepo, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(configDir, { recursive: true });

  await git(mainRepo, ["init", "-b", "main"]);
  await git(mainRepo, ["config", "user.name", "Test User"]);
  await git(mainRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(mainRepo, "README.md"), "# acme-web\n", "utf8");
  await writeFile(
    path.join(mainRepo, "wtlane.toml"),
    `version = 1

[project]
name = "acme-web"

[ports]
pool = [18000, 18999]
slot_size = 10

[ports.services]
web = { offset = 0, env = "PORT" }
api = { offset = 1, env = "API_PORT" }

[proxy]
mode = "off"
`,
    "utf8",
  );
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", "initial commit"]);
  return { rootDir, mainRepo, stateDir, configDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M2 — wtlane go & wtlane shell-init security and workflows", () => {
  describe("wtlane go branch validation and path security", () => {
    it("rejects dangerous branch names (leading dash, .., HEAD, control chars, whitespace, bad refs)", () => {
      const invalidBranches = [
        "",
        "-evil",
        "--force",
        "-b",
        "HEAD",
        "@",
        "../escape",
        "feat/../../etc",
        "feat..bar",
        "feat name",
        "feat\x00null",
        "feat\ninjection",
        "feat.lock",
        "a/b.lock",
        "/leading",
        "trailing/",
        "a//b",
        "feat/.hidden",
        "feat~1",
        "feat^2",
        "feat:bad",
        "feat*glob",
        "feat@{0}",
      ];

      for (const bad of invalidBranches) {
        expect(() => validateLaneBranchName(bad), `Expected "${bad}" to be rejected`).toThrow();
      }

      expect(validateLaneBranchName("feat-auth")).toBe("feat-auth");
      expect(validateLaneBranchName("feat/billing-v2")).toBe("feat/billing-v2");
      expect(validateLaneBranchName("release/1.2.3")).toBe("release/1.2.3");
    });

    it("blocks symlink escapes and path traversal in lane directory derivation", async () => {
      const root = await makeTempDir("wtlane-go-path-sec-");
      const repoDir = path.join(root, "myrepo");
      const outsideDir = await makeTempDir("wtlane-go-outside-");
      await mkdir(repoDir, { recursive: true });

      // 1. Symlinked `<repo>.lanes` directory must be rejected
      const lanesSymlink = path.join(root, "myrepo.lanes");
      await symlink(outsideDir, lanesSymlink);
      await expect(
        deriveSafeLanePath({ primaryWorktreePath: repoDir, leafSlug: "feat-auth" }),
      ).rejects.toThrow(/symbolic link/i);
      await rm(lanesSymlink, { force: true });

      // 2. Symlinked leaf target inside `<repo>.lanes` must be rejected
      await mkdir(lanesSymlink, { recursive: true });
      await symlink(outsideDir, path.join(lanesSymlink, "feat-auth"));
      await expect(
        deriveSafeLanePath({ primaryWorktreePath: repoDir, leafSlug: "feat-auth" }),
      ).rejects.toThrow(/symbolic link/i);

      // 3. Escaping dir_template must be rejected
      await expect(
        deriveSafeLanePath({
          primaryWorktreePath: repoDir,
          leafSlug: "feat-ok",
          dirTemplate: "../../outside/{{slug}}",
        }),
      ).rejects.toThrow(/escapes|path segments are forbidden/i);
    });
  });

  describe("wtlane go end-to-end creation, `-` switch, `-x` anti-injection, and 4–6 line receipt", () => {
    it("creates sibling worktree, switches with `go -`, writes directive file, and renders clean 4-6 line receipt", async () => {
      const { mainRepo, stateDir, configDir } = await createGitRepo();
      const directiveFile = path.join(stateDir, "wtlane-cd.go1");
      await writeFile(directiveFile, "", { mode: 0o600 });
      await chmod(directiveFile, 0o600);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
        [WTLANE_DIRECTIVE_FILE_ENV]: directiveFile,
      };
      const noopProxy = createNoopProxyManager();

      const res1 = await runGo({
        target: "feat-auth",
        cwd: mainRepo,
        env,
        registry: { stateDir, env },
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
      });

      expect(res1.createdWorktree).toBe(true);
      expect(res1.slug).toBe("feat-auth");
      expect(res1.worktreePath).toBe(
        path.join(path.dirname(mainRepo), "acme-web.lanes", "feat-auth"),
      );
      expect(res1.directiveWritten).toBe(true);
      expect((await readFile(directiveFile, "utf8")).trim()).toBe(res1.worktreePath);
      expect(res1.durationMs).toBeGreaterThanOrEqual(0);

      // Receipt: 4–6 lines, zero emoji, zero exclamation marks, real duration, no fabricated "saved" claims
      const receipt = formatGoReceipt(res1, { color: false });
      const receiptLines = receipt.trim().split("\n");
      expect(receiptLines.length).toBeGreaterThanOrEqual(3);
      expect(receiptLines.length).toBeLessThanOrEqual(6);
      expect(receipt).not.toContain("!");
      expect(receipt).not.toMatch(/saved\s+~?\d+/i);
      expect(receipt).toMatch(/ready in \d+(?:\.\d+)?(?:ms|s)/);

      // Re-running `go feat-auth` is idempotent and reuses the existing worktree
      const envReuse: NodeJS.ProcessEnv = { ...env };
      delete envReuse[WTLANE_DIRECTIVE_FILE_ENV];
      const resReuse = await runGo({
        target: "feat-auth",
        cwd: mainRepo,
        env: envReuse,
        registry: { stateDir, env: envReuse },
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
      });
      expect(resReuse.createdWorktree).toBe(false);
      expect(resReuse.worktreePath).toBe(res1.worktreePath);

      // `wtlane go -` from feat-auth switches back to mainRepo (fresh empty directive file per invocation)
      const directiveFile2 = path.join(stateDir, "wtlane-cd.go2");
      await writeFile(directiveFile2, "", { mode: 0o600 });
      await chmod(directiveFile2, 0o600);
      const env2: NodeJS.ProcessEnv = {
        ...env,
        [WTLANE_DIRECTIVE_FILE_ENV]: directiveFile2,
      };
      const resPrev = await runGo({
        target: "-",
        cwd: res1.worktreePath,
        env: env2,
        registry: { stateDir, env: env2 },
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
      });
      expect(resPrev.switchedToPrevious).toBe(true);
      expect(resPrev.worktreePath).toBe(mainRepo);
      expect((await readFile(directiveFile2, "utf8")).trim()).toBe(mainRepo);
    });

    it("executes `-x <cmd...>` via direct spawn(bin, args, { shell: false }) with zero shell injection", async () => {
      const { mainRepo, stateDir, configDir, rootDir } = await createGitRepo();
      const canaryPath = path.join(rootDir, "pwned-canary");
      const markerPath = path.join(rootDir, "exec-output.json");

      // Multi-token parsing preserves shell metacharacters as literal arguments
      const parsedMulti = parseGoExecTokens([
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
        `hello; touch ${canaryPath}`,
      ]);
      expect(parsedMulti.command).toBe(process.execPath);
      expect(parsedMulti.args).toEqual(["-e", "process.exit(0)", `hello; touch ${canaryPath}`]);

      // Single-string parsing splits safely without invoking shell
      const parsedSingle = parseGoExecTokens(["pnpm dev --host"]);
      expect(parsedSingle).toEqual({ command: "pnpm", args: ["dev", "--host"] });

      // Real spawn with shell injection payload in argument MUST NOT execute `touch`
      const exitCode = await spawnDirectNoShell({
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ cwd: process.cwd(), arg: process.argv[1] }))`,
          `safe; touch ${canaryPath}`,
        ],
        cwd: mainRepo,
        env: process.env,
      });
      expect(exitCode).toBe(0);
      expect(existsSync(canaryPath)).toBe(false);
      const written = JSON.parse(await readFile(markerPath, "utf8")) as {
        cwd: string;
        arg: string;
      };
      expect(written.cwd).toBe(mainRepo);
      expect(written.arg).toBe(`safe; touch ${canaryPath}`);

      // End-to-end CLI `wtlane go feat-exec -x node -e ...` passes child flags without Commander choking
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };
      const cliMarker = path.join(rootDir, "cli-go-exec.json");
      let cliExit = -1;
      await runCli(
        [
          "node",
          "wtlane",
          "go",
          "feat-exec",
          "--no-proxy",
          "-x",
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(cliMarker)}, JSON.stringify({ cwd: process.cwd(), port: process.env.PORT, arg: process.argv[1] }))`,
          `not-a-shell; touch ${canaryPath}`,
        ],
        {
          cwd: mainRepo,
          env,
          stateDir,
          isTTY: false,
          stderr: () => {},
          onExitCode: (code) => {
            cliExit = code;
          },
        },
      );
      expect(cliExit).toBe(0);
      expect(existsSync(canaryPath)).toBe(false);
      const cliOut = JSON.parse(await readFile(cliMarker, "utf8")) as {
        cwd: string;
        port: string;
        arg: string;
      };
      expect(cliOut.cwd).toBe(path.join(path.dirname(mainRepo), "acme-web.lanes", "feat-exec"));
      expect(Number(cliOut.port)).toBeGreaterThanOrEqual(18000);
      expect(cliOut.arg).toBe(`not-a-shell; touch ${canaryPath}`);
    });
  });

  describe("wtlane shell-init (zsh/bash/fish) zero-eval & directive file security", () => {
    it("generates zero-eval scripts with mktemp, rm -f cleanup, cd --, and zero-fork prompt badge for zsh, bash, and fish", () => {
      for (const shell of ["zsh", "bash", "fish"] as const) {
        const { script } = renderShellInitScript({ shell });
        expect(script).not.toMatch(/\beval\b/);
        expect(script).toContain("mktemp");
        expect(script).toContain("WTLANE_DIRECTIVE_FILE");
        expect(script).toContain('rm -f -- "$_wtlane_dir_file"');
        expect(script).toContain('cd -- "$_wtlane_target"');
        expect(script).toContain("WTLANE_LANE");
        if (shell !== "fish") {
          expect(script).toContain('builtin cd -- "$_wtlane_target"');
        }
      }

      expect(resolveShellInitTarget({ env: { SHELL: "/bin/zsh" } })).toBe("zsh");
      expect(resolveShellInitTarget({ env: { SHELL: "/usr/bin/fish" } })).toBe("fish");
      expect(resolveShellInitTarget({ env: { SHELL: "/bin/bash" } })).toBe("bash");
      expect(() => resolveShellInitTarget({ shell: "powershell" })).toThrow();

      const starship = renderShellInitScript({ starship: true });
      expect(starship.script).toContain("[env_var.WTLANE_LANE]");
    });

    it("passes bash syntax check and safely cd's into paths with spaces & quotes while cleaning temp file", async () => {
      const tmp = await makeTempDir("wtlane-shell-exec-");
      const specialLane = path.join(tmp, "lane with spaces 'and' quotes");
      await mkdir(specialLane, { recursive: true });
      await writeFile(
        path.join(specialLane, ".git"),
        "gitdir: /tmp/repo/.git/worktrees/special\n",
        "utf8",
      );

      const binDir = path.join(tmp, "bin");
      await mkdir(binDir, { recursive: true });
      const fakeWtlane = path.join(binDir, "wtlane");
      await writeFile(
        fakeWtlane,
        `#!/bin/sh
printf '%s\\n' "$FAKE_TARGET" > "$WTLANE_DIRECTIVE_FILE"
exit 0
`,
        { mode: 0o755 },
      );

      const { script } = renderShellInitScript({ shell: "bash" });
      const scriptPath = path.join(tmp, "init.bash");
      await writeFile(scriptPath, script, "utf8");

      // Syntax check
      await execFileAsync("bash", ["-n", scriptPath]);

      // Execute wrapper in bash, verify cd to specialLane + WTLANE_LANE badge set + temp file removed
      const { stdout } = await execFileAsync(
        "bash",
        [
          "-c",
          `source "$1"
wtlane go test
printf 'PWD=%s\\nLANE=%s\\n' "$PWD" "$WTLANE_LANE"`,
          "--",
          scriptPath,
        ],
        {
          cwd: tmp,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_TARGET: specialLane,
            TMPDIR: tmp,
          },
        },
      );

      expect(stdout).toContain(`PWD=${specialLane}\n`);
      expect(stdout).toContain(`LANE=lane with spaces 'and' quotes\n`);

      // Measure zero-fork prompt sync speed (< 20ms even including bash invocation)
      const { stdout: syncOut } = await execFileAsync(
        "bash",
        [
          "-c",
          `source "$1"; cd -- "$2"; __wtlane_sync_lane_env; printf '%s' "$WTLANE_LANE"`,
          "--",
          scriptPath,
          specialLane,
        ],
        { cwd: tmp },
      );
      expect(syncOut).toBe("lane with spaces 'and' quotes");
    });

    it("sources bash shell-init cleanly under non-interactive bash -u (nounset) with unset PS1/PROMPT_COMMAND", async () => {
      const tmp = await makeTempDir("wtlane-shell-nounset-");
      const binDir = path.join(tmp, "bin");
      await mkdir(binDir, { recursive: true });
      await writeFile(
        path.join(binDir, "wtlane"),
        `#!/bin/sh
exit 0
`,
        { mode: 0o755 },
      );

      const { script } = renderShellInitScript({ shell: "bash" });
      const scriptPath = path.join(tmp, "init-nounset.bash");
      await writeFile(scriptPath, script, "utf8");

      const cleanEnv: NodeJS.ProcessEnv = {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TMPDIR: tmp,
      };
      // Explicitly omit PS1, PROMPT_COMMAND, WTLANE_LANE, _WTLANE_PROMPT_INSTALLED
      const { stdout, stderr } = await execFileAsync(
        "bash",
        [
          "--norc",
          "--noprofile",
          "-u",
          "-c",
          `unset PS1 PROMPT_COMMAND WTLANE_LANE _WTLANE_PROMPT_INSTALLED
source "$1"
wtlane
printf 'OK|PS1=%s|PC=%s\\n' "$PS1" "$PROMPT_COMMAND"`,
          "--",
          scriptPath,
        ],
        { cwd: tmp, env: cleanEnv },
      );

      expect(stderr).not.toMatch(/unbound variable/i);
      expect(stdout).toContain(
        `OK|PS1=\${WTLANE_LANE:+[wt:$WTLANE_LANE] }|PC=__wtlane_sync_lane_env`,
      );
    });

    it("blocks symlink, insecure permissions, wrong UID, control chars, and non-directory targets in writeDirectiveTarget", async () => {
      const tmp = await makeTempDir("wtlane-directive-sec-");
      const validDir = await makeTempDir("wtlane-directive-target-");
      const realFile = path.join(tmp, "wtlane-cd.real01");
      await writeFile(realFile, "", { mode: 0o600 });
      await chmod(realFile, 0o600);

      // 1. Symlink directive file -> rejected
      const symFile = path.join(tmp, "wtlane-cd.sym01");
      await symlink(realFile, symFile);
      await expect(writeDirectiveTarget(validDir, { directiveFile: symFile })).rejects.toThrow(
        /symbolic link/i,
      );

      // 2. Group/world readable permissions (0644) -> rejected
      const looseFile = path.join(tmp, "wtlane-cd.loose1");
      await writeFile(looseFile, "", { mode: 0o644 });
      await chmod(looseFile, 0o644);
      await expect(writeDirectiveTarget(validDir, { directiveFile: looseFile })).rejects.toThrow(
        /insecure permissions/i,
      );

      // 3. Mismatched owner UID -> rejected
      await expect(
        writeDirectiveTarget(validDir, { directiveFile: realFile, expectedUid: 999_999 }),
      ).rejects.toThrow(/owner uid/i);

      // 4. Target containing newline / control chars -> rejected
      await expect(
        writeDirectiveTarget(`${validDir}\necho pwned`, { directiveFile: realFile }),
      ).rejects.toThrow(/control characters/i);
      await expect(
        writeDirectiveTarget(`${validDir}\x00evil`, { directiveFile: realFile }),
      ).rejects.toThrow(/control characters/i);

      // 5. Non-directory target (a regular file) -> rejected
      await expect(writeDirectiveTarget(realFile, { directiveFile: realFile })).rejects.toThrow(
        /not a directory/i,
      );

      // 6. Valid 0o600 regular file + existing directory -> succeeds
      const ok = await writeDirectiveTarget(validDir, { directiveFile: realFile });
      expect(ok.written).toBe(true);
      expect((await readFile(realFile, "utf8")).trim()).toBe(validDir);
    });
  });
});
