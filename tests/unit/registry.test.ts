import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireFileLock,
  createEmptyRegistry,
  LockTimeoutError,
  type Registry,
  RegistrySecurityError,
  readRegistry,
  registrySchema,
  updateRegistry,
  writeRegistry,
} from "../../src/core/index.js";
import { resolveRegistryLockPath, resolveRegistryPath } from "../../src/utils/index.js";

function spawnNodeProcess(
  scriptPath: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

describe("registry persistence, file locking, security, and concurrency", () => {
  const tempDirs: string[] = [];
  let workerBundleDir: string;
  let workerBundlePath: string;

  beforeAll(async () => {
    workerBundleDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-worker-bundle-"));
    await build({
      entry: {
        "registry-worker": path.resolve("tests/fixtures/registry-worker.ts"),
      },
      outDir: workerBundleDir,
      format: ["esm"],
      target: "node22",
      platform: "node",
      noExternal: ["zod", "smol-toml"],
      outExtension: () => ({ js: ".mjs" }),
      config: false,
      clean: false,
      dts: false,
      sourcemap: false,
      splitting: false,
      silent: true,
    });
    workerBundlePath = path.join(workerBundleDir, "registry-worker.mjs");
  });

  afterAll(async () => {
    if (workerBundleDir) {
      await rm(workerBundleDir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeStateDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "wtlane-state-"));
    tempDirs.push(dir);
    return dir;
  }

  it("returns an empty registry when registry.json does not exist yet", async () => {
    const stateDir = await makeStateDir();
    const reg = await readRegistry({ stateDir });
    expect(reg.version).toBe(1);
    expect(reg.workspaces).toEqual({});
  });

  it("writes and reads valid workspace metadata atomically", async () => {
    const stateDir = await makeStateDir();
    const now = new Date().toISOString();

    const input: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        "ws-feat-login": {
          workspace_id: "ws-feat-login",
          repo_common_dir: "/repos/acme/.git",
          worktree_path: "/repos/acme-login",
          slug: "feat-login",
          slot: 1,
          ports: { web: 14010, api: 14011 },
          resources: {
            db: {
              driver: "postgres",
              name: "wtlane_acme_feat_login",
              mode: "database",
              host: "127.0.0.1",
              port: 5432,
              env_key: "DATABASE_URL",
              created_at: now,
            },
          },
          routes: {
            web: {
              service: "web",
              host: "feat-login.localhost",
              path: "/",
              port: 14010,
              proxy_mode: "builtin",
            },
          },
          updated_at: now,
        },
      },
    };

    await writeRegistry(input, { stateDir });
    const loaded = await readRegistry({ stateDir });
    expect(loaded).toEqual(input);
  });

  it("strictly rejects plaintext secrets, credential keys, and credential-bearing URIs", async () => {
    const stateDir = await makeStateDir();
    const now = new Date().toISOString();

    const withSecretField = {
      ...createEmptyRegistry(),
      workspaces: {
        "ws-1": {
          workspace_id: "ws-1",
          repo_common_dir: "/repo/.git",
          worktree_path: "/repo-wt",
          slug: "wt",
          slot: 0,
          ports: {},
          resources: {
            db: {
              driver: "postgres",
              name: "wtlane_db",
              password: "super-secret-password",
              created_at: now,
            },
          },
          routes: {},
          updated_at: now,
        },
      },
    } as unknown as Registry;

    await expect(writeRegistry(withSecretField, { stateDir })).rejects.toThrow(
      RegistrySecurityError,
    );

    const withCredentialUri: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        "ws-2": {
          workspace_id: "ws-2",
          repo_common_dir: "/repo/.git",
          worktree_path: "/repo-wt",
          slug: "wt",
          slot: 0,
          ports: {},
          resources: {
            db: {
              driver: "postgres",
              name: "wtlane_db",
              host: "postgres://admin:secretpass@127.0.0.1:5432/wtlane_db",
              created_at: now,
            },
          },
          routes: {},
          updated_at: now,
        },
      },
    };

    await expect(writeRegistry(withCredentialUri, { stateDir })).rejects.toThrow(
      RegistrySecurityError,
    );

    const withBearerToken: Registry = {
      version: 1,
      updated_at: now,
      workspaces: {
        "ws-3": {
          workspace_id: "ws-3",
          repo_common_dir: "/repo/.git",
          worktree_path: "/repo-wt",
          slug: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
          slot: 0,
          ports: {},
          resources: {},
          routes: {},
          updated_at: now,
        },
      },
    };

    await expect(writeRegistry(withBearerToken, { stateDir })).rejects.toThrow(
      RegistrySecurityError,
    );
  });

  it("recovers from stale locks left by dead PIDs and expired timestamps", async () => {
    const stateDir = await makeStateDir();
    const lockPath = resolveRegistryLockPath({ stateDir });

    // Case 1: Lock created by a non-existent PID on this host.
    const deadPidLock = {
      token: "dead-pid-token",
      pid: 999_999_999,
      hostname: os.hostname(),
      created_at: new Date().toISOString(),
      created_at_ms: Date.now(),
    };
    await writeFile(lockPath, `${JSON.stringify(deadPidLock)}\n`, "utf8");

    const acquiredAfterDeadPid = await acquireFileLock(lockPath, {
      timeoutMs: 2_000,
      retryIntervalMs: 10,
      staleMs: 60_000,
    });
    expect(acquiredAfterDeadPid.metadata.pid).toBe(process.pid);
    await acquiredAfterDeadPid.release();

    // Case 2: Lock whose timestamp is older than staleMs (even if PID is alive or remote host).
    const expiredTime = Date.now() - 10_000;
    const expiredLock = {
      token: "expired-token",
      pid: process.pid,
      hostname: "other-host.local",
      created_at: new Date(expiredTime).toISOString(),
      created_at_ms: expiredTime,
    };
    await writeFile(lockPath, `${JSON.stringify(expiredLock)}\n`, "utf8");

    const acquiredAfterExpiry = await acquireFileLock(lockPath, {
      timeoutMs: 2_000,
      retryIntervalMs: 10,
      staleMs: 500,
    });
    expect(acquiredAfterExpiry.metadata.token).not.toBe("expired-token");
    await acquiredAfterExpiry.release();
  });

  it("times out cleanly when another live holder keeps the lock", async () => {
    const stateDir = await makeStateDir();
    const lockPath = resolveRegistryLockPath({ stateDir });

    const activeLock = await acquireFileLock(lockPath, {
      timeoutMs: 1_000,
      retryIntervalMs: 10,
      staleMs: 30_000,
    });

    try {
      await expect(
        acquireFileLock(lockPath, {
          timeoutMs: 120,
          retryIntervalMs: 15,
          staleMs: 30_000,
        }),
      ).rejects.toThrow(LockTimeoutError);
    } finally {
      await activeLock.release();
    }
  });

  it("handles 10 concurrent OS processes updating registry.json with zero corruption or lost updates", async () => {
    const stateDir = await makeStateDir();
    const workerCount = 10;
    const iterationsPerWorker = 5;

    // Seed an initial empty registry to test concurrent read-modify-write immediately.
    await updateRegistry((reg) => reg, { stateDir });

    const results = await Promise.all(
      Array.from({ length: workerCount }, (_, index) =>
        spawnNodeProcess(workerBundlePath, [
          stateDir,
          String(index + 1),
          String(iterationsPerWorker),
        ]),
      ),
    );

    for (const [idx, result] of results.entries()) {
      expect(result.stderr, `worker ${idx + 1} stderr`).toBe("");
      expect(result.code, `worker ${idx + 1} exit code`).toBe(0);
    }

    const registryPath = resolveRegistryPath({ stateDir });
    const rawJson = await readFile(registryPath, "utf8");
    const parsed = registrySchema.parse(JSON.parse(rawJson));

    // All 10 individual worker entries + 1 shared coordinator entry must exist.
    expect(Object.keys(parsed.workspaces)).toHaveLength(workerCount + 1);

    for (let w = 1; w <= workerCount; w += 1) {
      const ws = parsed.workspaces[`ws-worker-${w}`];
      expect(ws, `workspace for worker ${w}`).toBeDefined();
      expect(ws?.slot).toBe(iterationsPerWorker);
      expect(ws?.ports.web).toBe(14000 + w * 10);
      expect(ws?.resources.db?.name).toBe(`wtlane_worker_${w}_iter_${iterationsPerWorker}`);
    }

    // Verify zero lost updates on the shared record across all 10 * 5 = 50 transactions.
    const shared = parsed.workspaces["ws-shared-coordinator"];
    expect(shared).toBeDefined();
    expect(shared?.slot).toBe(workerCount * iterationsPerWorker);
    expect(Object.keys(shared?.ports ?? {})).toHaveLength(workerCount * iterationsPerWorker);

    for (let w = 1; w <= workerCount; w += 1) {
      for (let i = 1; i <= iterationsPerWorker; i += 1) {
        expect(shared?.ports[`w${w}_i${i}`]).toBe(15000 + w * 100 + i);
      }
    }

    // Lock file must be cleanly released after all workers exit.
    const lockPath = resolveRegistryLockPath({ stateDir });
    await expect(access(lockPath)).rejects.toThrow();
  });
});
