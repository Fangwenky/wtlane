import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_RETRY_MS = 20;
export const DEFAULT_LOCK_STALE_MS = 30_000;

const REAP_LOCK_STALE_MS = 5_000;
const EMPTY_LOCK_GRACE_MS = 2_000;

export interface LockMetadata {
  token: string;
  pid: number;
  hostname: string;
  created_at: string;
  created_at_ms: number;
}

export interface FileLockOptions {
  /** Maximum time to wait to acquire the lock, in milliseconds. */
  timeoutMs?: number;
  /** Base polling interval between retries, in milliseconds. */
  retryIntervalMs?: number;
  /** Maximum age before an existing lock is considered stale, in milliseconds. */
  staleMs?: number;
  /** Optional override for host name (primarily for testing). */
  hostname?: string;
}

export interface FileLockHandle {
  readonly lockPath: string;
  readonly metadata: LockMetadata;
  release(): Promise<void>;
}

export class LockTimeoutError extends Error {
  readonly lockPath: string;
  readonly timeoutMs: number;
  readonly holder?: Partial<LockMetadata>;

  constructor(lockPath: string, timeoutMs: number, holder?: Partial<LockMetadata>) {
    const holderDetail = holder?.pid
      ? ` (held by pid ${holder.pid} on ${holder.hostname ?? "unknown"} since ${holder.created_at ?? "unknown"})`
      : "";
    super(`Timed out after ${timeoutMs}ms waiting for lock ${lockPath}${holderDetail}`);
    this.name = "LockTimeoutError";
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
    this.holder = holder;
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isErrnoException(error)) {
      if (error.code === "ESRCH") {
        return false;
      }
      if (error.code === "EPERM") {
        return true;
      }
    }
    return false;
  }
}

function parseLockMetadata(raw: string): LockMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    if (
      typeof candidate.token !== "string" ||
      typeof candidate.pid !== "number" ||
      typeof candidate.hostname !== "string" ||
      typeof candidate.created_at !== "string" ||
      typeof candidate.created_at_ms !== "number"
    ) {
      return null;
    }
    return {
      token: candidate.token,
      pid: candidate.pid,
      hostname: candidate.hostname,
      created_at: candidate.created_at,
      created_at_ms: candidate.created_at_ms,
    };
  } catch {
    return null;
  }
}

interface LockInspection {
  exists: boolean;
  stale: boolean;
  metadata?: LockMetadata;
}

async function inspectLock(
  lockPath: string,
  staleMs: number,
  currentHostname: string,
): Promise<LockInspection> {
  let fileStat: Awaited<ReturnType<typeof stat>>;
  let raw: string;

  try {
    [fileStat, raw] = await Promise.all([stat(lockPath), readFile(lockPath, "utf8")]);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { exists: false, stale: false };
    }
    throw error;
  }

  const now = Date.now();
  const metadata = parseLockMetadata(raw);

  if (!metadata) {
    // Another process may have just created the lock file and not finished
    // writing its JSON payload yet; allow a short grace period before reaping.
    const graceMs = Math.min(staleMs, EMPTY_LOCK_GRACE_MS);
    const fileAgeMs = now - fileStat.mtimeMs;
    return {
      exists: true,
      stale: fileAgeMs >= graceMs,
    };
  }

  const ageMs = now - metadata.created_at_ms;
  if (ageMs >= staleMs) {
    return { exists: true, stale: true, metadata };
  }

  if (metadata.hostname === currentHostname && !isProcessAlive(metadata.pid)) {
    return { exists: true, stale: true, metadata };
  }

  return { exists: true, stale: false, metadata };
}

async function tryReapStaleLock(
  lockPath: string,
  staleMs: number,
  currentHostname: string,
): Promise<boolean> {
  const reapPath = `${lockPath}.reap`;
  let reapHandle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    reapHandle = await open(reapPath, "wx", 0o600);
  } catch (error) {
    if (isErrnoException(error) && error.code === "EEXIST") {
      try {
        const reapStat = await stat(reapPath);
        if (Date.now() - reapStat.mtimeMs >= REAP_LOCK_STALE_MS) {
          await unlink(reapPath).catch(() => {});
        }
      } catch {
        // Ignore ENOENT if reaper already finished.
      }
      return false;
    }
    throw error;
  }

  try {
    // Re-verify staleness while holding the reap lock so we never unlink a
    // freshly acquired lock from another process.
    const check = await inspectLock(lockPath, staleMs, currentHostname);
    if (!check.exists || !check.stale) {
      return false;
    }
    await unlink(lockPath).catch((err: unknown) => {
      if (!isErrnoException(err) || err.code !== "ENOENT") {
        throw err;
      }
    });
    return true;
  } finally {
    await reapHandle.close().catch(() => {});
    await unlink(reapPath).catch(() => {});
  }
}

export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {},
): Promise<FileLockHandle> {
  const resolvedLockPath = path.resolve(lockPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const retryIntervalMs = options.retryIntervalMs ?? DEFAULT_LOCK_RETRY_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const hostname = options.hostname ?? os.hostname();

  await mkdir(path.dirname(resolvedLockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let lastHolder: LockMetadata | undefined;

  while (true) {
    const now = Date.now();
    const metadata: LockMetadata = {
      token: randomUUID(),
      pid: process.pid,
      hostname,
      created_at: new Date(now).toISOString(),
      created_at_ms: now,
    };

    try {
      const handle = await open(resolvedLockPath, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(metadata)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }

      let released = false;
      return {
        lockPath: resolvedLockPath,
        metadata,
        async release(): Promise<void> {
          if (released) {
            return;
          }
          released = true;
          try {
            const raw = await readFile(resolvedLockPath, "utf8");
            const current = parseLockMetadata(raw);
            if (current && current.token !== metadata.token) {
              // Lock ownership changed (e.g. reaped after timeout); do not unlink.
              return;
            }
            await unlink(resolvedLockPath);
          } catch (error) {
            if (isErrnoException(error) && error.code === "ENOENT") {
              return;
            }
            throw error;
          }
        },
      };
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "EEXIST") {
        throw error;
      }
    }

    const inspection = await inspectLock(resolvedLockPath, staleMs, hostname);
    if (inspection.metadata) {
      lastHolder = inspection.metadata;
    }

    if (!inspection.exists) {
      continue;
    }

    if (inspection.stale) {
      const reaped = await tryReapStaleLock(resolvedLockPath, staleMs, hostname);
      if (reaped) {
        continue;
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new LockTimeoutError(resolvedLockPath, timeoutMs, lastHolder);
    }

    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(retryIntervalMs * 0.5)));
    await sleep(Math.min(remainingMs, retryIntervalMs + jitter));
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const lock = await acquireFileLock(lockPath, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
