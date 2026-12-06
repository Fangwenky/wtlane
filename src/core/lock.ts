import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectMacOsProcess, readLinuxBootId, readLinuxProcStat } from "./pid-guard.js";

const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_RETRY_MS = 20;
export const DEFAULT_LOCK_STALE_MS = 30_000;

const REAP_LOCK_STALE_MS = 10_000;

export interface LockMetadata {
  token: string;
  pid: number;
  hostname: string;
  created_at: string;
  created_at_ms: number;
  boot_id?: string;
  start_ticks?: string;
  lstart_utc?: string;
}

interface SelfProcessStamp {
  readonly boot_id?: string;
  readonly start_ticks?: string;
  readonly lstart_utc?: string;
}

let cachedSelfStampPromise: Promise<SelfProcessStamp> | null = null;

function getSelfProcessStamp(): Promise<SelfProcessStamp> {
  if (cachedSelfStampPromise) {
    return cachedSelfStampPromise;
  }
  cachedSelfStampPromise = (async (): Promise<SelfProcessStamp> => {
    if (process.platform === "linux") {
      const [bootId, stat] = await Promise.all([readLinuxBootId(), readLinuxProcStat(process.pid)]);
      return {
        ...(bootId ? { boot_id: bootId } : {}),
        ...(stat?.startTicks ? { start_ticks: stat.startTicks } : {}),
      };
    }
    if (process.platform === "darwin") {
      const info = await inspectMacOsProcess(process.pid).catch(() => null);
      return info?.lstartUtc ? { lstart_utc: info.lstartUtc } : {};
    }
    return {};
  })().catch(() => ({}));
  return cachedSelfStampPromise;
}

async function isLockHolderIdentityAlive(metadata: LockMetadata): Promise<boolean> {
  if (!isProcessAlive(metadata.pid)) {
    return false;
  }
  if (process.platform === "linux") {
    if (metadata.boot_id) {
      const currentBootId = await readLinuxBootId();
      if (currentBootId && currentBootId !== metadata.boot_id) {
        return false;
      }
    }
    if (metadata.start_ticks) {
      const currentStat = await readLinuxProcStat(metadata.pid);
      if (!currentStat || currentStat.startTicks !== metadata.start_ticks) {
        return false;
      }
    }
  } else if (process.platform === "darwin" && metadata.lstart_utc) {
    const info = await inspectMacOsProcess(metadata.pid).catch(() => null);
    if (!info || info.lstartUtc !== metadata.lstart_utc) {
      return false;
    }
  }
  return true;
}

export interface FileLockOptions {
  /** Maximum time to wait to acquire the lock, in milliseconds. */
  timeoutMs?: number;
  /** Base polling interval between retries, in milliseconds. */
  retryIntervalMs?: number;
  /**
   * Maximum age (ms) before a cross-host or corrupt lock is considered stale.
   * Live locks owned by an active process on the same host are never reaped
   * regardless of age.
   */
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
      ...(typeof candidate.boot_id === "string" ? { boot_id: candidate.boot_id } : {}),
      ...(typeof candidate.start_ticks === "string" ? { start_ticks: candidate.start_ticks } : {}),
      ...(typeof candidate.lstart_utc === "string" ? { lstart_utc: candidate.lstart_utc } : {}),
    };
  } catch {
    return null;
  }
}

async function createLockMetadata(
  hostname: string,
  now: number = Date.now(),
): Promise<LockMetadata> {
  const stamp = await getSelfProcessStamp();
  return {
    token: randomUUID(),
    pid: process.pid,
    hostname,
    created_at: new Date(now).toISOString(),
    created_at_ms: now,
    ...(stamp.boot_id ? { boot_id: stamp.boot_id } : {}),
    ...(stamp.start_ticks ? { start_ticks: stamp.start_ticks } : {}),
    ...(stamp.lstart_utc ? { lstart_utc: stamp.lstart_utc } : {}),
  };
}

/**
 * Atomically publishes a complete, fsynced lock file using a unique sibling
 * temp file + POSIX `link(2)` so the lock path is never observable as 0 bytes
 * or partially written JSON.
 */
async function tryCreateLockFileAtomically(
  lockPath: string,
  metadata: LockMetadata,
): Promise<boolean> {
  const dir = path.dirname(lockPath);
  const base = path.basename(lockPath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${randomBytes(8).toString("hex")}.locktmp`,
  );

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(metadata)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;

    try {
      await link(tmpPath, lockPath);
      return true;
    } catch (error) {
      if (isErrnoException(error) && error.code === "EEXIST") {
        return false;
      }
      throw error;
    }
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * Releases a lock file only when positive ownership is confirmed: the lock
 * file must be readable, parseable as valid LockMetadata, and carry the exact
 * token created by this holder.
 */
async function releaseLockByToken(lockPath: string, expectedToken: string): Promise<void> {
  let raw: string;
  try {
    const handle = await open(lockPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
    try {
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close().catch(() => {});
    }
  } catch (error) {
    if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ELOOP")) {
      return;
    }
    return;
  }

  const current = parseLockMetadata(raw);
  if (!current || current.token !== expectedToken) {
    return;
  }

  try {
    await unlink(lockPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

interface LockInspection {
  exists: boolean;
  stale: boolean;
  metadata?: LockMetadata;
  dev?: number;
  ino?: number;
  mtimeMs?: number;
}

async function inspectLock(
  lockPath: string,
  staleMs: number,
  currentHostname: string,
): Promise<LockInspection> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { exists: false, stale: false };
    }
    throw error;
  }

  let fileStat: Awaited<ReturnType<typeof handle.stat>>;
  let raw: string;
  try {
    fileStat = await handle.stat();
    raw = await handle.readFile("utf8");
  } finally {
    await handle.close().catch(() => {});
  }

  const now = Date.now();
  const metadata = parseLockMetadata(raw);

  if (!metadata) {
    // Valid lock files are published atomically via fs.link; an unparseable or
    // empty file is only considered stale once its mtime exceeds staleMs.
    const fileAgeMs = now - fileStat.mtimeMs;
    return {
      exists: true,
      stale: fileAgeMs >= staleMs,
      dev: fileStat.dev,
      ino: fileStat.ino,
      mtimeMs: fileStat.mtimeMs,
    };
  }

  if (metadata.hostname === currentHostname) {
    // Never reap a lock held by an active process on the same host, while still
    // detecting PID reuse via boot_id + process start timestamp (start_ticks / lstart_utc).
    const alive = await isLockHolderIdentityAlive(metadata);
    return {
      exists: true,
      stale: !alive,
      metadata,
      dev: fileStat.dev,
      ino: fileStat.ino,
      mtimeMs: fileStat.mtimeMs,
    };
  }

  // Cross-host lock: we cannot check remote PID liveness, so rely on staleMs.
  const ageMs = now - metadata.created_at_ms;
  return {
    exists: true,
    stale: ageMs >= staleMs,
    metadata,
    dev: fileStat.dev,
    ino: fileStat.ino,
    mtimeMs: fileStat.mtimeMs,
  };
}

async function tryAcquireReapGuard(
  reapPath: string,
  currentHostname: string,
): Promise<LockMetadata | null> {
  const reapMeta = await createLockMetadata(currentHostname);
  const acquired = await tryCreateLockFileAtomically(reapPath, reapMeta);
  if (acquired) {
    return reapMeta;
  }

  // If an existing .reap guard itself is stale (e.g. previous reaper crashed),
  // move it aside to a unique path, verify the moved inode/token actually
  // matched the stale guard (restoring via link(2) if a live reaper raced in
  // between inspect and rename), and retry acquisition.
  const reapCheck = await inspectLock(reapPath, REAP_LOCK_STALE_MS, currentHostname);
  if (!reapCheck.exists) {
    const retryAcquired = await tryCreateLockFileAtomically(reapPath, reapMeta);
    return retryAcquired ? reapMeta : null;
  }

  if (!reapCheck.stale) {
    return null;
  }

  const deadReapPath = `${reapPath}.dead.${randomUUID()}`;
  try {
    await rename(reapPath, deadReapPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  try {
    const movedRaw = await readFile(deadReapPath, "utf8");
    const movedMeta = parseLockMetadata(movedRaw);
    if (movedMeta && movedMeta.token !== reapCheck.metadata?.token) {
      // A live reaper won the race right before rename; restore it safely.
      await link(deadReapPath, reapPath).catch(() => {});
      await unlink(deadReapPath).catch(() => {});
      return null;
    }
  } catch {
    // Unparseable or vanished dead reap guard; safe to unlink.
  }
  await unlink(deadReapPath).catch(() => {});

  const retryAcquired = await tryCreateLockFileAtomically(reapPath, reapMeta);
  return retryAcquired ? reapMeta : null;
}

async function tryReapStaleLock(
  lockPath: string,
  staleMs: number,
  currentHostname: string,
  expected: LockInspection,
): Promise<boolean> {
  const reapPath = `${lockPath}.reap`;
  const reapMeta = await tryAcquireReapGuard(reapPath, currentHostname);
  if (!reapMeta) {
    return false;
  }

  try {
    // Re-inspect while exclusively holding the reaper guard to verify the
    // target lock is still the same stale inode and token.
    const check = await inspectLock(lockPath, staleMs, currentHostname);
    if (!check.exists || !check.stale) {
      return false;
    }

    if (
      expected.dev !== undefined &&
      expected.ino !== undefined &&
      (check.dev !== expected.dev || check.ino !== expected.ino)
    ) {
      return false;
    }

    if (expected.metadata?.token !== check.metadata?.token) {
      return false;
    }

    // Move the confirmed stale lock to a unique path before unlinking so we
    // never bare-unlink a path that could be recreated by another process.
    const reapedPath = `${lockPath}.reaped.${randomUUID()}`;
    try {
      await rename(lockPath, reapedPath);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return false;
      }
      throw error;
    }

    await unlink(reapedPath).catch(() => {});
    return true;
  } finally {
    await releaseLockByToken(reapPath, reapMeta.token);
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

  await mkdir(path.dirname(resolvedLockPath), { recursive: true, mode: 0o700 });

  const deadline = Date.now() + timeoutMs;
  let lastHolder: LockMetadata | undefined;

  while (true) {
    const metadata = await createLockMetadata(hostname);
    const created = await tryCreateLockFileAtomically(resolvedLockPath, metadata);

    if (created) {
      let released = false;
      return {
        lockPath: resolvedLockPath,
        metadata,
        async release(): Promise<void> {
          if (released) {
            return;
          }
          released = true;
          await releaseLockByToken(resolvedLockPath, metadata.token);
        },
      };
    }

    const inspection = await inspectLock(resolvedLockPath, staleMs, hostname);
    if (inspection.metadata) {
      lastHolder = inspection.metadata;
    }

    if (!inspection.exists) {
      continue;
    }

    if (inspection.stale) {
      const reaped = await tryReapStaleLock(resolvedLockPath, staleMs, hostname, inspection);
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
