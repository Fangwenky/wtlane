import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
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
import { HELP_PLUMBING_FOOTER, PLUMBING_HELP_ROWS } from "../../src/cli/help.js";
import {
  createPickerState,
  type PickerLaneItem,
  type PickerStdinLike,
  reducePickerKey,
  renderPickerLines,
  runInteractiveLanePicker,
  splitInputToKeys,
} from "../../src/cli/picker.js";
import { runCli } from "../../src/cli/program.js";
import {
  formatPrimaryDbSelfHealPrompt,
  isInteractiveTerminal,
  parseSelfHealKey,
  runUpWithPrimaryDbSelfHeal,
} from "../../src/cli/self-heal.js";
import {
  renderShellInitScript,
  WTLANE_DIRECTIVE_FILE_ENV,
  writeDirectiveTarget,
} from "../../src/cli/shell-init.js";
import { parseGlobalConfig } from "../../src/config/global-schema.js";
import {
  applyFrameworkPortPassthrough,
  resolveFrameworkPortPassthrough,
} from "../../src/core/framework-port.js";
import {
  deriveSafeLanePath,
  readLastLaneHistory,
  runGo,
  spawnDirectNoShell,
  validateLaneBranchName,
} from "../../src/core/go.js";
import { runUp } from "../../src/core/orchestrator.js";
import {
  formatPrPreviewReceipt,
  inspectOriginRemote,
  parsePrTarget,
  runPr,
} from "../../src/core/pr.js";
import { PrimaryFuseError } from "../../src/core/primary-fuse.js";
import { listGitWorktrees } from "../../src/core/worktree.js";
import { isSafeLocalLaneUrl } from "../../src/ui/open-browser.js";
import { sanitizeTerminalText } from "../../src/utils/terminal.js";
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

async function createRepoWithOriginAndPr(prNumber: number): Promise<{
  rootDir: string;
  originRepo: string;
  mainRepo: string;
  stateDir: string;
  configDir: string;
}> {
  const rootDir = await makeTempDir("wtlane-r1-pr-");
  const originRepo = path.join(rootDir, "origin.git");
  const mainRepo = path.join(rootDir, "app");
  const stateDir = path.join(rootDir, "state");
  const configDir = path.join(rootDir, "config");
  await mkdir(originRepo, { recursive: true });
  await mkdir(mainRepo, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(configDir, { recursive: true });

  await git(originRepo, ["init", "--bare", "-b", "main"]);
  await git(mainRepo, ["init", "-b", "main"]);
  await git(mainRepo, ["config", "user.name", "Test"]);
  await git(mainRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(mainRepo, "README.md"), "# app\n", "utf8");
  await writeFile(
    path.join(mainRepo, "wtlane.toml"),
    `version = 1

[project]
name = "app"

[ports]
pool = [19100, 19999]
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
  await git(mainRepo, ["commit", "-m", "init"]);
  await git(mainRepo, ["remote", "add", "origin", originRepo]);
  await git(mainRepo, ["push", "-u", "origin", "main"]);

  await git(mainRepo, ["checkout", "-b", "pr-src"]);
  await writeFile(path.join(mainRepo, "feature.txt"), "v1\n", "utf8");
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", "pr v1"]);
  await git(mainRepo, ["push", "origin", `HEAD:refs/pull/${prNumber}/head`]);
  await git(mainRepo, ["checkout", "main"]);
  await git(mainRepo, ["branch", "-D", "pr-src"]);

  return { rootDir, originRepo, mainRepo, stateDir, configDir };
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
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M2 Reviewer Round 1 Regressions (4 P0 + 11 P1 + 6 P2)", () => {
  describe("P0-1: go -x enforces Primary-State Fuse & strips WTLANE_DIRECTIVE_FILE from children", () => {
    it("blocks `wtlane go --no-up -x` when host env leaks primary DATABASE_URL and strips WTLANE_DIRECTIVE_FILE on valid execution", async () => {
      const { rootDir, mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(11);
      const directiveFile = path.join(stateDir, "wtlane-cd.p01");
      await writeFile(directiveFile, "", { mode: 0o600 });
      await chmod(directiveFile, 0o600);

      // 1. Create and initialize a lane normally, verify child NEVER sees WTLANE_DIRECTIVE_FILE
      const envOutFile = path.join(rootDir, "child-env.json");
      let exitCode = -1;
      const envWithDirective: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
        [WTLANE_DIRECTIVE_FILE_ENV]: directiveFile,
      };

      await runCli(
        [
          "node",
          "wtlane",
          "go",
          "feat-safe-child",
          "--no-proxy",
          "-x",
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(envOutFile)}, JSON.stringify({ hasDirective: Object.hasOwn(process.env, "WTLANE_DIRECTIVE_FILE") }))`,
        ],
        {
          cwd: mainRepo,
          env: envWithDirective,
          stateDir,
          isTTY: false,
          stderr: () => {},
          onExitCode: (code) => {
            exitCode = code;
          },
        },
      );
      expect(exitCode).toBe(0);
      const childReport = JSON.parse(await readFile(envOutFile, "utf8")) as {
        hasDirective: boolean;
      };
      expect(childReport.hasDirective).toBe(false);

      // 2. Host DATABASE_URL matching primary .env must trip Primary-State Fuse on `go --no-up -x`
      await writeFile(
        path.join(mainRepo, ".env"),
        "DATABASE_URL=postgres://app:secret@127.0.0.1:5432/acme_primary\n",
        "utf8",
      );
      const canary = path.join(rootDir, "should-not-run");
      let fuseStderr = "";
      let fuseExit = 0;
      await runCli(
        [
          "node",
          "wtlane",
          "go",
          "feat-safe-child",
          "--no-up",
          "-x",
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(canary)}, "ran")`,
        ],
        {
          cwd: mainRepo,
          env: {
            ...process.env,
            WTLANE_STATE_DIR: stateDir,
            WTLANE_CONFIG_DIR: configDir,
            DATABASE_URL: "postgres://app:secret@127.0.0.1:5432/acme_primary",
          },
          stateDir,
          isTTY: false,
          stderr: (m) => {
            fuseStderr += m;
          },
          onExitCode: (code) => {
            fuseExit = code;
          },
        },
      );
      expect(fuseExit).not.toBe(0);
      expect(fuseStderr).toMatch(/Primary database safety fuse/i);
      expect(existsSync(canary)).toBe(false);
    });
  });

  describe("P0-2: wtlane pr <n> --done strictly refuses non-PR branches and detached HEAD", () => {
    it("refuses to delete a user worktree at pr-<n> path checked out on an unrelated branch or detached HEAD without calling runDown", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(55);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };
      const lanesDir = path.join(path.dirname(mainRepo), "app.lanes");
      const collidingPath = path.join(lanesDir, "pr-55");
      await mkdir(lanesDir, { recursive: true });
      await git(mainRepo, ["worktree", "add", "-b", "feat/user-important", collidingPath]);

      let downCalls = 0;
      await expect(
        runPr({
          target: "55",
          cwd: mainRepo,
          env,
          registry: { stateDir, env },
          done: true,
          downRunner: async () => {
            downCalls += 1;
            throw new Error("downRunner must NOT be called");
          },
        }),
      ).rejects.toThrow(/instead of "wtlane-pr-55"/);
      expect(downCalls).toBe(0);
      expect(existsSync(collidingPath)).toBe(true);

      // Detached HEAD at the same path must ALSO be refused
      await git(collidingPath, ["checkout", "--detach", "HEAD"]);
      await expect(
        runPr({
          target: "55",
          cwd: mainRepo,
          env,
          registry: { stateDir, env },
          done: true,
          downRunner: async () => {
            downCalls += 1;
            throw new Error("downRunner must NOT be called");
          },
        }),
      ).rejects.toThrow(/detached HEAD/);
      expect(downCalls).toBe(0);
      expect(existsSync(collidingPath)).toBe(true);
    });
  });

  describe("P0-3: writeDirectiveTarget never truncates sensitive 0600 files & blocks C1 controls", () => {
    it("refuses non-tmpdir 0600 sensitive file and non-empty tmpdir file WITHOUT truncating original bytes", async () => {
      const validDir = await makeTempDir("wtlane-p03-target-");
      const fakeHome = await makeTempDir("wtlane-p03-home-");
      const fakeKeyPath = path.join(fakeHome, "id_rsa");
      const secretBody = "-----BEGIN OPENSSH PRIVATE KEY-----\nDO-NOT-TRUNCATE\n";
      await writeFile(fakeKeyPath, secretBody, { mode: 0o600 });
      await chmod(fakeKeyPath, 0o600);

      // 1. Sensitive file outside tmpdir with wrong basename -> rejected, content 100% intact
      await expect(
        writeDirectiveTarget(validDir, {
          directiveFile: fakeKeyPath,
          allowedTempDirs: [validDir],
        }),
      ).rejects.toThrow(/filename must match|outside allowed temporary directories/i);
      expect(await readFile(fakeKeyPath, "utf8")).toBe(secretBody);

      // 2. Non-empty 0600 file EVEN WITH matching `wtlane-cd.*` name inside tmpdir -> rejected & NOT truncated!
      const nonEmptyInTmp = path.join(validDir, "wtlane-cd.nonempty");
      await writeFile(nonEmptyInTmp, secretBody, { mode: 0o600 });
      await chmod(nonEmptyInTmp, 0o600);
      await expect(
        writeDirectiveTarget(validDir, { directiveFile: nonEmptyInTmp }),
      ).rejects.toThrow(/must be empty/i);
      expect(await readFile(nonEmptyInTmp, "utf8")).toBe(secretBody);

      // 3. Relative path rejected
      await expect(
        writeDirectiveTarget(validDir, { directiveFile: "wtlane-cd.rel" }),
      ).rejects.toThrow(/must be absolute/i);

      // 4. C1 control characters (`0x80-0x9f`, e.g. 0x9b CSI) rejected
      const emptyValid = path.join(validDir, "wtlane-cd.valid01");
      await writeFile(emptyValid, "", { mode: 0o600 });
      await chmod(emptyValid, 0o600);
      await expect(
        writeDirectiveTarget(`${validDir}\x9b31m`, { directiveFile: emptyValid }),
      ).rejects.toThrow(/control characters/i);
      expect(await readFile(emptyValid, "utf8")).toBe("");
    });
  });

  describe("P0-4, P1-1, P1-2, P2-6: shell-init Fish scope, signal hygiene, $? preservation, Zsh psvar[1], submodule safety", () => {
    it("fixes Fish read scope & cd exit code, Zsh always+psvar[1], Bash trap/set-e/$?/submodule safety", async () => {
      const fish = renderShellInitScript({ shell: "fish" }).script;
      expect(fish).not.toMatch(/\beval\b/);
      // P0-4: No `read -l _wtlane_target` block-shadowing; propagates cd failure
      expect(fish).toContain('read _wtlane_target < "$_wtlane_dir_file"');
      expect(fish).not.toContain("read -l _wtlane_target");
      expect(fish).toContain('cd -- "$_wtlane_target"; or return $status');
      // P1-1: Fish signal cleanup registered and uninstalled
      expect(fish).toContain("--on-signal SIGINT --on-signal SIGTERM");
      expect(fish).toContain("functions -e __wtlane_sig_cleanup");

      const zsh = renderShellInitScript({ shell: "zsh" }).script;
      expect(zsh).not.toMatch(/\beval\b/);
      // P1-1: Zsh always block
      expect(zsh).toContain("} always {");
      // P1-2: Zsh psvar[1], no PROMPT_SUBST, no exported install guard
      expect(zsh).toContain('psvar[1]="$_lane"');
      expect(zsh).toContain("%(1V.[wt:%1v] .)");
      expect(zsh).not.toContain("PROMPT_SUBST");
      expect(zsh).not.toContain("export WTLANE_PROMPT_INSTALLED");

      const bash = renderShellInitScript({ shell: "bash" }).script;
      expect(bash).not.toMatch(/\beval\b/);
      expect(bash).not.toContain("export WTLANE_PROMPT_INSTALLED");
      expect(bash).toContain("local _wtlane_prev_rc=$?");

      // Execute Bash script in real bash: verify $? preserved, user INT trap untouched, submodule ignored, worktree recognized, set -e safe
      const tmp = await makeTempDir("wtlane-r1-bash-");
      const scriptPath = path.join(tmp, "init.bash");
      await writeFile(scriptPath, bash, "utf8");

      const wtDir = path.join(tmp, "lane-alpha");
      const submodDir = path.join(tmp, "submod-beta");
      await mkdir(wtDir, { recursive: true });
      await mkdir(submodDir, { recursive: true });
      await writeFile(
        path.join(wtDir, ".git"),
        "gitdir: /repo/.git/worktrees/lane-alpha\n",
        "utf8",
      );
      await writeFile(
        path.join(submodDir, ".git"),
        "gitdir: ../.git/modules/submod-beta\n",
        "utf8",
      );

      const { stdout } = await execFileAsync(
        "bash",
        [
          "-c",
          `set -e
trap 'echo USER_INT_TRAP' INT
PROMPT_COMMAND="true; __wtlane_sync_lane_env"
source "$1"
# Dedup check: __wtlane_sync_lane_env must appear only once in PROMPT_COMMAND
count=$(printf '%s' "$PROMPT_COMMAND" | grep -o '__wtlane_sync_lane_env' | wc -l | tr -d ' ')
# Preserve $? across __wtlane_sync_lane_env
(exit 42) || __wtlane_sync_lane_env || rc=$?
cd -- "$2"
__wtlane_sync_lane_env
wt_lane="\${WTLANE_LANE:-}"
cd -- "$3"
__wtlane_sync_lane_env
sub_lane="\${WTLANE_LANE:-}"
int_trap="$(trap -p INT)"
printf 'COUNT=%s\\nRC=%s\\nWT=%s\\nSUB=%s\\nTRAP=%s\\n' "$count" "$rc" "$wt_lane" "$sub_lane" "$int_trap"`,
          "--",
          scriptPath,
          wtDir,
          submodDir,
        ],
        { cwd: tmp },
      );

      expect(stdout).toContain("COUNT=1\n");
      expect(stdout).toContain("RC=42\n");
      expect(stdout).toContain("WT=lane-alpha\n");
      expect(stdout).toContain("SUB=\n");
      expect(stdout).toContain("USER_INT_TRAP");
    });
  });

  describe("P1-3, P1-4, P1-7, P2-4: go.ts path guards, rollback on up failure, signal exit code, refs/ rejection", () => {
    it("blocks intermediate symlinks, primary worktree nesting, invalid dir_template, and refs/ branch prefix", async () => {
      const root = await makeTempDir("wtlane-r1-go-path-");
      const primary = path.join(root, "repo");
      const outside = await makeTempDir("wtlane-r1-outside-");
      await mkdir(primary, { recursive: true });

      // P2-4: reject refs/ prefix
      expect(() => validateLaneBranchName("refs/heads/main")).toThrow();

      // P1-3: schema rejects absolute path, .., and missing {{slug}}
      expect(() => parseGlobalConfig('[lanes]\ndir_template = "/tmp/lanes/{{slug}}"\n')).toThrow();
      expect(() => parseGlobalConfig('[lanes]\ndir_template = "../escape/{{slug}}"\n')).toThrow();
      expect(() => parseGlobalConfig('[lanes]\ndir_template = "static-dir"\n')).toThrow();
      expect(
        parseGlobalConfig('[lanes]\ndir_template = "{{repo}}.lanes/{{slug}}"\n').lanes
          ?.dir_template,
      ).toBe("{{repo}}.lanes/{{slug}}");

      // P1-3: intermediate symlink inside nested template rejected
      const groupDir = path.join(root, "group");
      await mkdir(groupDir, { recursive: true });
      await symlink(outside, path.join(groupDir, "nested"));
      await expect(
        deriveSafeLanePath({
          primaryWorktreePath: primary,
          leafSlug: "feat-x",
          dirTemplate: "group/nested/{{slug}}",
        }),
      ).rejects.toThrow(/symbolic link/i);

      // P1-3: nesting inside primary worktree rejected
      await expect(
        deriveSafeLanePath({
          primaryWorktreePath: primary,
          leafSlug: "feat-x",
          dirTemplate: "{{repo}}/sub/{{slug}}",
        }),
      ).rejects.toThrow(/primary worktree/i);
    });

    it("rolls back newly created worktree and branch when runUp fails, while preserving pre-existing branches", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(21);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };

      // 1. Brand-new branch + worktree -> both rolled back on runUp failure
      await expect(
        runGo({
          target: "feat-rollback-new",
          cwd: mainRepo,
          env,
          registry: { stateDir, env },
          upRunner: async () => {
            throw new Error("simulated up failure");
          },
        }),
      ).rejects.toThrow("simulated up failure");

      const wtsAfter1 = await listGitWorktrees(mainRepo);
      expect(wtsAfter1.map((w) => w.path)).toEqual([mainRepo]);
      expect(await git(mainRepo, ["branch", "--list", "feat-rollback-new"])).toBe("");

      // 2. Pre-existing local branch -> worktree rolled back, pre-existing branch PRESERVED
      await git(mainRepo, ["branch", "feat-existing-keep"]);
      await expect(
        runGo({
          target: "feat-existing-keep",
          cwd: mainRepo,
          env,
          registry: { stateDir, env },
          upRunner: async () => {
            throw new Error("simulated up failure 2");
          },
        }),
      ).rejects.toThrow("simulated up failure 2");

      expect((await listGitWorktrees(mainRepo)).map((w) => w.path)).toEqual([mainRepo]);
      expect(await git(mainRepo, ["branch", "--list", "feat-existing-keep"])).toContain(
        "feat-existing-keep",
      );
    });

    it("maps signal-terminated child exit codes to 128 + signal number in spawnDirectNoShell", async () => {
      const tmp = await makeTempDir("wtlane-r1-sig-");
      const code = await spawnDirectNoShell({
        command: process.execPath,
        args: ["-e", 'process.kill(process.pid, "SIGTERM")'],
        cwd: tmp,
        env: process.env,
      });
      expect(code).toBe(128 + os.constants.signals.SIGTERM);
    });
  });

  describe("P1-5, P1-6, P1-10, P2-5: pr.ts dirty check before down, force-push update, ANSI sanitization, remote & URL checks", () => {
    it("aborts --done on dirty PR worktree BEFORE calling runDown, updates clean PR worktree on force-push, and warns on dirty PR reuse", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(66);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };
      const noopProxy = createNoopProxyManager();

      const preview1 = await runPr({
        target: "66",
        cwd: mainRepo,
        env,
        registry: { stateDir, env },
        ghFetcher: async () => ({
          title: "Fix \x1b]52;c;ZXZpbA==\x07\x1b[31mbug\x9b2J",
          author: "alice\x1b[31m",
          headRefName: "alice/fix\x07",
          source: "gh",
        }),
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
      });
      expect(preview1.mode).toBe("preview");
      if (preview1.mode !== "preview") throw new Error("expected preview");

      // P1-10: PR metadata and formatted receipt stripped of OSC 52 / CSI / C1
      const receipt = formatPrPreviewReceipt(preview1, { color: false });
      expect(receipt).not.toContain("\x1b");
      expect(receipt).not.toContain("\x9b");
      expect(receipt).toContain("Fix bug");
      expect(receipt).toContain("@alice");

      // Push a force-pushed v2 commit to refs/pull/66/head on origin
      await git(mainRepo, ["checkout", "-b", "pr-src-v2"]);
      await writeFile(path.join(mainRepo, "feature.txt"), "v2-force-pushed\n", "utf8");
      await git(mainRepo, ["add", "."]);
      await git(mainRepo, ["commit", "-m", "pr v2"]);
      await git(mainRepo, ["push", "--force", "origin", "HEAD:refs/pull/66/head"]);
      await git(mainRepo, ["checkout", "main"]);
      await git(mainRepo, ["branch", "-D", "pr-src-v2"]);

      // P1-6: Re-running `wtlane pr 66` on clean worktree updates it to v2-force-pushed!
      const preview2 = await runPr({
        target: "66",
        cwd: mainRepo,
        env,
        registry: { stateDir, env },
        ghFetcher: async () => null,
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
      });
      expect(preview2.mode).toBe("preview");
      if (preview2.mode !== "preview") throw new Error("expected preview");
      expect(preview2.updatedExistingWorktree).toBe(true);
      expect((await readFile(path.join(preview2.worktreePath, "feature.txt"), "utf8")).trim()).toBe(
        "v2-force-pushed",
      );

      // Make PR worktree dirty
      await writeFile(path.join(preview2.worktreePath, "uncommitted.txt"), "dirty\n", "utf8");

      // P1-6: Re-running on dirty worktree emits explicit warning instead of overwriting
      const previewDirty = await runPr({
        target: "66",
        cwd: mainRepo,
        env,
        registry: { stateDir, env },
        ghFetcher: async () => null,
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
      });
      expect(previewDirty.warnings.some((w) => /uncommitted changes/i.test(w))).toBe(true);

      // P1-5: `--done` without `--force` on dirty worktree MUST throw DIRTY_WORKTREE with 0 downRunner calls
      let downCalls = 0;
      await expect(
        runPr({
          target: "66",
          cwd: mainRepo,
          env,
          registry: { stateDir, env },
          done: true,
          downRunner: async () => {
            downCalls += 1;
            throw new Error("downRunner must NOT be called on dirty worktree");
          },
        }),
      ).rejects.toThrow(/uncommitted changes/i);
      expect(downCalls).toBe(0);

      // P2-5: `--done --force` from INSIDE the PR worktree writes primaryWorktreePath to directive file & cleans last-lane.json
      const doneDirFile = path.join(stateDir, "wtlane-cd.prdone");
      await writeFile(doneDirFile, "", { mode: 0o600 });
      await chmod(doneDirFile, 0o600);
      const doneRes = await runPr({
        target: "66",
        cwd: preview2.worktreePath,
        env: { ...env, [WTLANE_DIRECTIVE_FILE_ENV]: doneDirFile },
        registry: { stateDir, env },
        done: true,
        force: true,
      });
      expect(doneRes.mode).toBe("done");
      if (doneRes.mode !== "done") throw new Error("expected done");
      expect(doneRes.directiveWritten).toBe(true);
      expect((await readFile(doneDirFile, "utf8")).trim()).toBe(mainRepo);

      const historyAfter = await readLastLaneHistory({ stateDir, env });
      const repoRec = Object.values(historyAfter.repos)[0];
      expect(repoRec?.current).toBe(mainRepo);
      expect(repoRec?.previous).toBeUndefined();
    });

    it("supports credentialed HTTPS / port SSH GitHub remotes, #142 hint, and custom proxy domains in open-browser", () => {
      expect(inspectOriginRemote("https://user:ghp_token@github.com/Acme/Web.git")).toEqual({
        kind: "github",
        owner: "acme",
        repo: "web",
      });
      expect(inspectOriginRemote("ssh://git@ssh.github.com:443/Acme/Web.git")).toEqual({
        kind: "github",
        owner: "acme",
        repo: "web",
      });
      expect(() => parsePrTarget("#142")).toThrow(/without "#"/);

      expect(
        isSafeLocalLaneUrl("http://pr-42.local.test:1355/", { allowedDomains: ["local.test"] }),
      ).toBe(true);
      expect(isSafeLocalLaneUrl("http://pr-42.localhost:1355/path?ok=1")).toBe(true);
      expect(isSafeLocalLaneUrl("http://evil.com:1355/", { allowedDomains: ["local.test"] })).toBe(
        false,
      );
    });
  });

  describe("P1-8, P1-9, P1-10, P2-1, P2-2: self-heal sidecar safety, Space rejection, EOF recovery, picker CSI & sanitization", () => {
    it("rejects space/Tab in parseSelfHealKey, treats EOF as no, refuses to self-heal existing sidecar, and strips ANSI in prompt", async () => {
      expect(parseSelfHealKey(" ")).toBeNull();
      expect(parseSelfHealKey("\t")).toBeNull();
      expect(parseSelfHealKey("   ")).toBeNull();
      expect(parseSelfHealKey("\x04")).toBe("no");
      expect(parseSelfHealKey("\r")).toBe("yes");
      expect(parseSelfHealKey("y")).toBe("yes");

      // P2-2: Case-insensitive CI / WTLANE_NON_INTERACTIVE
      expect(isInteractiveTerminal({ isTTY: true, env: { CI: "TRUE" } })).toBe(false);
      expect(isInteractiveTerminal({ isTTY: true, env: { WTLANE_NON_INTERACTIVE: "true" } })).toBe(
        false,
      );

      // P1-8: PrimaryFuseError with configSource === "sidecar" MUST NOT invoke promptFn or overwrite sidecar
      const sidecarErr = new PrimaryFuseError(
        [
          {
            kind: "postgres",
            candidateKey: "DATABASE_URL",
            primaryKey: "DATABASE_URL",
            target: "postgres://127.0.0.1:5432/prod\x1b]52;c;abc\x07",
            message: "primary",
          },
        ],
        "hint",
        ["wtlane init --global --auto-isolate"],
        "sidecar",
      );
      let prompted = false;
      await expect(
        runUpWithPrimaryDbSelfHeal(
          {},
          {
            isTTY: true,
            env: {},
            upRunner: async () => {
              throw sidecarErr;
            },
            promptFn: async () => {
              prompted = true;
              return "yes";
            },
          },
        ),
      ).rejects.toBe(sidecarErr);
      expect(prompted).toBe(false);

      // P1-10: prompt text strips OSC 52
      const prompt = formatPrimaryDbSelfHealPrompt("feat\x1b[31m-x", sidecarErr, false);
      expect(prompt).not.toContain("\x1b");
      expect(prompt).toContain("feat-x");
    });

    it("restores raw mode & cursor on stdin EOF in picker, consumes 4+ byte CSI, distinguishes Alt+key from Esc, and sanitizes/truncates lines", async () => {
      // P2-1: CSI Delete / PageUp / SGR mouse consumed as single tokens (zero residual chars in filter!)
      expect(splitInputToKeys("\x1b[3~\x1b[5~\x1b[<64;10;20M\x1bb")).toEqual([
        "\x1b[3~",
        "\x1b[5~",
        "\x1b[<64;10;20M",
        "\x1bb",
      ]);
      expect(splitInputToKeys("\x1b")).toEqual(["\x1b"]);

      const maliciousItem: PickerLaneItem = {
        workspaceId: "a".repeat(64),
        slug: "lane\x1b]52;c;ZXZpbA==\x07-ok",
        branch: "branch\x9b31m",
        worktreePath: "/tmp/very-long-worktree-path",
        isPrimary: false,
        isCurrent: true,
        status: "crashed",
        primaryPort: 17000,
        routeHost: "evil\x1b[31m.localhost",
        tag: "PR #1\x1b[2J",
      };

      let state = createPickerState("repo\x1b]0;pwn\x07", [maliciousItem]);
      // Alt+b (`\x1bb`) must NOT cancel and must NOT pollute filter; Delete (`\x1b[3~`) must NOT append `~`
      for (const key of splitInputToKeys("\x1b[3~\x1b[<64;10;20M\x1bb")) {
        state = reducePickerKey(state, key);
      }
      expect(state.done).toBe(false);
      expect(state.filter).toBe("");

      // P1-10 & P2-1: Rendered lines have zero OSC/C1 injection and respect width truncation
      const rendered = renderPickerLines(state, { color: false, width: 45 });
      for (const line of rendered) {
        expect(line).not.toContain("\x1b");
        expect(line).not.toContain("\x9b");
        expect(line.length).toBeLessThanOrEqual(45);
      }
      expect(sanitizeTerminalText("\x1b]52;c;abc\x07\x9b31mhello\x85")).toBe("hello");

      // P1-9: Stdin EOF cleanly restores raw mode and cursor
      const stdin = new MockTtyStdin();
      let stderr = "";
      const p = runInteractiveLanePicker({
        stdin,
        isTTY: true,
        env: { ...process.env, NO_COLOR: "1" },
        writeStderr: (c) => {
          stderr += c;
        },
        itemsOverride: [maliciousItem],
        repoNameOverride: "repo",
      });
      stdin.emit("end");
      const res = await p;
      expect(res.outcome).toEqual({ kind: "cancel" });
      expect(stdin.rawModeHistory).toEqual([true, false]);
      expect(stdin.paused).toBe(true);
      expect(stderr).toContain("\x1b[?25h");
    });
  });

  describe("P1-11, P2-3, P2-6: framework-port edge cases & dynamic help footer", () => {
    it("handles npm exec --, npm start, python3.12, uv run --with, --service, Django --ipv6, --help skip, and preserves existing PORT", async () => {
      const ports = { web: 17100, api: 17101 };

      // P1-11: npm exec inserts `--` before injected port args
      const npmExec = resolveFrameworkPortPassthrough({
        command: "npm",
        args: ["exec", "vite"],
        ports,
      });
      expect(npmExec.args).toEqual(["exec", "vite", "--", "--port", "17100", "--strictPort"]);

      // P1-11: existing host PORT in childEnv is NOT overwritten
      const keepPort = resolveFrameworkPortPassthrough({
        command: "go",
        args: ["run", "."],
        ports,
        existingEnv: { PORT: "4000" },
      });
      expect(keepPort.extraEnv).toEqual({});

      // P1-11: framework-specific env VITE_PORT in existingEnv prevents overriding CLI args
      const keepViteEnv = resolveFrameworkPortPassthrough({
        command: "vite",
        args: [],
        ports,
        existingEnv: { VITE_PORT: "5555" },
      });
      expect(keepViteEnv.injected).toBe(false);

      // P2-6: --service api picks port 17101
      const svcApi = resolveFrameworkPortPassthrough({
        command: "uvicorn",
        args: ["app:app"],
        ports,
        serviceName: "api",
      });
      expect(svcApi.args).toEqual(["app:app", "--port", "17101"]);

      // P2-6: python3.12 & uv run --with
      const py312 = resolveFrameworkPortPassthrough({
        command: "python3.12",
        args: ["-m", "uvicorn", "main:app"],
        ports,
      });
      expect(py312.args).toEqual(["-m", "uvicorn", "main:app", "--port", "17100"]);

      const uvRun = resolveFrameworkPortPassthrough({
        command: "uv",
        args: ["run", "--with", "uvicorn", "uvicorn", "main:app"],
        ports,
      });
      expect(uvRun.args).toEqual([
        "run",
        "--with",
        "uvicorn",
        "uvicorn",
        "main:app",
        "--port",
        "17100",
      ]);

      // P2-6: Django --ipv6 binds [::1]:<port>
      const djangoV6 = resolveFrameworkPortPassthrough({
        command: "python3",
        args: ["manage.py", "runserver", "--ipv6"],
        ports,
      });
      expect(djangoV6.args).toEqual(["manage.py", "runserver", "--ipv6", "[::1]:17100"]);

      // P2-6: --help / --version skipped cleanly
      const helpSkip = resolveFrameworkPortPassthrough({
        command: "vite",
        args: ["--help"],
        ports,
      });
      expect(helpSkip.injected).toBe(false);
      expect(helpSkip.args).toEqual(["--help"]);

      // P2-6: npm start inspects package.json#scripts.start
      const pkgDir = await makeTempDir("wtlane-r1-npm-start-");
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ scripts: { start: "next start" } }),
        "utf8",
      );
      const npmStart = await applyFrameworkPortPassthrough({
        command: "npm",
        args: ["start"],
        ports,
        cwd: pkgDir,
      });
      expect(npmStart.args).toEqual(["start", "--", "--port", "17100"]);

      // P2-3: dynamic HELP_PLUMBING_FOOTER matches actual PLUMBING_HELP_ROWS count
      expect(HELP_PLUMBING_FOOTER).toBe(
        `Run wtlane --help --all for ${PLUMBING_HELP_ROWS.length} plumbing commands`,
      );
    });
  });
});
