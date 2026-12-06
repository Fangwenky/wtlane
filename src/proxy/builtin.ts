import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, open, readFile, unlink } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  DEFAULT_CHAIN_RELAY_PORT,
  DEFAULT_PROXY_PORT,
  type ProxyTlsMode,
} from "../config/constants.js";
import type { ProxyConfig } from "../config/schema.js";
import { isProcessAlive, withFileLock } from "../core/lock.js";
import { isPortAvailable } from "../core/ports.js";
import {
  ensureStateDir,
  resolveProxyLockPath,
  resolveProxyLogPath,
  resolveProxyPidPath,
  resolveProxySockPath,
  resolveStateDir,
} from "../utils/xdg.js";
import { type ProxyDaemonRole, type ProxyPidMetadata, readProxyPidMetadata } from "./daemon.js";
import { ProxyError } from "./errors.js";
import type { ProxyMemoryRoute } from "./server.js";
import type { ProxyTelemetryRecord, ProxyTelemetrySnapshot } from "./telemetry.js";
import { resolveProxyTlsCredentials, resolveProxyTlsMode } from "./tls.js";
import {
  assertValidSubdomain,
  assertValidUnixSocketPath,
  formatRouteHost,
  formatRouteUrl,
  type ProxyBackend,
  type ProxyBackendStatus,
  type ProxyContext,
  type ProxyDetectResult,
  type ProxyProtocol,
  type ProxyRegisterResult,
  type ProxyRoutesRegistration,
  type ProxyRoutesUnregistration,
  type ProxyStartedInfo,
  type ResolvedProxyRoute,
  type ResolveRouteInput,
} from "./types.js";
import { verifySecureUdsSocket } from "./uds-rpc.js";

const execFileAsync = promisify(execFile);

export interface ProxyHealthResponse {
  readonly ok: boolean;
  readonly pid: number;
  readonly port: number;
  readonly protocol?: ProxyProtocol;
  readonly tlsMode?: ProxyTlsMode;
  readonly role?: ProxyDaemonRole;
  readonly token: string;
  readonly startedAt: string;
  readonly uptimeMs: number;
  readonly activeRoutes: number;
  readonly sockPath: string;
}

export interface ProxyRoutesResponse {
  readonly ok: boolean;
  readonly count: number;
  readonly routes: readonly ProxyMemoryRoute[];
}

export interface ProxyTelemetryResponse extends ProxyTelemetrySnapshot {
  readonly ok?: boolean;
}

export interface ProxyReloadResponse {
  readonly ok: boolean;
  readonly activeRoutes: number;
  readonly reloadedAt: string;
}

export interface ProxyShutdownResponse {
  readonly ok: boolean;
  readonly shuttingDown: boolean;
  readonly pid: number;
}

export interface ProxyStopResult {
  readonly stopped: boolean;
  readonly pid: number | null;
  readonly port: number | null;
  readonly cleanedStaleFiles: boolean;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isLikelyProxyDaemonProcess(pid: number, expectedStateDir: string): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    let cmdline = "";
    if (process.platform === "linux") {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
      cmdline = raw.replace(/\0+/g, " ");
    } else if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], {
        timeout: 1_500,
      });
      cmdline = stdout.trim();
    } else {
      return true;
    }
    if (!cmdline) {
      return false;
    }
    return (
      cmdline.includes("proxy-daemon") ||
      cmdline.includes("__proxy-daemon") ||
      cmdline.includes("daemon-entry") ||
      cmdline.includes(expectedStateDir)
    );
  } catch {
    return false;
  }
}

/**
 * Performs an HTTP request strictly over a verified local Unix Domain Socket (`socketPath`).
 */
export async function requestProxyUds<T>(
  socketPath: string,
  method: "GET" | "POST",
  requestPath: string,
  timeoutMs = 2_000,
): Promise<{ statusCode: number; body: T }> {
  const verification = await verifySecureUdsSocket(path.dirname(socketPath), socketPath);
  if (!verification.ok) {
    throw new ProxyError(
      "PROXY_DAEMON_UNREACHABLE",
      `Refusing to connect to insecure or missing proxy control socket ${socketPath}: ${
        verification.reason ?? "verification failed"
      }`,
      { backend: "builtin" },
    );
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        agent: false,
        method,
        path: requestPath,
        headers: {
          Accept: "application/json",
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          try {
            const parsed = (text.length > 0 ? JSON.parse(text) : {}) as T;
            resolve({ statusCode: res.statusCode ?? 0, body: parsed });
          } catch (error) {
            reject(
              new ProxyError(
                "PROXY_DAEMON_UNREACHABLE",
                `Invalid JSON response from proxy control socket ${socketPath} (${method} ${requestPath}): ${
                  error instanceof Error ? error.message : String(error)
                }`,
                { backend: "builtin", cause: error },
              ),
            );
          }
        });
        res.on("error", reject);
      },
    );

    req.on("timeout", () => {
      req.destroy(
        new ProxyError(
          "PROXY_DAEMON_UNREACHABLE",
          `Timed out after ${timeoutMs}ms calling ${method} ${requestPath} on ${socketPath}`,
          { backend: "builtin" },
        ),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

export async function queryBuiltinProxyHealth(
  sockPath: string,
  timeoutMs = 1_500,
): Promise<ProxyHealthResponse | null> {
  try {
    const res = await requestProxyUds<ProxyHealthResponse>(sockPath, "GET", "/health", timeoutMs);
    if (res.statusCode === 200 && res.body && res.body.ok && typeof res.body.pid === "number") {
      return res.body;
    }
    return null;
  } catch {
    return null;
  }
}

export async function queryBuiltinProxyRoutes(
  sockPath: string,
  timeoutMs = 1_500,
): Promise<ProxyRoutesResponse | null> {
  try {
    const res = await requestProxyUds<ProxyRoutesResponse>(sockPath, "GET", "/routes", timeoutMs);
    if (res.statusCode === 200 && res.body && res.body.ok) {
      return res.body;
    }
    return null;
  } catch {
    return null;
  }
}

function isValidTelemetryRecord(value: unknown): value is ProxyTelemetryRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.ts === "string" &&
    typeof obj.workspace_id === "string" &&
    typeof obj.slug === "string" &&
    typeof obj.service === "string" &&
    typeof obj.method === "string" &&
    typeof obj.pathname === "string" &&
    typeof obj.status === "number" &&
    typeof obj.duration_ms === "number" &&
    (obj.protocol === "http" || obj.protocol === "ws")
  );
}

/**
 * Queries `GET /telemetry` from a running built-in proxy daemon via UDS.
 * Gracefully returns `null` when the daemon is not running, unreachable, or
 * an older daemon version responds with 404.
 */
export async function queryBuiltinProxyTelemetry(
  sockPath: string,
  timeoutMs = 1_500,
): Promise<ProxyTelemetrySnapshot | null> {
  try {
    const res = await requestProxyUds<ProxyTelemetryResponse>(
      sockPath,
      "GET",
      "/telemetry",
      timeoutMs,
    );
    if (res.statusCode !== 200 || !res.body) {
      return null;
    }
    const body = res.body as unknown as Record<string, unknown>;
    if (
      !Array.isArray(body.recent) ||
      typeof body.total_requests_60s !== "number" ||
      typeof body.started_at !== "string" ||
      typeof body.per_lane_counts_60s !== "object" ||
      body.per_lane_counts_60s === null ||
      Array.isArray(body.per_lane_counts_60s)
    ) {
      return null;
    }

    const recent: ProxyTelemetryRecord[] = [];
    for (const item of body.recent) {
      if (isValidTelemetryRecord(item)) {
        recent.push({
          ts: item.ts,
          workspace_id: item.workspace_id,
          slug: item.slug,
          service: item.service,
          method: item.method,
          pathname: item.pathname,
          status: item.status,
          duration_ms: item.duration_ms,
          protocol: item.protocol,
        });
      }
    }

    const perLaneCounts: Record<string, number> = {};
    for (const [k, v] of Object.entries(body.per_lane_counts_60s as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        Object.defineProperty(perLaneCounts, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    return {
      recent,
      per_lane_counts_60s: perLaneCounts,
      total_requests_60s: body.total_requests_60s,
      started_at: body.started_at,
    };
  } catch {
    return null;
  }
}

export async function getBuiltinProxyTelemetry(
  ctx: ProxyContext = {},
  timeoutMs = 1_500,
): Promise<ProxyTelemetrySnapshot | null> {
  const stateDir = resolveStateDir({ stateDir: ctx.stateDir, env: ctx.env });
  const sockPath = resolveProxySockPath({ stateDir });
  if (!(await fileExists(sockPath))) {
    return null;
  }
  return queryBuiltinProxyTelemetry(sockPath, timeoutMs);
}

/**
 * Triggers `POST /reload` on a running built-in proxy daemon via UDS.
 * Returns `null` when no daemon is running.
 */
export async function reloadBuiltinProxyIfRunning(
  ctx: ProxyContext = {},
): Promise<ProxyReloadResponse | null> {
  const stateDir = resolveStateDir({ stateDir: ctx.stateDir, env: ctx.env });
  const sockPath = resolveProxySockPath({ stateDir });
  if (!(await fileExists(sockPath))) {
    return null;
  }
  try {
    const res = await requestProxyUds<ProxyReloadResponse>(sockPath, "POST", "/reload", 2_000);
    if (res.statusCode === 200 && res.body?.ok) {
      return res.body;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Inline ESM module resolution hook used only when spawning the detached
 * proxy daemon directly from TypeScript source (e.g. inside `vitest` before
 * `pnpm build`). Rewrites relative `.js` imports to `.ts` when the `.js` file
 * does not exist on disk, relying on Node 22 native TypeScript type stripping.
 */
const TS_SOURCE_LOADER_HOOK = `
import { register } from "node:module";
const hookSource = \`
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (
      err &&
      err.code === "ERR_MODULE_NOT_FOUND" &&
      specifier.endsWith(".js") &&
      (specifier.startsWith("./") || specifier.startsWith("../"))
    ) {
      return await nextResolve(specifier.slice(0, -3) + ".ts", context);
    }
    throw err;
  }
}
\`;
register("data:text/javascript," + encodeURIComponent(hookSource));
`;

export interface DaemonSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
}

export async function resolveDaemonSpawnSpec(
  daemonArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<DaemonSpawnSpec> {
  const explicitScript = env.WTLANE_PROXY_DAEMON_SCRIPT?.trim();
  if (explicitScript && (await fileExists(explicitScript))) {
    return {
      command: process.execPath,
      args: [explicitScript, ...daemonArgs],
    };
  }

  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);

  // 1. Built package or bundle with sibling `proc-daemon.js` / `proxy-daemon.js`
  if (currentFile.endsWith(".js") || currentFile.endsWith(".mjs")) {
    const isProcDaemon =
      daemonArgs.length >= 2 && daemonArgs[0] === "--mode" && daemonArgs[1] === "proc-daemon";
    if (isProcDaemon) {
      const siblingProcDaemon = path.join(currentDir, "proc-daemon.js");
      if (await fileExists(siblingProcDaemon)) {
        return {
          command: process.execPath,
          args: [siblingProcDaemon],
        };
      }
    }

    const siblingDaemon = path.join(currentDir, "proxy-daemon.js");
    if (await fileExists(siblingDaemon)) {
      return {
        command: process.execPath,
        args: [siblingDaemon, ...daemonArgs],
      };
    }

    // 2. Sibling CLI bundle (e.g. `dist/cli.js`), checked before `process.argv[1]`
    //    and `currentFile` so a shared `chunk-*.js` is never invoked as a CLI entry.
    const siblingCli = path.join(currentDir, "cli.js");
    if (await fileExists(siblingCli)) {
      return {
        command: process.execPath,
        args: [siblingCli, "__proxy-daemon", ...daemonArgs],
      };
    }

    // 3. Self-contained CLI bundle from process.argv[1] (e.g. single-file test bundle `cli.mjs`)
    const entryArg = process.argv[1];
    if (
      entryArg &&
      (entryArg.endsWith(".js") || entryArg.endsWith(".mjs")) &&
      !entryArg.includes("vitest") &&
      (await fileExists(entryArg))
    ) {
      return {
        command: process.execPath,
        args: [entryArg, "__proxy-daemon", ...daemonArgs],
      };
    }

    // If `import.meta.url` itself is the CLI bundle, invoke it directly with `__proxy-daemon`.
    return {
      command: process.execPath,
      args: [currentFile, "__proxy-daemon", ...daemonArgs],
    };
  }

  // 3. Running directly from TypeScript source (e.g. vitest): spawn Node 22 with
  //    native strip-types + lightweight `.js` -> `.ts` ESM resolver hook.
  const tsEntry = path.join(currentDir, "daemon-entry.ts");
  const loaderImportUrl = `data:text/javascript,${encodeURIComponent(TS_SOURCE_LOADER_HOOK)}`;
  return {
    command: process.execPath,
    args: [
      "--experimental-strip-types",
      "--no-warnings",
      `--import=${loaderImportUrl}`,
      tsEntry,
      ...daemonArgs,
    ],
  };
}

async function readLogTail(logPath: string, maxLines = 20): Promise<string> {
  try {
    const content = await readFile(logPath, "utf8");
    const lines = content.split(/\r?\n/).filter((l) => l.length > 0);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

export async function readProxyLogs(
  ctx: ProxyContext = {},
  lines = 50,
): Promise<{ logPath: string; exists: boolean; content: string }> {
  const stateDir = resolveStateDir({ stateDir: ctx.stateDir, env: ctx.env });
  const logPath = resolveProxyLogPath({ stateDir });
  try {
    const raw = await readFile(logPath, "utf8");
    const allLines = raw.replace(/\r\n/g, "\n").split("\n");
    if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
      allLines.pop();
    }
    const sliced = allLines.slice(-Math.max(1, lines));
    return {
      logPath,
      exists: true,
      content: sliced.length > 0 ? `${sliced.join("\n")}\n` : "",
    };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { logPath, exists: false, content: "" };
    }
    throw error;
  }
}

export class BuiltinProxyBackend implements ProxyBackend {
  readonly kind = "builtin" as const;

  async detect(config: ProxyConfig, ctx: ProxyContext = {}): Promise<ProxyDetectResult> {
    const stateDir = resolveStateDir({ stateDir: ctx.stateDir, env: ctx.env });
    const sockPath = resolveProxySockPath({ stateDir });
    const health = await queryBuiltinProxyHealth(sockPath, 1_500);
    if (health && isProcessAlive(health.pid)) {
      return {
        available: true,
        running: true,
        protocol: health.protocol ?? "http",
        port: health.port,
        pid: health.pid,
        activeRoutes: health.activeRoutes,
        uptimeMs: health.uptimeMs,
      };
    }
    const configuredProtocol: ProxyProtocol =
      resolveProxyTlsMode(config) !== "off" ? "https" : "http";
    return {
      available: true,
      running: false,
      protocol: configuredProtocol,
      port: config.port,
    };
  }

  /**
   * Starts (or reuses) a lightweight HTTP/WS loopback telemetry relay daemon for
   * `portless` Chain Mode. Prefers `13558`, falling back to an OS-assigned
   * ephemeral loopback port (`0`) on collision — never touching portless's `:1355`.
   */
  async ensureChainRelayStarted(
    ctx: ProxyContext = {},
    options: { readonly preferredPort?: number } = {},
  ): Promise<{ readonly port: number; readonly pid: number; readonly reusedExisting: boolean }> {
    const env = ctx.env ?? process.env;
    const stateDir = await ensureStateDir(resolveStateDir({ stateDir: ctx.stateDir, env }));
    const sockPath = resolveProxySockPath({ stateDir });
    const pidPath = resolveProxyPidPath({ stateDir });
    const logPath = resolveProxyLogPath({ stateDir });
    const lockPath = resolveProxyLockPath({ stateDir });

    assertValidUnixSocketPath(sockPath);

    return withFileLock(
      lockPath,
      async () => {
        const existingHealth = await queryBuiltinProxyHealth(sockPath, 1_500);
        if (
          existingHealth &&
          isProcessAlive(existingHealth.pid) &&
          (existingHealth.protocol ?? "http") === "http" &&
          existingHealth.role === "chain-relay"
        ) {
          return {
            port: existingHealth.port,
            pid: existingHealth.pid,
            reusedExisting: true,
          };
        }

        if (existingHealth && isProcessAlive(existingHealth.pid)) {
          throw new ProxyError(
            "PROXY_PORT_MISMATCH",
            `Built-in proxy daemon is already running on 127.0.0.1:${existingHealth.port} (role=${existingHealth.role ?? "proxy"}); skipping chain relay.`,
            { backend: "builtin" },
          );
        }

        await unlink(sockPath).catch(() => {});
        await unlink(pidPath).catch(() => {});

        const preferred = options.preferredPort ?? DEFAULT_CHAIN_RELAY_PORT;
        const preferredFree = preferred > 0 ? await isPortAvailable(preferred) : false;
        const bindPort = preferredFree ? preferred : 0;

        const token = randomUUID();
        const daemonArgs = [
          "--state-dir",
          stateDir,
          "--port",
          String(bindPort),
          "--token",
          token,
          "--role",
          "chain-relay",
          "--no-control-tower",
        ];
        const spawnSpec = await resolveDaemonSpawnSpec(daemonArgs, env);

        const logHandle = await open(logPath, "a", 0o600);
        let childPid: number | undefined;
        let spawnError: Error | undefined;
        const getSpawnError = (): Error | undefined => spawnError;
        try {
          const child = spawn(spawnSpec.command, [...spawnSpec.args], {
            detached: true,
            stdio: ["ignore", logHandle.fd, logHandle.fd],
            env: {
              ...env,
              WTLANE_STATE_DIR: stateDir,
            },
          });
          child.on("error", (err) => {
            spawnError = err;
          });
          childPid = child.pid;
          child.unref();
        } finally {
          await logHandle.close();
        }

        const initialSpawnErr = getSpawnError();
        if (initialSpawnErr || !childPid) {
          throw new ProxyError(
            "PROXY_DAEMON_START_FAILED",
            `Failed to spawn telemetry chain relay daemon${initialSpawnErr ? `: ${initialSpawnErr.message}` : "."}`,
            { backend: "builtin" },
          );
        }

        const deadline = Date.now() + 6_000;
        while (Date.now() < deadline) {
          const asyncSpawnErr = getSpawnError();
          if (asyncSpawnErr) {
            throw new ProxyError(
              "PROXY_DAEMON_START_FAILED",
              `Telemetry chain relay daemon spawn failed: ${asyncSpawnErr.message}`,
              { backend: "builtin", cause: asyncSpawnErr },
            );
          }
          const health = await queryBuiltinProxyHealth(sockPath, 500);
          if (health && health.token === token) {
            return {
              port: health.port,
              pid: health.pid,
              reusedExisting: false,
            };
          }
          if (!isProcessAlive(childPid)) {
            const tail = await readLogTail(logPath, 10);
            throw new ProxyError(
              "PROXY_DAEMON_START_FAILED",
              `Telemetry chain relay daemon (PID ${childPid}) exited unexpectedly.${tail ? `\n${tail}` : ""}`,
              { backend: "builtin" },
            );
          }
          await sleep(35);
        }

        if (isProcessAlive(childPid)) {
          try {
            process.kill(childPid, "SIGTERM");
          } catch {
            // Ignore.
          }
        }
        throw new ProxyError(
          "PROXY_DAEMON_START_FAILED",
          `Timed out waiting for telemetry chain relay daemon (PID ${childPid}) on ${sockPath}.`,
          { backend: "builtin" },
        );
      },
      { timeoutMs: 10_000 },
    );
  }

  async ensureStarted(config: ProxyConfig, ctx: ProxyContext = {}): Promise<ProxyStartedInfo> {
    const env = ctx.env ?? process.env;
    const stateDir = await ensureStateDir(resolveStateDir({ stateDir: ctx.stateDir, env }));
    const sockPath = resolveProxySockPath({ stateDir });
    const pidPath = resolveProxyPidPath({ stateDir });
    const logPath = resolveProxyLogPath({ stateDir });
    const lockPath = resolveProxyLockPath({ stateDir });

    assertValidUnixSocketPath(sockPath);

    const tlsMode = resolveProxyTlsMode(config);
    const expectedProtocol: ProxyProtocol = tlsMode !== "off" ? "https" : "http";

    return withFileLock(
      lockPath,
      async () => {
        // 1. Check if a live daemon is already running for this stateDir.
        const existingHealth = await queryBuiltinProxyHealth(sockPath, 1_500);
        if (existingHealth && isProcessAlive(existingHealth.pid)) {
          const runningProtocol: ProxyProtocol = existingHealth.protocol ?? "http";
          if (existingHealth.port !== config.port || runningProtocol !== expectedProtocol) {
            throw new ProxyError(
              "PROXY_PORT_MISMATCH",
              `Built-in wtlane proxy is already running on ${runningProtocol}://127.0.0.1:${existingHealth.port} (PID ${existingHealth.pid}), which differs from requested ${expectedProtocol}://127.0.0.1:${config.port}. ` +
                'Run "wtlane proxy stop" first or update [proxy] in wtlane.toml.',
              {
                backend: "builtin",
                details: {
                  running_port: existingHealth.port,
                  running_protocol: runningProtocol,
                  requested_port: config.port,
                  requested_protocol: expectedProtocol,
                  pid: existingHealth.pid,
                },
              },
            );
          }
          return {
            kind: "builtin",
            running: true,
            protocol: runningProtocol,
            port: existingHealth.port,
            pid: existingHealth.pid,
            reusedExisting: true,
          };
        }

        // 2. Clean up stale proxy.pid / proxy.sock from a dead daemon.
        const staleMeta: ProxyPidMetadata | null = await readProxyPidMetadata(pidPath);
        if (staleMeta && isProcessAlive(staleMeta.pid)) {
          // Process alive but control socket unresponsive — wait briefly and re-probe once.
          await sleep(150);
          const retryHealth = await queryBuiltinProxyHealth(sockPath, 1_500);
          if (retryHealth) {
            const runningProtocol: ProxyProtocol = retryHealth.protocol ?? "http";
            if (retryHealth.port !== config.port || runningProtocol !== expectedProtocol) {
              throw new ProxyError(
                "PROXY_PORT_MISMATCH",
                `Built-in wtlane proxy is already running on ${runningProtocol}://127.0.0.1:${retryHealth.port} (PID ${retryHealth.pid}), which differs from requested ${expectedProtocol}://127.0.0.1:${config.port}. ` +
                  'Run "wtlane proxy stop" first or update [proxy] in wtlane.toml.',
                {
                  backend: "builtin",
                  details: {
                    running_port: retryHealth.port,
                    running_protocol: runningProtocol,
                    requested_port: config.port,
                    requested_protocol: expectedProtocol,
                    pid: retryHealth.pid,
                  },
                },
              );
            }
            return {
              kind: "builtin",
              running: true,
              protocol: runningProtocol,
              port: retryHealth.port,
              pid: retryHealth.pid,
              reusedExisting: true,
            };
          }
          throw new ProxyError(
            "PROXY_DAEMON_UNREACHABLE",
            `Found running proxy PID ${staleMeta.pid} in ${pidPath}, but control socket ${sockPath} is unresponsive. Run "wtlane proxy stop" or terminate PID ${staleMeta.pid}.`,
            { backend: "builtin", details: { pid: staleMeta.pid, sock_path: sockPath } },
          );
        }

        // Safe stale cleanup (no live owner).
        await unlink(sockPath).catch(() => {});
        await unlink(pidPath).catch(() => {});

        // 3. Refuse to silently clobber a port already bound by a non-wtlane process.
        const portFree = await isPortAvailable(config.port);
        if (!portFree) {
          throw new ProxyError(
            "PROXY_PORT_IN_USE",
            `Port ${config.port} on 127.0.0.1 is already in use by another process. ` +
              'Stop the conflicting process, choose a different [proxy].port in wtlane.toml, or pass "--no-proxy".',
            { backend: "builtin", details: { port: config.port } },
          );
        }

        // 3b. Resolve/generate TLS credentials inside lock (prevents concurrent mkcert race and skips I/O on reuse).
        const tlsCredentials =
          tlsMode !== "off"
            ? await resolveProxyTlsCredentials(config, {
                stateDir,
                env,
                cwd: ctx.cwd,
              })
            : null;

        // 4. Spawn detached singleton daemon with stdout/stderr directed to proxy.log.
        const token = randomUUID();
        const daemonArgs = [
          "--state-dir",
          stateDir,
          "--port",
          String(config.port),
          "--token",
          token,
          ...(tlsMode !== "off" ? ["--tls", tlsMode] : []),
          ...(tlsCredentials && tlsMode === "custom"
            ? ["--tls-cert", tlsCredentials.certPath, "--tls-key", tlsCredentials.keyPath]
            : []),
        ];
        const spawnSpec = await resolveDaemonSpawnSpec(daemonArgs, env);

        const logHandle = await open(logPath, "a", 0o600);
        let childPid: number | undefined;
        let spawnError: Error | undefined;
        const getSpawnError = (): Error | undefined => spawnError;
        try {
          const child = spawn(spawnSpec.command, [...spawnSpec.args], {
            detached: true,
            stdio: ["ignore", logHandle.fd, logHandle.fd],
            env: {
              ...env,
              WTLANE_STATE_DIR: stateDir,
            },
          });
          child.on("error", (err) => {
            spawnError = err;
          });
          childPid = child.pid;
          child.unref();
        } finally {
          await logHandle.close();
        }

        const initialSpawnErr = getSpawnError();
        if (initialSpawnErr || !childPid) {
          throw new ProxyError(
            "PROXY_DAEMON_START_FAILED",
            `Failed to spawn detached built-in proxy daemon process${
              initialSpawnErr ? `: ${initialSpawnErr.message}` : "."
            }`,
            { backend: "builtin", ...(initialSpawnErr ? { cause: initialSpawnErr } : {}) },
          );
        }

        // 5. Wait for UDS control socket `/health` readiness.
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const asyncSpawnErr = getSpawnError();
          if (asyncSpawnErr) {
            throw new ProxyError(
              "PROXY_DAEMON_START_FAILED",
              `Built-in proxy daemon spawn failed: ${asyncSpawnErr.message}`,
              { backend: "builtin", cause: asyncSpawnErr },
            );
          }
          const health = await queryBuiltinProxyHealth(sockPath, 500);
          if (health && health.token === token) {
            return {
              kind: "builtin",
              running: true,
              protocol: health.protocol ?? expectedProtocol,
              port: health.port,
              pid: health.pid,
              reusedExisting: false,
            };
          }
          if (!isProcessAlive(childPid)) {
            const tail = await readLogTail(logPath, 15);
            throw new ProxyError(
              "PROXY_DAEMON_START_FAILED",
              `Built-in proxy daemon (PID ${childPid}) exited unexpectedly during startup.${
                tail ? `\nRecent proxy.log:\n${tail}` : ""
              }`,
              { backend: "builtin", details: { pid: childPid, log_path: logPath } },
            );
          }
          await sleep(35);
        }

        // Clean up hung child process before throwing startup timeout error.
        if (isProcessAlive(childPid)) {
          try {
            process.kill(childPid, "SIGTERM");
          } catch {
            // Process may have exited between liveness check and kill.
          }
        }

        const tail = await readLogTail(logPath, 15);
        throw new ProxyError(
          "PROXY_DAEMON_START_FAILED",
          `Timed out waiting for built-in proxy daemon (PID ${childPid}) to respond on ${sockPath}.${
            tail ? `\nRecent proxy.log:\n${tail}` : ""
          }`,
          {
            backend: "builtin",
            details: { pid: childPid, sock_path: sockPath, log_path: logPath },
          },
        );
      },
      { timeoutMs: 12_000 },
    );
  }

  resolveRoute(input: ResolveRouteInput): ResolvedProxyRoute {
    const subdomain = assertValidSubdomain(input.subdomain);
    const hostname = `${subdomain}.${input.domain}`;
    const protocol: ProxyProtocol = input.proxyProtocol;
    const host = formatRouteHost(protocol, hostname, input.proxyPort);
    const url = formatRouteUrl(protocol, hostname, input.proxyPort, input.path);

    return {
      name: input.name,
      service: input.service,
      subdomain,
      protocol,
      hostname,
      host,
      path: input.path,
      port: input.upstreamPort,
      proxyPort: input.proxyPort,
      url,
      proxyMode: "builtin",
    };
  }

  async registerRoutes(
    _input: ProxyRoutesRegistration,
    ctx: ProxyContext = {},
  ): Promise<ProxyRegisterResult> {
    const reloaded = await reloadBuiltinProxyIfRunning(ctx);
    return {
      aliases: [],
      reloaded: Boolean(reloaded?.ok),
    };
  }

  async unregisterRoutes(_input: ProxyRoutesUnregistration, ctx: ProxyContext = {}): Promise<void> {
    await reloadBuiltinProxyIfRunning(ctx);
  }

  async stop(ctx: ProxyContext = {}): Promise<ProxyStopResult> {
    const env = ctx.env ?? process.env;
    const stateDir = resolveStateDir({ stateDir: ctx.stateDir, env });
    const sockPath = resolveProxySockPath({ stateDir });
    const pidPath = resolveProxyPidPath({ stateDir });
    const lockPath = resolveProxyLockPath({ stateDir });

    if (!(await fileExists(stateDir))) {
      return { stopped: false, pid: null, port: null, cleanedStaleFiles: false };
    }

    return withFileLock(
      lockPath,
      async () => {
        const pidMeta = await readProxyPidMetadata(pidPath);
        const health = await queryBuiltinProxyHealth(sockPath, 1_500);

        // Verify ownership before signalling any PID:
        // - If UDS /health answered (after verifySecureUdsSocket), prefer health.pid
        //   only when pidMeta agrees or pidMeta is absent.
        // - If UDS /health is absent, verify pidMeta.pid actually belongs to a wtlane
        //   proxy daemon before sending SIGTERM/SIGKILL (anti-PID-reuse).
        const pidMetaVerifiedAlive =
          pidMeta && isProcessAlive(pidMeta.pid)
            ? await isLikelyProxyDaemonProcess(pidMeta.pid, stateDir)
            : false;

        let targetPid: number | null = null;
        let targetPort: number | null = null;
        if (health) {
          if (!pidMeta || health.pid === pidMeta.pid) {
            targetPid = health.pid;
            targetPort = health.port;
          } else if (health.sockPath === sockPath) {
            // Live verified UDS daemon owns the socket; never kill the mismatched pidMeta PID.
            targetPid = health.pid;
            targetPort = health.port;
          }
        } else if (pidMeta && pidMetaVerifiedAlive) {
          targetPid = pidMeta.pid;
          targetPort = pidMeta.port;
        }

        if (!health && !pidMetaVerifiedAlive) {
          let cleanedStale = false;
          if (await fileExists(sockPath)) {
            await unlink(sockPath).catch(() => {});
            cleanedStale = true;
          }
          if (await fileExists(pidPath)) {
            await unlink(pidPath).catch(() => {});
            cleanedStale = true;
          }
          return {
            stopped: false,
            pid: null,
            port: null,
            cleanedStaleFiles: cleanedStale,
          };
        }

        // Request graceful shutdown via UDS first.
        let shutdownAcked = false;
        if (health) {
          try {
            const res = await requestProxyUds<ProxyShutdownResponse>(
              sockPath,
              "POST",
              "/shutdown",
              2_000,
            );
            shutdownAcked = res.statusCode === 200 && Boolean(res.body?.ok);
          } catch {
            shutdownAcked = false;
          }
        }

        if (!shutdownAcked && targetPid && isProcessAlive(targetPid)) {
          try {
            process.kill(targetPid, "SIGTERM");
          } catch {
            // Process may have already exited.
          }
        }

        // Wait up to 4.5s for graceful drain & self-cleanup of proxy.pid / proxy.sock.
        const deadline = Date.now() + 4_500;
        while (Date.now() < deadline) {
          const alive = targetPid ? isProcessAlive(targetPid) : false;
          const sockExists = await fileExists(sockPath);
          const pidExists = await fileExists(pidPath);
          if (!alive && !sockExists && !pidExists) {
            return {
              stopped: true,
              pid: targetPid,
              port: targetPort,
              cleanedStaleFiles: false,
            };
          }
          await sleep(30);
        }

        // If process still hung past drain timeout, send SIGTERM then SIGKILL.
        if (targetPid && isProcessAlive(targetPid)) {
          try {
            process.kill(targetPid, "SIGKILL");
          } catch {
            // Ignore.
          }
          await sleep(100);
        }

        // Verify ownership before removing leftover files if daemon was forcefully killed.
        const remainingMeta = await readProxyPidMetadata(pidPath);
        if (!remainingMeta || remainingMeta.pid === targetPid) {
          await unlink(pidPath).catch(() => {});
          await unlink(sockPath).catch(() => {});
        }

        return {
          stopped: true,
          pid: targetPid,
          port: targetPort,
          cleanedStaleFiles: true,
        };
      },
      { timeoutMs: 10_000 },
    );
  }

  async getTelemetry(
    ctx: ProxyContext = {},
    timeoutMs = 1_500,
  ): Promise<ProxyTelemetrySnapshot | null> {
    return getBuiltinProxyTelemetry(ctx, timeoutMs);
  }

  async status(config?: ProxyConfig, ctx: ProxyContext = {}): Promise<ProxyBackendStatus> {
    const stateDir = resolveStateDir({ stateDir: ctx.stateDir, env: ctx.env });
    const sockPath = resolveProxySockPath({ stateDir });
    const health = await queryBuiltinProxyHealth(sockPath, 1_500);
    if (health && isProcessAlive(health.pid)) {
      return {
        kind: "builtin",
        running: true,
        protocol: health.protocol ?? "http",
        port: health.port,
        pid: health.pid,
        activeRoutes: health.activeRoutes,
        uptimeMs: health.uptimeMs,
        sockPath,
      };
    }

    const configuredProtocol: ProxyProtocol =
      resolveProxyTlsMode(config) !== "off" ? "https" : "http";
    return {
      kind: "builtin",
      running: false,
      protocol: configuredProtocol,
      port: config?.port ?? DEFAULT_PROXY_PORT,
      activeRoutes: 0,
      sockPath,
    };
  }
}
