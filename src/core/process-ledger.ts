import { lstat, readdir, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { hasInlineSecretInCommandArgs, redactTextLine } from "../utils/redact.js";
import {
  assertValidProcId,
  assertValidWorkspaceId,
  ensureWorkspaceProcsDir,
  PROC_ID_PATTERN,
  type StatePathOptions,
  verifyExistingWorkspaceSubdir,
  WORKSPACE_ID_PATTERN,
  WORKSPACE_PROCS_DIRNAME,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { isTrackedProcessAlive, type PidGuardOps } from "./pid-guard.js";

export const PROCESS_LEDGER_VERSION = 1 as const;

export const processModeSchema = z.enum(["foreground", "daemon"]);
export const processPlatformSchema = z.enum(["linux", "darwin"]);

const isoDateTimeSchema = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "Expected valid ISO-8601 timestamp",
});

export const processRestartSpecSchema = z
  .object({
    executable: z.string().min(1),
    args: z.array(z.string()),
  })
  .strict();

export const processLedgerEntrySchema = z
  .object({
    version: z.literal(PROCESS_LEDGER_VERSION),
    proc_id: z.string().regex(PROC_ID_PATTERN),
    workspace_id: z.string().regex(WORKSPACE_ID_PATTERN),
    pid: z.number().int().positive(),
    pgid: z.number().int().positive(),
    platform: processPlatformSchema,
    boot_id: z.string().min(1).optional(),
    start_ticks: z.string().regex(/^\d+$/).optional(),
    lstart_utc: z.string().min(1).optional(),
    command_fingerprint: z.string().min(1),
    command_display: z.string().min(1),
    cwd: z.string().min(1),
    mode: processModeSchema,
    log_path: z.string().min(1),
    started_at: isoDateTimeSchema,
    restartable: z.boolean().optional(),
    restart_spec: processRestartSpecSchema.optional(),
  })
  .strict();

export type ProcessMode = z.infer<typeof processModeSchema>;
export type ProcessRestartSpec = z.infer<typeof processRestartSpecSchema>;
export type ProcessLedgerEntry = z.infer<typeof processLedgerEntrySchema>;

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function assertNonSymlinkFileInsideDir(realDir: string, fileName: string): Promise<string> {
  const filePath = path.join(realDir, fileName);
  const st = await lstat(filePath);
  if (st.isSymbolicLink()) {
    throw new XdgPathSecurityError(
      filePath,
      `Refusing to access process ledger file "${filePath}": path is a symbolic link`,
    );
  }
  if (!st.isFile()) {
    throw new XdgPathSecurityError(
      filePath,
      `Refusing to access process ledger file "${filePath}": path is not a regular file`,
    );
  }
  const realFile = await realpath(filePath);
  if (path.dirname(realFile) !== realDir || path.basename(realFile) !== fileName) {
    throw new XdgPathSecurityError(
      filePath,
      `Refusing to access process ledger file "${filePath}": resolved path escapes "${realDir}"`,
    );
  }
  return realFile;
}

/**
 * Validates and atomically writes a process ledger entry to
 * `$WTLANE_STATE_DIR/workspaces/<workspaceId>/procs/<procId>.json` (`0o600`),
 * redacting `command_display` defense-in-depth before persistence.
 */
export async function writeProcessLedgerEntry(
  entry: ProcessLedgerEntry,
  options: StatePathOptions = {},
): Promise<string> {
  // Defense-in-depth: never persist `restart_spec` when `restartable === false`
  // or when inline secrets are detected in the executable/args.
  const hasSecretSpec =
    entry.restart_spec !== undefined &&
    hasInlineSecretInCommandArgs(entry.restart_spec.executable, entry.restart_spec.args);
  const { restart_spec: rawRestartSpec, ...restEntry } = entry;
  const sanitized: ProcessLedgerEntry = {
    ...restEntry,
    command_display: redactTextLine(entry.command_display),
    ...(hasSecretSpec || entry.restartable === false
      ? { restartable: false }
      : rawRestartSpec !== undefined
        ? { restartable: entry.restartable ?? true, restart_spec: rawRestartSpec }
        : entry.restartable !== undefined
          ? { restartable: entry.restartable }
          : {}),
  };
  const parsed = processLedgerEntrySchema.parse(sanitized);
  const realProcsDir = await ensureWorkspaceProcsDir(parsed.workspace_id, options);
  const fileName = `${assertValidProcId(parsed.proc_id)}.json`;
  const targetPath = path.join(realProcsDir, fileName);

  // Reject any pre-existing symlink at targetPath before atomic rename.
  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to write process ledger file "${targetPath}": path is a symbolic link`,
      );
    }
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  await writeFileAtomic(targetPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  return targetPath;
}

/**
 * Reads and validates a single process ledger entry (`null` if missing or invalid).
 */
export async function readProcessLedgerEntry(
  workspaceId: string,
  procId: string,
  options: StatePathOptions = {},
): Promise<ProcessLedgerEntry | null> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const validProcId = assertValidProcId(procId);
  const realProcsDir = await verifyExistingWorkspaceSubdir(
    validWsId,
    WORKSPACE_PROCS_DIRNAME,
    options,
  );
  if (!realProcsDir) {
    return null;
  }

  const fileName = `${validProcId}.json`;
  let realFile: string;
  try {
    realFile = await assertNonSymlinkFileInsideDir(realProcsDir, fileName);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  try {
    const raw = await readFile(realFile, "utf8");
    const parsedJson: unknown = JSON.parse(raw);
    const result = processLedgerEntrySchema.safeParse(parsedJson);
    if (!result.success) {
      return null;
    }
    if (result.data.workspace_id !== validWsId || result.data.proc_id !== validProcId) {
      return null;
    }
    return result.data;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    return null;
  }
}

/**
 * Lists all valid process ledger entries for a workspace, sorted newest-first.
 * Symlinks and corrupt/unparseable JSON files are safely skipped.
 */
export async function listWorkspaceProcessEntries(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<ProcessLedgerEntry[]> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const realProcsDir = await verifyExistingWorkspaceSubdir(
    validWsId,
    WORKSPACE_PROCS_DIRNAME,
    options,
  );
  if (!realProcsDir) {
    return [];
  }

  let files: string[];
  try {
    files = await readdir(realProcsDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const entries: ProcessLedgerEntry[] = [];
  for (const fileName of files) {
    if (!fileName.endsWith(".json") || fileName.startsWith(".")) {
      continue;
    }
    const procId = fileName.slice(0, -".json".length);
    if (!PROC_ID_PATTERN.test(procId)) {
      continue;
    }
    try {
      const realFile = await assertNonSymlinkFileInsideDir(realProcsDir, fileName);
      const raw = await readFile(realFile, "utf8");
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = processLedgerEntrySchema.safeParse(parsedJson);
      if (parsed.success && parsed.data.workspace_id === validWsId) {
        entries.push(parsed.data);
      }
    } catch {
      // Skip symlinks, transient races, or corrupted files without crashing.
    }
  }

  entries.sort(
    (a, b) => b.started_at.localeCompare(a.started_at) || a.proc_id.localeCompare(b.proc_id),
  );
  return entries;
}

/**
 * Deletes a single process ledger file (`false` if already absent).
 */
export async function deleteProcessLedgerEntry(
  workspaceId: string,
  procId: string,
  options: StatePathOptions = {},
): Promise<boolean> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const validProcId = assertValidProcId(procId);
  const realProcsDir = await verifyExistingWorkspaceSubdir(
    validWsId,
    WORKSPACE_PROCS_DIRNAME,
    options,
  );
  if (!realProcsDir) {
    return false;
  }

  const fileName = `${validProcId}.json`;
  try {
    const realFile = await assertNonSymlinkFileInsideDir(realProcsDir, fileName);
    await unlink(realFile);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export interface PruneStaleProcessEntriesResult {
  readonly alive: readonly ProcessLedgerEntry[];
  readonly pruned: readonly ProcessLedgerEntry[];
}

/**
 * Inspects every process ledger entry for `workspaceId` via 4-tuple PID-guard
 * verification and removes dead/stale/reused entries from disk.
 */
export async function pruneStaleProcessEntries(
  workspaceId: string,
  options: StatePathOptions & { readonly pidGuardOps?: PidGuardOps } = {},
): Promise<PruneStaleProcessEntriesResult> {
  const entries = await listWorkspaceProcessEntries(workspaceId, options);
  const alive: ProcessLedgerEntry[] = [];
  const pruned: ProcessLedgerEntry[] = [];

  for (const entry of entries) {
    const check = await isTrackedProcessAlive(entry, options.pidGuardOps);
    if (check.alive) {
      alive.push(entry);
    } else {
      await deleteProcessLedgerEntry(workspaceId, entry.proc_id, options).catch(() => {});
      pruned.push(entry);
    }
  }

  return { alive, pruned };
}
