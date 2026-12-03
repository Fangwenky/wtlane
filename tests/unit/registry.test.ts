import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireFileLock,
  assertRegistrySafe,
  createEmptyRegistry,
  isSensitiveRegistryKey,
  LockTimeoutError,
  type Registry,
  RegistrySecurityError,
  readRegistry,
  registrySchema,
  resourceMetadataSchema,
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
      noExternal: ["zod", "smol-toml", "yaml"],
      outExtension: () => ({ js: ".mjs" }),
      config: false,
      clean: false,
      dts: false,
      sourcemap: false,
      splitting: false,
      silent: true,
      banner: {
        js: 'import { createRequire as __wtlaneCreateRequire } from "node:module";\nconst require = __wtlaneCreateRequire(import.meta.url);',
      },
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

  it("writes and reads valid workspace metadata atomically including env_key", async () => {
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

  it("blocks compound sensitive keys while allowing safe metadata keys like env_key", () => {
    const forbiddenKeys = [
      "password",
      "db_password",
      "admin_token",
      "client_secret",
      "clientSecret",
      "database_url",
      "api_key",
      "apiKey",
      "access_token",
      "private_key",
      "auth_header",
      "passwd",
      "credential",
      "credentials",
      "dsn",
      "connection_string",
    ];

    for (const key of forbiddenKeys) {
      expect(isSensitiveRegistryKey(key), `expected "${key}" to be flagged`).toBe(true);
      expect(() => assertRegistrySafe({ [key]: "dummy" })).toThrow(RegistrySecurityError);
    }

    const allowedKeys = [
      "env_key",
      "workspace_id",
      "repo_common_dir",
      "worktree_path",
      "project_name",
      "proxy_mode",
      "db_index",
      "created_at",
      "updated_at",
    ];
    for (const key of allowedKeys) {
      expect(isSensitiveRegistryKey(key), `expected "${key}" to be allowed`).toBe(false);
    }
  });

  it("blocks colon-less URIs, query param secrets, Basic/Bearer auth, PEM keys, and invalid host values", async () => {
    const stateDir = await makeStateDir();
    const now = new Date().toISOString();

    const forbiddenValues = [
      "postgres://admin:secretpass@127.0.0.1:5432/wtlane_db",
      "redis://mysecret@127.0.0.1:6379",
      "https://ghp_secretToken123@github.com/org/repo.git",
      "https://example.com/callback?token=abc123",
      "http://localhost:8080/api?foo=1&api_key=secret999",
      "/app/connect?password=hunter2",
      "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "Basic dXNlcjpwYXNz",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG",
    ];

    for (const badValue of forbiddenValues) {
      const reg: Registry = {
        version: 1,
        updated_at: now,
        workspaces: {
          "ws-bad": {
            workspace_id: "ws-bad",
            repo_common_dir: "/repo/.git",
            worktree_path: "/repo-wt",
            slug: badValue,
            slot: 0,
            ports: {},
            resources: {},
            routes: {},
            updated_at: now,
          },
        },
      };

      await expect(
        writeRegistry(reg, { stateDir }),
        `expected value "${badValue}" to be rejected`,
      ).rejects.toThrow(RegistrySecurityError);
    }

    // Compound sensitive key inside a workspace entry must also be blocked on write.
    const withCompoundKey = {
      ...createEmptyRegistry(),
      workspaces: {
        "ws-key": {
          workspace_id: "ws-key",
          repo_common_dir: "/repo/.git",
          worktree_path: "/repo-wt",
          slug: "wt",
          slot: 0,
          ports: {},
          resources: {
            db: {
              driver: "postgres",
              name: "wtlane_db",
              db_password: "secret",
              created_at: now,
            },
          },
          routes: {},
          updated_at: now,
        },
      },
    } as unknown as Registry;
    await expect(writeRegistry(withCompoundKey, { stateDir })).rejects.toThrow(
      RegistrySecurityError,
    );

    // Tighten resourceMetadataSchema.host against scheme, whitespace, query, and @.
    const invalidHosts = ["http://127.0.0.1", "127.0.0.1 extra", "db.local?ssl=1", "user@db.local"];
    for (const host of invalidHosts) {
      const parsed = resourceMetadataSchema.safeParse({
        driver: "postgres",
        name: "wtlane_db",
        host,
        created_at: now,
      });
      expect(parsed.success, `expected host "${host}" to fail schema validation`).toBe(false);
    }

    for (const validHost of ["127.0.0.1", "localhost", "postgres.internal", "::1"]) {
      const parsed = resourceMetadataSchema.safeParse({
        driver: "postgres",
        name: "wtlane_db",
        host: validHost,
        env_key: "DATABASE_URL",
        created_at: now,
      });
      expect(parsed.success, `expected host "${validHost}" to pass schema validation`).toBe(true);
    }
  });

  it("does not delete empty, truncated, or foreign-owned lock files during release()", async () => {
    const stateDir = await makeStateDir();
    const lockPath = resolveRegistryLockPath({ stateDir });

    // Case 1: Lock file overwritten with 0 bytes before release().
    const lockA = await acquireFileLock(lockPath, { timeoutMs: 1_000 });
    await writeFile(lockPath, "", "utf8");
    await lockA.release();
    expect(await readFile(lockPath, "utf8")).toBe("");
    await rm(lockPath, { force: true });

    // Case 2: Lock file overwritten with truncated/corrupt JSON before release().
    const lockB = await acquireFileLock(lockPath, { timeoutMs: 1_000 });
    await writeFile(lockPath, '{"token":"partial', "utf8");
    await lockB.release();
    expect(await readFile(lockPath, "utf8")).toBe('{"token":"partial');
    await rm(lockPath, { force: true });

    // Case 3: Lock file replaced by another token before release().
    const lockC = await acquireFileLock(lockPath, { timeoutMs: 1_000 });
    const foreignLock = JSON.stringify({
      token: "foreign-holder-token",
      pid: process.pid,
      hostname: os.hostname(),
      created_at: new Date().toISOString(),
      created_at_ms: Date.now(),
    });
    await writeFile(lockPath, `${foreignLock}\n`, "utf8");
    await lockC.release();
    expect(await readFile(lockPath, "utf8")).toContain("foreign-holder-token");
    await rm(lockPath, { force: true });
  });

  it("never reaps a live same-host lock even when its age exceeds staleMs", async () => {
    const stateDir = await makeStateDir();
    const lockPath = resolveRegistryLockPath({ stateDir });

    const oldTimestamp = Date.now() - 120_000;
    const liveOldLock = {
      token: "live-same-host-token",
      pid: process.pid,
      hostname: os.hostname(),
      created_at: new Date(oldTimestamp).toISOString(),
      created_at_ms: oldTimestamp,
    };
    await writeFile(lockPath, `${JSON.stringify(liveOldLock)}\n`, "utf8");

    await expect(
      acquireFileLock(lockPath, {
        timeoutMs: 150,
        retryIntervalMs: 15,
        staleMs: 50,
      }),
    ).rejects.toThrow(LockTimeoutError);

    // Confirm the live lock file was NOT deleted or altered.
    const remaining = JSON.parse(await readFile(lockPath, "utf8")) as { token: string };
    expect(remaining.token).toBe("live-same-host-token");
  });

  it("recovers from stale locks left by dead same-host PIDs and expired cross-host locks", async () => {
    const stateDir = await makeStateDir();
    const lockPath = resolveRegistryLockPath({ stateDir });

    // Case 1: Dead PID on the same host.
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

    // Case 2: Cross-host lock whose timestamp exceeds staleMs.
    const expiredTime = Date.now() - 10_000;
    const expiredRemoteLock = {
      token: "expired-remote-token",
      pid: process.pid,
      hostname: "other-host.local",
      created_at: new Date(expiredTime).toISOString(),
      created_at_ms: expiredTime,
    };
    await writeFile(lockPath, `${JSON.stringify(expiredRemoteLock)}\n`, "utf8");

    const acquiredAfterExpiry = await acquireFileLock(lockPath, {
      timeoutMs: 2_000,
      retryIntervalMs: 10,
      staleMs: 500,
    });
    expect(acquiredAfterExpiry.metadata.token).not.toBe("expired-remote-token");
    await acquiredAfterExpiry.release();
  });

  it("serializes concurrent stale-lock reaping without deleting freshly acquired live locks", async () => {
    const stateDir = await makeStateDir();
    const lockPath = resolveRegistryLockPath({ stateDir });

    // Plant a dead-PID stale lock that all contenders will observe simultaneously.
    const deadPidLock = {
      token: "stale-dead-pid-race",
      pid: 999_999_999,
      hostname: os.hostname(),
      created_at: new Date(Date.now() - 60_000).toISOString(),
      created_at_ms: Date.now() - 60_000,
    };
    await writeFile(lockPath, `${JSON.stringify(deadPidLock)}\n`, "utf8");

    let activeHolders = 0;
    let maxConcurrentHolders = 0;
    let completed = 0;

    const contenders = Array.from({ length: 8 }, async () => {
      const handle = await acquireFileLock(lockPath, {
        timeoutMs: 10_000,
        retryIntervalMs: 5,
        staleMs: 50,
      });
      try {
        activeHolders += 1;
        maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);

        // Hold briefly to maximize overlap with any rival reaper.
        await new Promise((resolve) => setTimeout(resolve, 15));

        // Our live lock must still exist and still belong to our exact token!
        const onDisk = JSON.parse(await readFile(lockPath, "utf8")) as { token: string };
        expect(onDisk.token).toBe(handle.metadata.token);
        completed += 1;
      } finally {
        activeHolders -= 1;
        await handle.release();
      }
    });

    await Promise.all(contenders);
    expect(completed).toBe(8);
    expect(maxConcurrentHolders).toBe(1);
    await expect(access(lockPath)).rejects.toThrow();
    await expect(access(`${lockPath}.reap`)).rejects.toThrow();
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

  it("handles concurrent OS processes racing to reap a dead-PID stale lock before updating registry.json", async () => {
    const stateDir = await makeStateDir();
    const lockPath = resolveRegistryLockPath({ stateDir });
    const workerCount = 6;
    const iterationsPerWorker = 3;

    // Plant a dead-PID stale lock before all OS processes launch simultaneously.
    const deadPidLock = {
      token: "dead-pid-multiprocess-race",
      pid: 999_999_999,
      hostname: os.hostname(),
      created_at: new Date(Date.now() - 60_000).toISOString(),
      created_at_ms: Date.now() - 60_000,
    };
    await writeFile(lockPath, `${JSON.stringify(deadPidLock)}\n`, "utf8");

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
      expect(result.stderr, `stale-race worker ${idx + 1} stderr`).toBe("");
      expect(result.code, `stale-race worker ${idx + 1} exit code`).toBe(0);
    }

    const parsed = await readRegistry({ stateDir });
    const shared = parsed.workspaces["ws-shared-coordinator"];
    expect(shared?.slot).toBe(workerCount * iterationsPerWorker);
    expect(Object.keys(shared?.ports ?? {})).toHaveLength(workerCount * iterationsPerWorker);
    await expect(access(lockPath)).rejects.toThrow();
    await expect(access(`${lockPath}.reap`)).rejects.toThrow();
  });

  it("allows benign paths like /tmp/basic demo/repo while still blocking real Basic auth credentials", () => {
    const safePaths = [
      "/tmp/basic demo/repo",
      "/Users/dev/basic project/wt-1",
      "/var/tmp/basic test/worktree",
      "basic setup notes",
    ];
    for (const safeValue of safePaths) {
      expect(
        () => assertRegistrySafe({ worktree_path: safeValue }),
        `expected "${safeValue}" to pass assertRegistrySafe()`,
      ).not.toThrow();
    }

    const forbiddenBasicAuth = [
      "Basic dXNlcjpwYXNz",
      "basic YWRtaW46c2VjcmV0",
      "Authorization: Basic dXNlcjpwYXNz",
      "Authorization: Basic YWRtaW46",
    ];
    for (const badValue of forbiddenBasicAuth) {
      expect(
        () => assertRegistrySafe({ slug: badValue }),
        `expected "${badValue}" to be rejected by assertRegistrySafe()`,
      ).toThrow(RegistrySecurityError);
    }
  });

  it("creates missing lock parent directories with 0o700 permissions", async () => {
    const baseDir = await makeStateDir();
    const nestedLockDir = path.join(baseDir, "isolated-lock-dir");
    const lockPath = path.join(nestedLockDir, "registry.lock");

    const handle = await acquireFileLock(lockPath, { timeoutMs: 2_000 });
    try {
      const dirStat = await stat(nestedLockDir);
      expect(dirStat.mode & 0o777).toBe(0o700);
    } finally {
      await handle.release();
    }
  });
});
