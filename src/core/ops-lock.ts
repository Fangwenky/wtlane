import { AsyncLocalStorage } from "node:async_hooks";
import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  assertValidWorkspaceId,
  ensureWorkspaceArtifactDir,
  type StatePathOptions,
  WORKSPACE_OPS_LOCK_FILENAME,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import {
  acquireFileLock,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  type FileLockHandle,
  type FileLockOptions,
} from "./lock.js";

export const DEFAULT_OPS_LOCK_TIMEOUT_MS = DEFAULT_LOCK_TIMEOUT_MS;
export const DEFAULT_OPS_LOCK_STALE_MS = DEFAULT_LOCK_STALE_MS;

export interface WorkspaceOpsLockOptions extends StatePathOptions, FileLockOptions {}

const heldOpsLockPaths = new AsyncLocalStorage<ReadonlySet<string>>();

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<void> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use workspace ops lock "${targetPath}": path is a symbolic link`,
      );
    }
    if (!st.isFile()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use workspace ops lock "${targetPath}": path is not a regular file`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

/**
 * Acquires the per-workspace operations lock at
 * `$WTLANE_STATE_DIR/workspaces/<workspaceId>/ops.lock` (`0o600`),
 * enforcing anti-symlink checks, atomic `link(2)` publication, and
 * boot_id/start-timestamp anti-PID-reuse stale-lock reaping.
 */
export async function acquireWorkspaceOpsLock(
  workspaceId: string,
  options: WorkspaceOpsLockOptions = {},
): Promise<FileLockHandle> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const realWsDir = await ensureWorkspaceArtifactDir(validWsId, options);
  const lockPath = path.join(realWsDir, WORKSPACE_OPS_LOCK_FILENAME);

  await assertNotSymlinkIfExists(lockPath);
  await assertNotSymlinkIfExists(`${lockPath}.reap`);

  return acquireFileLock(lockPath, {
    timeoutMs: options.timeoutMs ?? DEFAULT_OPS_LOCK_TIMEOUT_MS,
    retryIntervalMs: options.retryIntervalMs,
    staleMs: options.staleMs ?? DEFAULT_OPS_LOCK_STALE_MS,
    hostname: options.hostname,
  });
}

/**
 * Runs `fn` while exclusively holding `$WTLANE_STATE_DIR/workspaces/<workspaceId>/ops.lock`.
 * Reentrant within the same async execution chain (e.g., `wtlane_restart` -> `prepareExecContext`
 * -> `runUp`), while strictly serializing concurrent sibling tasks and OS processes.
 */
export async function withWorkspaceOpsLock<T>(
  workspaceId: string,
  fn: () => Promise<T>,
  options: WorkspaceOpsLockOptions = {},
): Promise<T> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const realWsDir = await ensureWorkspaceArtifactDir(validWsId, options);
  const lockPath = path.join(realWsDir, WORKSPACE_OPS_LOCK_FILENAME);

  const currentHeld = heldOpsLockPaths.getStore();
  if (currentHeld?.has(lockPath)) {
    return fn();
  }

  const handle = await acquireWorkspaceOpsLock(validWsId, options);
  const nextHeld = new Set(currentHeld ?? []);
  nextHeld.add(lockPath);

  try {
    return await heldOpsLockPaths.run(nextHeld, fn);
  } finally {
    await handle.release();
  }
}
