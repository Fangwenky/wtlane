import { randomBytes } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

export interface AtomicWriteOptions {
  mode?: number;
}

const IGNORED_DIR_FSYNC_CODES = new Set([
  "EINVAL",
  "EBADF",
  "EPERM",
  "EISDIR",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EACCES",
]);

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function fsyncDirectoryBestEffort(dirPath: string): Promise<void> {
  let dirHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    dirHandle = await open(dirPath, "r");
    await dirHandle.sync();
  } catch (error) {
    if (isErrnoException(error) && error.code && IGNORED_DIR_FSYNC_CODES.has(error.code)) {
      return;
    }
    throw error;
  } finally {
    if (dirHandle) {
      await dirHandle.close().catch(() => {});
    }
  }
}

/**
 * Atomically writes data to `filePath` by writing to a unique sibling temporary
 * file, flushing it to disk via fsync, renaming it over the target path, and
 * performing a best-effort fsync on the parent directory.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string | Buffer,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const resolvedTarget = path.resolve(filePath);
  const dir = path.dirname(resolvedTarget);
  const base = path.basename(resolvedTarget);
  const mode = options.mode ?? 0o600;

  await mkdir(dir, { recursive: true });

  const suffix = `${process.pid}.${randomBytes(8).toString("hex")}`;
  const tmpPath = path.join(dir, `.${base}.${suffix}.tmp`);

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, "wx", mode);
    await handle.writeFile(content, typeof content === "string" ? "utf8" : undefined);
    await handle.sync();
    await handle.close();
    handle = undefined;

    await rename(tmpPath, resolvedTarget);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw error;
  }

  await fsyncDirectoryBestEffort(dir);
}
