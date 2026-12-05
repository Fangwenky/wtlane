import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertRegistrySafe,
  readRegistry,
  runDown,
  runStatus,
  runUp,
} from "../../src/core/index.js";
import {
  assertValidSubdomain,
  BuiltinProxyBackend,
  isValidSubdomain,
  PortlessBackend,
  ProxyError,
  ProxyManager,
} from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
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

interface FakePortlessHandle {
  readonly binDir: string;
  readonly logFile: string;
  readInvocations(): Promise<string[][]>;
}

/**
 * Creates a real executable Node.js shim named `portless` in a temp directory
 * that logs every argv invocation as JSON lines and simulates configurable
 * running/stopped/error/timeout behaviors.
 */
async function createFakePortlessShim(
  dir: string,
  behavior: {
    readonly helpText?: string;
    readonly statusExitCode?: number;
    readonly statusStdout?: string;
    readonly statusAfterStartStdout?: string;
    readonly startExitCode?: number;
    readonly startStderr?: string;
    readonly sleepMsOnStatus?: number;
    readonly failAliasSubdomains?: readonly string[];
  },
): Promise<FakePortlessHandle> {
  const binDir = path.join(dir, "fake-bin");
  await mkdir(binDir, { recursive: true });
  const logFile = path.join(dir, "portless-calls.jsonl");
  const stateFlagFile = path.join(dir, "portless-started.flag");
  const shimPath = path.join(binDir, "portless");

  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const flagFile = ${JSON.stringify(stateFlagFile)};
const behavior = ${JSON.stringify(behavior)};

fs.appendFileSync(logFile, JSON.stringify(args) + "\\n", "utf8");

function finish() {
  if (args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(behavior.helpText ?? "Usage: portless <command>\\nCommands:\\n  proxy  Manage proxy\\n  alias  Manage route aliases\\n");
    process.exit(0);
  }
  if (args[0] === "proxy" && args[1] === "status") {
    const started = fs.existsSync(flagFile);
    if (started && behavior.statusAfterStartStdout) {
      process.stdout.write(behavior.statusAfterStartStdout);
      process.exit(0);
    }
    if (behavior.statusStdout) {
      process.stdout.write(behavior.statusStdout);
    }
    process.exit(behavior.statusExitCode ?? 0);
  }
  if (args[0] === "proxy" && args[1] === "start") {
    if ((behavior.startExitCode ?? 0) !== 0) {
      process.stderr.write(behavior.startStderr ?? "portless start failed\\n");
      process.exit(behavior.startExitCode);
    }
    fs.writeFileSync(flagFile, "started", "utf8");
    process.stdout.write("Portless proxy started\\n");
    process.exit(0);
  }
  if (args[0] === "alias") {
    if (args[1] !== "--remove" && Array.isArray(behavior.failAliasSubdomains) && behavior.failAliasSubdomains.includes(args[1])) {
      process.stderr.write("simulated alias registration failure for " + args[1] + "\\n");
      process.exit(1);
    }
    process.stdout.write("ok\\n");
    process.exit(0);
  }
  process.stderr.write("Unknown args: " + args.join(" ") + "\\n");
  process.exit(1);
}

if (args[0] === "proxy" && args[1] === "status" && behavior.sleepMsOnStatus) {
  setTimeout(finish, behavior.sleepMsOnStatus);
} else {
  finish();
}
`;

  await writeFile(shimPath, script, { encoding: "utf8", mode: 0o755 });
  await chmod(shimPath, 0o755);

  return {
    binDir,
    logFile,
    async readInvocations(): Promise<string[][]> {
      try {
        const raw = await readFile(logFile, "utf8");
        return raw
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    },
  };
}

async function initDemoRepo(
  repoDir: string,
  proxySection: string,
  portPoolStart = 49100,
): Promise<string> {
  await mkdir(repoDir, { recursive: true });
  await git(repoDir, ["init", "-b", "main"]);
  await writeFile(
    path.join(repoDir, "wtlane.toml"),
    `
version = 1

[project]
name = "portless-demo"

[ports]
pool = [${portPoolStart}, ${portPoolStart + 99}]
slot_size = 10

[ports.services]
web = 0

[env]
output_mode = "file"
target = ".env.wtlane"

[env.vars]
PORT = "{{ports.web}}"
APP_URL = "{{routes.web.url}}"
APP_HOST = "{{routes.web.host}}"
APP_HOSTNAME = "{{routes.web.hostname}}"
APP_PROTO = "{{routes.web.protocol}}"

${proxySection}

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`,
    "utf8",
  );
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "init"]);
  return realpath(repoDir);
}

describe("PortlessBackend & ProxyManager 4-mode switching", () => {
  const tempDirs: string[] = [];
  const stateDirsToStop: string[] = [];
  const builtinBackend = new BuiltinProxyBackend();

  afterEach(async () => {
    for (const stateDir of stateDirsToStop.splice(0)) {
      await builtinBackend.stop({ stateDir }).catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    const realDir = await realpath(dir);
    tempDirs.push(realDir);
    return realDir;
  }

  async function makeShortStateDir(): Promise<string> {
    const dir = await mkdtemp(path.join("/tmp", "wtl-pl-"));
    const realDir = await realpath(dir);
    tempDirs.push(realDir);
    stateDirsToStop.push(realDir);
    return realDir;
  }

  it("auto mode detects and reuses already-running HTTPS (443, omitting :443) and HTTP (1355) portless proxies without ever calling proxy start or sudo", async () => {
    // Case A: running HTTPS on port 443
    const sandboxHttps = await makeTempDir("wtlane-pl-https-");
    const stateHttps = await makeShortStateDir();
    const repoHttps = await initDemoRepo(
      path.join(sandboxHttps, "repo"),
      `[proxy]\nmode = "auto"\nport = 1355`,
      49100,
    );
    const shimHttps = await createFakePortlessShim(sandboxHttps, {
      statusExitCode: 0,
      statusStdout: JSON.stringify({ running: true, protocol: "https", port: 443, pid: 4242 }),
    });

    const envHttps: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shimHttps.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };

    const upHttps = await runUp({
      worktreePath: repoHttps,
      registry: { stateDir: stateHttps },
      env: envHttps,
    });

    expect(upHttps.proxyBackend).toBe("portless");
    expect(upHttps.proxyProtocol).toBe("https");
    expect(upHttps.proxyPort).toBe(443);
    // Standard :443 omitted in both url and host!
    expect(upHttps.routes.web?.url).toBe("https://main.localhost");
    expect(upHttps.routes.web?.host).toBe("main.localhost");
    expect(upHttps.routes.web?.hostname).toBe("main.localhost");
    expect(upHttps.routes.web?.protocol).toBe("https");
    expect(upHttps.env.APP_URL).toBe("https://main.localhost");
    expect(upHttps.env.APP_HOST).toBe("main.localhost");
    expect(upHttps.aliases).toEqual(["main"]);

    // Verify registry.json persists proxy_backend and aliases safely
    const regHttps = await readRegistry({ stateDir: stateHttps });
    assertRegistrySafe(regHttps);
    const wsHttps = regHttps.workspaces[upHttps.worktree.workspaceId];
    expect(wsHttps?.proxy_backend).toBe("portless");
    expect(wsHttps?.aliases).toEqual(["main"]);

    // Verify exact argv invocations: NEVER called `proxy start` or `sudo`, DID call `alias main <relayPort> --force` (default Chain Mode)
    const httpsCalls = await shimHttps.readInvocations();
    expect(httpsCalls.some((c) => c[0] === "proxy" && c[1] === "start")).toBe(false);
    expect(httpsCalls.some((c) => c.includes("sudo"))).toBe(false);
    const httpsAliasCall = httpsCalls.find(
      (c) => c[0] === "alias" && c[1] === "main" && c[3] === "--force",
    );
    expect(httpsAliasCall).toBeDefined();
    expect(Number(httpsAliasCall?.[2])).toBeGreaterThan(0);

    // Verify `wtlane down` invokes `portless alias --remove main`
    await runDown({
      worktreePath: repoHttps,
      registry: { stateDir: stateHttps },
      env: envHttps,
    });
    const callsAfterDown = await shimHttps.readInvocations();
    expect(callsAfterDown).toContainEqual(["alias", "--remove", "main"]);

    // Case B: running HTTP on port 1355 (text status output)
    const sandboxHttp = await makeTempDir("wtlane-pl-http-");
    const stateHttp = await makeShortStateDir();
    const repoHttp = await initDemoRepo(
      path.join(sandboxHttp, "repo"),
      `[proxy]\nmode = "auto"\nport = 1355`,
      49200,
    );
    const shimHttp = await createFakePortlessShim(sandboxHttp, {
      statusExitCode: 0,
      statusStdout: "Portless proxy is running on http://localhost:1355 (PID 7777)\n",
    });

    const envHttp: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shimHttp.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };

    const upHttp = await runUp({
      worktreePath: repoHttp,
      registry: { stateDir: stateHttp },
      env: envHttp,
    });
    expect(upHttp.proxyBackend).toBe("portless");
    expect(upHttp.proxyProtocol).toBe("http");
    expect(upHttp.proxyPort).toBe(1355);
    expect(upHttp.routes.web?.url).toBe("http://main.localhost:1355");
    expect(upHttp.routes.web?.host).toBe("main.localhost:1355");

    const httpCalls = await shimHttp.readInvocations();
    expect(httpCalls.some((c) => c[0] === "proxy" && c[1] === "start")).toBe(false);
  });

  it("starts portless non-privileged via `portless proxy start --port <n>` when installed but not yet running", async () => {
    const sandbox = await makeTempDir("wtlane-pl-start-");
    const stateDir = await makeShortStateDir();
    const customPort = 2355;
    const repoDir = await initDemoRepo(
      path.join(sandbox, "repo"),
      `[proxy]\nmode = "auto"\nport = ${customPort}`,
      49300,
    );

    const shim = await createFakePortlessShim(sandbox, {
      statusExitCode: 1,
      statusStdout: "Portless proxy is not running\n",
      statusAfterStartStdout: JSON.stringify({ running: true, protocol: "http", port: customPort }),
    });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };

    const upRes = await runUp({
      worktreePath: repoDir,
      registry: { stateDir },
      env,
    });

    expect(upRes.proxyBackend).toBe("portless");
    expect(upRes.proxyPort).toBe(customPort);
    expect(upRes.routes.web?.url).toBe(`http://main.localhost:${customPort}`);

    const calls = await shim.readInvocations();
    expect(calls).toContainEqual(["proxy", "start", "--port", String(customPort)]);
    const aliasCall = calls.find((c) => c[0] === "alias" && c[1] === "main" && c[3] === "--force");
    expect(aliasCall).toBeDefined();
    expect(Number(aliasCall?.[2])).toBeGreaterThan(0);
    expect(calls.some((c) => c.includes("sudo"))).toBe(false);
  });

  it("rejects invalid subdomains to prevent CLI argument injection before invoking portless", async () => {
    const sandbox = await makeTempDir("wtlane-pl-sub-");
    const shim = await createFakePortlessShim(sandbox, {
      statusExitCode: 0,
      statusStdout: JSON.stringify({ running: true, protocol: "http", port: 1355 }),
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };

    const badSubdomains = [
      "-bad",
      "--force",
      "foo bar",
      "bad\nline",
      "bad\x00null",
      "dir/traversal",
      "back\\slash",
      ".leading-dot",
      "trailing-dot.",
      "double..dot",
      "UPPERCASE",
      "a".repeat(64),
      `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(20)}`,
    ];

    const portless = new PortlessBackend();

    for (const bad of badSubdomains) {
      expect(isValidSubdomain(bad), `expected ${JSON.stringify(bad)} invalid`).toBe(false);
      expect(() => assertValidSubdomain(bad)).toThrow(ProxyError);
      await expect(
        portless.registerRoutes(
          {
            workspaceId: "ws-1",
            routes: [
              {
                name: "web",
                service: "web",
                subdomain: bad,
                hostname: `${bad}.localhost`,
                path: "/",
                port: 40000,
              },
            ],
          },
          { env },
        ),
      ).rejects.toThrow(ProxyError);
    }

    // Valid multi-label DNS subdomains are accepted
    expect(isValidSubdomain("feat-auth")).toBe(true);
    expect(isValidSubdomain("api.v1.feat-auth")).toBe(true);
    expect(isValidSubdomain("a")).toBe(true);

    // Ensure the fake portless binary was NEVER invoked for any invalid subdomain!
    expect(await shim.readInvocations()).toEqual([]);
  });

  it("falls back seamlessly to builtin in auto mode (recording reason for status), errors clearly in portless mode, and degrades to 127.0.0.1 in off/--no-proxy mode", async () => {
    const sandbox = await makeTempDir("wtlane-pl-fallback-");
    const emptyBinDir = path.join(sandbox, "empty-bin");
    await mkdir(emptyBinDir, { recursive: true });
    // Keep only system dirs needed for git; omit any portless binary
    const envNoPortless: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${emptyBinDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    };

    // 1. mode = "auto" with missing portless -> seamless fallback to builtin + fallbackReason recorded
    const stateAuto = await makeShortStateDir();
    const autoPort = await allocateFreePort();
    const repoAuto = await initDemoRepo(
      path.join(sandbox, "repo-auto"),
      `[proxy]\nmode = "auto"\nport = ${autoPort}`,
      49400,
    );

    const upAuto = await runUp({
      worktreePath: repoAuto,
      registry: { stateDir: stateAuto },
      env: envNoPortless,
    });
    expect(upAuto.proxyBackend).toBe("builtin");
    expect(upAuto.proxyPort).toBe(autoPort);
    expect(upAuto.proxyFallbackReason).toMatch(/portless/i);
    expect(upAuto.routes.web?.url).toBe(`http://main.localhost:${autoPort}`);

    const statusAuto = await runStatus({
      worktreePath: repoAuto,
      registry: { stateDir: stateAuto },
      env: envNoPortless,
    });
    expect(statusAuto.workspaces[0]?.proxy_backend).toBe("builtin");
    expect(statusAuto.workspaces[0]?.proxy_fallback_reason).toMatch(/portless/i);

    const manager = new ProxyManager();
    const proxyStatusAuto = await manager.status(
      { mode: "auto", port: autoPort, domain: "localhost" },
      { stateDir: stateAuto, env: envNoPortless, cwd: repoAuto },
    );
    expect(proxyStatusAuto.backend).toBe("builtin");
    expect(proxyStatusAuto.running).toBe(true);
    expect(proxyStatusAuto.fallbackReason).toMatch(/portless/i);

    // 2. mode = "auto" with timing-out portless -> falls back cleanly to builtin
    const stateTimeout = await makeShortStateDir();
    const timeoutPort = await allocateFreePort();
    const slowShimDir = path.join(sandbox, "slow-shim");
    await mkdir(slowShimDir, { recursive: true });
    const slowShim = await createFakePortlessShim(slowShimDir, {
      sleepMsOnStatus: 1_000,
    });
    const envSlow: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${slowShim.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    const fastTimeoutManager = new ProxyManager({
      portless: new PortlessBackend({ detectTimeoutMs: 150 }),
    });
    const preparedSlow = await fastTimeoutManager.prepare(
      { mode: "auto", port: timeoutPort, domain: "localhost" },
      { stateDir: stateTimeout, env: envSlow, cwd: repoAuto },
    );
    expect(preparedSlow.kind).toBe("builtin");
    expect(preparedSlow.fallbackReason).toMatch(/timed out/i);

    // 3. mode = "portless" with missing portless -> explicit error with actionable guidance
    const stateForcePortless = await makeShortStateDir();
    const repoPortless = await initDemoRepo(
      path.join(sandbox, "repo-portless"),
      `[proxy]\nmode = "portless"\nport = 1355`,
      49500,
    );
    let portlessErr: unknown;
    try {
      await runUp({
        worktreePath: repoPortless,
        registry: { stateDir: stateForcePortless },
        env: envNoPortless,
      });
    } catch (err) {
      portlessErr = err;
    }
    expect(portlessErr).toBeInstanceOf(ProxyError);
    expect((portlessErr as ProxyError).code).toBe("PORTLESS_NOT_AVAILABLE");
    expect((portlessErr as ProxyError).message).toContain("npm i -g portless");
    expect((portlessErr as ProxyError).message).toContain("mode");

    // 4. mode = "off" and `--no-proxy` -> degrades cleanly to http://127.0.0.1:<port> without starting proxy
    const stateOff = await makeShortStateDir();
    const repoOff = await initDemoRepo(
      path.join(sandbox, "repo-off"),
      `[proxy]\nmode = "off"\nport = 1355`,
      49600,
    );
    const upOff = await runUp({
      worktreePath: repoOff,
      registry: { stateDir: stateOff },
      env: envNoPortless,
    });
    expect(upOff.proxyBackend).toBe("off");
    expect(upOff.routes.web?.url).toBe(`http://127.0.0.1:${upOff.ports.web}`);
    expect(upOff.routes.web?.host).toBe(`127.0.0.1:${upOff.ports.web}`);
    expect(upOff.routes.web?.hostname).toBe("127.0.0.1");
    expect(upOff.env.APP_URL).toBe(`http://127.0.0.1:${upOff.ports.web}`);
    expect((await builtinBackend.status(undefined, { stateDir: stateOff })).running).toBe(false);

    // `--no-proxy` overrides mode = "portless" cleanly!
    const upNoProxy = await runUp({
      worktreePath: repoPortless,
      registry: { stateDir: stateForcePortless },
      env: envNoPortless,
      noProxy: true,
    });
    expect(upNoProxy.proxyBackend).toBe("off");
    expect(upNoProxy.routes.web?.url).toBe(`http://127.0.0.1:${upNoProxy.ports.web}`);
    expect((await builtinBackend.status(undefined, { stateDir: stateForcePortless })).running).toBe(
      false,
    );
  });

  it("rolls back newly registered portless aliases on mid-batch failure (preserving prior aliases) and reloads built-in proxy when switching to --no-proxy", async () => {
    // 1. Multi-route portless partial rollback preserving priorAliases
    const sandbox = await makeTempDir("wtlane-pl-rollback-");
    const stateRollback = await makeShortStateDir();
    const repoRollback = path.join(sandbox, "repo-rb");
    await mkdir(repoRollback, { recursive: true });
    await git(repoRollback, ["init", "-b", "main"]);

    // First up with 1 route (`web`) so `main` becomes a pre-existing `priorAlias`.
    await writeFile(
      path.join(repoRollback, "wtlane.toml"),
      `
version = 1
[project]
name = "pl-rollback"
[ports]
pool = [49700, 49799]
slot_size = 10
[ports.services]
web = 0
api = 1
admin = 2
[env]
output_mode = "file"
target = ".env.wtlane"
[proxy]
mode = "portless"
port = 1355
[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`,
      "utf8",
    );
    await git(repoRollback, ["add", "."]);
    await git(repoRollback, ["commit", "-m", "init"]);

    const shim = await createFakePortlessShim(sandbox, {
      statusExitCode: 0,
      statusStdout: JSON.stringify({ running: true, protocol: "http", port: 1355 }),
      failAliasSubdomains: ["admin-main"],
    });
    const envWithShim: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };

    const initialUp = await runUp({
      worktreePath: repoRollback,
      registry: { stateDir: stateRollback },
      env: envWithShim,
    });
    expect(initialUp.aliases).toEqual(["main"]);

    // Now add 2 new routes (`api-main` succeeds, `admin-main` fails mid-batch!)
    await writeFile(
      path.join(repoRollback, "wtlane.toml"),
      `
version = 1
[project]
name = "pl-rollback"
[ports]
pool = [49700, 49799]
slot_size = 10
[ports.services]
web = 0
api = 1
admin = 2
[env]
output_mode = "file"
target = ".env.wtlane"
[proxy]
mode = "portless"
port = 1355
[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
[routes.api]
subdomain = "api-{{worktree.slug}}"
port_ref = "api"
[routes.admin]
subdomain = "admin-{{worktree.slug}}"
port_ref = "admin"
`,
      "utf8",
    );

    await expect(
      runUp({
        worktreePath: repoRollback,
        registry: { stateDir: stateRollback },
        env: envWithShim,
      }),
    ).rejects.toThrow(ProxyError);

    const calls = await shim.readInvocations();
    // Newly created `api-main` MUST be rolled back via `alias --remove api-main`!
    expect(calls).toContainEqual(["alias", "--remove", "api-main"]);
    // Pre-existing `main` MUST NOT be removed during rollback!
    expect(calls).not.toContainEqual(["alias", "--remove", "main"]);

    // Registry entry rolled back to original `main` alias
    const regAfterRollback = await readRegistry({ stateDir: stateRollback });
    expect(regAfterRollback.workspaces[initialUp.worktree.workspaceId]?.aliases).toEqual(["main"]);

    // 2. Switching from builtin mode to `--no-proxy` immediately hot-reloads built-in proxy to drop stale route
    const stateSwitch = await makeShortStateDir();
    const switchPort = await allocateFreePort();
    const repoSwitch = await initDemoRepo(
      path.join(sandbox, "repo-switch"),
      `[proxy]\nmode = "builtin"\nport = ${switchPort}`,
      49800,
    );

    const builtinUp = await runUp({
      worktreePath: repoSwitch,
      registry: { stateDir: stateSwitch },
    });
    expect(builtinUp.proxyBackend).toBe("builtin");

    const httpStatus = (hostHeader: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: switchPort,
            method: "GET",
            path: "/",
            headers: { Host: hostHeader },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });

    // Route is registered in running built-in proxy (502 since no upstream server listening)
    expect(await httpStatus(`main.localhost:${switchPort}`)).toBe(502);

    // Re-up with `--no-proxy` -> built-in proxy immediately reloads and returns 404 for old route!
    const noProxyUp = await runUp({
      worktreePath: repoSwitch,
      registry: { stateDir: stateSwitch },
      noProxy: true,
    });
    expect(noProxyUp.proxyBackend).toBe("off");
    expect(await httpStatus(`main.localhost:${switchPort}`)).toBe(404);
  });
});
