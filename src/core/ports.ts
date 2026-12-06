import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import net from "node:net";
import type { PortsConfig, ServicePortConfig } from "../config/schema.js";
import type { Registry, WorkspaceRegistryEntry } from "./registry-schema.js";

export class PortAllocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortAllocationError";
  }
}

export interface PortAllocationResult {
  readonly slot: number;
  readonly ports: Record<string, number>;
  readonly reused: boolean;
}

export interface AllocatePortSlotOptions {
  readonly workspaceId: string;
  readonly portsConfig: PortsConfig;
  readonly registry: Registry;
  /** Optional custom port probe (defaults to binding a TCP server on 127.0.0.1). */
  readonly probePort?: (port: number) => Promise<boolean>;
  /** Optional custom active-worktree check (defaults to checking worktree_path existence). */
  readonly isWorktreeActive?: (entry: WorkspaceRegistryEntry) => Promise<boolean>;
}

export function getServicePortOffset(serviceDef: ServicePortConfig): number {
  return typeof serviceDef === "number" ? serviceDef : serviceDef.offset;
}

export function computeTotalSlots(pool: readonly [number, number], slotSize: number): number {
  const [poolStart, poolEnd] = pool;
  if (slotSize <= 0) {
    throw new PortAllocationError(`Invalid ports.slot_size (${slotSize}): must be > 0`);
  }
  const capacity = poolEnd - poolStart + 1;
  const totalSlots = Math.floor(capacity / slotSize);
  if (totalSlots <= 0) {
    throw new PortAllocationError(
      `Port pool [${poolStart}, ${poolEnd}] cannot accommodate slot_size ${slotSize}`,
    );
  }
  return totalSlots;
}

/**
 * Computes the deterministic preferred slot index in [0, totalSlots - 1]
 * using unsigned 64-bit BigInt modulo over SHA-256(workspaceId).
 */
export function computePreferredSlot(workspaceId: string, totalSlots: number): number {
  if (totalSlots <= 0) {
    throw new PortAllocationError(`totalSlots must be > 0 (received ${totalSlots})`);
  }
  const digest = createHash("sha256").update(workspaceId).digest();
  const unsigned = digest.readBigUInt64BE(0);
  return Number(unsigned % BigInt(totalSlots));
}

export function computeSlotPorts(
  pool: readonly [number, number],
  slotSize: number,
  slot: number,
  services: PortsConfig["services"],
): Record<string, number> {
  const [poolStart, poolEnd] = pool;
  const basePort = poolStart + slot * slotSize;
  const ports: Record<string, number> = {};

  for (const [serviceName, serviceDef] of Object.entries(services)) {
    const offset = getServicePortOffset(serviceDef);
    if (offset < 0 || offset >= slotSize) {
      throw new PortAllocationError(
        `Port offset ${offset} for service "${serviceName}" must be within [0, ${slotSize - 1}]`,
      );
    }
    const port = basePort + offset;
    if (port > poolEnd || port > 65535) {
      throw new PortAllocationError(
        `Computed port ${port} for service "${serviceName}" (slot ${slot}) exceeds pool end ${poolEnd}`,
      );
    }
    ports[serviceName] = port;
  }

  return ports;
}

export interface SingleHostPortProbeResult {
  readonly available: boolean;
  readonly code?: string;
}

const IPV6_UNSUPPORTED_ERRNO_CODES = new Set(["EAFNOSUPPORT", "EADDRNOTAVAIL", "EPROTONOSUPPORT"]);

/**
 * Probes whether a TCP port can be bound exclusively on a single host address,
 * returning both availability and any OS errno code.
 */
export function probeSingleHostPort(
  port: number,
  host: string,
): Promise<SingleHostPortProbeResult> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();

    let settled = false;
    const finish = (result: SingleHostPortProbeResult): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      finish({ available: false, ...(err.code ? { code: err.code } : {}) });
    });

    server.once("listening", () => {
      server.close(() => {
        finish({ available: true });
      });
    });

    server.listen({ port, host, exclusive: true });
  });
}

/**
 * Dual-stack availability probe verifying both IPv4 (`127.0.0.1`) and IPv6 (`::1`).
 * Automatically ignores `EAFNOSUPPORT` and `EADDRNOTAVAIL` on IPv6-disabled hosts.
 */
export async function isDualStackPortAvailable(
  port: number,
  probeHost: (
    port: number,
    host: string,
  ) => Promise<SingleHostPortProbeResult> = probeSingleHostPort,
): Promise<boolean> {
  const [ipv4, ipv6] = await Promise.all([probeHost(port, "127.0.0.1"), probeHost(port, "::1")]);
  if (!ipv4.available) {
    return false;
  }
  if (ipv6.available) {
    return true;
  }
  if (ipv6.code && IPV6_UNSUPPORTED_ERRNO_CODES.has(ipv6.code)) {
    return true;
  }
  return false;
}

/**
 * Probes whether a TCP port can be bound exclusively.
 * - When `host` is omitted, probes both `127.0.0.1` and `::1` (ignoring
 *   `EAFNOSUPPORT` / `EADDRNOTAVAIL` when IPv6 is disabled on the host).
 * - When `host` is explicitly supplied, probes that specific host only.
 */
export async function isPortAvailable(port: number, host?: string): Promise<boolean> {
  if (host !== undefined) {
    const res = await probeSingleHostPort(port, host);
    return res.available;
  }
  return isDualStackPortAvailable(port);
}

async function defaultIsWorktreeActive(entry: WorkspaceRegistryEntry): Promise<boolean> {
  try {
    await access(entry.worktree_path);
    return true;
  } catch {
    return false;
  }
}

async function probeAllPorts(
  ports: readonly number[],
  probePort: (port: number) => Promise<boolean>,
): Promise<boolean> {
  if (ports.length === 0) {
    return true;
  }
  const uniquePorts = Array.from(new Set(ports));
  const results = await Promise.all(uniquePorts.map((port) => probePort(port)));
  return results.every(Boolean);
}

/**
 * Allocates or reuses a deterministic, collision-free port slot across all
 * active worktrees recorded in `registry.json` and against live TCP listeners
 * on `127.0.0.1`. Must be invoked inside a `registry.lock` critical section.
 */
export async function allocatePortSlot(
  options: AllocatePortSlotOptions,
): Promise<PortAllocationResult> {
  const { workspaceId, portsConfig, registry } = options;
  const probePort = options.probePort ?? isPortAvailable;
  const isWorktreeActive = options.isWorktreeActive ?? defaultIsWorktreeActive;

  const [poolStart, poolEnd] = portsConfig.pool;
  const slotSize = portsConfig.slot_size;
  const totalSlots = computeTotalSlots(portsConfig.pool, slotSize);
  const preferredSlot = computePreferredSlot(workspaceId, totalSlots);

  const occupiedPorts = new Set<number>();
  const occupiedEmptySlots = new Set<number>();

  const otherCandidates = Object.values(registry.workspaces).filter(
    (other) => other.workspace_id !== workspaceId && other.state !== "stopped",
  );
  const activeFlags = await Promise.all(otherCandidates.map((other) => isWorktreeActive(other)));
  for (let i = 0; i < otherCandidates.length; i += 1) {
    if (!activeFlags[i]) {
      continue;
    }
    const other = otherCandidates[i];
    if (!other) {
      continue;
    }
    const otherPorts = Object.values(other.ports);
    if (otherPorts.length === 0) {
      occupiedEmptySlots.add(other.slot);
    } else {
      for (const port of otherPorts) {
        occupiedPorts.add(port);
      }
    }
  }

  const slotConflictsWithRegistry = (slot: number): boolean => {
    const basePort = poolStart + slot * slotSize;
    const slotEnd = basePort + slotSize - 1;
    for (const port of occupiedPorts) {
      if (port >= basePort && port <= slotEnd) {
        return true;
      }
    }
    if (occupiedEmptySlots.has(slot)) {
      return true;
    }
    return false;
  };

  // 1. Reuse existing slot deterministically for idempotent `wtlane up` (zero drift).
  // Stopped entries have already released their ports/slots and re-allocate cleanly.
  const existing = registry.workspaces[workspaceId];
  if (
    existing &&
    existing.state !== "stopped" &&
    existing.slot >= 0 &&
    existing.slot < totalSlots
  ) {
    if (!slotConflictsWithRegistry(existing.slot)) {
      try {
        const candidatePorts = computeSlotPorts(
          portsConfig.pool,
          slotSize,
          existing.slot,
          portsConfig.services,
        );
        const alreadyOwnedPorts = new Set(Object.values(existing.ports));
        const newlyAddedPorts = Object.values(candidatePorts).filter(
          (port) => !alreadyOwnedPorts.has(port),
        );
        if (await probeAllPorts(newlyAddedPorts, probePort)) {
          return {
            slot: existing.slot,
            ports: candidatePorts,
            reused: true,
          };
        }
      } catch {
        // Pool or slot bounds changed; fall through to re-allocation.
      }
    }
  }

  // 2. Deterministic linear probing from preferredSlot.
  for (let step = 0; step < totalSlots; step += 1) {
    const candidateSlot = (preferredSlot + step) % totalSlots;
    if (slotConflictsWithRegistry(candidateSlot)) {
      continue;
    }
    const candidatePorts = computeSlotPorts(
      portsConfig.pool,
      slotSize,
      candidateSlot,
      portsConfig.services,
    );
    const portsToProbe = Object.values(candidatePorts);
    if (await probeAllPorts(portsToProbe, probePort)) {
      return {
        slot: candidateSlot,
        ports: candidatePorts,
        reused: false,
      };
    }
  }

  throw new PortAllocationError(
    `No available port slot found in pool [${poolStart}, ${poolEnd}] (slot_size=${slotSize}, total_slots=${totalSlots})`,
  );
}
