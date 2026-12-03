import { type ChildProcess, execFile, spawn } from "node:child_process";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { prepareExecContext, readRegistry, runDoctor, runGc, runUp } from "../../src/core/index.js";
import { isComposeVersionSupported, parseComposeVersion } from "../../src/drivers/index.js";
import { BuiltinProxyBackend, PortlessBackend, ProxyManager } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

const REQUIRE_DOCKER_TESTS = process.env.WTLANE_REQUIRE_DOCKER_TESTS === "1";

async function checkDockerComposeAvailable(): Promise<{ ok: boolean; reason?: string }> {
  try {
    await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch (error) {
    return {
      ok: false,
      reason: `Docker daemon unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  try {
    const { stdout } = await execFileAsync("docker", ["compose", "version", "--short"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const parsed = parseComposeVersion(stdout);
    if (!parsed || !isComposeVersionSupported(parsed)) {
      return {
        ok: false,
        reason: `Docker Compose >= 2.20.0 required, got "${stdout.trim()}"`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `Docker Compose unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const DOCKER_STATUS = await checkDockerComposeAvailable();

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function dockerCmd(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    encoding: "utf8",
    timeout: 60_000,
  });
  return stdout.trim();
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen({ host: "127.0.0.1", port: 0 }, () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpRequest(options: {
  readonly port: number;
  readonly hostHeader: string;
  readonly method?: string;
  readonly reqPath: string;
  readonly body?: string;
  readonly accept?: string;
}): Promise<{
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: options.hostHeader,
      Accept: options.accept ?? "application/json",
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(options.body));
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function waitForHttpHealth(
  proxyPort: number,
  hostHeader: string,
  reqPath = "/health",
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastInfo = "";
  while (Date.now() < deadline) {
    try {
      const res = await httpRequest({ port: proxyPort, hostHeader, reqPath });
      if (res.statusCode === 200) {
        return;
      }
      lastInfo = `status=${res.statusCode} body=${res.body}`;
    } catch (error) {
      lastInfo = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for http://${hostHeader}${reqPath}: ${lastInfo}`);
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      resolve();
    }, 3_000);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("examples/fullstack-demo end-to-end integration", () => {
  it("runs wtlane doctor and doctor --fix cleanly against a copied fullstack-demo repo", async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "wtlane-fs-doc-")));
    tempDirs.push(rootDir);
    const repoDir = path.join(rootDir, "demo");
    const stateDir = path.join(rootDir, "state");

    await cp(path.resolve("examples/fullstack-demo"), repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init fullstack demo"]);

    const freeProxyPort = await allocateFreePort();
    const rawToml = await readFile(path.join(repoDir, "wtlane.toml"), "utf8");
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      rawToml.replace("port = 1355", `port = ${freeProxyPort}`),
      "utf8",
    );

    const noPortlessManager = new ProxyManager({
      portless: new PortlessBackend({
        runner: async () => ({ exitCode: 1, stdout: "", stderr: "not installed" }),
      }),
    });

    const beforeFix = await runDoctor({
      worktreePath: repoDir,
      fix: false,
      registry: { stateDir },
      proxyManager: noPortlessManager,
      dockerRunner: async (_cmd, args) =>
        args[0] === "info"
          ? { stdout: "27.0.0\n", stderr: "" }
          : { stdout: "v2.29.0\n", stderr: "" },
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });
    expect(beforeFix.hasErrors).toBe(true);
    expect(beforeFix.checks.find((c) => c.id === "git.ignore.wtlane")?.severity).toBe("error");
    expect(beforeFix.checks.find((c) => c.id === "git.ignore.env_target")?.severity).toBe("error");
    expect(beforeFix.checks.find((c) => c.category === "compose")?.severity).toBe("pass");
    expect(beforeFix.checks.find((c) => c.category === "scripts")?.severity).toBe("pass");

    const afterFix = await runDoctor({
      worktreePath: repoDir,
      fix: true,
      registry: { stateDir },
      proxyManager: noPortlessManager,
      dockerRunner: async (_cmd, args) =>
        args[0] === "info"
          ? { stdout: "27.0.0\n", stderr: "" }
          : { stdout: "v2.29.0\n", stderr: "" },
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });
    expect(afterFix.hasErrors).toBe(false);
    expect(afterFix.summary.fixed).toBe(2);
  });

  const dockerIt = DOCKER_STATUS.ok || REQUIRE_DOCKER_TESTS ? it : it.skip;

  dockerIt(
    "isolates 2 parallel worktrees (web + api + CORS + Compose Redis + built-in proxy) and cleanly GCs an rm -rf orphan",
    async () => {
      if (!DOCKER_STATUS.ok) {
        throw new Error(
          `WTLANE_REQUIRE_DOCKER_TESTS=1 is set, but Docker Compose is unavailable: ${DOCKER_STATUS.reason}`,
        );
      }

      const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "wtlane-fs-e2e-")));
      tempDirs.push(rootDir);
      const repoDir = path.join(rootDir, "repo");
      const wtAlphaDir = path.join(rootDir, "wt-alpha");
      const wtBetaDir = path.join(rootDir, "wt-beta");
      const stateDir = path.join(rootDir, "state");

      const spawnedChildren: ChildProcess[] = [];
      const composeProjectsToCleanup = new Set<string>();
      const builtinBackend = new BuiltinProxyBackend();
      const proxyManager = new ProxyManager({
        portless: new PortlessBackend({
          runner: async () => ({ exitCode: 1, stdout: "", stderr: "not installed" }),
        }),
        builtin: builtinBackend,
      });

      const proxyPort = await allocateFreePort();

      try {
        // 1. Initialize copied fullstack-demo repo with isolated proxy port and doctor --fix.
        await cp(path.resolve("examples/fullstack-demo"), repoDir, { recursive: true });
        const rawToml = await readFile(path.join(repoDir, "wtlane.toml"), "utf8");
        await writeFile(
          path.join(repoDir, "wtlane.toml"),
          rawToml.replace("port = 1355", `port = ${proxyPort}`),
          "utf8",
        );

        await git(repoDir, ["init", "-b", "main"]);
        await git(repoDir, ["add", "."]);
        await git(repoDir, ["commit", "-m", "init fullstack demo"]);

        const docRes = await runDoctor({
          worktreePath: repoDir,
          fix: true,
          registry: { stateDir },
          proxyManager,
        });
        expect(docRes.hasErrors).toBe(false);
        await git(repoDir, ["add", ".gitignore"]);
        await git(repoDir, ["commit", "-m", "add gitignore via wtlane doctor --fix"]);

        // 2. Create 2 parallel linked worktrees.
        await git(repoDir, ["worktree", "add", "-b", "feat/alpha", wtAlphaDir]);
        await git(repoDir, ["worktree", "add", "-b", "feat/beta", wtBetaDir]);

        // 3. Provision both worktrees via wtlane up.
        const upAlpha = await runUp({
          worktreePath: wtAlphaDir,
          registry: { stateDir },
          proxyManager,
        });
        const upBeta = await runUp({
          worktreePath: wtBetaDir,
          registry: { stateDir },
          proxyManager,
        });

        const alphaProject = upAlpha.resources.infra?.project_name;
        const betaProject = upBeta.resources.infra?.project_name;
        expect(alphaProject).toBeTruthy();
        expect(betaProject).toBeTruthy();
        expect(alphaProject).not.toBe(betaProject);
        if (alphaProject) {
          composeProjectsToCleanup.add(alphaProject);
        }
        if (betaProject) {
          composeProjectsToCleanup.add(betaProject);
        }

        expect(upAlpha.proxyBackend).toBe("builtin");
        expect(upBeta.proxyBackend).toBe("builtin");
        expect(upAlpha.routes.web?.url).not.toBe(upBeta.routes.web?.url);
        expect(upAlpha.routes.api?.url).not.toBe(upBeta.routes.api?.url);

        // 4. Launch web.mjs & api.mjs for both worktrees using prepareExecContext (`wtlane exec`).
        const startService = async (
          worktreePath: string,
          script: string,
        ): Promise<ChildProcess> => {
          const execCtx = await prepareExecContext({
            worktreePath,
            registry: { stateDir },
            proxyManager,
            autoUp: false,
          });
          const child = spawn(process.execPath, [script], {
            cwd: worktreePath,
            env: execCtx.childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          spawnedChildren.push(child);
          return child;
        };

        const alphaApiProc = await startService(wtAlphaDir, "api.mjs");
        const alphaWebProc = await startService(wtAlphaDir, "web.mjs");
        const betaApiProc = await startService(wtBetaDir, "api.mjs");
        const betaWebProc = await startService(wtBetaDir, "web.mjs");

        const alphaWebHost = upAlpha.routes.web?.host ?? "";
        const alphaApiHost = upAlpha.routes.api?.host ?? "";
        const betaWebHost = upBeta.routes.web?.host ?? "";
        const betaApiHost = upBeta.routes.api?.host ?? "";

        await Promise.all([
          waitForHttpHealth(proxyPort, alphaWebHost),
          waitForHttpHealth(proxyPort, alphaApiHost),
          waitForHttpHealth(proxyPort, betaWebHost),
          waitForHttpHealth(proxyPort, betaApiHost),
        ]);

        // 5. Verify independent routing, CORS_ORIGINS exact match, and Redis data isolation!
        const alphaWebRes = await httpRequest({
          port: proxyPort,
          hostHeader: alphaWebHost,
          reqPath: "/health",
        });
        const betaWebRes = await httpRequest({
          port: proxyPort,
          hostHeader: betaWebHost,
          reqPath: "/health",
        });
        expect(JSON.parse(alphaWebRes.body)).toMatchObject({
          ok: true,
          service: "web",
          apiUrl: upAlpha.routes.api?.url,
        });
        expect(JSON.parse(betaWebRes.body)).toMatchObject({
          ok: true,
          service: "web",
          apiUrl: upBeta.routes.api?.url,
        });

        // Write distinct keys to each worktree's isolated Compose Redis through the proxy.
        const alphaSet = await httpRequest({
          port: proxyPort,
          hostHeader: alphaApiHost,
          method: "POST",
          reqPath: "/kv",
          body: JSON.stringify({ key: "shared_key", value: "alpha-only-value" }),
        });
        expect(alphaSet.statusCode).toBe(200);
        expect(alphaSet.headers["access-control-allow-origin"]).toBe(upAlpha.routes.web?.url);

        const betaSet = await httpRequest({
          port: proxyPort,
          hostHeader: betaApiHost,
          method: "POST",
          reqPath: "/kv",
          body: JSON.stringify({ key: "beta_key", value: "beta-only-value" }),
        });
        expect(betaSet.statusCode).toBe(200);
        expect(betaSet.headers["access-control-allow-origin"]).toBe(upBeta.routes.web?.url);

        // Alpha reads its key; Beta must NOT see Alpha's key (and vice versa).
        const alphaReadOwn = await httpRequest({
          port: proxyPort,
          hostHeader: alphaApiHost,
          reqPath: "/kv?key=shared_key",
        });
        expect(JSON.parse(alphaReadOwn.body)).toMatchObject({
          ok: true,
          key: "shared_key",
          value: "alpha-only-value",
        });

        const betaReadAlphaKey = await httpRequest({
          port: proxyPort,
          hostHeader: betaApiHost,
          reqPath: "/kv?key=shared_key",
        });
        expect(JSON.parse(betaReadAlphaKey.body)).toMatchObject({
          ok: true,
          key: "shared_key",
          value: null,
        });

        const alphaReadBetaKey = await httpRequest({
          port: proxyPort,
          hostHeader: alphaApiHost,
          reqPath: "/kv?key=beta_key",
        });
        expect(JSON.parse(alphaReadBetaKey.body)).toMatchObject({
          ok: true,
          key: "beta_key",
          value: null,
        });

        // 6. Stop alpha's node processes, manually `rm -rf` wt-alpha, and run `wtlane gc`.
        await stopChildProcess(alphaApiProc);
        await stopChildProcess(alphaWebProc);
        await rm(wtAlphaDir, { recursive: true, force: true });

        const gcRes = await runGc({
          cwd: repoDir,
          registry: { stateDir },
          proxyManager,
        });
        expect(gcRes.failures).toEqual([]);
        expect(gcRes.cleanedWorkspaces.map((w) => w.slug)).toEqual([upAlpha.slug]);

        // Verify alpha containers, volumes, registry entry, and proxy route are 100% gone!
        const alphaContainers = await dockerCmd([
          "ps",
          "-aq",
          "--filter",
          `label=com.docker.compose.project=${alphaProject}`,
        ]);
        expect(alphaContainers).toBe("");

        const alphaVolumes = await dockerCmd([
          "volume",
          "ls",
          "-q",
          "--filter",
          `label=com.docker.compose.project=${alphaProject}`,
        ]);
        expect(alphaVolumes).toBe("");

        const regAfterGc = await readRegistry({ stateDir });
        expect(regAfterGc.workspaces[upAlpha.worktree.workspaceId]).toBeUndefined();
        expect(regAfterGc.workspaces[upBeta.worktree.workspaceId]).toBeDefined();

        const alphaRouteAfterGc = await httpRequest({
          port: proxyPort,
          hostHeader: alphaApiHost,
          reqPath: "/health",
        });
        expect(alphaRouteAfterGc.statusCode).toBe(404);

        // Verify sibling worktree beta is completely unaffected and still serves its isolated Redis data!
        const betaHealthAfterGc = await httpRequest({
          port: proxyPort,
          hostHeader: betaWebHost,
          reqPath: "/health",
        });
        expect(betaHealthAfterGc.statusCode).toBe(200);

        const betaDataAfterGc = await httpRequest({
          port: proxyPort,
          hostHeader: betaApiHost,
          reqPath: "/kv?key=beta_key",
        });
        expect(betaDataAfterGc.statusCode).toBe(200);
        expect(betaDataAfterGc.headers["access-control-allow-origin"]).toBe(upBeta.routes.web?.url);
        expect(JSON.parse(betaDataAfterGc.body)).toMatchObject({
          ok: true,
          key: "beta_key",
          value: "beta-only-value",
        });

        await stopChildProcess(betaApiProc);
        await stopChildProcess(betaWebProc);
      } finally {
        for (const child of spawnedChildren) {
          await stopChildProcess(child);
        }
        await builtinBackend.stop({ stateDir }).catch(() => {});
        for (const projectName of composeProjectsToCleanup) {
          await dockerCmd(["compose", "-p", projectName, "down", "-v", "--remove-orphans"]).catch(
            () => {},
          );
        }
      }
    },
    90_000,
  );
});
