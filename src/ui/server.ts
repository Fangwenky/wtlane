import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, open, readFile, unlink } from "node:fs/promises";
import http from "node:http";
import { CliError } from "../cli/output.js";
import {
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  DEFAULT_UI_PORT,
  RESERVED_CONTROL_TOWER_HOSTNAME,
  RESERVED_CONTROL_TOWER_SUBDOMAIN,
} from "../config/constants.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { resolveEffectiveConfig } from "../config/resolver.js";
import type { ProxyConfig } from "../config/schema.js";
import { isProcessAlive, withFileLock } from "../core/lock.js";
import { isPortAvailable } from "../core/ports.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import { detectWorktree } from "../core/worktree.js";
import {
  createDefaultProxyManager,
  formatRouteHost,
  type PreparedProxyResolution,
  type ProxyContext,
  type ProxyManager,
  type ProxyProtocol,
  queryBuiltinProxyHealth,
  resolveDaemonSpawnSpec,
} from "../proxy/index.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import {
  ensureStateDir,
  resolveGlobalConfigPath,
  resolveProxySockPath,
  resolveStateDir,
  resolveUiLockPath,
  resolveUiLogPath,
  resolveUiPidPath,
} from "../utils/xdg.js";
import {
  type ControlTowerHandler,
  type ControlTowerHandlerDeps,
  createControlTowerHandler,
} from "./handler.js";
import { probePort } from "./probe.js";

export type UiHostingMode = "builtin" | "portless" | "standalone";

export interface UiPidMetadata {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly startedAt: string;
  readonly url: string;
  readonly hosting_mode: "standalone" | "portless";
  readonly portless_alias?: string;
  readonly portless_proxy_port?: number;
  readonly portless_proxy_protocol?: ProxyProtocol;
}

export interface StandaloneUiServerOptions {
  readonly stateDir: string;
  readonly port: number;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly token?: string;
  readonly allowedPorts?: readonly number[];
  readonly hostingMode?: "standalone" | "portless";
  readonly displayUrl?: string;
  readonly portlessAlias?: string;
  readonly portlessProxyPort?: number;
  readonly portlessProxyProtocol?: ProxyProtocol;
  readonly drainTimeoutMs?: number;
  readonly writePidFile?: boolean;
  readonly registerSignalHandlers?: boolean;
  readonly onExit?: (code: number) => void;
  readonly handlerOverrides?: Partial<ControlTowerHandlerDeps>;
}

export interface RunningStandaloneUiServer {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly startedAt: string;
  readonly pidPath: string;
  readonly url: string;
  readonly handler: ControlTowerHandler;
  shutdown(reason?: string): Promise<void>;
}

export interface EnsureControlTowerOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly port?: number;
  readonly proxyConfig?: ProxyConfig;
  readonly proxyManager?: ProxyManager;
}

export interface ForegroundUiServerOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly port?: number;
  readonly handlerOverrides?: Partial<ControlTowerHandlerDeps>;
}

export interface EnsureControlTowerResult {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly hosting_mode: UiHostingMode;
  readonly pid: number | null;
  readonly reused: boolean;
  readonly ui_port?: number;
  readonly portless_alias?: string;
  readonly warnings: readonly string[];
}

export interface StopUiServerOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly proxyManager?: ProxyManager;
}

export interface StopUiServerResult {
  readonly stopped: boolean;
  readonly pid: number | null;
  readonly port: number | null;
  readonly removed_alias: string | null;
  readonly cleaned_stale_files: boolean;
  readonly builtin_proxy_preserved: boolean;
  readonly warnings: readonly string[];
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

async function readLogTail(logPath: string, maxLines = 20): Promise<string> {
  try {
    const content = await readFile(logPath, "utf8");
    const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

function formatLogLine(message: string): string {
  return `[${new Date().toISOString()}] [pid=${process.pid}] ${message}\n`;
}

/**
 * Formats a canonical Control Tower root URL ending with `/` so it always
 * conforms to the strict `openBrowserSafely()` whitelist regex.
 */
export function formatControlTowerUrl(
  protocol: ProxyProtocol,
  hostname: string,
  port: number,
): string {
  const host = formatRouteHost(protocol, hostname, port);
  return `${protocol}://${host}/`;
}

export function parseUiPidMetadata(raw: string): UiPidMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.pid !== "number" ||
      !Number.isInteger(obj.pid) ||
      obj.pid <= 0 ||
      typeof obj.port !== "number" ||
      !Number.isInteger(obj.port) ||
      obj.port < 1 ||
      obj.port > 65535 ||
      typeof obj.token !== "string" ||
      obj.token.length === 0 ||
      typeof obj.startedAt !== "string" ||
      typeof obj.url !== "string" ||
      obj.url.length === 0 ||
      (obj.hosting_mode !== "standalone" && obj.hosting_mode !== "portless")
    ) {
      return null;
    }

    const alias =
      typeof obj.portless_alias === "string" && obj.portless_alias.length > 0
        ? obj.portless_alias
        : undefined;
    const proxyPort =
      typeof obj.portless_proxy_port === "number" &&
      Number.isInteger(obj.portless_proxy_port) &&
      obj.portless_proxy_port >= 1 &&
      obj.portless_proxy_port <= 65535
        ? obj.portless_proxy_port
        : undefined;
    const proxyProtocol: ProxyProtocol | undefined =
      obj.portless_proxy_protocol === "http" || obj.portless_proxy_protocol === "https"
        ? obj.portless_proxy_protocol
        : undefined;

    return {
      pid: obj.pid,
      port: obj.port,
      token: obj.token,
      startedAt: obj.startedAt,
      url: obj.url,
      hosting_mode: obj.hosting_mode,
      ...(alias ? { portless_alias: alias } : {}),
      ...(proxyPort !== undefined ? { portless_proxy_port: proxyPort } : {}),
      ...(proxyProtocol ? { portless_proxy_protocol: proxyProtocol } : {}),
    };
  } catch {
    return null;
  }
}

export async function readUiPidMetadata(pidPath: string): Promise<UiPidMetadata | null> {
  try {
    const raw = await readFile(pidPath, "utf8");
    return parseUiPidMetadata(raw);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    return null;
  }
}

/**
 * Starts a standalone loopback (`127.0.0.1`) Control Tower HTTP/SSE server,
 * atomically writes safe metadata to `ui.pid` (NEVER storing `csrfToken`),
 * and performs ownership-verified cleanup on graceful shutdown.
 */
export async function startStandaloneUiServer(
  options: StandaloneUiServerOptions,
): Promise<RunningStandaloneUiServer> {
  const stateDir = await ensureStateDir(options.stateDir);
  const pidPath = resolveUiPidPath({ stateDir });
  const token = options.token ?? randomUUID();
  const startedAt = new Date().toISOString();
  const drainTimeoutMs = options.drainTimeoutMs ?? 2_000;
  const writePidFile = options.writePidFile !== false;
  const hostingMode = options.hostingMode ?? "standalone";

  const extraAllowedPorts = new Set<number>();
  for (const p of options.allowedPorts ?? []) {
    if (Number.isInteger(p) && p >= 1 && p <= 65535) {
      extraAllowedPorts.add(p);
    }
  }
  if (
    options.portlessProxyPort !== undefined &&
    Number.isInteger(options.portlessProxyPort) &&
    options.portlessProxyPort >= 1 &&
    options.portlessProxyPort <= 65535
  ) {
    extraAllowedPorts.add(options.portlessProxyPort);
  }

  let actualPort = options.port;
  const handler = createControlTowerHandler({
    stateDir,
    cwd: options.cwd,
    env: options.env,
    configDir: options.configDir,
    homeDir: options.homeDir,
    ...options.handlerOverrides,
    getAllowedPorts: () => {
      const ports = new Set<number>(extraAllowedPorts);
      if (actualPort >= 1 && actualPort <= 65535) {
        ports.add(actualPort);
      }
      return ports;
    },
  });

  const server = http.createServer((req, res) => {
    void handler.handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      const addr = server.address();
      if (addr && typeof addr === "object") {
        actualPort = addr.port;
      }
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    // Strictly bind 127.0.0.1 only — never 0.0.0.0.
    server.listen({ host: "127.0.0.1", port: options.port });
  });

  const displayUrl = options.displayUrl ?? formatControlTowerUrl("http", "127.0.0.1", actualPort);

  const cleanupOwnedPidFile = async (): Promise<void> => {
    if (!writePidFile) {
      return;
    }
    const onDisk = await readUiPidMetadata(pidPath);
    if (onDisk && onDisk.pid === process.pid && onDisk.token === token) {
      await unlink(pidPath).catch(() => {});
    }
  };

  if (writePidFile) {
    // Strictly omit `csrfToken` from `ui.pid` (memory-only secret).
    const pidMeta: UiPidMetadata = {
      pid: process.pid,
      port: actualPort,
      token,
      startedAt,
      url: displayUrl,
      hosting_mode: hostingMode,
      ...(options.portlessAlias ? { portless_alias: options.portlessAlias } : {}),
      ...(options.portlessProxyPort !== undefined
        ? { portless_proxy_port: options.portlessProxyPort }
        : {}),
      ...(options.portlessProxyProtocol
        ? { portless_proxy_protocol: options.portlessProxyProtocol }
        : {}),
    };
    try {
      await writeFileAtomic(pidPath, `${JSON.stringify(pidMeta, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      await handler.dispose().catch(() => {});
      server.close();
      throw error;
    }
  }

  let shutdownPromise: Promise<void> | null = null;
  const onSigTerm = (): void => {
    void shutdown("SIGTERM");
  };
  const onSigInt = (): void => {
    void shutdown("SIGINT");
  };

  const shutdown = (reason = "shutdown"): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);

      await handler.dispose().catch(() => {});
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          server.closeAllConnections();
          finish();
        }, drainTimeoutMs);
        timer.unref();
        server.close(() => finish());
        server.closeIdleConnections();
      });

      await cleanupOwnedPidFile();
      if (options.registerSignalHandlers !== false) {
        process.stdout.write(formatLogLine(`Control Tower UI server stopped (${reason})`));
      }
      if (options.onExit) {
        options.onExit(0);
      }
    })();
    return shutdownPromise;
  };

  if (options.registerSignalHandlers !== false) {
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
    process.stdout.write(
      formatLogLine(
        `Control Tower UI server listening on http://127.0.0.1:${actualPort}/ (mode=${hostingMode})`,
      ),
    );
  }

  return {
    pid: process.pid,
    port: actualPort,
    token,
    startedAt,
    pidPath,
    url: displayUrl,
    handler,
    shutdown,
  };
}

/**
 * CLI entrypoint invoked by `dist/proxy-daemon.js --mode ui ...` to host the
 * detached standalone Control Tower server without adding a second tsup entry.
 */
export async function runUiDaemonCli(argv: readonly string[]): Promise<void> {
  let stateDir = "";
  let portStr = "";
  let token: string | undefined;
  let cwd: string | undefined;
  let hostingMode: "standalone" | "portless" = "standalone";
  let displayUrl: string | undefined;
  let portlessAlias: string | undefined;
  let proxyPort: number | undefined;
  let proxyProtocol: ProxyProtocol | undefined;
  const allowedPorts: number[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--state-dir" && next) {
      stateDir = next;
      i += 1;
    } else if (arg === "--port" && next) {
      portStr = next;
      i += 1;
    } else if (arg === "--token" && next) {
      token = next;
      i += 1;
    } else if (arg === "--cwd" && next) {
      cwd = next;
      i += 1;
    } else if (arg === "--hosting-mode" && next) {
      if (next === "portless" || next === "standalone") {
        hostingMode = next;
      }
      i += 1;
    } else if (arg === "--url" && next) {
      displayUrl = next;
      i += 1;
    } else if (arg === "--portless-alias" && next) {
      portlessAlias = next;
      i += 1;
    } else if (arg === "--proxy-port" && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        proxyPort = parsed;
      }
      i += 1;
    } else if (arg === "--proxy-protocol" && next) {
      if (next === "http" || next === "https") {
        proxyProtocol = next;
      }
      i += 1;
    } else if (arg === "--allowed-ports" && next) {
      for (const raw of next.split(",")) {
        const parsed = Number.parseInt(raw.trim(), 10);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
          allowedPorts.push(parsed);
        }
      }
      i += 1;
    }
  }

  if (!stateDir) {
    process.stderr.write("wtlane ui daemon: missing required --state-dir argument\n");
    process.exit(1);
  }

  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write(`wtlane ui daemon: invalid --port value ${JSON.stringify(portStr)}\n`);
    process.exit(1);
  }

  try {
    await startStandaloneUiServer({
      stateDir,
      port,
      cwd,
      token,
      allowedPorts,
      hostingMode,
      displayUrl,
      portlessAlias,
      portlessProxyPort: proxyPort,
      portlessProxyProtocol: proxyProtocol,
      registerSignalHandlers: true,
      onExit: (code) => {
        process.exit(code);
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`wtlane ui daemon fatal error: ${message}\n`);
    process.exit(1);
  }
}

async function resolveEffectiveProxyConfigForUi(
  cwd: string,
  env: NodeJS.ProcessEnv,
  configDir?: string,
  homeDir?: string,
): Promise<ProxyConfig> {
  const defaultProxy: ProxyConfig = {
    mode: DEFAULT_PROXY_MODE,
    port: DEFAULT_PROXY_PORT,
    domain: DEFAULT_PROXY_DOMAIN,
  };
  try {
    const wt = await detectWorktree(cwd);
    const resolved = await resolveEffectiveConfig(wt, {
      env,
      ...(configDir ? { configDir } : {}),
      ...(homeDir ? { homeDir } : {}),
    });
    return resolved.config.proxy;
  } catch {
    try {
      const global = await loadGlobalConfig(
        resolveGlobalConfigPath({
          env,
          ...(configDir ? { configDir } : {}),
          ...(homeDir ? { homeDir } : {}),
        }),
      );
      return global.config.proxy;
    } catch {
      return defaultProxy;
    }
  }
}

async function terminatePidGracefully(pid: number, pidPath: string, token: string): Promise<void> {
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process may have exited already.
    }
  }

  const deadline = Date.now() + 3_500;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      break;
    }
    await sleep(30);
  }

  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore.
    }
    await sleep(100);
  }

  const remaining = await readUiPidMetadata(pidPath);
  if (!remaining || (remaining.pid === pid && remaining.token === token)) {
    await unlink(pidPath).catch(() => {});
  }
}

interface SpawnedUiDaemonResult {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly startedAt: string;
  readonly reused: boolean;
  readonly pidMeta: UiPidMetadata;
}

async function ensureStandaloneUiDaemonLocked(params: {
  readonly stateDir: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly explicitPort?: number;
  readonly extraAllowedPorts?: readonly number[];
  readonly hostingMode: "standalone" | "portless";
  readonly portlessProxyPort?: number;
  readonly portlessProxyProtocol?: ProxyProtocol;
}): Promise<SpawnedUiDaemonResult> {
  const { stateDir, cwd, env, explicitPort, hostingMode } = params;
  const pidPath = resolveUiPidPath({ stateDir });
  const logPath = resolveUiLogPath({ stateDir });

  // 1. Check if a live, reachable UI daemon is already running.
  const existing = await readUiPidMetadata(pidPath);
  if (existing && isProcessAlive(existing.pid)) {
    const probed = await probePort(existing.port, 500);
    if (probed.listening) {
      if (explicitPort !== undefined && existing.port !== explicitPort) {
        throw new CliError(
          "UI_PORT_MISMATCH",
          `Control Tower UI server is already running on 127.0.0.1:${existing.port} (PID ${existing.pid}), which differs from requested port ${explicitPort}. Run "wtlane ui --stop" first.`,
          {
            details: {
              running_port: existing.port,
              requested_port: explicitPort,
              pid: existing.pid,
            },
          },
        );
      }

      const needsPortlessRestart =
        hostingMode === "portless" &&
        params.portlessProxyPort !== undefined &&
        existing.portless_proxy_port !== params.portlessProxyPort;

      if (!needsPortlessRestart) {
        return {
          pid: existing.pid,
          port: existing.port,
          token: existing.token,
          startedAt: existing.startedAt,
          reused: true,
          pidMeta: existing,
        };
      }

      // Existing daemon did not whitelist the new portless proxy port; restart cleanly.
      await terminatePidGracefully(existing.pid, pidPath, existing.token);
    } else {
      await terminatePidGracefully(existing.pid, pidPath, existing.token);
    }
  } else if (existing) {
    await unlink(pidPath).catch(() => {});
  }

  // 2. Select loopback port (explicit, preferred 13559, or OS-assigned 0).
  let requestedPort: number;
  if (explicitPort !== undefined) {
    const available = await isPortAvailable(explicitPort);
    if (!available) {
      throw new CliError(
        "UI_PORT_IN_USE",
        `Port ${explicitPort} on 127.0.0.1 is already in use by another process. Choose a different --port or stop the conflicting process.`,
        { details: { port: explicitPort } },
      );
    }
    requestedPort = explicitPort;
  } else {
    const defaultFree = await isPortAvailable(DEFAULT_UI_PORT);
    requestedPort = defaultFree ? DEFAULT_UI_PORT : 0;
  }

  // 3. Spawn detached daemon via existing `dist/proxy-daemon.js --mode ui`.
  const token = randomUUID();
  const daemonArgs: string[] = [
    "--mode",
    "ui",
    "--state-dir",
    stateDir,
    "--port",
    String(requestedPort),
    "--token",
    token,
    "--cwd",
    cwd,
    "--hosting-mode",
    hostingMode,
  ];
  if (params.extraAllowedPorts && params.extraAllowedPorts.length > 0) {
    daemonArgs.push("--allowed-ports", params.extraAllowedPorts.join(","));
  }
  if (params.portlessProxyPort !== undefined) {
    daemonArgs.push("--proxy-port", String(params.portlessProxyPort));
  }
  if (params.portlessProxyProtocol) {
    daemonArgs.push("--proxy-protocol", params.portlessProxyProtocol);
  }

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

  const initialErr = getSpawnError();
  if (initialErr || !childPid) {
    throw new CliError(
      "UI_DAEMON_START_FAILED",
      `Failed to spawn detached Control Tower UI server${initialErr ? `: ${initialErr.message}` : "."}`,
    );
  }

  // 4. Wait for ui.pid metadata + loopback TCP readiness.
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const asyncErr = getSpawnError();
    if (asyncErr) {
      throw new CliError(
        "UI_DAEMON_START_FAILED",
        `Control Tower UI server spawn failed: ${asyncErr.message}`,
      );
    }
    const meta = await readUiPidMetadata(pidPath);
    if (meta && meta.token === token && isProcessAlive(meta.pid)) {
      const probe = await probePort(meta.port, 300);
      if (probe.listening) {
        return {
          pid: meta.pid,
          port: meta.port,
          token: meta.token,
          startedAt: meta.startedAt,
          reused: false,
          pidMeta: meta,
        };
      }
    }
    if (!isProcessAlive(childPid)) {
      const tail = await readLogTail(logPath, 15);
      throw new CliError(
        "UI_DAEMON_START_FAILED",
        `Control Tower UI server (PID ${childPid}) exited unexpectedly during startup.${
          tail ? `\nRecent ui.log:\n${tail}` : ""
        }`,
        { details: { pid: childPid, log_path: logPath } },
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
  const tail = await readLogTail(logPath, 15);
  throw new CliError(
    "UI_DAEMON_START_FAILED",
    `Timed out waiting for Control Tower UI server (PID ${childPid}) to start.${
      tail ? `\nRecent ui.log:\n${tail}` : ""
    }`,
    { details: { pid: childPid, log_path: logPath } },
  );
}

/**
 * Starts a foreground standalone Control Tower server after acquiring `ui.lock`
 * and verifying no live background standalone UI daemon already owns `ui.pid`.
 * Never overwrites or deletes an active background daemon's `ui.pid`.
 */
export async function startForegroundUiServer(
  options: ForegroundUiServerOptions = {},
): Promise<RunningStandaloneUiServer> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const stateDir = await ensureStateDir(
    resolveStateDir({ stateDir: options.stateDir, env, homeDir: options.homeDir }),
  );
  const pidPath = resolveUiPidPath({ stateDir });
  const uiLockPath = resolveUiLockPath({ stateDir });

  return withFileLock(
    uiLockPath,
    async () => {
      const existing = await readUiPidMetadata(pidPath);
      if (existing && isProcessAlive(existing.pid)) {
        throw new CliError(
          "UI_ALREADY_RUNNING",
          `Control Tower UI server is already running (PID ${existing.pid}, ${existing.url}). Run "wtlane ui --stop" first before starting with --foreground.`,
          {
            details: {
              pid: existing.pid,
              port: existing.port,
              url: existing.url,
              hosting_mode: existing.hosting_mode,
            },
          },
        );
      }

      let targetPort: number;
      if (options.port !== undefined) {
        const available = await isPortAvailable(options.port);
        if (!available) {
          throw new CliError(
            "UI_PORT_IN_USE",
            `Port ${options.port} on 127.0.0.1 is already in use by another process.`,
            { details: { port: options.port } },
          );
        }
        targetPort = options.port;
      } else {
        targetPort = (await isPortAvailable(DEFAULT_UI_PORT)) ? DEFAULT_UI_PORT : 0;
      }

      return startStandaloneUiServer({
        stateDir,
        port: targetPort,
        cwd,
        env,
        configDir: options.configDir,
        homeDir: options.homeDir,
        hostingMode: "standalone",
        registerSignalHandlers: false,
        handlerOverrides: options.handlerOverrides,
      });
    },
    { timeoutMs: 12_000 },
  );
}

/**
 * Ensures the wtlane Control Tower is running across all hosting modes:
 * - explicit `--port` or `proxy.mode = "off"`: standalone loopback `127.0.0.1:<uiPort>`
 * - `builtin` mode: embedded inside the built-in proxy at `http://wtlane.localhost:<proxyPort>/`
 * - `portless` mode: background standalone UI server + `portless alias wtlane <uiPort> --force`
 *   (gracefully degrading to `http://127.0.0.1:<uiPort>/` with warning if alias fails)
 */
export async function ensureControlTowerRunning(
  options: EnsureControlTowerOptions = {},
): Promise<EnsureControlTowerResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const stateDir = await ensureStateDir(
    resolveStateDir({ stateDir: options.stateDir, env, homeDir: options.homeDir }),
  );
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
  const proxyConfig =
    options.proxyConfig ??
    (await resolveEffectiveProxyConfigForUi(cwd, env, options.configDir, options.homeDir));
  const proxyCtx: ProxyContext = { stateDir, env, cwd };
  const uiLockPath = resolveUiLockPath({ stateDir });
  const uiPidPath = resolveUiPidPath({ stateDir });

  // 1. Explicit `--port` or `proxy.mode === "off"`: standalone loopback server.
  if (options.port !== undefined || proxyConfig.mode === "off") {
    const started = await withFileLock(
      uiLockPath,
      () =>
        ensureStandaloneUiDaemonLocked({
          stateDir,
          cwd,
          env,
          explicitPort: options.port,
          hostingMode: "standalone",
        }),
      { timeoutMs: 12_000 },
    );
    const url = formatControlTowerUrl("http", "127.0.0.1", started.port);
    return {
      url,
      host: "127.0.0.1",
      port: started.port,
      hosting_mode: "standalone",
      pid: started.pid,
      reused: started.reused,
      warnings: [],
    };
  }

  // 2. Prepare configured proxy (`builtin`, `portless`, or `auto`).
  const prepared: PreparedProxyResolution = await proxyManager.prepare(proxyConfig, proxyCtx);
  const warnings: string[] = [];

  if (prepared.kind === "builtin") {
    const url = formatControlTowerUrl(
      prepared.protocol,
      RESERVED_CONTROL_TOWER_HOSTNAME,
      prepared.port,
    );
    return {
      url,
      host: RESERVED_CONTROL_TOWER_HOSTNAME,
      port: prepared.port,
      hosting_mode: "builtin",
      pid: prepared.pid ?? null,
      reused: Boolean(prepared.reusedExisting),
      warnings,
    };
  }

  if (prepared.kind === "portless") {
    return withFileLock(
      uiLockPath,
      async () => {
        const started = await ensureStandaloneUiDaemonLocked({
          stateDir,
          cwd,
          env,
          extraAllowedPorts: [prepared.port],
          hostingMode: "portless",
          portlessProxyPort: prepared.port,
          portlessProxyProtocol: prepared.protocol,
        });

        try {
          await proxyManager.portless.registerRoutes(
            {
              workspaceId: "control-tower",
              routes: [
                {
                  name: "ui",
                  service: "ui",
                  subdomain: RESERVED_CONTROL_TOWER_SUBDOMAIN,
                  hostname: RESERVED_CONTROL_TOWER_HOSTNAME,
                  path: "/",
                  port: started.port,
                },
              ],
            },
            proxyCtx,
          );

          const url = formatControlTowerUrl(
            prepared.protocol,
            RESERVED_CONTROL_TOWER_HOSTNAME,
            prepared.port,
          );
          // Preserve exact pid + token ownership while recording the active alias & URL.
          const updatedMeta: UiPidMetadata = {
            pid: started.pid,
            port: started.port,
            token: started.token,
            startedAt: started.startedAt,
            url,
            hosting_mode: "portless",
            portless_alias: RESERVED_CONTROL_TOWER_SUBDOMAIN,
            portless_proxy_port: prepared.port,
            portless_proxy_protocol: prepared.protocol,
          };
          await writeFileAtomic(uiPidPath, `${JSON.stringify(updatedMeta, null, 2)}\n`, {
            mode: 0o600,
          });

          return {
            url,
            host: RESERVED_CONTROL_TOWER_HOSTNAME,
            port: prepared.port,
            ui_port: started.port,
            hosting_mode: "portless",
            pid: started.pid,
            reused: started.reused,
            portless_alias: RESERVED_CONTROL_TOWER_SUBDOMAIN,
            warnings,
          };
        } catch (aliasError) {
          const fallbackUrl = formatControlTowerUrl("http", "127.0.0.1", started.port);
          const detail = sanitizeDiagnosticText(
            aliasError instanceof Error ? aliasError.message : String(aliasError),
          );
          warnings.push(
            `Warning: Failed to register portless alias "${RESERVED_CONTROL_TOWER_SUBDOMAIN}" -> 127.0.0.1:${started.port} (${detail}); falling back to direct loopback URL ${fallbackUrl}.`,
          );

          const fallbackMeta: UiPidMetadata = {
            pid: started.pid,
            port: started.port,
            token: started.token,
            startedAt: started.startedAt,
            url: fallbackUrl,
            hosting_mode: "standalone",
          };
          await writeFileAtomic(uiPidPath, `${JSON.stringify(fallbackMeta, null, 2)}\n`, {
            mode: 0o600,
          }).catch(() => {});

          return {
            url: fallbackUrl,
            host: "127.0.0.1",
            port: started.port,
            hosting_mode: "standalone",
            pid: started.pid,
            reused: started.reused,
            warnings,
          };
        }
      },
      { timeoutMs: 12_000 },
    );
  }

  // Fallback (`prepared.kind === "off"`): standalone loopback server.
  const started = await withFileLock(
    uiLockPath,
    () =>
      ensureStandaloneUiDaemonLocked({
        stateDir,
        cwd,
        env,
        hostingMode: "standalone",
      }),
    { timeoutMs: 12_000 },
  );
  const url = formatControlTowerUrl("http", "127.0.0.1", started.port);
  return {
    url,
    host: "127.0.0.1",
    port: started.port,
    hosting_mode: "standalone",
    pid: started.pid,
    reused: started.reused,
    warnings,
  };
}

/**
 * Gracefully stops a running standalone/portless Control Tower UI daemon,
 * cleans up `ui.pid` (with ownership verification) and any registered
 * `portless` alias (`wtlane`). NEVER stops the built-in proxy daemon serving
 * active worktree lanes.
 */
export async function stopStandaloneUiServer(
  options: StopUiServerOptions = {},
): Promise<StopUiServerResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const stateDir = resolveStateDir({ stateDir: options.stateDir, env });
  const uiPidPath = resolveUiPidPath({ stateDir });
  const uiLockPath = resolveUiLockPath({ stateDir });
  const proxySockPath = resolveProxySockPath({ stateDir });
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
  const proxyCtx: ProxyContext = { stateDir, env, cwd };

  const builtinHealth = (await fileExists(proxySockPath))
    ? await queryBuiltinProxyHealth(proxySockPath, 1_000)
    : null;
  const builtinProxyPreserved = Boolean(builtinHealth && isProcessAlive(builtinHealth.pid));

  if (!(await fileExists(stateDir))) {
    return {
      stopped: false,
      pid: null,
      port: null,
      removed_alias: null,
      cleaned_stale_files: false,
      builtin_proxy_preserved: builtinProxyPreserved,
      warnings: [],
    };
  }

  return withFileLock(
    uiLockPath,
    async () => {
      const warnings: string[] = [];
      const meta = await readUiPidMetadata(uiPidPath);
      if (!meta) {
        let cleanedStale = false;
        if (await fileExists(uiPidPath)) {
          await unlink(uiPidPath).catch(() => {});
          cleanedStale = true;
        }
        return {
          stopped: false,
          pid: null,
          port: null,
          removed_alias: null,
          cleaned_stale_files: cleanedStale,
          builtin_proxy_preserved: builtinProxyPreserved,
          warnings,
        };
      }

      let removedAlias: string | null = null;
      if (meta.portless_alias) {
        try {
          await proxyManager.portless.unregisterRoutes(
            { workspaceId: "control-tower", aliases: [meta.portless_alias] },
            proxyCtx,
          );
          removedAlias = meta.portless_alias;
        } catch (error) {
          warnings.push(
            `Warning: Failed to remove portless alias "${meta.portless_alias}": ${sanitizeDiagnosticText(
              error instanceof Error ? error.message : String(error),
            )}`,
          );
        }
      }

      const alive = isProcessAlive(meta.pid);
      if (!alive) {
        await unlink(uiPidPath).catch(() => {});
        return {
          stopped: false,
          pid: null,
          port: null,
          removed_alias: removedAlias,
          cleaned_stale_files: true,
          builtin_proxy_preserved: builtinProxyPreserved,
          warnings,
        };
      }

      await terminatePidGracefully(meta.pid, uiPidPath, meta.token);

      return {
        stopped: true,
        pid: meta.pid,
        port: meta.port,
        removed_alias: removedAlias,
        cleaned_stale_files: false,
        builtin_proxy_preserved: builtinProxyPreserved,
        warnings,
      };
    },
    { timeoutMs: 10_000 },
  );
}
