import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, unlink } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { ProxyTlsMode } from "../config/constants.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { redactTextLine } from "../utils/redact.js";
import {
  ensureStateDir,
  resolveProxyPidPath,
  resolveProxySockPath,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { BuiltinProxyServer } from "./server.js";
import type { LoadedTlsCredentials } from "./tls.js";
import { assertValidUnixSocketPath, type ProxyProtocol } from "./types.js";
import type { ProxyUdsRpcHandler } from "./uds-rpc.js";

const PROXY_UDS_RPC_VERSION = "1" as const;
const PROXY_UDS_RPC_VERSION_HEADER = "x-wtlane-rpc-version" as const;

export type ProxyDaemonRole = "proxy" | "chain-relay";

export interface ProxyPidMetadata {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly startedAt: string;
  readonly sockPath: string;
  readonly protocol?: ProxyProtocol;
  readonly tlsMode?: ProxyTlsMode;
  readonly role?: ProxyDaemonRole;
}

export interface ProxyDaemonOptions {
  readonly stateDir: string;
  readonly port: number;
  readonly token?: string;
  readonly drainTimeoutMs?: number;
  readonly registerSignalHandlers?: boolean;
  readonly onExit?: (code: number) => void;
  readonly tls?: LoadedTlsCredentials | null;
  readonly tlsMode?: ProxyTlsMode;
  readonly enableControlTower?: boolean;
  readonly role?: ProxyDaemonRole;
}

export interface RunningProxyDaemon {
  readonly pid: number;
  readonly port: number;
  readonly protocol: ProxyProtocol;
  readonly token: string;
  readonly startedAt: string;
  readonly sockPath: string;
  readonly pidPath: string;
  readonly dataServer: BuiltinProxyServer;
  shutdown(reason?: string): Promise<void>;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function parseProxyPidMetadata(raw: string): ProxyPidMetadata | null {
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
      typeof obj.sockPath !== "string" ||
      obj.sockPath.length === 0
    ) {
      return null;
    }
    const protocol: ProxyProtocol | undefined =
      obj.protocol === "https" || obj.protocol === "http" ? obj.protocol : undefined;
    const tlsMode: ProxyTlsMode | undefined =
      obj.tlsMode === "off" || obj.tlsMode === "mkcert" || obj.tlsMode === "custom"
        ? obj.tlsMode
        : undefined;
    const role: ProxyDaemonRole | undefined =
      obj.role === "proxy" || obj.role === "chain-relay" ? obj.role : undefined;

    return {
      pid: obj.pid,
      port: obj.port,
      token: obj.token,
      startedAt: obj.startedAt,
      sockPath: obj.sockPath,
      ...(protocol ? { protocol } : {}),
      ...(tlsMode ? { tlsMode } : {}),
      ...(role ? { role } : {}),
    };
  } catch {
    return null;
  }
}

export async function readProxyPidMetadata(pidPath: string): Promise<ProxyPidMetadata | null> {
  try {
    const raw = await readFile(pidPath, "utf8");
    return parseProxyPidMetadata(raw);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    return null;
  }
}

function writeJsonResponse(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    Connection: "close",
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

function formatLogLine(message: string): string {
  return `[${new Date().toISOString()}] [pid=${process.pid}] ${message}\n`;
}

/**
 * Starts the built-in proxy data plane (`127.0.0.1:<port>`) and Unix Domain
 * Socket control plane (`$WTLANE_STATE_DIR/proxy.sock`, chmod `0o600`), writes
 * `proxy.pid` atomically, and handles graceful drain + ownership-checked cleanup.
 */
export async function startProxyDaemon(options: ProxyDaemonOptions): Promise<RunningProxyDaemon> {
  const stateDir = await ensureStateDir(options.stateDir);
  const pidPath = resolveProxyPidPath({ stateDir });
  const sockPath = resolveProxySockPath({ stateDir });
  const token = options.token ?? randomUUID();
  const drainTimeoutMs = options.drainTimeoutMs ?? 3_000;
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  assertValidUnixSocketPath(sockPath);

  const log = (msg: string): void => {
    process.stdout.write(formatLogLine(msg));
  };

  // Remove any leftover socket file (caller holds proxy.lock and already verified no live owner).
  await unlink(sockPath).catch((error) => {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  });

  const dataServer = new BuiltinProxyServer({
    stateDir,
    port: options.port,
    log,
    startedAt,
    enableControlTower: options.enableControlTower,
    tls: options.tls ? { cert: options.tls.cert, key: options.tls.key } : null,
  });

  await dataServer.reloadFromRegistry().catch((error) => {
    log(
      `Warning: initial registry load failed (${error instanceof Error ? error.message : String(error)}); starting with empty route table`,
    );
  });

  const actualPort = await dataServer.listen();
  const protocol: ProxyProtocol = dataServer.serverProtocol;
  const tlsMode: ProxyTlsMode = options.tlsMode ?? (options.tls ? options.tls.mode : "off");
  const role: ProxyDaemonRole = options.role ?? "proxy";

  let rpcHandler: ProxyUdsRpcHandler | null = null;
  let rpcHandlerPromise: Promise<ProxyUdsRpcHandler> | null = null;
  let shuttingDown = false;
  const getRpcHandler = (): Promise<ProxyUdsRpcHandler> => {
    if (shuttingDown) {
      return Promise.reject(new Error("Proxy daemon is shutting down"));
    }
    if (rpcHandler) {
      return Promise.resolve(rpcHandler);
    }
    if (!rpcHandlerPromise) {
      rpcHandlerPromise = import("./uds-rpc.js")
        .then(({ ProxyUdsRpcHandler: RpcCtor }) => {
          const instance = new RpcCtor({
            stateDir,
            getTelemetrySnapshot: () => dataServer.getTelemetrySnapshot(),
          });
          if (shuttingDown) {
            instance.close();
            throw new Error("Proxy daemon is shutting down");
          }
          rpcHandler = instance;
          return instance;
        })
        .catch((error) => {
          rpcHandlerPromise = null;
          throw error;
        });
    }
    return rpcHandlerPromise;
  };

  let shutdownPromise: Promise<void> | null = null;
  let ready = false;
  let controlServer: http.Server;

  const handleControlRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const qIdx = rawUrl.indexOf("?");
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const searchParams = new URLSearchParams(qIdx === -1 ? "" : rawUrl.slice(qIdx + 1));

    // Unified readiness gate across ALL control-plane endpoints so no caller can
    // interact with the daemon before socket chmod(0o600) + startup finishes.
    if (!ready) {
      const extraHeaders = pathname.startsWith("/rpc/")
        ? { [PROXY_UDS_RPC_VERSION_HEADER]: PROXY_UDS_RPC_VERSION }
        : undefined;
      writeJsonResponse(res, 503, { ok: false, error: "starting" }, extraHeaders);
      return;
    }

    if (method === "GET" && pathname === "/health") {
      writeJsonResponse(res, 200, {
        ok: true,
        pid: process.pid,
        port: actualPort,
        protocol,
        tlsMode,
        role,
        token,
        startedAt,
        uptimeMs: Date.now() - startedAtMs,
        activeRoutes: dataServer.getActiveRouteCount(),
        sockPath,
        rpcVersion: PROXY_UDS_RPC_VERSION,
      });
      return;
    }

    if (method === "GET" && pathname === "/routes") {
      const routes = dataServer.getRoutesSnapshot();
      writeJsonResponse(res, 200, {
        ok: true,
        count: routes.length,
        routes,
      });
      return;
    }

    if (method === "GET" && pathname === "/telemetry") {
      const snapshot = dataServer.getTelemetrySnapshot();
      writeJsonResponse(res, 200, {
        ok: true,
        recent: snapshot.recent,
        per_lane_counts_60s: snapshot.per_lane_counts_60s,
        total_requests_60s: snapshot.total_requests_60s,
        started_at: snapshot.started_at,
      });
      return;
    }

    if (method === "GET" && pathname.startsWith("/rpc/")) {
      const rpcHeaders = { [PROXY_UDS_RPC_VERSION_HEADER]: PROXY_UDS_RPC_VERSION };
      try {
        if (pathname === "/rpc/status") {
          const handler = await getRpcHandler();
          const payload = await handler.handleStatus(searchParams);
          writeJsonResponse(res, 200, payload, rpcHeaders);
          return;
        }
        if (pathname === "/rpc/ps") {
          const handler = await getRpcHandler();
          const payload = await handler.handlePs(searchParams);
          writeJsonResponse(res, 200, payload, rpcHeaders);
          return;
        }
        if (pathname === "/rpc/logs") {
          const handler = await getRpcHandler();
          const payload = await handler.handleLogs(searchParams);
          writeJsonResponse(res, 200, payload, rpcHeaders);
          return;
        }
        if (pathname === "/rpc/recent-errors") {
          const handler = await getRpcHandler();
          const payload = await handler.handleRecentErrors(searchParams);
          writeJsonResponse(res, 200, payload, rpcHeaders);
          return;
        }
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage = redactTextLine(rawMessage);
        const isClientError = error instanceof XdgPathSecurityError;
        writeJsonResponse(
          res,
          isClientError ? 400 : 500,
          { ok: false, error: safeMessage },
          rpcHeaders,
        );
        return;
      }
    }

    if (method === "POST" && pathname === "/reload") {
      try {
        rpcHandler?.invalidateAll();
        const activeRoutes = await dataServer.reloadFromRegistry();
        log(`Reloaded route table (${activeRoutes} active route(s))`);
        writeJsonResponse(res, 200, {
          ok: true,
          activeRoutes,
          reloadedAt: new Date().toISOString(),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`Reload failed: ${message}`);
        writeJsonResponse(res, 500, {
          ok: false,
          error: message,
        });
      }
      return;
    }

    if (method === "POST" && pathname === "/shutdown") {
      writeJsonResponse(res, 200, {
        ok: true,
        shuttingDown: true,
        pid: process.pid,
      });
      setImmediate(() => {
        void shutdown("POST /shutdown");
      });
      return;
    }

    writeJsonResponse(res, 404, {
      ok: false,
      error: `Unknown control endpoint: ${method} ${pathname}`,
    });
  };

  const cleanupOwnedFiles = async (): Promise<void> => {
    const onDisk = await readProxyPidMetadata(pidPath);
    // Strict PID + token ownership verification so we never delete a newer daemon's files.
    if (onDisk && onDisk.pid === process.pid && onDisk.token === token) {
      await unlink(pidPath).catch(() => {});
      await unlink(sockPath).catch(() => {});
    }
  };

  controlServer = http.createServer((req, res) => {
    void handleControlRequest(req, res);
  });

  let pendingTempSockPath: string | null = null;
  try {
    const pidMeta: ProxyPidMetadata = {
      pid: process.pid,
      port: actualPort,
      protocol,
      tlsMode,
      role,
      token,
      startedAt,
      sockPath,
    };
    await writeFileAtomic(pidPath, `${JSON.stringify(pidMeta, null, 2)}\n`, { mode: 0o600 });

    // Bind socket with restrictive umask(0o177) so it is created 0o600 from the
    // first syscall, and atomically rename from a sibling temp socket whenever the
    // temp path fits within POSIX sun_path limits.
    const maxSunPathBytes = process.platform === "darwin" ? 100 : 104;
    const tempSockCandidate = path.join(
      stateDir,
      `.p.${process.pid}.${randomUUID().slice(0, 6)}.s`,
    );
    const useAtomicRename =
      process.platform !== "win32" &&
      Buffer.byteLength(tempSockCandidate, "utf8") <= maxSunPathBytes;
    const bindPath = useAtomicRename ? tempSockCandidate : sockPath;
    if (useAtomicRename) {
      pendingTempSockPath = bindPath;
    }

    const previousUmask = typeof process.umask === "function" ? process.umask(0o177) : null;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          controlServer.removeListener("listening", onListening);
          reject(error);
        };
        const onListening = (): void => {
          controlServer.removeListener("error", onError);
          resolve();
        };
        controlServer.once("error", onError);
        controlServer.once("listening", onListening);
        // Control plane strictly binds Unix Domain Socket only — never TCP.
        controlServer.listen(bindPath);
      });
    } finally {
      if (previousUmask !== null) {
        process.umask(previousUmask);
      }
    }

    await chmod(bindPath, 0o600);
    if (useAtomicRename) {
      await rename(bindPath, sockPath);
      pendingTempSockPath = null;
    }
    ready = true;
  } catch (error) {
    if (pendingTempSockPath) {
      await unlink(pendingTempSockPath).catch(() => {});
    }
    await dataServer.closeGracefully(500).catch(() => {});
    controlServer.close();
    await cleanupOwnedFiles();
    throw error;
  }

  log(
    `Built-in proxy started on ${protocol}://127.0.0.1:${actualPort} (role: ${role}, control UDS: ${sockPath}, routes: ${dataServer.getActiveRouteCount()})`,
  );

  const closeControlServer = (): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => {
          controlServer.closeAllConnections();
          finish();
        },
        Math.min(1_000, drainTimeoutMs),
      );
      timer.unref();
      controlServer.close(() => finish());
      controlServer.closeIdleConnections();
    });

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
    shuttingDown = true;
    shutdownPromise = (async () => {
      log(`Shutting down built-in proxy (${reason})...`);
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      rpcHandler?.close();
      if (rpcHandlerPromise) {
        await rpcHandlerPromise.then((h) => h.close()).catch(() => {});
      }

      await Promise.all([dataServer.closeGracefully(drainTimeoutMs), closeControlServer()]);
      await cleanupOwnedFiles();
      log("Built-in proxy stopped cleanly.");
      if (options.onExit) {
        options.onExit(0);
      }
    })();
    return shutdownPromise;
  };

  if (options.registerSignalHandlers !== false) {
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
  }

  return {
    pid: process.pid,
    port: actualPort,
    protocol,
    token,
    startedAt,
    sockPath,
    pidPath,
    dataServer,
    shutdown,
  };
}

/**
 * Parses CLI flags passed to the internal detached daemon process:
 * - Proxy mode (default): `--state-dir <path> --port <n> [--token <uuid>]`
 * - Standalone UI mode: `--mode ui --state-dir <path> --port <n> [ui options]`
 */
export async function runProxyDaemonCli(argv: readonly string[]): Promise<void> {
  let mode = "proxy";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode" && argv[i + 1]) {
      mode = argv[i + 1] ?? "proxy";
      break;
    }
  }

  if (mode === "ui") {
    const { runUiDaemonCli } = await import("../ui/server.js");
    await runUiDaemonCli(argv);
    return;
  }

  if (mode === "proc-daemon") {
    const { runProcDaemonCli } = await import("../core/proc-daemon-runtime.js");
    await runProcDaemonCli();
    return;
  }

  let stateDir = "";
  let portStr = "";
  let token: string | undefined;
  let tlsMode: ProxyTlsMode = "off";
  let tlsCert: string | undefined;
  let tlsKey: string | undefined;
  let role: ProxyDaemonRole = "proxy";
  let enableControlTower = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--port" && argv[i + 1]) {
      portStr = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--token" && argv[i + 1]) {
      token = argv[i + 1];
      i += 1;
    } else if (arg === "--tls" && argv[i + 1]) {
      const candidate = argv[i + 1];
      if (candidate === "off" || candidate === "mkcert" || candidate === "custom") {
        tlsMode = candidate;
      }
      i += 1;
    } else if (arg === "--tls-cert" && argv[i + 1]) {
      tlsCert = argv[i + 1];
      i += 1;
    } else if (arg === "--tls-key" && argv[i + 1]) {
      tlsKey = argv[i + 1];
      i += 1;
    } else if (arg === "--role" && argv[i + 1]) {
      const candidate = argv[i + 1];
      if (candidate === "proxy" || candidate === "chain-relay") {
        role = candidate;
      }
      i += 1;
    } else if (arg === "--no-control-tower") {
      enableControlTower = false;
    }
  }

  if (!stateDir) {
    process.stderr.write("wtlane proxy daemon: missing required --state-dir argument\n");
    process.exit(1);
  }
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write(`wtlane proxy daemon: invalid --port value ${JSON.stringify(portStr)}\n`);
    process.exit(1);
  }

  try {
    let tlsCredentials: LoadedTlsCredentials | null = null;
    if (tlsMode !== "off") {
      const { resolveProxyTlsCredentials } = await import("./tls.js");
      tlsCredentials = await resolveProxyTlsCredentials(
        { tls: tlsMode, tls_cert: tlsCert, tls_key: tlsKey },
        { stateDir, env: process.env },
      );
    }

    await startProxyDaemon({
      stateDir,
      port,
      token,
      tls: tlsCredentials,
      tlsMode,
      role,
      enableControlTower,
      registerSignalHandlers: true,
      onExit: (code) => {
        process.exit(code);
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`wtlane proxy daemon fatal error: ${message}\n`);
    process.exit(1);
  }
}
