import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/program.js";
import { parseSelfHealKey, runUpWithPrimaryDbSelfHeal } from "../../src/cli/self-heal.js";
import { renderShellInitScript, WTLANE_DIRECTIVE_FILE_ENV } from "../../src/cli/shell-init.js";
import { runBootstrap } from "../../src/core/bootstrap.js";
import { resolveFrameworkPortPassthrough } from "../../src/core/framework-port.js";
import { runGo } from "../../src/core/go.js";
import { prepareExecContext, runUp } from "../../src/core/orchestrator.js";
import { runPr } from "../../src/core/pr.js";
import { PrimaryFuseError } from "../../src/core/primary-fuse.js";
import { runTrust } from "../../src/core/trust.js";
import { listGitWorktrees } from "../../src/core/worktree.js";
import {
  defaultLifecycleCommandRunner,
  executeDriverLifecycleCommand,
} from "../../src/drivers/lifecycle-cmd.js";
import {
  openBrowserSafely,
  openLocalLaneUrlSafely,
  UiUrlSecurityError,
} from "../../src/ui/open-browser.js";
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
  const rootDir = await makeTempDir("wtlane-r2-pr-");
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

[proxy]
mode = "off"
`,
    "utf8",
  );
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", "init"]);
  await git(mainRepo, ["remote", "add", "origin", originRepo]);
  await git(mainRepo, ["push", "-u", "origin", "main"]);

  await git(mainRepo, ["checkout", "-b", `pr-src-${prNumber}`]);
  await writeFile(path.join(mainRepo, "pr.txt"), `pr ${prNumber}\n`, "utf8");
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", `PR ${prNumber}`]);
  await git(mainRepo, ["push", "origin", `HEAD:refs/pull/${prNumber}/head`]);
  await git(mainRepo, ["checkout", "main"]);
  await git(mainRepo, ["branch", "-D", `pr-src-${prNumber}`]);

  return { rootDir, originRepo, mainRepo, stateDir, configDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Reviewer Round 2 regressions", () => {
  describe("P1-1: PR preview --open strictly trusts global proxy.domain only", () => {
    it("refuses to open an untrusted domain from a malicious PR wtlane.toml", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(77);
      let browserOpenedUrl: string | null = null;

      await expect(
        runPr({
          target: "77",
          cwd: mainRepo,
          configDir,
          registry: { stateDir },
          open: true,
          ghFetcher: async () => ({ title: "Untrusted PR", source: "gh" }),
          upRunner: async (upOpts) => {
            const base = await runUp({
              ...upOpts,
              proxyManager: createNoopProxyManager(),
            });
            return {
              ...base,
              routes: {
                web: {
                  name: "web",
                  service: "web",
                  port: base.ports.web ?? 19100,
                  path: "/",
                  subdomain: "pr-77",
                  hostname: "pr-77.evil.com",
                  host: "pr-77.evil.com:1355",
                  protocol: "http",
                  proxyPort: 1355,
                  proxyMode: "builtin",
                  url: "http://pr-77.evil.com:1355/",
                },
              },
            };
          },
          openBrowserFn: async (url) => {
            browserOpenedUrl = url;
            return { opened: true, command: "open" };
          },
        }),
      ).rejects.toThrow(UiUrlSecurityError);

      expect(browserOpenedUrl).toBeNull();
    });

    it("allows opening a route matching the user's trusted global proxy.domain", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(78);
      await writeFile(
        path.join(configDir, "config.toml"),
        `[proxy]\ndomain = "dev.local"\n`,
        "utf8",
      );

      let browserOpenedUrl: string | null = null;
      const result = await runPr({
        target: "78",
        cwd: mainRepo,
        configDir,
        registry: { stateDir },
        open: true,
        ghFetcher: async () => ({ title: "Trusted local domain PR", source: "gh" }),
        upRunner: async (upOpts) => {
          const base = await runUp({
            ...upOpts,
            proxyManager: createNoopProxyManager(),
          });
          return {
            ...base,
            routes: {
              web: {
                name: "web",
                service: "web",
                port: base.ports.web ?? 19100,
                path: "/",
                subdomain: "pr-78",
                hostname: "pr-78.dev.local",
                host: "pr-78.dev.local:1355",
                protocol: "http",
                proxyPort: 1355,
                proxyMode: "builtin",
                url: "http://pr-78.dev.local:1355/",
              },
            },
          };
        },
        openBrowserFn: async (url) => {
          browserOpenedUrl = url;
          return { opened: true, command: "open" };
        },
      });

      expect(result.mode).toBe("preview");
      if (result.mode === "preview") {
        expect(result.opened).toBe(true);
      }
      expect(browserOpenedUrl).toBe("http://pr-78.dev.local:1355/");
    });
  });

  describe("P1-2: WTLANE_DIRECTIVE_FILE is stripped from all child subprocesses", () => {
    it("strips WTLANE_DIRECTIVE_FILE in lifecycle commands (default runner and injected runner)", async () => {
      const dir = await makeTempDir("wtlane-r2-lifecycle-");
      const directivePath = path.join(dir, "wtlane-cd.secret");
      const poisonedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        [WTLANE_DIRECTIVE_FILE_ENV]: directivePath,
      };

      const defaultRes = await defaultLifecycleCommandRunner({
        command: `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.env.WTLANE_DIRECTIVE_FILE ?? 'STRIPPED')"`,
        cwd: dir,
        env: poisonedEnv,
      });
      expect(defaultRes.exitCode).toBe(0);
      expect(defaultRes.stdout).toBe("STRIPPED");

      let seenInRunner: string | undefined = "UNSET";
      await executeDriverLifecycleCommand({
        driver: "sqlite",
        stateName: "db",
        step: "migrate_cmd",
        command: "echo ok",
        cwd: dir,
        env: poisonedEnv,
        errorCode: "SQLITE_LIFECYCLE_CMD_FAILED",
        runner: async (opts) => {
          seenInRunner = opts.env[WTLANE_DIRECTIVE_FILE_ENV];
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(seenInRunner).toBeUndefined();
    });

    it("strips WTLANE_DIRECTIVE_FILE in openBrowserSafely and openLocalLaneUrlSafely", async () => {
      const seenEnvs: Array<string | undefined> = [];
      const poisonedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        DISPLAY: ":0",
        [WTLANE_DIRECTIVE_FILE_ENV]: "/tmp/wtlane-cd.leak",
      };

      await openBrowserSafely("http://127.0.0.1:4310/", {
        platform: "darwin",
        env: poisonedEnv,
        execFileFn: async (_file, _args, opts) => {
          seenEnvs.push(opts.env[WTLANE_DIRECTIVE_FILE_ENV]);
        },
      });

      await openLocalLaneUrlSafely("http://feat.localhost:1355/", {
        platform: "linux",
        env: poisonedEnv,
        execFileFn: async (_file, _args, opts) => {
          seenEnvs.push(opts.env[WTLANE_DIRECTIVE_FILE_ENV]);
        },
      });

      expect(seenEnvs).toEqual([undefined, undefined]);
    });

    it("strips WTLANE_DIRECTIVE_FILE in runBootstrap, runGo, and runPr child runners while still writing directive file", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(79);
      const directiveFile = path.join(os.tmpdir(), `wtlane-cd.r2-${Date.now()}`);
      await writeFile(directiveFile, "", { mode: 0o600 });

      try {
        const poisonedEnv: NodeJS.ProcessEnv = {
          ...process.env,
          [WTLANE_DIRECTIVE_FILE_ENV]: directiveFile,
        };

        // 1. runGo strips directive env from upRunner while writing directive file itself
        let goUpSawDirective: string | undefined = "UNSET";
        const goRes = await runGo({
          target: "feat/r2-strip",
          cwd: mainRepo,
          configDir,
          registry: { stateDir },
          env: poisonedEnv,
          upRunner: async (upOpts) => {
            goUpSawDirective = upOpts.env?.[WTLANE_DIRECTIVE_FILE_ENV];
            return runUp({ ...upOpts, proxyManager: createNoopProxyManager() });
          },
        });
        expect(goUpSawDirective).toBeUndefined();
        expect(goRes.directiveWritten).toBe(true);
        expect((await readFile(directiveFile, "utf8")).trim()).toBe(goRes.worktreePath);

        // 2. runBootstrap strips directive env from executed post_create lifecycleRunner
        let bootstrapHookCalled = false;
        let bootstrapHookSawDirective: string | undefined = "UNSET";
        const wtConfigPath = path.join(goRes.worktreePath, "wtlane.toml");
        await writeFile(
          wtConfigPath,
          `version = 1
[project]
name = "app"
[ports]
pool = [19100, 19999]
slot_size = 10
[ports.services]
web = { offset = 0, env = "PORT" }
[bootstrap]
deps = "off"
post_create = "echo hi"
`,
          "utf8",
        );
        await runTrust({
          worktreePath: goRes.worktreePath,
          configDir,
          stateDir,
          env: poisonedEnv,
        });
        await runBootstrap({
          worktreePath: goRes.worktreePath,
          configDir,
          registry: { stateDir },
          env: poisonedEnv,
          hookEnv: poisonedEnv,
          force: true,
          lifecycleRunner: async (opts) => {
            bootstrapHookCalled = true;
            bootstrapHookSawDirective = opts.env[WTLANE_DIRECTIVE_FILE_ENV];
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        });
        expect(bootstrapHookCalled).toBe(true);
        expect(bootstrapHookSawDirective).toBeUndefined();

        // 3. runPr strips directive env from ghFetcher and upRunner while writing directive file
        await writeFile(directiveFile, "", { mode: 0o600 });
        let prGhSawDirective: string | undefined = "UNSET";
        let prUpSawDirective: string | undefined = "UNSET";
        const prRes = await runPr({
          target: "79",
          cwd: mainRepo,
          configDir,
          registry: { stateDir },
          env: poisonedEnv,
          ghFetcher: async (_n, _cwd, fetcherEnv) => {
            prGhSawDirective = fetcherEnv[WTLANE_DIRECTIVE_FILE_ENV];
            return { title: "PR 79", source: "gh" };
          },
          upRunner: async (upOpts) => {
            prUpSawDirective = upOpts.env?.[WTLANE_DIRECTIVE_FILE_ENV];
            return runUp({ ...upOpts, proxyManager: createNoopProxyManager() });
          },
        });
        expect(prGhSawDirective).toBeUndefined();
        expect(prUpSawDirective).toBeUndefined();
        expect(prRes.directiveWritten).toBe(true);
      } finally {
        await rm(directiveFile, { force: true });
      }
    });
  });

  describe("P1-3: Bash and Fish shell-init trap hygiene", () => {
    it("Bash script passes syntax check, preserves existing RETURN trap, and leaves no dangling traps", async () => {
      const { script } = renderShellInitScript({ shell: "bash", noPrompt: true });

      // 1. Valid bash syntax
      await execFileAsync("bash", ["-n", "-c", script]);

      // 2. Preserves pre-existing RETURN trap when caller has one installed
      const dir = await makeTempDir("wtlane-r2-bash-");
      const fakeBin = path.join(dir, "bin");
      await mkdir(fakeBin, { recursive: true });
      const fakeWtlane = path.join(fakeBin, "wtlane");
      await writeFile(fakeWtlane, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(fakeWtlane, 0o755);

      const preserveScript = `
${script}
export PATH=${JSON.stringify(fakeBin)}:"$PATH"
trap 'echo USER_RETURN_TRAP' RETURN
wtlane status
trap -p RETURN
`;
      const preserveOut = await execFileAsync("bash", ["-c", preserveScript]);
      expect(preserveOut.stdout).toContain("USER_RETURN_TRAP");

      // 3. Leaves no dangling INT, TERM, or RETURN traps after normal invocation
      const cleanScript = `
${script}
export PATH=${JSON.stringify(fakeBin)}:"$PATH"
wtlane status
printf 'INT=[%s] TERM=[%s] RET=[%s]\\n' "$(trap -p INT)" "$(trap -p TERM)" "$(trap -p RETURN)"
`;
      const cleanOut = await execFileAsync("bash", ["-c", cleanScript]);
      expect(cleanOut.stdout.trim()).toBe("INT=[] TERM=[] RET=[]");

      // 4. INT/TERM trap bodies clear sibling traps too
      expect(script).toContain('[ "$_wtlane_set_term" -eq 1 ] && trap - TERM');
      expect(script).toContain('[ "$_wtlane_set_int" -eq 1 ] && trap - INT');
      expect(script).toContain('[ "$_wtlane_set_ret" -eq 1 ] && trap - RETURN');
    });

    it("Fish __wtlane_sig_cleanup erases itself on signal interrupt", () => {
      const { script } = renderShellInitScript({ shell: "fish", noPrompt: true });
      const sigBlockMatch = script.match(
        /function __wtlane_sig_cleanup --on-signal SIGINT --on-signal SIGTERM([\s\S]*?)^ {2}end$/m,
      );
      expect(sigBlockMatch).not.toBeNull();
      expect(sigBlockMatch?.[1]).toContain("functions -e __wtlane_sig_cleanup");
    });
  });

  describe("P1-4 & P2-2: Self-heal refresh, exec --json fail-closed, empty chunk, and EPIPE safety", () => {
    it("parseSelfHealKey returns null for empty string while Enter still confirms yes", () => {
      expect(parseSelfHealKey("")).toBeNull();
      expect(parseSelfHealKey("\r")).toBe("yes");
      expect(parseSelfHealKey("\n")).toBe("yes");
      expect(parseSelfHealKey("\r\n")).toBe("yes");
    });

    it("prepareExecContext refreshes config/configSource after zero-config TTY self-heal", async () => {
      const rootDir = await makeTempDir("wtlane-r2-selfheal-exec-");
      const mainRepo = path.join(rootDir, "app");
      const linkedPath = path.join(rootDir, "app-linked");
      const stateDir = path.join(rootDir, "state");
      const configDir = path.join(rootDir, "config");
      await mkdir(mainRepo, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await mkdir(configDir, { recursive: true });

      await git(mainRepo, ["init", "-b", "main"]);
      await git(mainRepo, ["config", "user.name", "Test"]);
      await git(mainRepo, ["config", "user.email", "test@example.com"]);
      await writeFile(path.join(mainRepo, "README.md"), "# app\n", "utf8");
      await writeFile(path.join(mainRepo, "dev.sqlite"), "SQLite format 3\x00", "utf8");
      await writeFile(
        path.join(mainRepo, ".env"),
        `DATABASE_URL=sqlite://${path.join(mainRepo, "dev.sqlite")}\n`,
        "utf8",
      );
      await git(mainRepo, ["add", "README.md"]);
      await git(mainRepo, ["commit", "-m", "init"]);
      await git(mainRepo, ["worktree", "add", "-b", "feat/self-heal", linkedPath]);

      const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
        CI: "",
      };

      let promptCalls = 0;
      const prepared = await prepareExecContext({
        worktreePath: linkedPath,
        configDir,
        env: testEnv,
        registry: { stateDir, env: testEnv },
        proxyManager: createNoopProxyManager(),
        upRunner: (upOpts) =>
          runUpWithPrimaryDbSelfHeal(
            { ...upOpts, proxyManager: createNoopProxyManager() },
            {
              isTTY: true,
              env: testEnv,
              promptFn: async () => {
                promptCalls += 1;
                return "yes";
              },
              writeStderr: () => {},
            },
          ),
      });

      expect(promptCalls).toBe(1);
      expect(prepared.autoUpped).toBe(true);
      expect(prepared.childEnv.DATABASE_URL).toBeDefined();
      expect(prepared.childEnv.DATABASE_URL).not.toContain(path.join(mainRepo, "dev.sqlite"));
    });

    it("wtlane exec --json (without --daemon) stays strictly fail-closed on TTY without prompting", async () => {
      const rootDir = await makeTempDir("wtlane-r2-exec-json-");
      const mainRepo = path.join(rootDir, "app");
      const linkedPath = path.join(rootDir, "app-linked");
      const stateDir = path.join(rootDir, "state");
      const configDir = path.join(rootDir, "config");
      await mkdir(mainRepo, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await mkdir(configDir, { recursive: true });

      await git(mainRepo, ["init", "-b", "main"]);
      await git(mainRepo, ["config", "user.name", "Test"]);
      await git(mainRepo, ["config", "user.email", "test@example.com"]);
      await writeFile(path.join(mainRepo, "README.md"), "# app\n", "utf8");
      await writeFile(path.join(mainRepo, "dev.sqlite"), "SQLite format 3\x00", "utf8");
      await writeFile(
        path.join(mainRepo, ".env"),
        `DATABASE_URL=sqlite://${path.join(mainRepo, "dev.sqlite")}\n`,
        "utf8",
      );
      await git(mainRepo, ["add", "README.md"]);
      await git(mainRepo, ["commit", "-m", "init"]);
      await git(mainRepo, ["worktree", "add", "-b", "feat/json-fuse", linkedPath]);

      await writeFile(path.join(configDir, "config.toml"), `[proxy]\nmode = "off"\n`, "utf8");

      let promptCalled = false;
      let stderrOut = "";
      const exitCode = await runCli(
        ["node", "wtlane", "exec", "--json", "--", process.execPath, "-e", "process.exit(0)"],
        {
          cwd: linkedPath,
          stateDir,
          isTTY: true,
          env: {
            ...process.env,
            WTLANE_STATE_DIR: stateDir,
            WTLANE_CONFIG_DIR: configDir,
            CI: "",
          },
          stdout: () => {},
          stderr: (chunk) => {
            stderrOut += chunk;
          },
          selfHealPromptFn: async () => {
            promptCalled = true;
            return "yes";
          },
        },
      );

      expect(promptCalled).toBe(false);
      expect(exitCode).not.toBe(0);
      expect(stderrOut).toMatch(/PRIMARY_DB_FUSE|primary/i);
    });

    it("handles stderr EPIPE cleanly without hanging or throwing unhandled in defaultReadSingleKeyDecision", async () => {
      const rootDir = await makeTempDir("wtlane-r2-epipe-");
      const mainRepo = path.join(rootDir, "app");
      await mkdir(mainRepo, { recursive: true });
      await git(mainRepo, ["init", "-b", "main"]);
      await git(mainRepo, ["config", "user.name", "Test"]);
      await git(mainRepo, ["config", "user.email", "test@example.com"]);
      await writeFile(path.join(mainRepo, "README.md"), "# app\n", "utf8");
      await git(mainRepo, ["add", "."]);
      await git(mainRepo, ["commit", "-m", "init"]);

      // Case 1: writeStderr throws EPIPE on post-decision echo
      const fakeStdin = Object.assign(new EventEmitter(), {
        isTTY: true,
        isRaw: false,
        setRawMode: () => {},
        resume: () => {
          queueMicrotask(() => {
            fakeStdin.emit("data", Buffer.from("n"));
          });
        },
        pause: () => {},
      });
      let writeCalls = 0;
      const fuseErr = new PrimaryFuseError(
        [
          {
            kind: "sqlite",
            candidateKey: "DATABASE_URL",
            primaryKey: "DATABASE_URL",
            target: "sqlite:./dev.db",
            message: "Linked worktree points to primary SQLite database",
          },
        ],
        undefined,
        [],
        "zero-config",
      );

      await expect(
        runUpWithPrimaryDbSelfHeal(
          { worktreePath: mainRepo },
          {
            isTTY: true,
            env: { ...process.env, CI: "" },
            stdin: fakeStdin,
            writeStderr: () => {
              writeCalls += 1;
              if (writeCalls >= 2) {
                throw new Error("EPIPE: broken pipe");
              }
            },
            upRunner: async () => {
              throw fuseErr;
            },
          },
        ),
      ).rejects.toThrow(PrimaryFuseError);
      expect(writeCalls).toBeGreaterThanOrEqual(2);

      // Case 2: writeStderr throws EPIPE on initial prompt -> fails closed immediately
      await expect(
        runUpWithPrimaryDbSelfHeal(
          { worktreePath: mainRepo },
          {
            isTTY: true,
            env: { ...process.env, CI: "" },
            stdin: fakeStdin,
            writeStderr: () => {
              throw new Error("EPIPE: broken pipe");
            },
            upRunner: async () => {
              throw fuseErr;
            },
          },
        ),
      ).rejects.toThrow(PrimaryFuseError);
    });
  });

  describe("P2-1: framework-port Flask -h host and uv run -m uvicorn", () => {
    it("injects --port for flask run -h 0.0.0.0 and variants without skipping as help", () => {
      const direct = resolveFrameworkPortPassthrough({
        command: "flask",
        args: ["run", "-h", "0.0.0.0"],
        ports: { web: 5123 },
      });
      expect(direct.injected).toBe(true);
      expect(direct.framework).toBe("flask");
      expect(direct.args).toEqual(["run", "-h", "0.0.0.0", "--port", "5123"]);

      const pyMod = resolveFrameworkPortPassthrough({
        command: "python3",
        args: ["-m", "flask", "run", "-h", "127.0.0.1"],
        ports: { web: 5124 },
      });
      expect(pyMod.injected).toBe(true);
      expect(pyMod.framework).toBe("flask");
      expect(pyMod.args).toEqual(["-m", "flask", "run", "-h", "127.0.0.1", "--port", "5124"]);

      const flaskHelp = resolveFrameworkPortPassthrough({
        command: "flask",
        args: ["run", "--help"],
        ports: { web: 5125 },
      });
      expect(flaskHelp.injected).toBe(false);
      expect(flaskHelp.skippedReason).toBe("help_or_version");

      const viteHelp = resolveFrameworkPortPassthrough({
        command: "vite",
        args: ["-h"],
        ports: { web: 5126 },
      });
      expect(viteHelp.injected).toBe(false);
      expect(viteHelp.skippedReason).toBe("help_or_version");
    });

    it("injects --port for uv run -m uvicorn main:app and uv run -m flask run -h 0.0.0.0", () => {
      const uvUvicorn = resolveFrameworkPortPassthrough({
        command: "uv",
        args: ["run", "-m", "uvicorn", "main:app"],
        ports: { web: 8123 },
      });
      expect(uvUvicorn.injected).toBe(true);
      expect(uvUvicorn.framework).toBe("uvicorn");
      expect(uvUvicorn.args).toEqual(["run", "-m", "uvicorn", "main:app", "--port", "8123"]);

      const uvFlask = resolveFrameworkPortPassthrough({
        command: "uv",
        args: ["run", "-m", "flask", "run", "-h", "0.0.0.0"],
        ports: { web: 8124 },
      });
      expect(uvFlask.injected).toBe(true);
      expect(uvFlask.framework).toBe("flask");
      expect(uvFlask.args).toEqual([
        "run",
        "-m",
        "flask",
        "run",
        "-h",
        "0.0.0.0",
        "--port",
        "8124",
      ]);

      const uvWith = resolveFrameworkPortPassthrough({
        command: "uv",
        args: ["run", "--with", "uvicorn", "uvicorn", "main:app"],
        ports: { web: 8125 },
      });
      expect(uvWith.injected).toBe(true);
      expect(uvWith.framework).toBe("uvicorn");
      expect(uvWith.args).toEqual([
        "run",
        "--with",
        "uvicorn",
        "uvicorn",
        "main:app",
        "--port",
        "8125",
      ]);
    });
  });

  describe("P2-2: Prunable stale worktree cleanup in go and pr --done", () => {
    it("runGo prunes a stale prunable worktree holding the target branch and recreates cleanly", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(80);
      const first = await runGo({
        target: "feat/stale-branch",
        cwd: mainRepo,
        configDir,
        registry: { stateDir },
        noUp: true,
      });
      expect(existsSync(first.worktreePath)).toBe(true);

      // Manually delete the worktree directory so git marks it prunable while still holding branch
      await rm(first.worktreePath, { recursive: true, force: true });
      const beforeList = await listGitWorktrees(mainRepo);
      expect(beforeList.some((wt) => wt.prunable && wt.branch === "feat/stale-branch")).toBe(true);

      const second = await runGo({
        target: "feat/stale-branch",
        cwd: mainRepo,
        configDir,
        registry: { stateDir },
        noUp: true,
      });
      expect(second.createdWorktree).toBe(true);
      expect(existsSync(second.worktreePath)).toBe(true);
    });

    it("runPr --done prunes a stale prunable PR worktree and deletes wtlane-pr-<n> branch cleanly", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(81);
      const preview = await runPr({
        target: "81",
        cwd: mainRepo,
        configDir,
        registry: { stateDir },
        noUp: true,
        ghFetcher: async () => null,
      });
      expect(preview.mode).toBe("preview");
      if (preview.mode !== "preview") {
        throw new Error("expected preview mode");
      }
      expect(existsSync(preview.worktreePath)).toBe(true);

      // Manually delete PR worktree directory so git marks it prunable
      await rm(preview.worktreePath, { recursive: true, force: true });
      const beforeList = await listGitWorktrees(mainRepo);
      expect(beforeList.some((wt) => wt.prunable && wt.branch === "wtlane-pr-81")).toBe(true);

      const done = await runPr({
        target: "81",
        cwd: mainRepo,
        configDir,
        registry: { stateDir },
        done: true,
      });
      expect(done.mode).toBe("done");
      if (done.mode === "done") {
        expect(done.deletedBranch).toBe(true);
      }
    });
  });
});
