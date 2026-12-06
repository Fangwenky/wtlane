import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatPrimaryDbSelfHealPrompt,
  isInteractiveTerminal,
  parseSelfHealKey,
  runUpWithPrimaryDbSelfHeal,
} from "../../src/cli/self-heal.js";
import {
  applyFrameworkPortPassthrough,
  resolveFrameworkPortPassthrough,
} from "../../src/core/framework-port.js";
import { runUp } from "../../src/core/orchestrator.js";
import {
  formatPrDoneReceipt,
  formatPrPreviewReceipt,
  inspectOriginRemote,
  parsePrTarget,
  runPr,
} from "../../src/core/pr.js";
import { PrimaryFuseError } from "../../src/core/primary-fuse.js";
import { listGitWorktrees } from "../../src/core/worktree.js";
import { stripAnsiAndControlChars } from "../../src/proxy/telemetry.js";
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
  const rootDir = await makeTempDir("wtlane-v05-m2-pr-");
  const originRepo = path.join(rootDir, "origin.git");
  const mainRepo = path.join(rootDir, "acme-app");
  const stateDir = path.join(rootDir, "state");
  const configDir = path.join(rootDir, "config");
  await mkdir(originRepo, { recursive: true });
  await mkdir(mainRepo, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(configDir, { recursive: true });

  await git(originRepo, ["init", "--bare", "-b", "main"]);
  await git(mainRepo, ["init", "-b", "main"]);
  await git(mainRepo, ["config", "user.name", "Test User"]);
  await git(mainRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(mainRepo, "README.md"), "# acme-app\n", "utf8");
  await writeFile(
    path.join(mainRepo, "wtlane.toml"),
    `version = 1

[project]
name = "acme-app"

[ports]
pool = [19000, 19999]
slot_size = 10

[ports.services]
web = { offset = 0, env = "PORT" }

[proxy]
mode = "off"
`,
    "utf8",
  );
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", "initial commit"]);
  await git(mainRepo, ["remote", "add", "origin", originRepo]);
  await git(mainRepo, ["push", "-u", "origin", "main"]);

  // Create a PR branch commit and push to refs/pull/<prNumber>/head on bare origin
  await git(mainRepo, ["checkout", "-b", "contrib-feature"]);
  await writeFile(path.join(mainRepo, "pr-feature.txt"), `PR #${prNumber} changes\n`, "utf8");
  await git(mainRepo, ["add", "."]);
  await git(mainRepo, ["commit", "-m", `Add feature for PR #${prNumber}`]);
  await git(mainRepo, ["push", "origin", `HEAD:refs/pull/${prNumber}/head`]);
  await git(mainRepo, ["checkout", "main"]);
  await git(mainRepo, ["branch", "-D", "contrib-feature"]);

  return { rootDir, originRepo, mainRepo, stateDir, configDir };
}

async function createZeroConfigSqliteRepo(): Promise<{
  rootDir: string;
  mainRepo: string;
  linkedWt: string;
  stateDir: string;
  configDir: string;
}> {
  const rootDir = await makeTempDir("wtlane-v05-m2-selfheal-");
  const mainRepo = path.join(rootDir, "db-app");
  const linkedWt = path.join(rootDir, "db-app-feat");
  const stateDir = path.join(rootDir, "state");
  const configDir = path.join(rootDir, "config");
  await mkdir(mainRepo, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(configDir, { recursive: true });

  await git(mainRepo, ["init", "-b", "main"]);
  await git(mainRepo, ["config", "user.name", "Test User"]);
  await git(mainRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(mainRepo, "dev.sqlite"), "SQLite format 3\x00", "utf8");
  await writeFile(
    path.join(mainRepo, ".env"),
    `DATABASE_URL=sqlite://${path.join(mainRepo, "dev.sqlite")}\n`,
    "utf8",
  );
  await writeFile(path.join(mainRepo, "README.md"), "# db-app\n", "utf8");
  await git(mainRepo, ["add", "README.md"]);
  await git(mainRepo, ["commit", "-m", "init"]);
  await git(mainRepo, ["worktree", "add", "-b", "feat/db", linkedWt]);

  return { rootDir, mainRepo, linkedWt, stateDir, configDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("v0.5.0 M2 — wtlane pr, first-run DB self-healing, and framework port passthrough", () => {
  describe("wtlane pr <num|url> [--open|--done]", () => {
    it("strictly validates PR numbers and GitHub PR URLs and rejects injection payloads", () => {
      expect(parsePrTarget("142")).toEqual({ number: 142 });
      expect(parsePrTarget("https://github.com/Fangwenky/wtlane/pull/42")).toEqual({
        number: 42,
        owner: "Fangwenky",
        repo: "wtlane",
        url: "https://github.com/Fangwenky/wtlane/pull/42",
      });
      expect(parsePrTarget("https://github.com/org/repo/pull/7/")).toEqual({
        number: 7,
        owner: "org",
        repo: "repo",
        url: "https://github.com/org/repo/pull/7",
      });

      const badTargets = [
        "",
        "0",
        "-1",
        "-evil",
        "--upload-pack=sh",
        "142; rm -rf /",
        "142 && whoami",
        "#142",
        "abc",
        "https://evil.com/org/repo/pull/42",
        "https://github.com/org/repo/pull/0",
        "https://github.com/org/repo/pull/42?evil=1",
        "https://github.com/../repo/pull/42",
        "https://github.com/-org/repo/pull/42",
        "http://github.com/org/repo/pull/42",
      ];
      for (const bad of badTargets) {
        expect(() => parsePrTarget(bad), `Expected "${bad}" to be rejected`).toThrow();
      }

      expect(inspectOriginRemote("https://github.com/Fangwenky/wtlane.git")).toEqual({
        kind: "github",
        owner: "fangwenky",
        repo: "wtlane",
      });
      expect(inspectOriginRemote("git@github.com:Fangwenky/wtlane.git")).toEqual({
        kind: "github",
        owner: "fangwenky",
        repo: "wtlane",
      });
      expect(inspectOriginRemote("https://gitlab.com/org/repo.git")).toEqual({
        kind: "other_remote",
      });
    });

    it("rejects GitHub PR URL targeting a different repository than origin", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(42);
      await git(mainRepo, ["remote", "set-url", "origin", "https://github.com/acme/real-repo.git"]);

      await expect(
        runPr({
          target: "https://github.com/evil/other-repo/pull/42",
          cwd: mainRepo,
          env: { ...process.env, WTLANE_STATE_DIR: stateDir, WTLANE_CONFIG_DIR: configDir },
          registry: { stateDir },
        }),
      ).rejects.toThrow(/PR URL belongs to evil\/other-repo/);
    });

    it("provisions PR lane with gh metadata, falls back cleanly when gh is unavailable, and cleans up with --done while protecting primary/main", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(42);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };
      const noopProxy = createNoopProxyManager();
      const openedUrls: string[] = [];

      // 1. Provision via pure git fallback (ghFetcher returns null) + --open
      const preview = await runPr({
        target: "42",
        cwd: mainRepo,
        env,
        registry: { stateDir, env },
        open: true,
        ghFetcher: async () => null,
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
        openBrowserFn: async (url) => {
          openedUrls.push(url);
          return { opened: true, command: "open" };
        },
      });

      expect(preview.mode).toBe("preview");
      if (preview.mode !== "preview") throw new Error("expected preview");
      expect(preview.prNumber).toBe(42);
      expect(preview.branch).toBe("wtlane-pr-42");
      expect(preview.metadata.source).toBe("git");
      expect(existsSync(path.join(preview.worktreePath, "pr-feature.txt"))).toBe(true);
      expect(preview.opened).toBe(true);
      expect(openedUrls).toHaveLength(1);

      const receipt = formatPrPreviewReceipt(preview, { color: false });
      expect(receipt).toContain("PR #42");
      expect(receipt).toContain("wtlane pr 42 --done");
      expect(receipt).not.toContain("!");

      // 2. Re-run with gh metadata available reuses PR worktree cleanly
      const previewGh = await runPr({
        target: "42",
        cwd: mainRepo,
        env,
        registry: { stateDir, env },
        ghFetcher: async () => ({
          title: "Add passkey login",
          author: "alice",
          headRefName: "alice/passkeys",
          url: "https://github.com/acme/app/pull/42",
          source: "gh",
        }),
        upRunner: (opts) => runUp({ ...opts, proxyManager: noopProxy }),
      });
      expect(previewGh.mode).toBe("preview");
      if (previewGh.mode !== "preview") throw new Error("expected preview");
      expect(previewGh.createdWorktree).toBe(false);
      expect(previewGh.metadata.source).toBe("gh");
      expect(formatPrPreviewReceipt(previewGh, { color: false })).toContain("Add passkey login");

      // 3. `--done` tears down lane, removes worktree, deletes `wtlane-pr-42`, keeps primary & main intact
      const done = await runPr({
        target: "42",
        cwd: mainRepo,
        env,
        registry: { stateDir, env },
        done: true,
      });

      expect(done.mode).toBe("done");
      if (done.mode !== "done") throw new Error("expected done");
      expect(done.removedWorktree).toBe(true);
      expect(done.deletedBranch).toBe(true);
      expect(existsSync(preview.worktreePath)).toBe(false);
      expect(formatPrDoneReceipt(done, { color: false })).toContain("pr-42 removed");

      // Primary worktree and main branch are untouched
      const remaining = await listGitWorktrees(mainRepo);
      expect(remaining.map((w) => w.path)).toEqual([mainRepo]);
      expect(await git(mainRepo, ["branch", "--list", "main"])).toContain("main");
      expect(await git(mainRepo, ["branch", "--list", "wtlane-pr-42"])).toBe("");
    });

    it("strictly refuses --done if wtlane-pr-<n> is checked out in the primary worktree", async () => {
      const { mainRepo, stateDir, configDir } = await createRepoWithOriginAndPr(99);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };
      await git(mainRepo, ["fetch", "origin", "+pull/99/head:refs/heads/wtlane-pr-99"]);
      await git(mainRepo, ["checkout", "wtlane-pr-99"]);

      await expect(
        runPr({
          target: "99",
          cwd: mainRepo,
          env,
          registry: { stateDir, env },
          done: true,
        }),
      ).rejects.toThrow(/primary worktree/i);

      // Primary worktree must still exist
      expect(existsSync(mainRepo)).toBe(true);
    });
  });

  describe("First-run DB interactive self-healing vs fail-closed non-TTY/CI", () => {
    it("stays strictly fail-closed in non-TTY, CI, and --non-interactive modes with one-line recovery command", async () => {
      const { linkedWt, stateDir, configDir } = await createZeroConfigSqliteRepo();
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
      };
      const noopProxy = createNoopProxyManager();

      // 1. Non-TTY -> fail-closed
      let caughtNonTty: unknown;
      try {
        await runUpWithPrimaryDbSelfHeal(
          {
            worktreePath: linkedWt,
            env: baseEnv,
            registry: { stateDir, env: baseEnv },
            proxyManager: noopProxy,
          },
          { isTTY: false, env: baseEnv },
        );
      } catch (err) {
        caughtNonTty = err;
      }
      expect(caughtNonTty).toBeInstanceOf(PrimaryFuseError);
      expect((caughtNonTty as PrimaryFuseError).message).toContain(
        "wtlane init --global --auto-isolate",
      );

      // 2. CI=true even with isTTY=true -> fail-closed
      expect(isInteractiveTerminal({ isTTY: true, env: { CI: "true" } })).toBe(false);
      await expect(
        runUpWithPrimaryDbSelfHeal(
          {
            worktreePath: linkedWt,
            env: { ...baseEnv, CI: "true" },
            registry: { stateDir, env: baseEnv },
            proxyManager: noopProxy,
          },
          {
            isTTY: true,
            env: { ...baseEnv, CI: "true" },
            promptFn: async () => {
              throw new Error("prompt must NOT be called in CI");
            },
          },
        ),
      ).rejects.toBeInstanceOf(PrimaryFuseError);

      // 3. --non-interactive even with isTTY=true -> fail-closed
      await expect(
        runUpWithPrimaryDbSelfHeal(
          {
            worktreePath: linkedWt,
            env: baseEnv,
            nonInteractive: true,
            registry: { stateDir, env: baseEnv },
            proxyManager: noopProxy,
          },
          {
            isTTY: true,
            nonInteractive: true,
            env: baseEnv,
            promptFn: async () => {
              throw new Error("prompt must NOT be called with --non-interactive");
            },
          },
        ),
      ).rejects.toBeInstanceOf(PrimaryFuseError);
    });

    it("supports TTY [Y/n/a] interactive self-healing (n aborts fail-closed, Y auto-isolates sidecar and succeeds)", async () => {
      const { mainRepo, linkedWt, stateDir, configDir } = await createZeroConfigSqliteRepo();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        WTLANE_STATE_DIR: stateDir,
        WTLANE_CONFIG_DIR: configDir,
        CI: "",
      };
      const noopProxy = createNoopProxyManager();

      expect(parseSelfHealKey("Y")).toBe("yes");
      expect(parseSelfHealKey("\r")).toBe("yes");
      expect(parseSelfHealKey("n")).toBe("no");
      expect(parseSelfHealKey("a")).toBe("always");
      expect(parseSelfHealKey("\x03")).toBe("no");

      // User answers `n` -> aborts cleanly and stays fail-closed
      let stderrNo = "";
      let capturedPrompt = "";
      await expect(
        runUpWithPrimaryDbSelfHeal(
          {
            worktreePath: linkedWt,
            env,
            registry: { stateDir, env },
            proxyManager: noopProxy,
          },
          {
            isTTY: true,
            env,
            writeStderr: (t) => {
              stderrNo += t;
            },
            promptFn: async (promptText) => {
              capturedPrompt = promptText;
              return "no";
            },
          },
        ),
      ).rejects.toBeInstanceOf(PrimaryFuseError);
      expect(stripAnsiAndControlChars(capturedPrompt)).toContain("[Y/n/a]");
      expect(stripAnsiAndControlChars(capturedPrompt)).toContain("DATABASE_URL");
      expect(stderrNo).toContain("wtlane init --global --auto-isolate");
      // Repo must remain untouched
      expect(existsSync(path.join(mainRepo, "wtlane.toml"))).toBe(false);

      // User answers `Y` -> generates sidecar auto-isolate config and retries `up` cleanly!
      let stderrYes = "";
      const healed = await runUpWithPrimaryDbSelfHeal(
        {
          worktreePath: linkedWt,
          env,
          registry: { stateDir, env },
          proxyManager: noopProxy,
        },
        {
          isTTY: true,
          env,
          writeStderr: (t) => {
            stderrYes += t;
          },
          promptFn: async () => "yes",
        },
      );
      expect(healed.configSource).toBe("sidecar");
      expect(healed.resources.sqlite ?? Object.values(healed.resources)[0]).toBeDefined();
      expect(existsSync(path.join(mainRepo, "wtlane.toml"))).toBe(false);
      expect(stderrYes).toContain("sidecar auto-isolation");

      // Also verify prompt formatter directly never crashes and respects NO_COLOR
      const dummyErr = new PrimaryFuseError([
        {
          kind: "postgres",
          candidateKey: "DATABASE_URL",
          primaryKey: "DATABASE_URL",
          target: "postgres://127.0.0.1:5432/acme_dev?search_path=public",
          message: "points to primary",
        },
      ]);
      const plainPrompt = formatPrimaryDbSelfHealPrompt("feat-auth", dummyErr, false);
      expect(plainPrompt).toContain("DATABASE_URL -> postgres://127.0.0.1:5432/acme_dev");
      expect(plainPrompt).toContain("[Y/n/a]");
    });
  });

  describe("Common framework port smart passthrough", () => {
    const lanePorts = { web: 17420, api: 17421 };

    it("injects native port flags accurately across JS/TS, Python, and Ruby frameworks", () => {
      // Next.js
      const nextRes = resolveFrameworkPortPassthrough({
        command: "next",
        args: ["dev"],
        ports: lanePorts,
      });
      expect(nextRes.injected).toBe(true);
      expect(nextRes.framework).toBe("next");
      expect(nextRes.args).toEqual(["dev", "--port", "17420"]);
      expect(nextRes.extraEnv.PORT).toBe("17420");

      // Vite (includes --strictPort)
      const viteRes = resolveFrameworkPortPassthrough({
        command: "npx",
        args: ["vite"],
        ports: lanePorts,
      });
      expect(viteRes.injected).toBe(true);
      expect(viteRes.framework).toBe("vite");
      expect(viteRes.args).toEqual(["vite", "--port", "17420", "--strictPort"]);
      expect(viteRes.extraEnv.VITE_PORT).toBe("17420");

      // Nuxt
      const nuxtRes = resolveFrameworkPortPassthrough({
        command: "nuxt",
        args: ["dev"],
        ports: lanePorts,
      });
      expect(nuxtRes.framework).toBe("nuxt");
      expect(nuxtRes.args).toEqual(["dev", "--port", "17420"]);
      expect(nuxtRes.extraEnv.NUXT_PORT).toBe("17420");

      // Astro
      const astroRes = resolveFrameworkPortPassthrough({
        command: "astro",
        args: ["dev"],
        ports: lanePorts,
      });
      expect(astroRes.framework).toBe("astro");
      expect(astroRes.args).toEqual(["dev", "--port", "17420"]);

      // Remix
      const remixRes = resolveFrameworkPortPassthrough({
        command: "remix",
        args: ["vite:dev"],
        ports: lanePorts,
      });
      expect(remixRes.framework).toBe("remix");
      expect(remixRes.args).toEqual(["vite:dev", "--port", "17420"]);

      // Uvicorn (direct and python3 -m uvicorn)
      const uvicornRes = resolveFrameworkPortPassthrough({
        command: "uvicorn",
        args: ["app.main:app", "--reload"],
        ports: lanePorts,
      });
      expect(uvicornRes.framework).toBe("uvicorn");
      expect(uvicornRes.args).toEqual(["app.main:app", "--reload", "--port", "17420"]);

      const pyUvicorn = resolveFrameworkPortPassthrough({
        command: "python3",
        args: ["-m", "uvicorn", "app:app"],
        ports: lanePorts,
      });
      expect(pyUvicorn.framework).toBe("uvicorn");
      expect(pyUvicorn.args).toEqual(["-m", "uvicorn", "app:app", "--port", "17420"]);

      // Flask
      const flaskRes = resolveFrameworkPortPassthrough({
        command: "flask",
        args: ["--app", "server", "run"],
        ports: lanePorts,
      });
      expect(flaskRes.framework).toBe("flask");
      expect(flaskRes.args).toEqual(["--app", "server", "run", "--port", "17420"]);
      expect(flaskRes.extraEnv.FLASK_RUN_PORT).toBe("17420");

      // Django
      const djangoRes = resolveFrameworkPortPassthrough({
        command: "python",
        args: ["manage.py", "runserver"],
        ports: lanePorts,
      });
      expect(djangoRes.framework).toBe("django");
      expect(djangoRes.args).toEqual(["manage.py", "runserver", "127.0.0.1:17420"]);

      // Rails
      const railsRes = resolveFrameworkPortPassthrough({
        command: "bundle",
        args: ["exec", "rails", "s"],
        ports: lanePorts,
      });
      expect(railsRes.framework).toBe("rails");
      expect(railsRes.args).toEqual(["exec", "rails", "s", "-p", "17420"]);

      // Express / Fastify / Go: never mutates CLI args, provides PORT env only
      const goRes = resolveFrameworkPortPassthrough({
        command: "go",
        args: ["run", "./cmd/server"],
        ports: lanePorts,
      });
      expect(goRes.injected).toBe(false);
      expect(goRes.args).toEqual(["run", "./cmd/server"]);
      expect(goRes.extraEnv).toEqual({ PORT: "17420" });
    });

    it("NEVER overrides user-specified ports and skips non-server subcommands", async () => {
      const cases: Array<{ command: string; args: string[] }> = [
        { command: "next", args: ["dev", "--port", "4000"] },
        { command: "next", args: ["dev", "-p", "4000"] },
        { command: "vite", args: ["--port=5174"] },
        { command: "nuxt", args: ["dev", "-p", "3005"] },
        { command: "astro", args: ["dev", "--port", "4322"] },
        { command: "remix", args: ["dev", "--port", "3333"] },
        { command: "uvicorn", args: ["app:app", "--port", "8001"] },
        { command: "flask", args: ["run", "-p", "5001"] },
        { command: "python", args: ["manage.py", "runserver", "0.0.0.0:9000"] },
        { command: "python", args: ["manage.py", "runserver", "8080"] },
        { command: "rails", args: ["server", "-p", "3001"] },
        // Non-server build/migration subcommands
        { command: "next", args: ["build"] },
        { command: "vite", args: ["build"] },
        { command: "python", args: ["manage.py", "migrate"] },
        { command: "rails", args: ["db:migrate"] },
      ];

      for (const tc of cases) {
        const res = resolveFrameworkPortPassthrough({
          command: tc.command,
          args: tc.args,
          ports: lanePorts,
        });
        expect(res.injected, `Should not mutate ${tc.command} ${tc.args.join(" ")}`).toBe(false);
        expect(res.args).toEqual(tc.args);
      }

      // Inspects package.json scripts safely for `pnpm dev` / `npm run dev`
      const pkgDir = await makeTempDir("wtlane-fw-pkg-");
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          scripts: {
            dev: "vite",
            fixed: "vite --port 4444",
          },
        }),
        "utf8",
      );

      const pnpmDev = await applyFrameworkPortPassthrough({
        command: "pnpm",
        args: ["dev"],
        ports: lanePorts,
        cwd: pkgDir,
      });
      expect(pnpmDev.injected).toBe(true);
      expect(pnpmDev.args).toEqual(["dev", "--port", "17420", "--strictPort"]);

      const pnpmFixed = await applyFrameworkPortPassthrough({
        command: "pnpm",
        args: ["fixed"],
        ports: lanePorts,
        cwd: pkgDir,
      });
      expect(pnpmFixed.injected).toBe(false);
      expect(pnpmFixed.args).toEqual(["fixed"]);

      // Explicit opt-out (`--no-port-inject`)
      const disabled = resolveFrameworkPortPassthrough({
        command: "vite",
        args: [],
        ports: lanePorts,
        enabled: false,
      });
      expect(disabled.injected).toBe(false);
      expect(disabled.args).toEqual([]);
      expect(disabled.extraEnv).toEqual({});
    });
  });
});
