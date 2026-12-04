import net from "node:net";
import { performance } from "node:perf_hooks";

export const DEFAULT_PROBE_TIMEOUT_MS = 150;
export const DEFAULT_PROBE_CONCURRENCY = 16;

export interface PortProbeResult {
  readonly port: number;
  readonly listening: boolean;
  readonly latency_ms: number | null;
}

export interface ProbePortsOptions {
  readonly timeoutMs?: number;
  readonly concurrency?: number;
}

interface SingleProbeAttempt {
  readonly listening: boolean;
  readonly latencyMs: number | null;
  readonly errorCode?: string;
}

function isValidTcpPort(port: number): boolean {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function probeSingleTcp(
  host: string,
  port: number,
  family: 4 | 6,
  timeoutMs: number,
): Promise<SingleProbeAttempt> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const socket = new net.Socket();
    let settled = false;
    const noopErrorHandler = (): void => {};

    const cleanupAndResolve = (result: SingleProbeAttempt): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      socket.removeListener("timeout", onTimeout);
      // Keep a silent error sink attached during teardown so no async OS error
      // emitted while destroying the socket can become an uncaught exception.
      socket.on("error", noopErrorHandler);
      if (!socket.destroyed) {
        socket.destroy();
      }
      resolve(result);
    };

    const onConnect = (): void => {
      const elapsed = Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10);
      cleanupAndResolve({ listening: true, latencyMs: elapsed });
    };

    const onError = (error: NodeJS.ErrnoException): void => {
      cleanupAndResolve({
        listening: false,
        latencyMs: null,
        errorCode: typeof error.code === "string" ? error.code : undefined,
      });
    };

    const onTimeout = (): void => {
      cleanupAndResolve({
        listening: false,
        latencyMs: null,
        errorCode: "ETIMEDOUT",
      });
    };

    const timer = setTimeout(onTimeout, timeoutMs);
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("timeout", onTimeout);

    try {
      socket.connect({ host, port, family });
    } catch (error) {
      const code =
        error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : undefined;
      cleanupAndResolve({ listening: false, latencyMs: null, errorCode: code });
    }
  });
}

/**
 * Probes a single local TCP port by attempting `127.0.0.1:<port>` first and
 * automatically falling back to `[::1]:<port>` when IPv4 returns `ECONNREFUSED`.
 */
export async function probePort(
  port: number,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<PortProbeResult> {
  if (!isValidTcpPort(port)) {
    return { port, listening: false, latency_ms: null };
  }

  const effectiveTimeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.max(1, Math.round(timeoutMs))
      : DEFAULT_PROBE_TIMEOUT_MS;

  const ipv4 = await probeSingleTcp("127.0.0.1", port, 4, effectiveTimeout);
  if (ipv4.listening) {
    return { port, listening: true, latency_ms: ipv4.latencyMs };
  }

  if (ipv4.errorCode === "ECONNREFUSED") {
    const ipv6 = await probeSingleTcp("::1", port, 6, effectiveTimeout);
    if (ipv6.listening) {
      return { port, listening: true, latency_ms: ipv6.latencyMs };
    }
  }

  return { port, listening: false, latency_ms: null };
}

/**
 * Concurrency-controlled TCP port prober. Deduplicates identical valid ports
 * during probing while returning results aligned 1:1 with the input order.
 */
export async function probePorts(
  ports: readonly number[],
  options: ProbePortsOptions = {},
): Promise<PortProbeResult[]> {
  if (ports.length === 0) {
    return [];
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.max(1, Math.round(options.timeoutMs))
      : DEFAULT_PROBE_TIMEOUT_MS;

  const concurrency =
    typeof options.concurrency === "number" &&
    Number.isInteger(options.concurrency) &&
    options.concurrency >= 1
      ? options.concurrency
      : DEFAULT_PROBE_CONCURRENCY;

  const uniqueValidPorts: number[] = [];
  const seen = new Set<number>();
  for (const port of ports) {
    if (isValidTcpPort(port) && !seen.has(port)) {
      seen.add(port);
      uniqueValidPorts.push(port);
    }
  }

  const probedByPort = new Map<number, PortProbeResult>();
  let cursor = 0;

  const workerCount = Math.min(concurrency, uniqueValidPorts.length);
  const workers: Promise<void>[] = [];

  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        while (true) {
          const idx = cursor;
          cursor += 1;
          if (idx >= uniqueValidPorts.length) {
            return;
          }
          const port = uniqueValidPorts[idx];
          if (port === undefined) {
            return;
          }
          const result = await probePort(port, timeoutMs);
          probedByPort.set(port, result);
        }
      })(),
    );
  }

  await Promise.all(workers);

  return ports.map((port) => {
    if (!isValidTcpPort(port)) {
      return { port, listening: false, latency_ms: null };
    }
    return probedByPort.get(port) ?? { port, listening: false, latency_ms: null };
  });
}
