import net from "node:net";
import { isPortAvailable } from "../../src/core/ports.js";

/**
 * Safe port range strictly outside:
 * - wtlane's default pool [14000, 19999] (and UI tests using [20000, 20999])
 * - Linux ip_local_port_range [32768, 60999]
 * - macOS / IANA ephemeral port range [49152, 65535]
 */
export const SAFE_NON_EPHEMERAL_RANGE_START = 21000;
export const SAFE_NON_EPHEMERAL_RANGE_END = 31999;

export interface FindFreePortBlockOptions {
  readonly rangeStart?: number;
  readonly rangeEnd?: number;
  readonly step?: number;
}

function buildCandidateStarts(size: number, options: FindFreePortBlockOptions): readonly number[] {
  const rangeStart = options.rangeStart ?? SAFE_NON_EPHEMERAL_RANGE_START;
  const rangeEnd = options.rangeEnd ?? SAFE_NON_EPHEMERAL_RANGE_END;
  const step = options.step ?? size;

  if (size <= 0 || step <= 0 || rangeStart + size - 1 > rangeEnd) {
    throw new Error(
      `Invalid port block search parameters: size=${size}, step=${step}, range=[${rangeStart}, ${rangeEnd}]`,
    );
  }

  const starts: number[] = [];
  for (let start = rangeStart; start + size - 1 <= rangeEnd; start += step) {
    starts.push(start);
  }
  return starts;
}

function tryListenOnPort(port: number, host: string): Promise<net.Server | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        resolve(null);
        return;
      }
      reject(err);
    });
    server.once("listening", () => {
      resolve(server);
    });
    server.listen({ port, host, exclusive: true });
  });
}

export function closeTcpServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Probes for a contiguous block of `size` TCP ports that are all dual-stack
 * available (`127.0.0.1` and `::1`) inside a safe non-ephemeral port band.
 */
export async function findFreePortBlock(
  size: number,
  options: FindFreePortBlockOptions = {},
): Promise<readonly [number, number]> {
  const candidateStarts = buildCandidateStarts(size, options);
  const offset =
    (process.pid + Math.floor(Math.random() * candidateStarts.length)) % candidateStarts.length;

  for (let i = 0; i < candidateStarts.length; i += 1) {
    const start = candidateStarts[(offset + i) % candidateStarts.length];
    if (start === undefined) {
      continue;
    }
    const ports = Array.from({ length: size }, (_, idx) => start + idx);
    const checks = await Promise.all(ports.map((port) => isPortAvailable(port)));
    if (checks.every(Boolean)) {
      return [start, start + size - 1] as const;
    }
  }

  const rangeStart = options.rangeStart ?? SAFE_NON_EPHEMERAL_RANGE_START;
  const rangeEnd = options.rangeEnd ?? SAFE_NON_EPHEMERAL_RANGE_END;
  throw new Error(
    `No free contiguous block of ${size} ports found in non-ephemeral range [${rangeStart}, ${rangeEnd}]`,
  );
}

/**
 * Finds a contiguous block of `size` dual-stack available ports inside a safe
 * non-ephemeral port band and binds a live TCP listener on `127.0.0.1` at the
 * first port (`poolStart`), advancing to the next candidate block on rare bind
 * contention.
 */
export async function listenInFreePortBlock(
  size: number,
  options: FindFreePortBlockOptions = {},
): Promise<{
  readonly server: net.Server;
  readonly poolStart: number;
  readonly poolEnd: number;
}> {
  const candidateStarts = buildCandidateStarts(size, options);
  const offset =
    (process.pid + Math.floor(Math.random() * candidateStarts.length)) % candidateStarts.length;

  for (let i = 0; i < candidateStarts.length; i += 1) {
    const start = candidateStarts[(offset + i) % candidateStarts.length];
    if (start === undefined) {
      continue;
    }
    const ports = Array.from({ length: size }, (_, idx) => start + idx);
    const checks = await Promise.all(ports.map((port) => isPortAvailable(port)));
    if (!checks.every(Boolean)) {
      continue;
    }

    const server = await tryListenOnPort(start, "127.0.0.1");
    if (!server) {
      continue;
    }

    return {
      server,
      poolStart: start,
      poolEnd: start + size - 1,
    };
  }

  const rangeStart = options.rangeStart ?? SAFE_NON_EPHEMERAL_RANGE_START;
  const rangeEnd = options.rangeEnd ?? SAFE_NON_EPHEMERAL_RANGE_END;
  throw new Error(
    `No free contiguous block of ${size} ports available to bind in non-ephemeral range [${rangeStart}, ${rangeEnd}]`,
  );
}
