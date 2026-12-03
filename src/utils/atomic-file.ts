import { randomBytes } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

export interface AtomicWriteOptions {
  mode?: number;
}

/**
 * Atomically writes data to `filePath` by writing to a unique sibling temporary
 * file, flushing it to disk via fsync, and renaming it over the target path.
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
}
