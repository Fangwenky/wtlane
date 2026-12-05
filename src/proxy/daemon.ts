import { randomUUID } from "node:crypto";
import { chmod, readFile, unlink } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { ensureStateDir, resolveProxyPidPath, resolveProxySockPath } from "../utils/xdg.js";
import { BuiltinProxyServer } from "./server.js";
import { assertValidUnixSocketPath } from "./types.js";

export interface ProxyPidMetadata {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly startedAt: string;
  readonly sockPath: string;
}

export interface ProxyDaemonOptions {
  readonly stateDir: string;
  readonly port: number;
  readonly token?: string;
  readonly drainTimeoutMs?: number;
  readonly registerSignalHandlers?: boolean;
  readonly onExit?: (code: number) => void;
}

export interface RunningProxyDaemon {
  readonly pid: number;
  readonly port: number;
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
    return {
      pid: obj.pid,
      port: obj.port,
      token: obj.token,
      startedAt: obj.startedAt,
      sockPath: obj.sockPath,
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

function writeJsonResponse(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    Connection: "close",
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
  });

  await dataServer.reloadFromRegistry().catch((error) => {
    log(
      `Warning: initial registry load failed (${error instanceof Error ? error.message : String(error)}); starting with empty route table`,
    );
  });

  const actualPort = await dataServer.listen();

  let shutdownPromise: Promise<void> | null = null;
  let ready = false;
  let controlServer: http.Server;

  const handleControlRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";

    if (method === "GET" && pathname === "/health") {
      if (!ready) {
        writeJsonResponse(res, 503, { ok: false, error: "starting" });
        return;
      }
      writeJsonResponse(res, 200, {
        ok: true,
        pid: process.pid,
        port: actualPort,
        token,
        startedAt,
        uptimeMs: Date.now() - startedAtMs,
        activeRoutes: dataServer.getActiveRouteCount(),
        sockPath,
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

    if (method === "POST" && pathname === "/reload") {
      try {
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

  try {
    const pidMeta: ProxyPidMetadata = {
      pid: process.pid,
      port: actualPort,
      token,
      startedAt,
      sockPath,
    };
    await writeFileAtomic(pidPath, `${JSON.stringify(pidMeta, null, 2)}\n`, { mode: 0o600 });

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
      controlServer.listen(sockPath);
    });

    await chmod(sockPath, 0o600);
    ready = true;
  } catch (error) {
    await dataServer.closeGracefully(500).catch(() => {});
    controlServer.close();
    await cleanupOwnedFiles();
    throw error;
  }

  log(
    `Built-in proxy started on http://127.0.0.1:${actualPort} (control UDS: ${sockPath}, routes: ${dataServer.getActiveRouteCount()})`,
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
    shutdownPromise = (async () => {
      log(`Shutting down built-in proxy (${reason})...`);
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);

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
    const { runProcDaemonCli } = await import("../core/process-manager.js");
    await runProcDaemonCli();
    return;
  }

  let stateDir = "";
  let portStr = "";
  let token: string | undefined;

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
    }
  }

  if (!stateDir) {
    process.stderr.write("wtlane proxy daemon: missing required --state-dir argument\n");
    process.exit(1);
  }
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write(`wtlane proxy daemon: invalid --port value ${JSON.stringify(portStr)}\n`);
    process.exit(1);
  }

  try {
    await startProxyDaemon({
      stateDir,
      port,
      token,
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
