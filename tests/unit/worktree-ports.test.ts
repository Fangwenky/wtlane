import net from "node:net";
import { describe, expect, it } from "vitest";
import { parseWtlaneConfig } from "../../src/config/index.js";
import {
  allocatePortSlot,
  computePreferredSlot,
  computeWorkspaceId,
  createEmptyRegistry,
  isPortAvailable,
  PortAllocationError,
  type Registry,
  resolveUniqueSlug,
  toDnsSafeSlug,
} from "../../src/core/index.js";

function listenOnEphemeralPort(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Expected numeric TCP address"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe("DNS-safe slug generation and collision resolution", () => {
  it("normalizes branches into lowercase DNS-safe slugs <= 40 chars without leading/trailing hyphens", () => {
    expect(toDnsSafeSlug("feat/User_Login--v2")).toBe("feat-user-login-v2");
    expect(toDnsSafeSlug("---weird///name---")).toBe("weird-name");
    expect(toDnsSafeSlug("!!!___///")).toBe("wt");

    // Long string where char 40 would otherwise be a trailing hyphen.
    const longBranch = `${"a".repeat(39)}-suffix-that-gets-cut`;
    const slug = toDnsSafeSlug(longBranch);
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(slug).toBe("a".repeat(39));
    expect(slug.startsWith("-")).toBe(false);
    expect(slug.endsWith("-")).toBe(false);
  });

  it("resolves cross-workspace slug and route collisions deterministically within 40 chars", () => {
    const wsA = computeWorkspaceId("/repo-a/.git", "/repo-a");
    const wsB = computeWorkspaceId("/repo-b/.git", "/repo-b");
    const now = new Date().toISOString();

    const registry: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        [wsA]: {
          workspace_id: wsA,
          repo_common_dir: "/repo-a/.git",
          worktree_path: "/repo-a",
          slug: "feat-login",
          slot: 0,
          ports: { web: 40000 },
          resources: {},
          routes: {
            api: {
              service: "web",
              host: "api-shared.localhost",
              path: "/",
              port: 40000,
              proxy_mode: "builtin",
            },
          },
          updated_at: now,
        },
      },
    };

    // Same workspace keeps its slug without suffix.
    expect(resolveUniqueSlug("feat/login", wsA, registry)).toBe("feat-login");

    // Different workspace with same base slug gets deterministic 4-char hash suffix.
    const resolvedB = resolveUniqueSlug("feat/login", wsB, registry);
    expect(resolvedB).toBe(`feat-login-${wsB.slice(0, 4)}`);
    expect(resolvedB.length).toBeLessThanOrEqual(40);

    // Colliding with another workspace's route subdomain also gets disambiguated.
    const resolvedRouteCollision = resolveUniqueSlug("api-shared", wsB, registry);
    expect(resolvedRouteCollision).toBe(`api-shared-${wsB.slice(0, 4)}`);

    // Long 40-char slug collision truncates base so total stays <= 40 with no trailing `-` before hash.
    const longBase = "x".repeat(40);
    const entryA = registry.workspaces[wsA];
    expect(entryA).toBeDefined();
    if (!entryA) {
      throw new Error("Expected wsA entry");
    }
    const registryLong: Registry = {
      ...registry,
      workspaces: {
        ...registry.workspaces,
        [wsA]: {
          ...entryA,
          slug: longBase,
        },
      },
    };
    const resolvedLong = resolveUniqueSlug(longBase, wsB, registryLong);
    expect(resolvedLong.length).toBeLessThanOrEqual(40);
    expect(resolvedLong.endsWith(`-${wsB.slice(0, 4)}`)).toBe(true);

    // Escalating hash length if even the 4-char suffixed candidate is already occupied.
    const wsC = computeWorkspaceId("/repo-c/.git", "/repo-c");
    const registryDoubleCollision: Registry = {
      ...registry,
      workspaces: {
        ...registry.workspaces,
        [wsC]: {
          workspace_id: wsC,
          repo_common_dir: "/repo-c/.git",
          worktree_path: "/repo-c",
          slug: `feat-login-${wsB.slice(0, 4)}`,
          slot: 1,
          ports: { web: 40010 },
          resources: {},
          routes: {},
          updated_at: now,
        },
      },
    };
    const escalated = resolveUniqueSlug("feat/login", wsB, registryDoubleCollision);
    expect(escalated).toBe(`feat-login-${wsB.slice(0, 5)}`);
  });
});

describe("cross-repo deterministic port slot allocator", () => {
  const baseConfig = parseWtlaneConfig(`
version = 1

[project]
name = "port-alloc-test"

[ports]
pool = [41000, 41099]
slot_size = 10

[ports.services]
web = 0
api = 1
worker = 5
`);

  it("allocates deterministically and preserves existing slot with zero drift", async () => {
    const wsId = computeWorkspaceId("/repo/.git", "/repo/wt-1");
    const empty = createEmptyRegistry();
    const first = await allocatePortSlot({
      workspaceId: wsId,
      portsConfig: baseConfig.ports,
      registry: empty,
      probePort: async () => true,
    });

    const expectedPreferred = computePreferredSlot(wsId, 10);
    expect(first.slot).toBe(expectedPreferred);
    expect(first.reused).toBe(false);
    expect(first.ports).toEqual({
      web: 41000 + expectedPreferred * 10,
      api: 41000 + expectedPreferred * 10 + 1,
      worker: 41000 + expectedPreferred * 10 + 5,
    });

    // Simulate the workspace already registered and its own web port currently in use.
    const now = new Date().toISOString();
    const withExisting: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        [wsId]: {
          workspace_id: wsId,
          repo_common_dir: "/repo/.git",
          worktree_path: "/repo/wt-1",
          slug: "wt-1",
          slot: first.slot,
          ports: first.ports,
          resources: {},
          routes: {},
          updated_at: now,
        },
      },
    };

    const second = await allocatePortSlot({
      workspaceId: wsId,
      portsConfig: baseConfig.ports,
      registry: withExisting,
      // Even if existing ports are busy (running dev server), reusing own slot succeeds!
      probePort: async () => false,
    });
    expect(second.reused).toBe(true);
    expect(second.slot).toBe(first.slot);
    expect(second.ports).toEqual(first.ports);
  });

  it("linearly probes past registry collisions and real live TCP listeners on 127.0.0.1", async () => {
    // Bind a real TCP socket on an ephemeral port and build a 3-slot pool containing it.
    const { server, port: busyPort } = await listenOnEphemeralPort();
    try {
      expect(await isPortAvailable(busyPort)).toBe(false);

      const poolStart = busyPort;
      const poolEnd = busyPort + 29; // 3 slots of size 10
      const dynamicConfig = parseWtlaneConfig(`
version = 1

[project]
name = "live-tcp-probe"

[ports]
pool = [${poolStart}, ${poolEnd}]
slot_size = 10

[ports.services]
web = 0
api = 1
`);

      // Find a workspaceId whose preferredSlot is 0 (which hits busyPort directly).
      let targetWsId = "";
      for (let i = 0; i < 200; i += 1) {
        const candidate = computeWorkspaceId("/repo/.git", `/repo/wt-${i}`);
        if (computePreferredSlot(candidate, 3) === 0) {
          targetWsId = candidate;
          break;
        }
      }
      expect(targetWsId).not.toBe("");

      // Also occupy slot 1 via another active workspace in a DIFFERENT repo.
      const now = new Date().toISOString();
      const otherRepoWs = computeWorkspaceId("/other-repo/.git", "/other-repo/wt");
      const registry: Registry = {
        version: 1,
        updated_at: now,
        workspaces: {
          [otherRepoWs]: {
            workspace_id: otherRepoWs,
            repo_common_dir: "/other-repo/.git",
            worktree_path: "/other-repo/wt",
            slug: "other",
            slot: 1,
            ports: { web: poolStart + 10, api: poolStart + 11 },
            resources: {},
            routes: {},
            updated_at: now,
          },
        },
      };

      const allocated = await allocatePortSlot({
        workspaceId: targetWsId,
        portsConfig: dynamicConfig.ports,
        registry,
        // Use real `isPortAvailable` (default) to detect `busyPort` on slot 0,
        // and mark `otherRepoWs` active so slot 1 is skipped -> must land on slot 2!
        isWorktreeActive: async () => true,
      });

      expect(allocated.slot).toBe(2);
      expect(allocated.ports.web).toBe(poolStart + 20);
      expect(allocated.ports.api).toBe(poolStart + 21);
    } finally {
      await closeServer(server);
    }
  });

  it("ignores orphaned registry entries and throws PortAllocationError when pool is exhausted", async () => {
    const tinyConfig = parseWtlaneConfig(`
version = 1

[project]
name = "tiny-pool"

[ports]
pool = [42000, 42019]
slot_size = 10

[ports.services]
web = 0
`);

    const now = new Date().toISOString();
    const ws1 = computeWorkspaceId("/r1/.git", "/r1/wt1");
    const ws2 = computeWorkspaceId("/r2/.git", "/r2/wt2");
    const ws3 = computeWorkspaceId("/r3/.git", "/r3/wt3");

    const fullRegistry: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        [ws1]: {
          workspace_id: ws1,
          repo_common_dir: "/r1/.git",
          worktree_path: "/nonexistent/deleted-wt1",
          slug: "wt1",
          slot: 0,
          ports: { web: 42000 },
          resources: {},
          routes: {},
          updated_at: now,
        },
        [ws2]: {
          workspace_id: ws2,
          repo_common_dir: "/r2/.git",
          worktree_path: "/active/wt2",
          slug: "wt2",
          slot: 1,
          ports: { web: 42010 },
          resources: {},
          routes: {},
          updated_at: now,
        },
      },
    };

    // When both entries are treated as active -> exhausted!
    await expect(
      allocatePortSlot({
        workspaceId: ws3,
        portsConfig: tinyConfig.ports,
        registry: fullRegistry,
        probePort: async () => true,
        isWorktreeActive: async () => true,
      }),
    ).rejects.toThrow(PortAllocationError);

    // When ws1 is orphaned (inactive) -> slot 0 is reclaimed cleanly!
    const allocated = await allocatePortSlot({
      workspaceId: ws3,
      portsConfig: tinyConfig.ports,
      registry: fullRegistry,
      probePort: async () => true,
      isWorktreeActive: async (entry) => entry.workspace_id === ws2,
    });
    expect(allocated.slot).toBe(0);
    expect(allocated.ports.web).toBe(42000);
  });
});
