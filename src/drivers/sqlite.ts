import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ArtifactStorage } from "../config/constants.js";
import {
  EnvPathSecurityError,
  resolvePathInsideAllowedRoots,
  resolvePathInsideRoot,
} from "../config/env-renderer.js";
import type { SqliteStateConfig } from "../config/schema.js";
import type { ResourceMetadata } from "../core/registry-schema.js";
import { canonicalizePath } from "../core/worktree.js";
import {
  ensureSecureArtifactRoot,
  ensureSecureSubdirsInsideRoot,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { DriverError, formatSanitizedError } from "./errors.js";
import {
  executeDriverLifecycleCommand,
  type LifecycleCommandExecution,
  type LifecycleCommandRunner,
} from "./lifecycle-cmd.js";
import type {
  DriverContext,
  DriverHealthStatus,
  DriverProvisionResult,
  DriverTeardownResult,
  SqliteResourceMeta,
  StateDriver,
} from "./types.js";

const execFileAsync = promisify(execFile);

export type SqliteBackupFn = (sourcePath: string, tempDestPath: string) => Promise<void>;

/**
 * Copies a SQLite file using OS Copy-on-Write (`COPYFILE_FICLONE`) when
 * supported by the filesystem (APFS/Btrfs/XFS), transparently falling back to
 * fast kernel file copy on ext4/etc.
 */
export async function cloneSqliteFileFiclone(
  sourcePath: string,
  tempDestPath: string,
): Promise<void> {
  assertSafeSqlitePathChars(sourcePath, "source path");
  assertSafeSqlitePathChars(tempDestPath, "backup destination path");
  await copyFile(sourcePath, tempDestPath, fsConstants.COPYFILE_FICLONE);
}

/**
 * Attempts a non-blocking `PRAGMA wal_checkpoint(PASSIVE)` via `node:sqlite`
 * so idle WAL frames are flushed into the main DB file before attempting a
 * zero-copy `COPYFILE_FICLONE` clone. Silently returns `false` on busy/readonly
 * databases so caller falls back safely to online `VACUUM INTO`.
 */
async function tryPassiveWalCheckpoint(sourcePath: string): Promise<boolean> {
  try {
    const sqliteModule = await import("node:sqlite");
    const db = new sqliteModule.DatabaseSync(sourcePath);
    try {
      db.exec("PRAGMA busy_timeout = 250;");
      db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export interface SqliteDriverOptions {
  /** Override Tier 1 (`node:sqlite` VACUUM INTO) for testing fallback behavior. */
  readonly nodeSqliteBackup?: SqliteBackupFn | null;
  /** Override Tier 2 (`sqlite3` CLI `.backup`) for testing fallback behavior. */
  readonly cliBackup?: SqliteBackupFn | null;
  /** Override lifecycle command execution (`migrate_cmd`) for unit testing. */
  readonly commandRunner?: LifecycleCommandRunner;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function resolveSqliteStrategy(config: SqliteStateConfig): "copy" | "empty" {
  return config.strategy ?? config.mode;
}

/**
 * Rejects any path containing ASCII control characters (0x00–0x1F, 0x7F),
 * including NUL bytes, newlines (`\n`, `\r`), and tabs (`\t`), preventing
 * dot-command or SQL newline injection in SQLite backups.
 */
export function assertSafeSqlitePathChars(value: string, label = "path", stateName?: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new DriverError(
        "SQLITE_PATH_SECURITY",
        "sqlite",
        `SQLite ${label} contains forbidden control characters (0x${code.toString(16).padStart(2, "0")})`,
        { stateName },
      );
    }
  }
}

const SAFE_SQLITE_STATE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function buildStateDirSqliteRelPath(stateName: string): string {
  if (
    !stateName ||
    stateName.includes("/") ||
    stateName.includes("\\") ||
    stateName.includes("..") ||
    !SAFE_SQLITE_STATE_NAME_PATTERN.test(stateName)
  ) {
    throw new DriverError(
      "SQLITE_PATH_SECURITY",
      "sqlite",
      `Invalid SQLite state name ${JSON.stringify(stateName)} for state-dir artifact path`,
      { stateName },
    );
  }
  return path.join("sqlite", `${stateName}.sqlite`);
}

async function resolveSafeSqlitePathInAllowedRoots(
  allowedRoots: readonly string[],
  targetPath: string,
  label: string,
  stateName: string,
): Promise<string> {
  assertSafeSqlitePathChars(targetPath, label, stateName);
  try {
    const resolved = await resolvePathInsideAllowedRoots(allowedRoots, targetPath);
    assertSafeSqlitePathChars(resolved, label, stateName);
    return resolved;
  } catch (error) {
    if (error instanceof EnvPathSecurityError) {
      throw new DriverError(
        "SQLITE_PATH_SECURITY",
        "sqlite",
        `SQLite ${label} path "${targetPath}" for state "${stateName}" failed security check: ${error.message}`,
        { stateName, cause: error },
      );
    }
    throw error;
  }
}

async function resolveSqliteTargetPath(
  name: string,
  config: SqliteStateConfig,
  ctx: DriverContext,
): Promise<string> {
  const useStateDir = ctx.artifactStorage === "state-dir" && Boolean(ctx.workspaceArtifactDir);
  if (useStateDir && ctx.workspaceArtifactDir) {
    const rawTarget =
      config.target && config.target.trim().length > 0
        ? config.target
        : buildStateDirSqliteRelPath(name);
    return resolveSafeSqlitePathInAllowedRoots(
      [ctx.workspaceArtifactDir, ctx.worktreePath],
      rawTarget,
      "target",
      name,
    );
  }

  if (!config.target || config.target.trim().length === 0) {
    throw new DriverError(
      "DRIVER_CONFIG_INVALID",
      "sqlite",
      `SQLite state "${name}" requires a non-empty target path`,
      { stateName: name },
    );
  }

  return resolveSafeSqlitePath(ctx.worktreePath, config.target, "target", name);
}

async function resolveSafeSqlitePath(
  rootDir: string,
  relPath: string,
  label: string,
  stateName: string,
): Promise<string> {
  assertSafeSqlitePathChars(relPath, label, stateName);
  try {
    const resolved = await resolvePathInsideRoot(rootDir, relPath);
    assertSafeSqlitePathChars(resolved, label, stateName);
    return resolved;
  } catch (error) {
    if (error instanceof EnvPathSecurityError) {
      throw new DriverError(
        "SQLITE_PATH_SECURITY",
        "sqlite",
        `SQLite ${label} path "${relPath}" for state "${stateName}" failed security check: ${error.message}`,
        { stateName, cause: error },
      );
    }
    throw error;
  }
}

function escapeSqlSingleQuotes(value: string): string {
  return value.replace(/'/g, "''");
}

export function escapeSqliteCliArg(value: string): string {
  assertSafeSqlitePathChars(value, "CLI backup path");
  // Double-quote argument for sqlite3 dot-command `.backup "..."`
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Tier 1 online WAL-safe backup using Node 22 built-in `node:sqlite`
 * (`DatabaseSync` + `VACUUM INTO`).
 */
export async function backupWithNodeSqlite(
  sourcePath: string,
  tempDestPath: string,
): Promise<void> {
  assertSafeSqlitePathChars(sourcePath, "source path");
  assertSafeSqlitePathChars(tempDestPath, "backup destination path");

  const sqliteModule = await import("node:sqlite");
  const { DatabaseSync } = sqliteModule;

  const escapedDest = escapeSqlSingleQuotes(tempDestPath);
  const runVacuum = (readOnly: boolean): void => {
    const db = new DatabaseSync(sourcePath, readOnly ? { readOnly: true } : undefined);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec(`VACUUM INTO '${escapedDest}';`);
    } finally {
      db.close();
    }
  };

  try {
    runVacuum(true);
  } catch (error) {
    // If WAL recovery requires opening `-shm` with write access on a cleanly
    // closed WAL database, retry without `readOnly` while still writing the
    // snapshot only to `tempDestPath`.
    const message = error instanceof Error ? error.message : String(error);
    if (/readonly|unable to open/i.test(message)) {
      await rm(tempDestPath, { force: true });
      runVacuum(false);
    } else {
      throw error;
    }
  }
}

/**
 * Tier 2 online WAL-safe backup using the `sqlite3` CLI `.backup` dot-command
 * invoked via `execFile` with array arguments (never a shell).
 */
export async function backupWithSqliteCli(sourcePath: string, tempDestPath: string): Promise<void> {
  await execFileAsync(
    "sqlite3",
    ["-cmd", ".timeout 5000", sourcePath, `.backup ${escapeSqliteCliArg(tempDestPath)}`],
    { encoding: "utf8", timeout: 30_000 },
  );
}

async function hasNonEmptyWalFile(sourcePath: string): Promise<boolean> {
  const walPath = `${sourcePath}-wal`;
  try {
    const info = await stat(walPath);
    return info.isFile() && info.size > 0;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return (
    rel !== "" &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Enforces double guardrails before deleting a SQLite database file:
 * 1. `meta.path` must match the registered `registryMeta.path`.
 * 2. `meta.path` must resolve strictly inside the allowed roots (`[worktreePath]`
 *    in worktree mode, or `[worktreePath, workspaceArtifactDir]` in state-dir mode),
 *    rejecting traversal & symlinks.
 * 3. `meta.path` must never equal the configured `source` database (or reside in `primaryWorktreePath` for linked worktrees).
 */
export async function assertSqliteTeardownAllowed(params: {
  readonly targetPath: string;
  readonly registryMeta: ResourceMetadata | undefined;
  readonly worktreePath: string;
  readonly primaryWorktreePath: string;
  readonly isPrimary: boolean;
  readonly config?: SqliteStateConfig;
  readonly stateName?: string;
  readonly artifactStorage?: ArtifactStorage;
  readonly workspaceArtifactDir?: string;
}): Promise<string> {
  const {
    targetPath,
    registryMeta,
    worktreePath,
    primaryWorktreePath,
    isPrimary,
    config,
    stateName,
    artifactStorage,
    workspaceArtifactDir,
  } = params;

  if (!targetPath || targetPath.trim().length === 0) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "sqlite",
      `Refusing to delete SQLite database for state "${stateName ?? "sqlite"}": target path is empty`,
      { stateName },
    );
  }

  const registeredPath = registryMeta?.path;
  if (!registeredPath) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "sqlite",
      `Refusing to delete SQLite database "${targetPath}": resource is not registered in registry metadata`,
      { stateName },
    );
  }

  const canonicalTarget = await canonicalizePath(targetPath);
  const canonicalRegistered = await canonicalizePath(registeredPath);
  if (canonicalTarget !== canonicalRegistered) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "sqlite",
      `Refusing to delete SQLite database "${targetPath}": does not match registered path "${registeredPath}"`,
      { stateName },
    );
  }

  const allowedRoots =
    artifactStorage === "state-dir" && workspaceArtifactDir
      ? [worktreePath, workspaceArtifactDir]
      : [worktreePath];

  let safeTarget: string;
  try {
    safeTarget = await resolvePathInsideAllowedRoots(allowedRoots, targetPath);
  } catch (error) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "sqlite",
      `Refusing to delete SQLite database "${targetPath}": ${formatSanitizedError(error)}`,
      { stateName, cause: error },
    );
  }

  if (!isPrimary) {
    const canonicalPrimary = await canonicalizePath(primaryWorktreePath);
    if (isInsideRoot(canonicalPrimary, safeTarget)) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "sqlite",
        `Refusing to delete SQLite database "${safeTarget}": path resolves inside primary worktree "${canonicalPrimary}"`,
        { stateName },
      );
    }
  }

  if (config?.source && (await pathExists(primaryWorktreePath))) {
    const safeSource = await resolveSafeSqlitePath(
      primaryWorktreePath,
      config.source,
      "source",
      stateName ?? "sqlite",
    );
    const canonicalSource = await canonicalizePath(safeSource);
    if (
      canonicalTarget === canonicalSource ||
      (await canonicalizePath(safeTarget)) === canonicalSource
    ) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "sqlite",
        `Refusing to delete SQLite source database "${safeSource}"`,
        { stateName },
      );
    }
  }

  return safeTarget;
}

function buildSqliteTemplateVars(targetPath: string): Record<string, string> {
  return {
    path: targetPath,
    url: `file:${targetPath}`,
  };
}

async function resolvePrimarySqlitePath(
  name: string,
  config: SqliteStateConfig,
  ctx: DriverContext,
): Promise<string> {
  if (config.source && config.source.trim().length > 0) {
    return resolveSafeSqlitePath(ctx.primaryWorktreePath, config.source, "source", name);
  }
  if (config.target && config.target.trim().length > 0) {
    return resolveSafeSqlitePath(ctx.primaryWorktreePath, config.target, "target", name);
  }
  return path.join(ctx.primaryWorktreePath, `${name}.sqlite`);
}

function buildPrimarySqliteTemplateVars(
  primaryPath: string,
  config: SqliteStateConfig,
  ctx: DriverContext,
): Record<string, string> {
  const existingUrl = config.url_env ? ctx.baseVars[config.url_env]?.trim() : undefined;
  return {
    path: primaryPath,
    url: existingUrl && existingUrl.length > 0 ? existingUrl : `file:${primaryPath}`,
  };
}

export class SqliteDriver implements StateDriver<SqliteStateConfig, SqliteResourceMeta> {
  readonly kind = "sqlite" as const;
  private readonly nodeSqliteBackup: SqliteBackupFn | null;
  private readonly cliBackup: SqliteBackupFn | null;
  private readonly commandRunner?: LifecycleCommandRunner;

  constructor(options: SqliteDriverOptions = {}) {
    this.nodeSqliteBackup =
      options.nodeSqliteBackup === undefined ? backupWithNodeSqlite : options.nodeSqliteBackup;
    this.cliBackup = options.cliBackup === undefined ? backupWithSqliteCli : options.cliBackup;
    this.commandRunner = options.commandRunner;
  }

  validateConfig(name: string, config: SqliteStateConfig): void {
    const strategy = resolveSqliteStrategy(config);
    if (config.target !== undefined && config.target.trim().length === 0) {
      throw new DriverError(
        "DRIVER_CONFIG_INVALID",
        "sqlite",
        `SQLite state "${name}" requires a non-empty target path`,
        { stateName: name },
      );
    }
    if (strategy === "copy" && (!config.source || config.source.trim().length === 0)) {
      throw new DriverError(
        "DRIVER_CONFIG_INVALID",
        "sqlite",
        `SQLite state "${name}" with strategy "copy" requires a non-empty source path`,
        { stateName: name },
      );
    }
  }

  async provision(
    name: string,
    config: SqliteStateConfig,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<SqliteResourceMeta>> {
    this.validateConfig(name, config);

    const strategy = resolveSqliteStrategy(config);
    if (ctx.isPrimary) {
      const primaryPath = await resolvePrimarySqlitePath(name, config, ctx);
      return {
        meta: {
          kind: "sqlite",
          path: primaryPath,
          strategy,
        },
        templateVars: buildPrimarySqliteTemplateVars(primaryPath, config, ctx),
        created: false,
      };
    }

    const useStateDir = ctx.artifactStorage === "state-dir" && Boolean(ctx.workspaceArtifactDir);
    let verifiedStateDirRoot: string | undefined;
    if (useStateDir && ctx.workspaceArtifactDir) {
      try {
        verifiedStateDirRoot = await ensureSecureArtifactRoot(ctx.workspaceArtifactDir);
      } catch (error) {
        if (error instanceof XdgPathSecurityError) {
          throw new DriverError(
            "SQLITE_PATH_SECURITY",
            "sqlite",
            `SQLite workspace artifact directory "${ctx.workspaceArtifactDir}" for state "${name}" failed security check: ${error.message}`,
            { stateName: name, cause: error },
          );
        }
        throw error;
      }
    }

    const effectiveCtx: DriverContext = verifiedStateDirRoot
      ? { ...ctx, workspaceArtifactDir: verifiedStateDirRoot }
      : ctx;
    const targetPath = await resolveSqliteTargetPath(name, config, effectiveCtx);

    let sourcePath: string | undefined;
    if (strategy === "copy") {
      if (!config.source) {
        throw new DriverError(
          "DRIVER_CONFIG_INVALID",
          "sqlite",
          `SQLite state "${name}" with strategy "copy" requires a source path`,
          { stateName: name },
        );
      }
      sourcePath = await resolveSafeSqlitePath(
        ctx.primaryWorktreePath,
        config.source,
        "source",
        name,
      );

      const [canonicalSource, canonicalTarget] = await Promise.all([
        canonicalizePath(sourcePath),
        canonicalizePath(targetPath),
      ]);
      if (canonicalSource === canonicalTarget) {
        throw new DriverError(
          "SQLITE_PATH_SECURITY",
          "sqlite",
          `SQLite target path "${config.target ?? targetPath}" resolves to the same file as source "${config.source}"`,
          { stateName: name },
        );
      }
    }

    // Idempotent reuse if target already exists.
    if (await pathExists(targetPath)) {
      const meta: SqliteResourceMeta = {
        kind: "sqlite",
        path: targetPath,
        strategy,
      };
      return {
        meta,
        templateVars: buildSqliteTemplateVars(targetPath),
        created: false,
      };
    }

    // Ensure parent directory exists inside allowed root (strictly rejecting symlinks
    // before any chmod or write) and re-verify target containment.
    const parentDir = path.dirname(targetPath);
    if (useStateDir && verifiedStateDirRoot) {
      const targetInStateDir =
        parentDir === verifiedStateDirRoot || isInsideRoot(verifiedStateDirRoot, parentDir);
      if (targetInStateDir) {
        try {
          await ensureSecureSubdirsInsideRoot(verifiedStateDirRoot, parentDir, 0o700);
        } catch (error) {
          if (error instanceof XdgPathSecurityError) {
            throw new DriverError(
              "SQLITE_PATH_SECURITY",
              "sqlite",
              `SQLite target parent directory "${parentDir}" for state "${name}" failed security check: ${error.message}`,
              { stateName: name, cause: error },
            );
          }
          throw error;
        }
      } else {
        await mkdir(parentDir, { recursive: true });
      }
    } else {
      await mkdir(parentDir, { recursive: true });
    }
    const verifiedTargetPath = await resolveSqliteTargetPath(name, config, effectiveCtx);

    const tempDestPath = path.join(
      path.dirname(verifiedTargetPath),
      `.${path.basename(verifiedTargetPath)}.wtlane-tmp-${process.pid}-${randomUUID()}`,
    );
    const warnings: string[] = [];

    try {
      if (strategy === "empty") {
        await writeFile(tempDestPath, "", { mode: 0o600 });
        await rename(tempDestPath, verifiedTargetPath);
      } else {
        if (!sourcePath) {
          throw new DriverError(
            "SQLITE_SOURCE_MISSING",
            "sqlite",
            `SQLite source path is missing for state "${name}"`,
            { stateName: name },
          );
        }

        let sourceStat: Awaited<ReturnType<typeof stat>>;
        try {
          sourceStat = await stat(sourcePath);
        } catch (error) {
          if (isErrnoException(error) && error.code === "ENOENT") {
            throw new DriverError(
              "SQLITE_SOURCE_MISSING",
              "sqlite",
              `SQLite source database does not exist: "${sourcePath}"`,
              { stateName: name },
            );
          }
          throw error;
        }
        if (!sourceStat.isFile()) {
          throw new DriverError(
            "SQLITE_SOURCE_MISSING",
            "sqlite",
            `SQLite source path is not a regular file: "${sourcePath}"`,
            { stateName: name },
          );
        }

        await this.performSafeBackup(sourcePath, tempDestPath, name, warnings);
        await rename(tempDestPath, verifiedTargetPath);
      }
    } catch (error) {
      await Promise.all([
        rm(tempDestPath, { force: true }),
        rm(`${tempDestPath}-wal`, { force: true }),
        rm(`${tempDestPath}-shm`, { force: true }),
      ]);
      if (error instanceof DriverError) {
        throw error;
      }
      throw new DriverError(
        "SQLITE_OPERATION_FAILED",
        "sqlite",
        `Failed to provision SQLite database for state "${name}": ${formatSanitizedError(error)}`,
        { stateName: name, cause: error },
      );
    }

    const meta: SqliteResourceMeta = {
      kind: "sqlite",
      path: verifiedTargetPath,
      strategy,
    };
    const templateVars = buildSqliteTemplateVars(verifiedTargetPath);
    let lifecycleCommands: LifecycleCommandExecution[] | undefined;

    if (config.migrate_cmd && !ctx.skipLifecycleCommands) {
      const isolatedEnv: NodeJS.ProcessEnv = {
        ...ctx.hostEnv,
        ...ctx.baseVars,
        ...(ctx.portEnvVars ?? {}),
        WTLANE_SQLITE_PATH: verifiedTargetPath,
        WTLANE_SQLITE_URL: templateVars.url,
      };
      if (config.url_env) {
        isolatedEnv[config.url_env] = templateVars.url;
      } else if (
        typeof isolatedEnv.DATABASE_URL === "string" &&
        /^(?:file:|sqlite3?:\/\/)|(?:\.(?:db|sqlite|sqlite3)(?:\?.*)?$)/i.test(
          isolatedEnv.DATABASE_URL.trim(),
        )
      ) {
        isolatedEnv.DATABASE_URL = templateVars.url;
      }

      try {
        const execRecord = await executeDriverLifecycleCommand({
          driver: "sqlite",
          stateName: name,
          step: "migrate_cmd",
          command: config.migrate_cmd,
          cwd: ctx.worktreePath,
          env: isolatedEnv,
          errorCode: "SQLITE_LIFECYCLE_CMD_FAILED",
          runner: this.commandRunner,
        });
        lifecycleCommands = [execRecord];
      } catch (error) {
        // Best-effort rollback of the freshly created isolated SQLite file (+WAL/SHM)
        // through teardown guardrails so failed migrations never leak orphans or
        // cause subsequent retries to skip migrate_cmd.
        await this.teardown(name, config, meta, {
          ...effectiveCtx,
          existingMeta: meta,
        }).catch(() => {});
        throw error;
      }
    }

    return {
      meta,
      templateVars,
      created: true,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(lifecycleCommands && lifecycleCommands.length > 0 ? { lifecycleCommands } : {}),
    };
  }

  private async performSafeBackup(
    sourcePath: string,
    tempDestPath: string,
    stateName: string,
    warnings: string[],
  ): Promise<void> {
    const errors: string[] = [];

    // Tier 0: Fast CoW `COPYFILE_FICLONE` when using the default online backup and no active
    // uncheckpointed WAL exists (attempt passive checkpoint first if a WAL is present).
    if (this.nodeSqliteBackup === backupWithNodeSqlite) {
      try {
        let walNonEmpty = await hasNonEmptyWalFile(sourcePath);
        if (walNonEmpty) {
          await tryPassiveWalCheckpoint(sourcePath);
          walNonEmpty = await hasNonEmptyWalFile(sourcePath);
        }
        if (!walNonEmpty) {
          await cloneSqliteFileFiclone(sourcePath, tempDestPath);
          return;
        }
      } catch {
        await rm(tempDestPath, { force: true }).catch(() => {});
        // Fall through to Tier 1 online WAL-safe backup.
      }
    }

    // Tier 1: Node 22 built-in `node:sqlite` (`VACUUM INTO`)
    if (this.nodeSqliteBackup !== null) {
      try {
        await this.nodeSqliteBackup(sourcePath, tempDestPath);
        return;
      } catch (error) {
        errors.push(`node:sqlite VACUUM INTO failed: ${formatSanitizedError(error)}`);
        await rm(tempDestPath, { force: true });
      }
    }

    // Tier 2: `sqlite3` CLI `.backup`
    if (this.cliBackup !== null) {
      try {
        await this.cliBackup(sourcePath, tempDestPath);
        return;
      } catch (error) {
        errors.push(`sqlite3 CLI .backup failed: ${formatSanitizedError(error)}`);
        await rm(tempDestPath, { force: true });
      }
    }

    // Tier 3: Static copy fallback — ONLY allowed when there is NO non-empty `-wal` file.
    if (await hasNonEmptyWalFile(sourcePath)) {
      throw new DriverError(
        "SQLITE_WAL_UNSAFE_COPY",
        "sqlite",
        `Cannot safely copy SQLite database "${sourcePath}" for state "${stateName}": ` +
          `a non-empty WAL file ("${sourcePath}-wal") exists and no online SQLite backup backend succeeded` +
          (errors.length > 0 ? ` (${errors.join("; ")})` : "") +
          ". Refusing raw file copy to prevent database corruption.",
        { stateName },
      );
    }

    await cloneSqliteFileFiclone(sourcePath, tempDestPath);
    warnings.push(
      `SQLite state "${stateName}" fell back to static file copy (no non-empty WAL file detected; online backup backends unavailable).`,
    );
  }

  async teardown(
    name: string,
    config: SqliteStateConfig | undefined,
    meta: SqliteResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverTeardownResult | undefined> {
    if (ctx.isPrimary) {
      return undefined;
    }

    const registryMeta =
      ctx.existingMeta ?? ctx.registry.workspaces[ctx.workspaceId]?.resources[name];

    const safeTarget = await assertSqliteTeardownAllowed({
      targetPath: meta.path,
      registryMeta,
      worktreePath: ctx.worktreePath,
      primaryWorktreePath: ctx.primaryWorktreePath,
      isPrimary: ctx.isPrimary,
      config,
      stateName: name,
      artifactStorage: ctx.artifactStorage,
      workspaceArtifactDir: ctx.workspaceArtifactDir,
    });

    // Remove the database file and its WAL/SHM sidecar files (ignoring ENOENT).
    await Promise.all([
      rm(safeTarget, { force: true }),
      rm(`${safeTarget}-wal`, { force: true }),
      rm(`${safeTarget}-shm`, { force: true }),
    ]);
    return undefined;
  }

  async reset(
    name: string,
    config: SqliteStateConfig,
    meta: SqliteResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<SqliteResourceMeta>> {
    if (ctx.isPrimary) {
      return this.provision(name, config, ctx);
    }
    await this.teardown(name, config, meta, ctx);
    return this.provision(name, config, ctx);
  }

  async healthcheck(
    _name: string,
    _config: SqliteStateConfig | undefined,
    meta: SqliteResourceMeta,
    _ctx: DriverContext,
  ): Promise<DriverHealthStatus> {
    if (await pathExists(meta.path)) {
      return { healthy: true };
    }
    return {
      healthy: false,
      message: `SQLite database file not found at "${meta.path}"`,
    };
  }

  async resolveTemplateVars(
    name: string,
    config: SqliteStateConfig,
    meta: SqliteResourceMeta | undefined,
    ctx: DriverContext,
  ): Promise<Record<string, string>> {
    this.validateConfig(name, config);
    if (ctx.isPrimary) {
      const primaryPath = await resolvePrimarySqlitePath(name, config, ctx);
      return buildPrimarySqliteTemplateVars(primaryPath, config, ctx);
    }
    const targetPath = meta?.path ?? (await resolveSqliteTargetPath(name, config, ctx));
    return buildSqliteTemplateVars(targetPath);
  }
}
