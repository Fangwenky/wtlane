import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { ensureBackupDir, type StatePathOptions } from "../utils/xdg.js";

function sanitizeBackupSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : "file";
}

function formatBackupTimestamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/**
 * Copies an existing file into `<stateDir>/backups/` (`0o700` dir, `0o600` file)
 * before `wtlane setup` modifies it. Returns the absolute backup path.
 */
export async function createConfigBackup(
  sourcePath: string,
  stateOpts: StatePathOptions,
  now: Date = new Date(),
): Promise<string> {
  const resolvedSource = path.resolve(sourcePath);
  const content = await readFile(resolvedSource);
  const backupDir = await ensureBackupDir(stateOpts);

  const pathHash = createHash("sha256").update(resolvedSource).digest("hex").slice(0, 8);
  const contentHash = createHash("sha256").update(content).digest("hex").slice(0, 6);
  const baseName = sanitizeBackupSegment(path.basename(resolvedSource));
  const timestamp = formatBackupTimestamp(now);
  const backupFileName = `${timestamp}-${baseName}-${pathHash}-${contentHash}.bak`;
  const backupPath = path.join(backupDir, backupFileName);

  await writeFileAtomic(backupPath, content, { mode: 0o600 });
  return backupPath;
}
