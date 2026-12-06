import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, lstat, open, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../cli/output.js";
import { type ArtifactStorage, WTLANE_DB_PREFIX } from "../config/constants.js";
import { loadBaseEnvFiles } from "../config/env-renderer.js";
import { resolveEffectiveConfig } from "../config/resolver.js";
import type { PostgresStateConfig, SqliteStateConfig, WtlaneConfig } from "../config/schema.js";
import { DriverError, formatSanitizedError } from "../drivers/errors.js";
import {
  assertPgTeardownAllowed,
  PG_DROP_RETRY_BACKOFF_MS,
  PG_FORCE_DROP_MIN_VERSION,
  PG_MAX_IDENTIFIER_BYTES,
  type PgToolExecOptions,
  type PgToolExecResult,
  type PgToolRunner,
  type PostgresClientFactory,
  type PostgresClientLike,
  PROTECTED_PG_DATABASES,
  quotePgIdentifier,
  resolvePostgresStrategy,
  type SleepFn,
} from "../drivers/postgres.js";
import {
  assertSqliteTeardownAllowed,
  backupSqliteDatabaseSafe,
  removeSqliteSidecars,
  type SqliteBackupFn,
} from "../drivers/sqlite.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { stripDirectiveEnv } from "../utils/terminal.js";
import {
  assertValidSnapshotId,
  assertValidSnapshotName,
  assertValidWorkspaceId,
  ensureSecureNonSymlinkSubdir,
  ensureWorkspaceSnapshotsDir,
  resolveWorkspaceArtifactDir,
  SNAPSHOT_INDEX_FILENAME,
  type StatePathOptions,
  verifyExistingWorkspaceSubdir,
  WORKSPACE_SNAPSHOTS_DIRNAME,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { withWorkspaceOpsLock } from "./ops-lock.js";
import { detectPgServerVersionNum } from "./pg-template-cache.js";
import { safeDecodeURIComponent, sanitizeDiagnosticText } from "./primary-fuse.js";
import { type RegistryOptions, readRegistry } from "./registry.js";
import type { ResourceMetadata, WorkspaceRegistryEntry } from "./registry-schema.js";
import { recordWtlaneStatEvent } from "./stats.js";
import { detectWorktree, type WorktreeInfo } from "./worktree.js";

export const SNAPSHOT_INDEX_VERSION = 1 as const;
export const DEFAULT_SNAPSHOT_MAX_MB = 500;
export const DEFAULT_MAX_AUTO_SNAPSHOTS = 3;
export const WTLANE_SNAP_DB_PREFIX = "wtlane_snap_" as const;
export const WTLANE_TMP_DB_PREFIX = "wtlane_tmp_" as const;

const PG_SNAP_DB_PATTERN = /^wtlane_snap_[a-f0-9]{8}_[a-f0-9]{8}$/;
const PG_TMP_DB_PATTERN = /^wtlane_tmp_[a-f0-9]{8}_[a-f0-9]{8}$/;
const PG_ERROR_OBJECT_IN_USE = "55006";
const PG_ERROR_SYNTAX = "42601";
const PG_ERROR_FEATURE_NOT_SUPPORTED = "0A000";

export type SnapshotKind = "manual" | "auto";
export type SnapshotTrigger = "manual" | "pre_migrate" | "pre_seed" | "pre_restore" | "pre_reset";
export type SnapshotDriverKind = "sqlite" | "postgres";
export type SnapshotDriverStrategy = "sqlite-file" | "pg-template" | "pg-schema";

export interface SnapshotDriverRecord {
  readonly state_name: string;
  readonly driver: SnapshotDriverKind;
  readonly strategy: SnapshotDriverStrategy;
  readonly artifact_file?: string;
  readonly pg_snap_db?: string;
  readonly target_database?: string;
  readonly target_schema?: string;
  readonly target_path?: string;
  readonly size_bytes: number;
  readonly skipped_reason?: "pg_over_500mb_skip" | "size_limit_exceeded";
  readonly pg_size_mb?: number;
}

export interface SnapshotRecord {
  readonly id: string;
  readonly name: string;
  readonly kind: SnapshotKind;
  readonly trigger?: SnapshotTrigger;
  readonly created_at: string;
  readonly duration_ms: number;
  readonly size_bytes: number;
  readonly pg_over_500mb_skip?: boolean;
  readonly drivers: readonly SnapshotDriverRecord[];
}

export interface SnapshotIndex {
  readonly version: typeof SNAPSHOT_INDEX_VERSION;
  readonly workspace_id: string;
  readonly snapshots: readonly SnapshotRecord[];
  readonly updated_at: string;
}

export interface SnapshotSummaryItem {
  readonly id: string;
  readonly name: string;
  readonly kind: SnapshotKind;
  readonly trigger?: SnapshotTrigger;
  readonly created_at: string;
  readonly duration_ms: number;
  readonly size_bytes: number;
  readonly pg_over_500mb_skip?: boolean;
  readonly drivers: readonly {
    readonly state_name: string;
    readonly driver: SnapshotDriverKind;
    readonly strategy: SnapshotDriverStrategy;
    readonly size_bytes: number;
    readonly skipped_reason?: "pg_over_500mb_skip" | "size_limit_exceeded";
    readonly pg_size_mb?: number;
  }[];
}

export interface SnapshotIoOverrides {
  readonly pgClientFactory?: PostgresClientFactory;
  readonly pgToolRunner?: PgToolRunner;
  readonly sleep?: SleepFn;
  readonly sqliteFicloneBackup?: SqliteBackupFn | null;
  readonly sqliteNodeBackup?: SqliteBackupFn | null;
  readonly sqliteCliBackup?: SqliteBackupFn | null;
}

export interface CommonSnapshotOptions extends SnapshotIoOverrides {
  readonly worktreePath?: string;
  readonly configPath?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly registry?: RegistryOptions;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SaveSnapshotOptions extends CommonSnapshotOptions {
  readonly name?: string;
  readonly kind?: SnapshotKind;
  readonly trigger?: SnapshotTrigger;
  readonly force?: boolean;
  readonly maxMb?: number;
  readonly maxAutoSnapshots?: number;
  /** Snapshot IDs that MUST NOT be pruned by rolling auto-snapshot retention (e.g., active restore target). */
  readonly protectedSnapshotIds?: readonly string[];
  /** Optional pre-commit workspace entry (used by `runUp` before deferred `migrate_cmd`/`seed_cmd`). */
  readonly entryOverride?: WorkspaceRegistryEntry;
}

export interface SaveSnapshotResult {
  readonly worktree: WorktreeInfo;
  readonly slug: string;
  readonly snapshot: SnapshotRecord | null;
  readonly skipped: boolean;
  readonly pgOver500MbSkip: boolean;
  readonly skippedDbName?: string;
  readonly skippedSizeMb?: number;
  readonly limitMb: number;
  readonly prunedSnapshotIds: readonly string[];
  readonly warnings: readonly string[];
  readonly durationMs: number;
}

export interface RestoreSnapshotOptions extends CommonSnapshotOptions {
  /** Snapshot name, ID, or `"latest"` (default). */
  readonly target?: string;
  readonly skipSafetySnapshot?: boolean;
  readonly maxMb?: number;
}

export interface RestoreSnapshotResult {
  readonly worktree: WorktreeInfo;
  readonly slug: string;
  readonly restored: SnapshotRecord;
  readonly safetySnapshot: SnapshotRecord | null;
  readonly safetySkippedOver500Mb: boolean;
  readonly warnings: readonly string[];
  readonly durationMs: number;
}

export interface ListSnapshotsResult {
  readonly worktree: WorktreeInfo;
  readonly slug: string;
  readonly snapshots: readonly SnapshotRecord[];
}

export interface DeleteSnapshotOptions extends CommonSnapshotOptions {
  /** Snapshot name or ID to delete. */
  readonly target: string;
}

export interface DeleteSnapshotResult {
  readonly worktree: WorktreeInfo;
  readonly slug: string;
  readonly deleted: SnapshotRecord;
  readonly remaining: readonly SnapshotRecord[];
  readonly warnings: readonly string[];
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function getNoFollowFlag(): number {
  return typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
}

function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultPgClientFactory(connectionString: string): PostgresClientLike {
  let client: import("pg").Client | null = null;
  return {
    connect: async () => {
      const pgModule = await import("pg");
      const ClientCtor = pgModule.default?.Client ?? pgModule.Client;
      client = new ClientCtor({
        connectionString,
        connectionTimeoutMillis: 10_000,
        query_timeout: 60_000,
      });
      client.on("error", () => {});
      await client.connect();
    },
    query: async (text: string, values?: readonly unknown[]) => {
      if (!client) {
        throw new Error("PostgreSQL client is not connected");
      }
      const res = await client.query(text, values ? [...values] : undefined);
      return { rows: res.rows as Record<string, unknown>[], rowCount: res.rowCount };
    },
    end: async () => {
      if (client) {
        const active = client;
        client = null;
        await active.end();
      }
    },
  };
}

function isPg17TransactionTimeoutError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /unrecognized configuration parameter\s+"transaction_timeout"/i.test(msg);
}

function stripPg17TransactionTimeoutSetting(sql: string): string {
  // Only strip the single PG 17+ preamble `SET transaction_timeout = 0;` line emitted
  // before schema DDL/COPY data so row contents inside COPY blocks are never altered.
  return sql.replace(/^SET\s+transaction_timeout\s*=\s*0;[ \t]*\r?\n/m, "");
}

function defaultPgToolRunner(
  command: string,
  args: readonly string[],
  options: PgToolExecOptions,
): Promise<PgToolExecResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const safeEnv = stripDirectiveEnv(options.env);
  if (options.input === undefined) {
    return new Promise<PgToolExecResult>((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          env: safeEnv,
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 64 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const outStr = typeof stdout === "string" ? stdout : String(stdout ?? "");
          const errStr = typeof stderr === "string" ? stderr : String(stderr ?? "");
          if (error) {
            const detail = errStr.trim() || error.message;
            reject(new Error(`${command} failed: ${detail}`));
            return;
          }
          resolve({ stdout: outStr, stderr: errStr });
        },
      );
    });
  }

  return new Promise<PgToolExecResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: safeEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        reject(new Error(`${command} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.once("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new Error(
              `${command} failed: ${stderr.trim() || stdout.trim() || `exit code ${code}`}`,
            ),
          );
          return;
        }
        resolve({ stdout, stderr });
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits early; close handler reports the real error.
    });
    child.stdin.end(options.input, "utf8");
  });
}

export function buildWorkspaceHash8(workspaceId: string): string {
  return createHash("sha256").update(workspaceId).digest("hex").slice(0, 8);
}

export function buildPgSnapshotDbName(
  workspaceId: string,
  snapId: string,
  stateName: string,
): string {
  const ws8 = buildWorkspaceHash8(workspaceId);
  const snap8 = createHash("sha256").update(`${snapId}\0${stateName}`).digest("hex").slice(0, 8);
  const name = `${WTLANE_SNAP_DB_PREFIX}${ws8}_${snap8}`;
  assertPgSnapDbAllowed(name);
  return name;
}

export function buildPgTempSwapDbName(workspaceId: string): string {
  const ws8 = buildWorkspaceHash8(workspaceId);
  const rand8 = randomBytes(4).toString("hex");
  const name = `${WTLANE_TMP_DB_PREFIX}${ws8}_${rand8}`;
  assertPgTempDbAllowed(name);
  return name;
}

export function assertPgSnapDbAllowed(snapDb: string, protectedDb?: string): void {
  if (
    !snapDb.startsWith(WTLANE_DB_PREFIX) ||
    !snapDb.startsWith(WTLANE_SNAP_DB_PREFIX) ||
    !PG_SNAP_DB_PATTERN.test(snapDb) ||
    Buffer.byteLength(snapDb, "utf8") > PG_MAX_IDENTIFIER_BYTES
  ) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to manage PostgreSQL snapshot database "${snapDb}": invalid snapshot database identifier`,
    );
  }
  if (PROTECTED_PG_DATABASES.has(snapDb.toLowerCase())) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to manage protected PostgreSQL system database "${snapDb}"`,
    );
  }
  if (protectedDb && snapDb === protectedDb) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to use target/source database "${protectedDb}" as a snapshot database`,
    );
  }
}

function assertPgTempDbAllowed(tempDb: string, protectedDb?: string): void {
  if (
    !tempDb.startsWith(WTLANE_DB_PREFIX) ||
    !tempDb.startsWith(WTLANE_TMP_DB_PREFIX) ||
    !PG_TMP_DB_PATTERN.test(tempDb) ||
    Buffer.byteLength(tempDb, "utf8") > PG_MAX_IDENTIFIER_BYTES
  ) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to manage PostgreSQL temporary swap database "${tempDb}": invalid identifier`,
    );
  }
  if (PROTECTED_PG_DATABASES.has(tempDb.toLowerCase()) || (protectedDb && tempDb === protectedDb)) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to use protected database "${tempDb}" as temporary swap database`,
    );
  }
}

export function resolveSnapshotSettings(config: WtlaneConfig | undefined): {
  readonly autoSnapshotBeforeMigrate: boolean;
  readonly snapshotMaxMb: number;
  readonly maxAutoSnapshots: number;
} {
  return {
    autoSnapshotBeforeMigrate: config?.snapshots?.auto_snapshot_before_migrate ?? true,
    snapshotMaxMb: config?.snapshots?.snapshot_max_mb ?? DEFAULT_SNAPSHOT_MAX_MB,
    maxAutoSnapshots: config?.snapshots?.max_auto_snapshots ?? DEFAULT_MAX_AUTO_SNAPSHOTS,
  };
}

function generateSnapshotId(now = new Date()): string {
  const ts = now.getTime().toString(36);
  const rand = randomBytes(3).toString("hex");
  return assertValidSnapshotId(`snap_${ts}_${rand}`);
}

function formatAutoStamp(now = new Date()): string {
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}${mm}${ss}`;
}

function generateDefaultSnapshotName(
  kind: SnapshotKind,
  trigger: SnapshotTrigger,
  existingNames: ReadonlySet<string>,
  now = new Date(),
): string {
  const hhmm = formatAutoStamp(now).slice(0, 4);
  const hhmmss = formatAutoStamp(now);
  let base: string;
  if (kind === "manual") {
    base = `manual-${hhmm}`;
  } else if (trigger === "pre_seed") {
    base = `auto-pre-seed-${hhmmss}`;
  } else if (trigger === "pre_restore") {
    base = `auto-pre-restore-${hhmmss}`;
  } else if (trigger === "pre_reset") {
    base = `auto-pre-reset-${hhmmss}`;
  } else {
    base = `auto-pre-migrate-${hhmmss}`;
  }

  if (!existingNames.has(base)) {
    return assertValidSnapshotName(base);
  }
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!existingNames.has(candidate)) {
      return assertValidSnapshotName(candidate);
    }
  }
  return assertValidSnapshotName(`${base}-${randomBytes(2).toString("hex")}`);
}

async function assertSafeSnapshotFile(
  realParentDir: string,
  filePath: string,
  expectedBasename?: string,
): Promise<void> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        filePath,
        `Refusing to access snapshot file "${filePath}": path is a symbolic link`,
      );
    }
    if (!st.isFile()) {
      throw new XdgPathSecurityError(
        filePath,
        `Refusing to access snapshot file "${filePath}": path is not a regular file`,
      );
    }
    const realFile = await realpath(filePath);
    if (
      path.dirname(realFile) !== realParentDir ||
      (expectedBasename !== undefined && path.basename(realFile) !== expectedBasename)
    ) {
      throw new XdgPathSecurityError(
        filePath,
        `Refusing to access snapshot file "${filePath}": resolved path escapes "${realParentDir}"`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function readSnapshotIndexFromDir(
  workspaceId: string,
  realSnapshotsDir: string,
  strict = false,
): Promise<SnapshotIndex> {
  const indexPath = path.join(realSnapshotsDir, SNAPSHOT_INDEX_FILENAME);
  await assertSafeSnapshotFile(realSnapshotsDir, indexPath, SNAPSHOT_INDEX_FILENAME);

  let raw: string;
  try {
    const handle = await open(indexPath, fsConstants.O_RDONLY | getNoFollowFlag());
    try {
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return {
        version: SNAPSHOT_INDEX_VERSION,
        workspace_id: workspaceId,
        snapshots: [],
        updated_at: new Date().toISOString(),
      };
    }
    if (isErrnoException(error) && error.code === "ELOOP") {
      throw new XdgPathSecurityError(
        indexPath,
        `Refusing to read snapshot index "${indexPath}": path is a symbolic link`,
      );
    }
    throw error;
  }

  let parsed: Partial<SnapshotIndex>;
  try {
    parsed = JSON.parse(raw) as Partial<SnapshotIndex>;
  } catch {
    if (strict) {
      throw new CliError(
        "SNAPSHOT_INDEX_CORRUPT",
        `Snapshot index "${SNAPSHOT_INDEX_FILENAME}" is corrupted and cannot be parsed as JSON. Refusing to overwrite existing snapshot metadata.`,
      );
    }
    return {
      version: SNAPSHOT_INDEX_VERSION,
      workspace_id: workspaceId,
      snapshots: [],
      updated_at: new Date().toISOString(),
    };
  }

  if (parsed && parsed.version === SNAPSHOT_INDEX_VERSION && Array.isArray(parsed.snapshots)) {
    const validSnapshots = parsed.snapshots.filter(
      (item): item is SnapshotRecord =>
        typeof item === "object" &&
        item !== null &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        (item.kind === "manual" || item.kind === "auto") &&
        typeof item.created_at === "string" &&
        Array.isArray(item.drivers),
    );
    return {
      version: SNAPSHOT_INDEX_VERSION,
      workspace_id: workspaceId,
      snapshots: validSnapshots,
      updated_at:
        typeof parsed.updated_at === "string" ? parsed.updated_at : new Date().toISOString(),
    };
  }

  if (strict) {
    const foundVersion =
      parsed && typeof parsed === "object" && "version" in parsed
        ? String(parsed.version)
        : "unknown";
    throw new CliError(
      "SNAPSHOT_INDEX_CORRUPT",
      `Snapshot index "${SNAPSHOT_INDEX_FILENAME}" has unsupported version "${foundVersion}" or invalid structure (expected version ${SNAPSHOT_INDEX_VERSION}). Refusing to overwrite existing snapshot metadata.`,
    );
  }

  return {
    version: SNAPSHOT_INDEX_VERSION,
    workspace_id: workspaceId,
    snapshots: [],
    updated_at: new Date().toISOString(),
  };
}

async function writeSnapshotIndexToDir(
  realSnapshotsDir: string,
  index: SnapshotIndex,
): Promise<void> {
  const indexPath = path.join(realSnapshotsDir, SNAPSHOT_INDEX_FILENAME);
  await assertSafeSnapshotFile(realSnapshotsDir, indexPath, SNAPSHOT_INDEX_FILENAME);
  await writeFileAtomic(indexPath, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Strictly read-only snapshot index reader (used by Control Tower `GET /api/snapshot`
 * and `wtlane snap list`). Never creates directories or mutates disk state.
 */
export async function listWorkspaceSnapshotsReadOnly(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<readonly SnapshotRecord[]> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const realSnapshotsDir = await verifyExistingWorkspaceSubdir(
    validWsId,
    WORKSPACE_SNAPSHOTS_DIRNAME,
    options,
  );
  if (!realSnapshotsDir) {
    return [];
  }
  const index = await readSnapshotIndexFromDir(validWsId, realSnapshotsDir);
  return [...index.snapshots].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function toSnapshotSummaryItems(
  records: readonly SnapshotRecord[],
): readonly SnapshotSummaryItem[] {
  return records.map((rec) => ({
    id: rec.id,
    name: rec.name,
    kind: rec.kind,
    ...(rec.trigger ? { trigger: rec.trigger } : {}),
    created_at: rec.created_at,
    duration_ms: rec.duration_ms,
    size_bytes: rec.size_bytes,
    ...(rec.pg_over_500mb_skip ? { pg_over_500mb_skip: true } : {}),
    drivers: rec.drivers.map((d) => ({
      state_name: d.state_name,
      driver: d.driver,
      strategy: d.strategy,
      size_bytes: d.size_bytes,
      ...(d.skipped_reason ? { skipped_reason: d.skipped_reason } : {}),
      ...(d.pg_size_mb !== undefined ? { pg_size_mb: d.pg_size_mb } : {}),
    })),
  }));
}

function lookupEnvValue(
  key: string | undefined,
  baseVars: Readonly<Record<string, string>>,
  hostEnv: NodeJS.ProcessEnv,
): string | undefined {
  if (!key) return undefined;
  const fromBase = baseVars[key]?.trim();
  if (fromBase) return fromBase;
  const fromHost = hostEnv[key]?.trim();
  if (fromHost) return fromHost;
  return undefined;
}

function resolvePgConnectionForSnapshot(params: {
  readonly stateName: string;
  readonly config: PostgresStateConfig | undefined;
  readonly meta: ResourceMetadata;
  readonly baseVars: Readonly<Record<string, string>>;
  readonly hostEnv: NodeJS.ProcessEnv;
}): {
  readonly connectBaseUrl: URL;
  readonly maintenanceUrl: string;
  readonly targetDbUrl: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly sslMode?: string;
} {
  const { stateName, config, meta, baseVars, hostEnv } = params;
  const adminKey = config?.admin_url_env ?? "WTLANE_PG_ADMIN_URL";
  const appKey = config?.url_env ?? "DATABASE_URL";
  const rawAdmin = lookupEnvValue(adminKey, baseVars, hostEnv);
  const rawApp = lookupEnvValue(appKey, baseVars, hostEnv);
  const rawConn = rawAdmin ?? rawApp;
  if (!rawConn) {
    throw new DriverError(
      "PG_URL_MISSING",
      "postgres",
      `Missing PostgreSQL connection URL for state "${stateName}": set ${adminKey} or ${appKey}`,
      { stateName },
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawConn);
  } catch {
    throw new DriverError(
      "PG_URL_INVALID",
      "postgres",
      `Invalid PostgreSQL URL for state "${stateName}"`,
      { stateName },
    );
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new DriverError(
      "PG_URL_INVALID",
      "postgres",
      `Expected postgres:// or postgresql:// URL for state "${stateName}"`,
      { stateName },
    );
  }

  const hostOverride = config?.host ?? meta.host;
  const portOverride = config?.port ?? meta.port;
  if (hostOverride) {
    parsed.hostname =
      hostOverride.includes(":") && !hostOverride.startsWith("[")
        ? `[${hostOverride}]`
        : hostOverride;
  }
  if (portOverride !== undefined) {
    parsed.port = String(portOverride);
  }

  const targetDb = meta.database ?? "postgres";
  const maintenanceDb = config?.maintenance_db ?? "postgres";

  const maintUrl = new URL(parsed.toString());
  maintUrl.pathname = `/${encodeURIComponent(maintenanceDb)}`;

  const dbUrl = new URL(parsed.toString());
  dbUrl.pathname = `/${encodeURIComponent(targetDb)}`;

  const host = parsed.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1";
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
  const username = safeDecodeURIComponent(parsed.username).trim();
  const password = safeDecodeURIComponent(parsed.password);
  const sslMode = parsed.searchParams.get("sslmode")?.trim() || undefined;

  return {
    connectBaseUrl: parsed,
    maintenanceUrl: maintUrl.toString(),
    targetDbUrl: dbUrl.toString(),
    host,
    port: Number.isFinite(port) ? port : 5432,
    username,
    password,
    ...(sslMode ? { sslMode } : {}),
  };
}

async function withPgClient<T>(
  factory: PostgresClientFactory,
  connectionString: string,
  stateName: string,
  fn: (client: PostgresClientLike) => Promise<T>,
): Promise<T> {
  const client = factory(connectionString);
  try {
    await client.connect();
    return await fn(client);
  } catch (error) {
    if (error instanceof DriverError || error instanceof CliError) {
      throw error;
    }
    throw new DriverError(
      "PG_OPERATION_FAILED",
      "postgres",
      `PostgreSQL snapshot operation failed for state "${stateName}": ${formatSanitizedError(error)}`,
      { stateName, cause: error },
    );
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Drops a PostgreSQL managed snapshot or temp swap database (`wtlane_snap_*` or `wtlane_tmp_*`),
 * strictly compatible with both PG >= 13 (`WITH (FORCE)`) and PG < 13 (terminate backends ONLY
 * on that managed DB + plain `DROP DATABASE IF EXISTS`).
 */
export async function dropPgManagedHelperDb(
  client: PostgresClientLike,
  dbName: string,
  kind: "snap" | "tmp",
  serverVersionNum?: number | null,
): Promise<void> {
  if (kind === "snap") {
    assertPgSnapDbAllowed(dbName);
  } else {
    assertPgTempDbAllowed(dbName);
  }

  const quoted = quotePgIdentifier(dbName, kind === "snap" ? "snapshot database" : "temp database");
  const versionNum =
    serverVersionNum !== undefined ? serverVersionNum : await detectPgServerVersionNum(client);

  const dropLegacy = async (): Promise<void> => {
    await client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [dbName],
    );
    await client.query(`DROP DATABASE IF EXISTS ${quoted}`);
  };

  if (versionNum === null || versionNum < PG_FORCE_DROP_MIN_VERSION) {
    await dropLegacy();
    return;
  }

  try {
    await client.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
  } catch (error) {
    const code = getPgErrorCode(error);
    if (code === PG_ERROR_SYNTAX || code === PG_ERROR_FEATURE_NOT_SUPPORTED) {
      await dropLegacy();
      return;
    }
    throw error;
  }
}

async function queryPgDatabaseSizeBytes(
  client: PostgresClientLike,
  dbName: string,
): Promise<number> {
  const res = await client.query("SELECT pg_database_size($1) AS size_bytes", [dbName]);
  const raw = res.rows[0]?.size_bytes;
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
}

async function queryPgSchemaSizeBytes(
  client: PostgresClientLike,
  schemaName: string,
): Promise<number> {
  const res = await client.query(
    "SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0) AS size_bytes FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'i', 'm', 't')",
    [schemaName],
  );
  const raw = res.rows[0]?.size_bytes;
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
}

function sanitizeArtifactFileBase(stateName: string): string {
  const cleaned = stateName
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned : "state";
}

function buildPgOldSchemaName(targetSchema: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `wtlane_old_${randomBytes(4).toString("hex")}`;
    if (
      candidate !== targetSchema &&
      Buffer.byteLength(candidate, "utf8") <= PG_MAX_IDENTIFIER_BYTES
    ) {
      return candidate;
    }
  }
  return `wtlane_old_${randomBytes(6).toString("hex")}`;
}

async function deleteSnapshotArtifacts(params: {
  readonly record: SnapshotRecord;
  readonly realSnapshotsDir: string;
  readonly entry: WorkspaceRegistryEntry | undefined;
  readonly config: WtlaneConfig | undefined;
  readonly baseVars: Readonly<Record<string, string>>;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly pgClientFactory: PostgresClientFactory;
  readonly warnings: string[];
}): Promise<readonly string[]> {
  const { record, realSnapshotsDir, entry, config, baseVars, hostEnv, pgClientFactory, warnings } =
    params;
  const droppedPgDbs: string[] = [];

  // 1. Drop any PG snapshot databases registered in this snapshot record.
  for (const drv of record.drivers) {
    if (drv.driver === "postgres" && drv.strategy === "pg-template" && drv.pg_snap_db) {
      try {
        assertPgSnapDbAllowed(drv.pg_snap_db, drv.target_database);
        const stateCfg = config?.state[drv.state_name];
        const pgCfg = stateCfg?.driver === "postgres" ? stateCfg : undefined;
        const meta: ResourceMetadata = entry?.resources[drv.state_name] ?? {
          kind: "postgres",
          strategy: "template",
          database: drv.target_database ?? "postgres",
        };
        const conn = resolvePgConnectionForSnapshot({
          stateName: drv.state_name,
          config: pgCfg,
          meta,
          baseVars,
          hostEnv,
        });
        await withPgClient(pgClientFactory, conn.maintenanceUrl, drv.state_name, async (client) => {
          await client.query("SELECT pg_advisory_lock(hashtext($1))", [drv.pg_snap_db]);
          try {
            await dropPgManagedHelperDb(client, drv.pg_snap_db as string, "snap");
          } finally {
            await client
              .query("SELECT pg_advisory_unlock(hashtext($1))", [drv.pg_snap_db])
              .catch(() => {});
          }
        });
        droppedPgDbs.push(drv.pg_snap_db);
      } catch (error) {
        warnings.push(
          `Failed to drop PostgreSQL snapshot database "${drv.pg_snap_db}": ${sanitizeDiagnosticText(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
      }
    }
  }

  // 2. Remove local `<snapshotsDir>/<snapId>` directory safely (verifying non-symlink).
  try {
    const validSnapId = assertValidSnapshotId(record.id);
    const snapDir = path.join(realSnapshotsDir, validSnapId);
    const st = await lstat(snapDir).catch(() => null);
    if (st && !st.isSymbolicLink() && st.isDirectory()) {
      const realSnapDir = await realpath(snapDir);
      if (path.dirname(realSnapDir) === realSnapshotsDir) {
        await rm(realSnapDir, { recursive: true, force: true });
      }
    }
  } catch (error) {
    warnings.push(
      `Failed to remove snapshot directory "${record.id}": ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
  }

  return droppedPgDbs;
}

async function loadLaneSnapshotContext(
  options: CommonSnapshotOptions & { readonly entryOverride?: WorkspaceRegistryEntry },
): Promise<{
  readonly worktree: WorktreeInfo;
  readonly entry: WorkspaceRegistryEntry;
  readonly config: WtlaneConfig | undefined;
  readonly baseVars: Record<string, string>;
  readonly artifactStorage: ArtifactStorage;
  readonly workspaceArtifactDir: string;
  readonly registryOptions: RegistryOptions;
  readonly hostEnv: NodeJS.ProcessEnv;
}> {
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const worktree = await detectWorktree(options.worktreePath);
  const registry = await readRegistry(registryOptions);
  const entry = options.entryOverride ?? registry.workspaces[worktree.workspaceId];

  let config: WtlaneConfig | undefined;
  let artifactStorage: ArtifactStorage = entry?.artifact_storage ?? "worktree";
  try {
    const resolved = await resolveEffectiveConfig(worktree, {
      configPath: options.configPath,
      configDir: options.configDir,
      homeDir: options.homeDir,
      env: hostEnv,
    });
    config = resolved.config;
    artifactStorage = entry?.artifact_storage ?? resolved.artifactStorage;
  } catch {
    config = undefined;
  }

  const baseVars = config
    ? await loadBaseEnvFiles(worktree.primaryWorktreePath, config.env.base_files).catch(() => ({}))
    : {};

  if (!entry) {
    throw new CliError(
      "WORKSPACE_NOT_REGISTERED",
      `Workspace "${worktree.baseSlug}" is not registered in registry.json. Run "wtlane up" first.`,
    );
  }

  const workspaceArtifactDir = resolveWorkspaceArtifactDir(worktree.workspaceId, registryOptions);
  return {
    worktree,
    entry,
    config,
    baseVars,
    artifactStorage,
    workspaceArtifactDir,
    registryOptions,
    hostEnv,
  };
}

function getSnapshottableResources(
  entry: WorkspaceRegistryEntry,
): Array<readonly [string, ResourceMetadata, SnapshotDriverKind]> {
  const items: Array<readonly [string, ResourceMetadata, SnapshotDriverKind]> = [];
  for (const [name, meta] of Object.entries(entry.resources).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const kind = meta.kind ?? meta.driver;
    if (kind === "sqlite" || kind === "postgres") {
      items.push([name, meta, kind]);
    }
  }
  return items;
}

/**
 * Creates a point-in-time snapshot of all isolated SQLite and PostgreSQL state
 * resources in a linked git worktree lane.
 *
 * Security & correctness invariants:
 * - Strictly forbids primary worktrees (`PRIMARY_LANE_FORBIDDEN`).
 * - Serialized via `withWorkspaceOpsLock(workspaceId)`.
 * - Zero repo pollution: stored strictly under `$WTLANE_STATE_DIR/workspaces/<id>/snapshots/`.
 * - Enforces 500 MB guard on PostgreSQL (auto skips cleanly; manual rejects unless `--force`).
 * - Auto snapshots rollingly keep at most `maxAutoSnapshots` (default 3) without touching manual snapshots.
 */
export async function saveLaneSnapshot(
  options: SaveSnapshotOptions = {},
): Promise<SaveSnapshotResult> {
  const startedAt = Date.now();
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const worktree = await detectWorktree(options.worktreePath);

  if (worktree.isPrimary) {
    throw new CliError(
      "PRIMARY_LANE_FORBIDDEN",
      "Refusing to create a database snapshot on the primary git worktree. Switch to an isolated linked worktree.",
    );
  }

  const kind: SnapshotKind = options.kind ?? "manual";
  const trigger: SnapshotTrigger =
    options.trigger ?? (kind === "manual" ? "manual" : "pre_migrate");
  const pgClientFactory = options.pgClientFactory ?? defaultPgClientFactory;
  const pgToolRunner = options.pgToolRunner ?? defaultPgToolRunner;
  const sleepFn = options.sleep ?? defaultSleep;

  return withWorkspaceOpsLock(
    worktree.workspaceId,
    async () => {
      const ctx = await loadLaneSnapshotContext(options);
      const settings = resolveSnapshotSettings(ctx.config);
      const limitMb = options.maxMb ?? settings.snapshotMaxMb;
      const limitBytes = limitMb * 1024 * 1024;
      const maxAutoSnapshots = options.maxAutoSnapshots ?? settings.maxAutoSnapshots;

      const allTargets = getSnapshottableResources(ctx.entry);
      if (allTargets.length === 0) {
        throw new CliError(
          "NO_SNAPSHOTTABLE_STATE",
          `Lane "${ctx.entry.slug}" has no isolated SQLite or PostgreSQL state resources to snapshot.`,
        );
      }

      // Respect per-state `[state.<name>].auto_snapshot_before_migrate = false` on auto pre_migrate/pre_seed triggers.
      const isAutoMigrateTrigger =
        kind === "auto" && (trigger === "pre_migrate" || trigger === "pre_seed");
      const targets = isAutoMigrateTrigger
        ? allTargets.filter(([stateName]) => {
            const stateCfg = ctx.config?.state[stateName];
            if (
              stateCfg &&
              (stateCfg.driver === "sqlite" || stateCfg.driver === "postgres") &&
              stateCfg.auto_snapshot_before_migrate === false
            ) {
              return false;
            }
            return true;
          })
        : allTargets;

      if (targets.length === 0) {
        return {
          worktree: ctx.worktree,
          slug: ctx.entry.slug,
          snapshot: null,
          skipped: true,
          pgOver500MbSkip: false,
          limitMb,
          prunedSnapshotIds: [],
          warnings: [],
          durationMs: Math.max(1, Date.now() - startedAt),
        };
      }

      const realSnapshotsDir = await ensureWorkspaceSnapshotsDir(
        ctx.worktree.workspaceId,
        ctx.registryOptions,
      );
      const index = await readSnapshotIndexFromDir(
        ctx.worktree.workspaceId,
        realSnapshotsDir,
        true,
      );
      const existingNames = new Set<string>(index.snapshots.flatMap((s) => [s.name, s.id]));

      const now = new Date();
      let snapName: string;
      if (options.name !== undefined && options.name.trim().length > 0) {
        snapName = assertValidSnapshotName(options.name.trim());
        if (existingNames.has(snapName)) {
          throw new CliError(
            "SNAPSHOT_NAME_EXISTS",
            `Snapshot "${snapName}" already exists for lane "${ctx.entry.slug}". Choose another name or delete it first.`,
          );
        }
      } else {
        snapName = generateDefaultSnapshotName(kind, trigger, existingNames, now);
      }

      const snapId = generateSnapshotId(now);
      const warnings: string[] = [];
      const driverRecords: SnapshotDriverRecord[] = [];
      const createdPgSnapDbs: Array<{
        readonly stateName: string;
        readonly snapDb: string;
        readonly maintenanceUrl: string;
      }> = [];
      let realSnapDir: string | null = null;
      let pgOver500MbSkip = false;
      let sizeLimitSkip = false;
      let skippedDbName: string | undefined;
      let skippedSizeMb: number | undefined;
      let totalSizeBytes = 0;

      const ensureSnapDir = async (): Promise<string> => {
        if (!realSnapDir) {
          realSnapDir = await ensureSecureNonSymlinkSubdir(realSnapshotsDir, snapId, 0o700);
        }
        return realSnapDir;
      };

      try {
        for (const [stateName, meta, driverKind] of targets) {
          if (driverKind === "sqlite") {
            const stateCfg = ctx.config?.state[stateName];
            const sqliteCfg: SqliteStateConfig | undefined =
              stateCfg?.driver === "sqlite" ? stateCfg : undefined;
            const safeSource = await assertSqliteTeardownAllowed({
              targetPath: meta.path ?? "",
              registryMeta: meta,
              worktreePath: ctx.worktree.path,
              primaryWorktreePath: ctx.worktree.primaryWorktreePath,
              isPrimary: false,
              config: sqliteCfg,
              stateName,
              artifactStorage: ctx.artifactStorage,
              workspaceArtifactDir: ctx.workspaceArtifactDir,
            });

            // Enforce `snapshot_max_mb` guard on SQLite databases as well (including WAL file size).
            const sourceStat = await stat(safeSource);
            const walStat = await stat(`${safeSource}-wal`).catch(() => null);
            const sqliteSizeBytes = sourceStat.size + (walStat?.size ?? 0);
            const sqliteSizeMb = Math.round((sqliteSizeBytes / (1024 * 1024)) * 10) / 10;
            if (sqliteSizeBytes > limitBytes) {
              if (kind === "auto") {
                sizeLimitSkip = true;
                skippedDbName = stateName;
                skippedSizeMb = sqliteSizeMb;
                warnings.push(
                  `Skipped auto-snapshot for SQLite state "${stateName}" (${Math.round(sqliteSizeMb)} MB exceeds ${limitMb} MB limit).`,
                );
                driverRecords.push({
                  state_name: stateName,
                  driver: "sqlite",
                  strategy: "sqlite-file",
                  target_path: safeSource,
                  size_bytes: sqliteSizeBytes,
                  skipped_reason: "size_limit_exceeded",
                });
                continue;
              }
              if (!options.force) {
                throw new CliError(
                  "SNAPSHOT_SIZE_LIMIT_EXCEEDED",
                  `SQLite database "${stateName}" is ${Math.round(sqliteSizeMb)} MB (exceeds ${limitMb} MB snapshot limit). Re-run with --force to snapshot anyway.`,
                  {
                    details: {
                      state_name: stateName,
                      size_bytes: sqliteSizeBytes,
                      limit_mb: limitMb,
                    },
                  },
                );
              }
            }

            const snapDir = await ensureSnapDir();
            const artifactFile = `${sanitizeArtifactFileBase(stateName)}.sqlite`;
            const finalPath = path.join(snapDir, artifactFile);
            const tempPath = path.join(
              snapDir,
              `.${artifactFile}.tmp-${process.pid}-${randomUUID()}`,
            );

            try {
              const backupRes = await backupSqliteDatabaseSafe(safeSource, tempPath, {
                stateName,
                ficloneBackup: options.sqliteFicloneBackup,
                nodeSqliteBackup: options.sqliteNodeBackup,
                cliBackup: options.sqliteCliBackup,
              });
              warnings.push(...backupRes.warnings);
              await chmod(tempPath, 0o600);
              await rename(tempPath, finalPath);
            } catch (err) {
              await rm(tempPath, { force: true }).catch(() => {});
              await removeSqliteSidecars(tempPath);
              throw err;
            }

            const fileStat = await stat(finalPath);
            totalSizeBytes += fileStat.size;
            driverRecords.push({
              state_name: stateName,
              driver: "sqlite",
              strategy: "sqlite-file",
              artifact_file: artifactFile,
              target_path: safeSource,
              size_bytes: fileStat.size,
            });
            continue;
          }

          // PostgreSQL
          const stateCfg = ctx.config?.state[stateName];
          const pgCfg: PostgresStateConfig | undefined =
            stateCfg?.driver === "postgres" ? stateCfg : undefined;
          const strategy =
            meta.strategy === "schema" || (pgCfg && resolvePostgresStrategy(pgCfg) === "schema")
              ? "schema"
              : "template";
          const conn = resolvePgConnectionForSnapshot({
            stateName,
            config: pgCfg,
            meta,
            baseVars: ctx.baseVars,
            hostEnv: ctx.hostEnv,
          });

          if (strategy === "template") {
            const targetDb = meta.database ?? "";
            assertPgTeardownAllowed({
              strategy: "template",
              target: targetDb,
              registryMeta: meta,
              config: pgCfg,
              stateName,
            });

            const snapDb = buildPgSnapshotDbName(ctx.worktree.workspaceId, snapId, stateName);
            assertPgSnapDbAllowed(snapDb, targetDb);

            const pgResult = await withPgClient(
              pgClientFactory,
              conn.maintenanceUrl,
              stateName,
              async (client) => {
                const sizeBytes = await queryPgDatabaseSizeBytes(client, targetDb);
                const sizeMb = Math.round((sizeBytes / (1024 * 1024)) * 10) / 10;

                if (sizeBytes > limitBytes) {
                  if (kind === "auto") {
                    return { skipped: true as const, sizeBytes, sizeMb };
                  }
                  if (!options.force) {
                    throw new CliError(
                      "SNAPSHOT_SIZE_LIMIT_EXCEEDED",
                      `PostgreSQL database "${targetDb}" is ${Math.round(sizeMb)} MB (exceeds ${limitMb} MB snapshot limit). Re-run with --force to snapshot anyway.`,
                      { details: { database: targetDb, size_bytes: sizeBytes, limit_mb: limitMb } },
                    );
                  }
                }

                await client.query("SELECT pg_advisory_lock(hashtext($1))", [snapDb]);
                try {
                  const createSql = `CREATE DATABASE ${quotePgIdentifier(snapDb, "snapshot database")} WITH TEMPLATE ${quotePgIdentifier(targetDb, "database")} ALLOW_CONNECTIONS false`;
                  let created = false;
                  for (let attempt = 0; attempt <= PG_DROP_RETRY_BACKOFF_MS.length; attempt += 1) {
                    // Terminate sessions ONLY on the isolated non-primary lane DB (never primary!).
                    await client.query(
                      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
                      [targetDb],
                    );
                    try {
                      await client.query(createSql);
                      created = true;
                      break;
                    } catch (err) {
                      if (
                        getPgErrorCode(err) === PG_ERROR_OBJECT_IN_USE &&
                        attempt < PG_DROP_RETRY_BACKOFF_MS.length
                      ) {
                        await sleepFn(PG_DROP_RETRY_BACKOFF_MS[attempt] ?? 200);
                        continue;
                      }
                      throw err;
                    }
                  }
                  if (!created) {
                    throw new DriverError(
                      "PG_OPERATION_FAILED",
                      "postgres",
                      `Failed to create snapshot database "${snapDb}" from "${targetDb}"`,
                      { stateName },
                    );
                  }
                } finally {
                  await client
                    .query("SELECT pg_advisory_unlock(hashtext($1))", [snapDb])
                    .catch(() => {});
                }

                return { skipped: false as const, sizeBytes, sizeMb };
              },
            );

            if (pgResult.skipped) {
              pgOver500MbSkip = true;
              skippedDbName = targetDb;
              skippedSizeMb = pgResult.sizeMb;
              warnings.push(
                `Skipped auto-snapshot for PostgreSQL database "${targetDb}" (${Math.round(pgResult.sizeMb)} MB exceeds ${limitMb} MB limit).`,
              );
              driverRecords.push({
                state_name: stateName,
                driver: "postgres",
                strategy: "pg-template",
                target_database: targetDb,
                size_bytes: pgResult.sizeBytes,
                skipped_reason: "pg_over_500mb_skip",
                pg_size_mb: pgResult.sizeMb,
              });
            } else {
              createdPgSnapDbs.push({
                stateName,
                snapDb,
                maintenanceUrl: conn.maintenanceUrl,
              });
              totalSizeBytes += pgResult.sizeBytes;
              driverRecords.push({
                state_name: stateName,
                driver: "postgres",
                strategy: "pg-template",
                pg_snap_db: snapDb,
                target_database: targetDb,
                size_bytes: pgResult.sizeBytes,
              });
            }
            continue;
          }

          // PostgreSQL `schema` strategy (used by `--auto-isolate`)
          const targetDb = meta.database ?? "";
          const targetSchema = meta.schema ?? "";
          assertPgTeardownAllowed({
            strategy: "schema",
            target: targetSchema,
            registryMeta: meta,
            config: pgCfg,
            stateName,
          });

          const schemaSizeBytes = await withPgClient(
            pgClientFactory,
            conn.targetDbUrl,
            stateName,
            (client) => queryPgSchemaSizeBytes(client, targetSchema),
          );
          const schemaSizeMb = Math.round((schemaSizeBytes / (1024 * 1024)) * 10) / 10;

          if (schemaSizeBytes > limitBytes) {
            if (kind === "auto") {
              pgOver500MbSkip = true;
              skippedDbName = `${targetDb}/${targetSchema}`;
              skippedSizeMb = schemaSizeMb;
              warnings.push(
                `Skipped auto-snapshot for PostgreSQL schema "${targetSchema}" (${Math.round(schemaSizeMb)} MB exceeds ${limitMb} MB limit).`,
              );
              driverRecords.push({
                state_name: stateName,
                driver: "postgres",
                strategy: "pg-schema",
                target_database: targetDb,
                target_schema: targetSchema,
                size_bytes: schemaSizeBytes,
                skipped_reason: "pg_over_500mb_skip",
                pg_size_mb: schemaSizeMb,
              });
              continue;
            }
            if (!options.force) {
              throw new CliError(
                "SNAPSHOT_SIZE_LIMIT_EXCEEDED",
                `PostgreSQL schema "${targetSchema}" is ${Math.round(schemaSizeMb)} MB (exceeds ${limitMb} MB snapshot limit). Re-run with --force to snapshot anyway.`,
                {
                  details: { schema: targetSchema, size_bytes: schemaSizeBytes, limit_mb: limitMb },
                },
              );
            }
          }

          const snapDir = await ensureSnapDir();
          const artifactFile = `${sanitizeArtifactFileBase(stateName)}.dump`;
          const finalDumpPath = path.join(snapDir, artifactFile);
          const tempDumpPath = path.join(
            snapDir,
            `.${artifactFile}.tmp-${process.pid}-${randomUUID()}`,
          );

          // Credentials strictly passed via env (PGPASSWORD), never in CLI argv, with WTLANE_DIRECTIVE_FILE stripped!
          const toolEnv: NodeJS.ProcessEnv = stripDirectiveEnv({
            ...ctx.hostEnv,
            ...(conn.password.length > 0 ? { PGPASSWORD: conn.password } : {}),
            ...(conn.sslMode ? { PGSSLMODE: conn.sslMode } : {}),
          });

          const dumpArgs = [
            "-Fc",
            "--no-owner",
            "--no-privileges",
            "--schema",
            targetSchema,
            "-h",
            conn.host,
            "-p",
            String(conn.port),
            ...(conn.username.length > 0 ? ["-U", conn.username] : []),
            "-f",
            tempDumpPath,
            targetDb,
          ];

          try {
            await pgToolRunner("pg_dump", dumpArgs, { env: toolEnv, timeoutMs: 120_000 });
            await chmod(tempDumpPath, 0o600);
            await rename(tempDumpPath, finalDumpPath);
          } catch (err) {
            await rm(tempDumpPath, { force: true }).catch(() => {});
            throw new DriverError(
              "PG_OPERATION_FAILED",
              "postgres",
              `pg_dump failed for schema "${targetSchema}": ${formatSanitizedError(err)}`,
              { stateName, cause: err },
            );
          }

          const dumpStat = await stat(finalDumpPath);
          totalSizeBytes += dumpStat.size;
          driverRecords.push({
            state_name: stateName,
            driver: "postgres",
            strategy: "pg-schema",
            artifact_file: artifactFile,
            target_database: targetDb,
            target_schema: targetSchema,
            size_bytes: dumpStat.size,
          });
        }
      } catch (error) {
        // Roll back any partially created snapshot artifacts & PG snapshot DBs on error.
        for (const created of createdPgSnapDbs) {
          await withPgClient(pgClientFactory, created.maintenanceUrl, created.stateName, (client) =>
            dropPgManagedHelperDb(client, created.snapDb, "snap"),
          ).catch(() => {});
        }
        if (realSnapDir) {
          await rm(realSnapDir, { recursive: true, force: true }).catch(() => {});
        }
        throw error;
      }

      const capturedDrivers = driverRecords.filter((d) => !d.skipped_reason);
      if (capturedDrivers.length === 0 && (pgOver500MbSkip || sizeLimitSkip)) {
        return {
          worktree: ctx.worktree,
          slug: ctx.entry.slug,
          snapshot: null,
          skipped: true,
          pgOver500MbSkip,
          skippedDbName,
          skippedSizeMb,
          limitMb,
          prunedSnapshotIds: [],
          warnings,
          durationMs: Date.now() - startedAt,
        };
      }

      const durationMs = Math.max(1, Date.now() - startedAt);
      const record: SnapshotRecord = {
        id: snapId,
        name: snapName,
        kind,
        trigger,
        created_at: now.toISOString(),
        duration_ms: durationMs,
        size_bytes: totalSizeBytes,
        ...(pgOver500MbSkip ? { pg_over_500mb_skip: true } : {}),
        drivers: driverRecords,
      };

      const nextSnapshots: SnapshotRecord[] = [record, ...index.snapshots];
      const prunedSnapshotIds: string[] = [];

      // Rolling auto-snapshot retention: keep strictly <= maxAutoSnapshots (default 3)
      // of kind === "auto", sorted by created_at ascending, NEVER deleting manual snapshots
      // or protected snapshot IDs (e.g., an active restore target).
      if (kind === "auto") {
        const protectedIds = new Set<string>([record.id, ...(options.protectedSnapshotIds ?? [])]);
        const autoEntries = nextSnapshots
          .map((snap, idx) => ({ snap, idx }))
          .filter((entry) => entry.snap.kind === "auto")
          .sort((a, b) => a.snap.created_at.localeCompare(b.snap.created_at) || b.idx - a.idx);
        let autoCount = autoEntries.length;
        const toPruneIds = new Set<string>();
        for (const candidate of autoEntries) {
          if (autoCount <= maxAutoSnapshots) {
            break;
          }
          if (protectedIds.has(candidate.snap.id)) {
            continue;
          }
          toPruneIds.add(candidate.snap.id);
          autoCount -= 1;
        }
        for (let i = nextSnapshots.length - 1; i >= 0; i -= 1) {
          const item = nextSnapshots[i];
          if (item && toPruneIds.has(item.id)) {
            nextSnapshots.splice(i, 1);
            prunedSnapshotIds.push(item.id);
            await deleteSnapshotArtifacts({
              record: item,
              realSnapshotsDir,
              entry: ctx.entry,
              config: ctx.config,
              baseVars: ctx.baseVars,
              hostEnv: ctx.hostEnv,
              pgClientFactory,
              warnings,
            });
          }
        }
      }

      await writeSnapshotIndexToDir(realSnapshotsDir, {
        version: SNAPSHOT_INDEX_VERSION,
        workspace_id: ctx.worktree.workspaceId,
        snapshots: nextSnapshots,
        updated_at: new Date().toISOString(),
      });

      // Update local privacy-free stats (best-effort, ignore non-security I/O issues).
      await recordWtlaneStatEvent(
        kind === "auto" ? { auto_snapshots: 1 } : { manual_snapshots: 1 },
        ctx.registryOptions,
      ).catch(() => {});

      return {
        worktree: ctx.worktree,
        slug: ctx.entry.slug,
        snapshot: record,
        skipped: false,
        pgOver500MbSkip,
        skippedDbName,
        skippedSizeMb,
        limitMb,
        prunedSnapshotIds,
        warnings,
        durationMs,
      };
    },
    registryOptions,
  );
}

/**
 * Restores a lane's isolated SQLite/PostgreSQL database state to a previously saved
 * snapshot (`name`, `id`, or `"latest"`).
 *
 * Security & durability invariants:
 * - Strictly forbids primary worktrees (`PRIMARY_LANE_FORBIDDEN`).
 * - Verifies snapshot ownership against `snapshots/index.json` (zero path injection).
 * - Automatically captures a pre-restore safety snapshot (SQLite & `< 500 MB` PG)
 *   before replacing data so accidental restores can be undone.
 * - SQLite: cleans `-wal`/`-shm`/`-journal` sidecars and atomically renames sibling temp file.
 * - PostgreSQL `template`: 2-phase atomic temp + rename swap so mid-flight failure never loses the live DB.
 */
export async function restoreLaneSnapshot(
  options: RestoreSnapshotOptions = {},
): Promise<RestoreSnapshotResult> {
  const startedAt = Date.now();
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const worktree = await detectWorktree(options.worktreePath);

  if (worktree.isPrimary) {
    throw new CliError(
      "PRIMARY_LANE_FORBIDDEN",
      "Refusing to restore a database snapshot on the primary git worktree. Switch to an isolated linked worktree.",
    );
  }

  const pgClientFactory = options.pgClientFactory ?? defaultPgClientFactory;
  const pgToolRunner = options.pgToolRunner ?? defaultPgToolRunner;
  const sleepFn = options.sleep ?? defaultSleep;

  return withWorkspaceOpsLock(
    worktree.workspaceId,
    async () => {
      const ctx = await loadLaneSnapshotContext(options);
      const realSnapshotsDir = await ensureWorkspaceSnapshotsDir(
        ctx.worktree.workspaceId,
        ctx.registryOptions,
      );
      const index = await readSnapshotIndexFromDir(
        ctx.worktree.workspaceId,
        realSnapshotsDir,
        true,
      );
      const sorted = [...index.snapshots].sort((a, b) => b.created_at.localeCompare(a.created_at));

      const rawTarget = (options.target ?? "latest").trim();
      if (
        !rawTarget ||
        rawTarget.includes("/") ||
        rawTarget.includes("\\") ||
        rawTarget.includes("..")
      ) {
        throw new CliError(
          "INVALID_SNAPSHOT_NAME",
          `Invalid snapshot selector "${options.target ?? ""}".`,
        );
      }

      const targetRecord =
        rawTarget.toLowerCase() === "latest"
          ? sorted[0]
          : sorted.find((s) => s.id === rawTarget || s.name === rawTarget);

      if (!targetRecord) {
        throw new CliError(
          "SNAPSHOT_NOT_FOUND",
          rawTarget.toLowerCase() === "latest"
            ? `No snapshots found for lane "${ctx.entry.slug}".`
            : `Snapshot "${rawTarget}" was not found for lane "${ctx.entry.slug}".`,
        );
      }

      const warnings: string[] = [];
      let safetySnapshot: SnapshotRecord | null = null;
      let safetySkippedOver500Mb = false;

      // Save an automatic pre-restore safety snapshot first so the user can undo.
      // Protect `targetRecord.id` from rolling auto-snapshot pruning!
      if (!options.skipSafetySnapshot) {
        try {
          const safetyRes = await saveLaneSnapshot({
            ...options,
            name: undefined,
            kind: "auto",
            trigger: "pre_restore",
            force: false,
            protectedSnapshotIds: [targetRecord.id],
          });
          safetySnapshot = safetyRes.snapshot;
          safetySkippedOver500Mb = safetyRes.pgOver500MbSkip;
          warnings.push(...safetyRes.warnings);
        } catch (err) {
          warnings.push(
            `Pre-restore safety snapshot skipped: ${sanitizeDiagnosticText(
              err instanceof Error ? err.message : String(err),
            )}`,
          );
        }
      }

      const validSnapId = assertValidSnapshotId(targetRecord.id);

      for (const drv of targetRecord.drivers) {
        if (drv.skipped_reason) {
          warnings.push(
            `Snapshot "${targetRecord.name}" did not include state "${drv.state_name}" (${drv.skipped_reason}).`,
          );
          continue;
        }

        const currentMeta = ctx.entry.resources[drv.state_name];
        if (!currentMeta) {
          throw new CliError(
            "STATE_RESOURCE_MISSING",
            `State resource "${drv.state_name}" from snapshot "${targetRecord.name}" is not registered in lane "${ctx.entry.slug}".`,
          );
        }

        if (drv.driver === "sqlite") {
          if (!drv.artifact_file) {
            throw new CliError(
              "SNAPSHOT_CORRUPT",
              `SQLite snapshot "${targetRecord.name}" is missing artifact metadata for "${drv.state_name}".`,
            );
          }

          const stateCfg = ctx.config?.state[drv.state_name];
          const sqliteCfg: SqliteStateConfig | undefined =
            stateCfg?.driver === "sqlite" ? stateCfg : undefined;
          const safeTarget = await assertSqliteTeardownAllowed({
            targetPath: currentMeta.path ?? "",
            registryMeta: currentMeta,
            worktreePath: ctx.worktree.path,
            primaryWorktreePath: ctx.worktree.primaryWorktreePath,
            isPrimary: false,
            config: sqliteCfg,
            stateName: drv.state_name,
            artifactStorage: ctx.artifactStorage,
            workspaceArtifactDir: ctx.workspaceArtifactDir,
          });

          const snapDir = await ensureSecureNonSymlinkSubdir(realSnapshotsDir, validSnapId, 0o700);
          const safeArtifactName = path.basename(drv.artifact_file);
          if (safeArtifactName !== drv.artifact_file || safeArtifactName.includes("..")) {
            throw new XdgPathSecurityError(
              drv.artifact_file,
              `Invalid snapshot artifact filename "${drv.artifact_file}"`,
            );
          }
          const snapFile = path.join(snapDir, safeArtifactName);
          await assertSafeSnapshotFile(snapDir, snapFile, safeArtifactName);

          // Verify snapshot file exists before touching target.
          const snapSt = await lstat(snapFile).catch(() => null);
          if (!snapSt || snapSt.isSymbolicLink() || !snapSt.isFile()) {
            throw new CliError(
              "SNAPSHOT_ARTIFACT_MISSING",
              `Snapshot file for "${drv.state_name}" is missing or invalid in "${targetRecord.name}".`,
            );
          }

          const tempRestorePath = path.join(
            path.dirname(safeTarget),
            `.${path.basename(safeTarget)}.wtlane-restore-${process.pid}-${randomUUID()}`,
          );
          try {
            await copyFile(snapFile, tempRestorePath);
            await chmod(tempRestorePath, 0o600);
            // Clean stale WAL/SHM/journal sidecars on the isolated target BEFORE atomic rename.
            await removeSqliteSidecars(safeTarget);
            await rename(tempRestorePath, safeTarget);
          } catch (err) {
            await rm(tempRestorePath, { force: true }).catch(() => {});
            await removeSqliteSidecars(tempRestorePath);
            throw err;
          }
          continue;
        }

        // PostgreSQL restore
        const stateCfg = ctx.config?.state[drv.state_name];
        const pgCfg: PostgresStateConfig | undefined =
          stateCfg?.driver === "postgres" ? stateCfg : undefined;
        const conn = resolvePgConnectionForSnapshot({
          stateName: drv.state_name,
          config: pgCfg,
          meta: currentMeta,
          baseVars: ctx.baseVars,
          hostEnv: ctx.hostEnv,
        });

        if (drv.strategy === "pg-template") {
          const snapDb = drv.pg_snap_db ?? "";
          const targetDb = currentMeta.database ?? "";
          assertPgSnapDbAllowed(snapDb, targetDb);
          assertPgTeardownAllowed({
            strategy: "template",
            target: targetDb,
            registryMeta: currentMeta,
            config: pgCfg,
            stateName: drv.state_name,
          });

          const tmpDb = buildPgTempSwapDbName(ctx.worktree.workspaceId);
          let oldDb = buildPgTempSwapDbName(ctx.worktree.workspaceId);
          while (oldDb === tmpDb) {
            oldDb = buildPgTempSwapDbName(ctx.worktree.workspaceId);
          }
          assertPgTempDbAllowed(tmpDb, targetDb);
          assertPgTempDbAllowed(oldDb, targetDb);

          await withPgClient(
            pgClientFactory,
            conn.maintenanceUrl,
            drv.state_name,
            async (client) => {
              const versionNum = await detectPgServerVersionNum(client);
              await client.query("SELECT pg_advisory_lock(hashtext($1))", [targetDb]);
              let createdTmp = false;
              let renamedTargetToOld = false;
              try {
                // Step 1: Clone snapshot into temp DB FIRST — if this fails, targetDb is 100% untouched!
                await client.query(
                  `CREATE DATABASE ${quotePgIdentifier(tmpDb, "temp database")} WITH TEMPLATE ${quotePgIdentifier(snapDb, "snapshot database")}`,
                );
                createdTmp = true;

                // Step 2: Terminate active sessions ONLY on the isolated non-primary targetDb,
                // then atomically swap targetDb -> oldDb and tmpDb -> targetDb.
                for (let attempt = 0; attempt <= PG_DROP_RETRY_BACKOFF_MS.length; attempt += 1) {
                  await client.query(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
                    [targetDb],
                  );
                  try {
                    await client.query(
                      `ALTER DATABASE ${quotePgIdentifier(targetDb, "database")} RENAME TO ${quotePgIdentifier(oldDb, "old database")}`,
                    );
                    renamedTargetToOld = true;
                    break;
                  } catch (err) {
                    if (
                      getPgErrorCode(err) === PG_ERROR_OBJECT_IN_USE &&
                      attempt < PG_DROP_RETRY_BACKOFF_MS.length
                    ) {
                      await sleepFn(PG_DROP_RETRY_BACKOFF_MS[attempt] ?? 200);
                      continue;
                    }
                    throw err;
                  }
                }

                await client.query(
                  `ALTER DATABASE ${quotePgIdentifier(tmpDb, "temp database")} RENAME TO ${quotePgIdentifier(targetDb, "database")}`,
                );
                createdTmp = false;
                renamedTargetToOld = false;

                // Step 3: Clean up the old isolated DB copy (PG >= 13 FORCE / PG < 13 legacy drop).
                await dropPgManagedHelperDb(client, oldDb, "tmp", versionNum).catch(() => {});
              } catch (error) {
                // Rollback guarantee: if targetDb was moved to oldDb before tmpDb took its place,
                // restore oldDb back to targetDb so the user loses ZERO data.
                if (renamedTargetToOld) {
                  await client
                    .query(
                      `ALTER DATABASE ${quotePgIdentifier(oldDb, "old database")} RENAME TO ${quotePgIdentifier(targetDb, "database")}`,
                    )
                    .catch(() => {});
                }
                if (createdTmp) {
                  await dropPgManagedHelperDb(client, tmpDb, "tmp", versionNum).catch(() => {});
                }
                throw error;
              } finally {
                await client
                  .query("SELECT pg_advisory_unlock(hashtext($1))", [targetDb])
                  .catch(() => {});
              }
            },
          );
          continue;
        }

        // PostgreSQL `schema` restore: 2-phase atomic rename swap under pg_advisory_lock.
        // `pg_dump -Fc --schema <targetSchema>` records the `SCHEMA` TOC entry under namespace `-`,
        // so `pg_restore --schema <targetSchema>` filters out `CREATE SCHEMA` and restores only
        // objects inside `<targetSchema>`. Pre-creating `<targetSchema>` in Phase 1 is therefore
        // required on real PostgreSQL while keeping `--schema <targetSchema>` as defense-in-depth.
        if (!drv.artifact_file) {
          throw new CliError(
            "SNAPSHOT_CORRUPT",
            `PostgreSQL schema snapshot "${targetRecord.name}" is missing dump artifact for "${drv.state_name}".`,
          );
        }
        const targetDb = currentMeta.database ?? "";
        const targetSchema = currentMeta.schema ?? "";
        assertPgTeardownAllowed({
          strategy: "schema",
          target: targetSchema,
          registryMeta: currentMeta,
          config: pgCfg,
          stateName: drv.state_name,
        });
        if (!drv.target_schema || drv.target_schema !== targetSchema) {
          throw new CliError(
            "SNAPSHOT_SCHEMA_MISMATCH",
            `PostgreSQL schema snapshot "${targetRecord.name}" targets schema "${drv.target_schema ?? ""}", which does not match lane schema "${targetSchema}".`,
          );
        }

        const snapDir = await ensureSecureNonSymlinkSubdir(realSnapshotsDir, validSnapId, 0o700);
        const safeArtifactName = path.basename(drv.artifact_file);
        if (safeArtifactName !== drv.artifact_file || safeArtifactName.includes("..")) {
          throw new XdgPathSecurityError(
            drv.artifact_file,
            `Invalid snapshot dump filename "${drv.artifact_file}"`,
          );
        }
        const dumpPath = path.join(snapDir, safeArtifactName);
        await assertSafeSnapshotFile(snapDir, dumpPath, safeArtifactName);

        const dumpSt = await lstat(dumpPath).catch(() => null);
        if (!dumpSt || dumpSt.isSymbolicLink() || !dumpSt.isFile()) {
          throw new CliError(
            "SNAPSHOT_ARTIFACT_MISSING",
            `Snapshot dump file for "${drv.state_name}" is missing in "${targetRecord.name}".`,
          );
        }

        const toolEnv: NodeJS.ProcessEnv = stripDirectiveEnv({
          ...ctx.hostEnv,
          ...(conn.password.length > 0 ? { PGPASSWORD: conn.password } : {}),
          ...(conn.sslMode ? { PGSSLMODE: conn.sslMode } : {}),
        });
        const restoreArgs = [
          "--no-owner",
          "--no-privileges",
          "--single-transaction",
          "--schema",
          targetSchema,
          "-h",
          conn.host,
          "-p",
          String(conn.port),
          ...(conn.username.length > 0 ? ["-U", conn.username] : []),
          "-d",
          targetDb,
          dumpPath,
        ];

        const oldSchema = buildPgOldSchemaName(targetSchema);
        const qSchema = quotePgIdentifier(targetSchema, "schema");
        const qOldSchema = quotePgIdentifier(oldSchema, "old schema");

        await withPgClient(pgClientFactory, conn.targetDbUrl, drv.state_name, async (client) => {
          await client.query("SELECT pg_advisory_lock(hashtext($1))", [targetSchema]);
          let renamedTargetToOld = false;
          let createdTargetSchema = false;
          try {
            // Phase 1: Check pg_namespace; move existing live schema aside if present, then CREATE SCHEMA targetSchema.
            const existsRes = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [
              targetSchema,
            ]);
            const targetSchemaExists = existsRes.rows.length > 0;
            if (targetSchemaExists) {
              await client.query(`ALTER SCHEMA ${qSchema} RENAME TO ${qOldSchema}`);
              renamedTargetToOld = true;
            }
            await client.query(`CREATE SCHEMA ${qSchema}`);
            createdTargetSchema = true;

            // Phase 2: Restore targetSchema objects from dump in a single transaction.
            // Cross-version compatibility: PG 17+ pg_dump/pg_restore emits `SET transaction_timeout = 0;`
            // which PG <= 16 servers reject inside `--single-transaction`. When detected, re-render the
            // schema-filtered archive to SQL, strip that single preamble GUC, and apply atomically via psql.
            try {
              await pgToolRunner("pg_restore", restoreArgs, { env: toolEnv, timeoutMs: 120_000 });
            } catch (restoreErr) {
              if (!isPg17TransactionTimeoutError(restoreErr)) {
                throw restoreErr;
              }
              const sqlExportArgs = [
                "--no-owner",
                "--no-privileges",
                "--schema",
                targetSchema,
                "-f",
                "-",
                dumpPath,
              ];
              const exported = await pgToolRunner("pg_restore", sqlExportArgs, {
                env: toolEnv,
                timeoutMs: 120_000,
              });
              const compatSql = stripPg17TransactionTimeoutSetting(exported.stdout);
              const psqlArgs = [
                "-X",
                "-v",
                "ON_ERROR_STOP=1",
                "--single-transaction",
                "-h",
                conn.host,
                "-p",
                String(conn.port),
                ...(conn.username.length > 0 ? ["-U", conn.username] : []),
                "-d",
                targetDb,
              ];
              await pgToolRunner("psql", psqlArgs, {
                env: toolEnv,
                input: compatSql,
                timeoutMs: 120_000,
              });
            }
            createdTargetSchema = false;
            const shouldDropOldSchema = renamedTargetToOld;
            renamedTargetToOld = false;

            // Phase 3: Drop old backup schema only after restore succeeded (best-effort so cleanup errors never mask success).
            if (shouldDropOldSchema) {
              await client.query(`DROP SCHEMA IF EXISTS ${qOldSchema} CASCADE`).catch((dropErr) => {
                warnings.push(
                  `Restored schema "${targetSchema}", but failed to drop temporary backup schema "${oldSchema}": ${sanitizeDiagnosticText(
                    dropErr instanceof Error ? dropErr.message : String(dropErr),
                  )}`,
                );
              });
            }
          } catch (error) {
            // Rollback guarantee: remove any partial/empty targetSchema first, then rename oldSchema back if moved.
            if (createdTargetSchema || renamedTargetToOld) {
              await client.query(`DROP SCHEMA IF EXISTS ${qSchema} CASCADE`).catch(() => {});
            }
            if (renamedTargetToOld) {
              await client.query(`ALTER SCHEMA ${qOldSchema} RENAME TO ${qSchema}`).catch(() => {});
            }
            throw error;
          } finally {
            await client
              .query("SELECT pg_advisory_unlock(hashtext($1))", [targetSchema])
              .catch(() => {});
          }
        });
      }

      await recordWtlaneStatEvent({ snapshots_restored: 1 }, ctx.registryOptions).catch(() => {});

      return {
        worktree: ctx.worktree,
        slug: ctx.entry.slug,
        restored: targetRecord,
        safetySnapshot,
        safetySkippedOver500Mb,
        warnings,
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    },
    registryOptions,
  );
}

/**
 * Lists snapshots for a worktree lane (read-only).
 */
export async function listLaneSnapshots(
  options: CommonSnapshotOptions = {},
): Promise<ListSnapshotsResult> {
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const worktree = await detectWorktree(options.worktreePath);
  const registry = await readRegistry(registryOptions);
  const entry = registry.workspaces[worktree.workspaceId];
  const snapshots = await listWorkspaceSnapshotsReadOnly(worktree.workspaceId, registryOptions);

  return {
    worktree,
    slug: entry?.slug ?? worktree.baseSlug,
    snapshots,
  };
}

/**
 * Deletes a single snapshot by name or ID (drops its PG snapshot DBs and removes
 * its local snapshot directory). Strictly forbids primary worktrees.
 */
export async function deleteLaneSnapshot(
  options: DeleteSnapshotOptions,
): Promise<DeleteSnapshotResult> {
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const worktree = await detectWorktree(options.worktreePath);

  if (worktree.isPrimary) {
    throw new CliError(
      "PRIMARY_LANE_FORBIDDEN",
      "Refusing to delete a database snapshot on the primary git worktree.",
    );
  }

  const rawTarget = options.target.trim();
  if (
    !rawTarget ||
    rawTarget.includes("/") ||
    rawTarget.includes("\\") ||
    rawTarget.includes("..")
  ) {
    throw new CliError("INVALID_SNAPSHOT_NAME", `Invalid snapshot selector "${options.target}".`);
  }

  const pgClientFactory = options.pgClientFactory ?? defaultPgClientFactory;

  return withWorkspaceOpsLock(
    worktree.workspaceId,
    async () => {
      const ctx = await loadLaneSnapshotContext(options);
      const realSnapshotsDir = await ensureWorkspaceSnapshotsDir(
        ctx.worktree.workspaceId,
        ctx.registryOptions,
      );
      const index = await readSnapshotIndexFromDir(
        ctx.worktree.workspaceId,
        realSnapshotsDir,
        true,
      );
      const matchIdx = index.snapshots.findIndex((s) => s.id === rawTarget || s.name === rawTarget);
      if (matchIdx === -1) {
        throw new CliError(
          "SNAPSHOT_NOT_FOUND",
          `Snapshot "${rawTarget}" was not found for lane "${ctx.entry.slug}".`,
        );
      }

      const deleted = index.snapshots[matchIdx] as SnapshotRecord;
      const warnings: string[] = [];

      await deleteSnapshotArtifacts({
        record: deleted,
        realSnapshotsDir,
        entry: ctx.entry,
        config: ctx.config,
        baseVars: ctx.baseVars,
        hostEnv: ctx.hostEnv,
        pgClientFactory,
        warnings,
      });

      const remaining = index.snapshots.filter((_, idx) => idx !== matchIdx);
      await writeSnapshotIndexToDir(realSnapshotsDir, {
        version: SNAPSHOT_INDEX_VERSION,
        workspace_id: ctx.worktree.workspaceId,
        snapshots: remaining,
        updated_at: new Date().toISOString(),
      });

      return {
        worktree: ctx.worktree,
        slug: ctx.entry.slug,
        deleted,
        remaining,
        warnings,
      };
    },
    registryOptions,
  );
}

/**
 * Tears down all snapshots belonging to a workspace (`wtlane down` without `--keep-state`
 * and `wtlane gc`): drops every PG `wtlane_snap_*` database for that workspace (both indexed
 * and detached `wtlane_snap_<wsHash8>_*`) with PG < 13 compatibility and deletes the local
 * `snapshots/` directory.
 */
export async function cleanupWorkspaceSnapshots(params: {
  readonly workspaceId: string;
  readonly entry?: WorkspaceRegistryEntry;
  readonly config?: WtlaneConfig;
  readonly baseVars?: Readonly<Record<string, string>>;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly registryOptions?: StatePathOptions;
  readonly pgClientFactory?: PostgresClientFactory;
}): Promise<{ readonly droppedPgDbs: readonly string[]; readonly warnings: readonly string[] }> {
  const validWsId = assertValidWorkspaceId(params.workspaceId);
  const hostEnv = params.hostEnv ?? process.env;
  const baseVars = params.baseVars ?? {};
  const stateOpts: StatePathOptions = { env: hostEnv, ...params.registryOptions };
  const pgClientFactory = params.pgClientFactory ?? defaultPgClientFactory;
  const warnings: string[] = [];
  const droppedPgDbs = new Set<string>();

  const realSnapshotsDir = await verifyExistingWorkspaceSubdir(
    validWsId,
    WORKSPACE_SNAPSHOTS_DIRNAME,
    stateOpts,
  ).catch(() => null);

  if (realSnapshotsDir) {
    const index = await readSnapshotIndexFromDir(validWsId, realSnapshotsDir);
    for (const rec of index.snapshots) {
      const actuallyDropped = await deleteSnapshotArtifacts({
        record: rec,
        realSnapshotsDir,
        entry: params.entry,
        config: params.config,
        baseVars,
        hostEnv,
        pgClientFactory,
        warnings,
      });
      for (const dbName of actuallyDropped) {
        droppedPgDbs.add(dbName);
      }
    }
    await rm(realSnapshotsDir, { recursive: true, force: true }).catch(() => {});
  }

  // Also sweep any detached `wtlane_snap_<wsHash8>_*` and `wtlane_tmp_<wsHash8>_*` PG DBs on the server.
  const wsHash8 = buildWorkspaceHash8(validWsId);
  const snapWsPrefix = `${WTLANE_SNAP_DB_PREFIX}${wsHash8}_`;
  const tmpWsPrefix = `${WTLANE_TMP_DB_PREFIX}${wsHash8}_`;
  const pgResources = Object.entries(params.entry?.resources ?? {}).filter(
    ([, meta]) => (meta.kind ?? meta.driver) === "postgres",
  );
  const seenMaintUrls = new Set<string>();

  for (const [stateName, meta] of pgResources) {
    const stateCfg = params.config?.state[stateName];
    const pgCfg = stateCfg?.driver === "postgres" ? stateCfg : undefined;
    try {
      const conn = resolvePgConnectionForSnapshot({
        stateName,
        config: pgCfg,
        meta,
        baseVars,
        hostEnv,
      });
      if (seenMaintUrls.has(conn.maintenanceUrl)) {
        continue;
      }
      seenMaintUrls.add(conn.maintenanceUrl);

      await withPgClient(pgClientFactory, conn.maintenanceUrl, stateName, async (client) => {
        const versionNum = await detectPgServerVersionNum(client);
        const res = await client.query(
          "SELECT datname FROM pg_database WHERE datname LIKE $1 OR datname LIKE $2",
          [`${snapWsPrefix}%`, `${tmpWsPrefix}%`],
        );
        for (const row of res.rows) {
          const dbName = typeof row.datname === "string" ? row.datname : "";
          const isSnap = dbName.startsWith(snapWsPrefix) && PG_SNAP_DB_PATTERN.test(dbName);
          const isTmp = dbName.startsWith(tmpWsPrefix) && PG_TMP_DB_PATTERN.test(dbName);
          if (!isSnap && !isTmp) {
            continue;
          }
          await client.query("SELECT pg_advisory_lock(hashtext($1))", [dbName]);
          try {
            await dropPgManagedHelperDb(client, dbName, isSnap ? "snap" : "tmp", versionNum);
            droppedPgDbs.add(dbName);
          } finally {
            await client.query("SELECT pg_advisory_unlock(hashtext($1))", [dbName]).catch(() => {});
          }
        }
      });
    } catch {
      // Best-effort sweep if PG is unreachable during down/gc.
    }
  }

  return {
    droppedPgDbs: Array.from(droppedPgDbs),
    warnings,
  };
}

/**
 * Scans a PostgreSQL server for orphan `wtlane_snap_<wsHash8>_<snapHash8>` databases
 * whose `<wsHash8>` does not belong to any active/stopped workspace in `registry.json`,
 * dropping them safely under `pg_advisory_lock` with PG < 13 compatibility.
 */
export async function cleanupOrphanPgSnapshotDbs(params: {
  readonly activeWorkspaceIds: readonly string[];
  readonly config: WtlaneConfig;
  readonly baseVars: Readonly<Record<string, string>>;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly pgClientFactory?: PostgresClientFactory;
}): Promise<{ readonly dropped: readonly string[]; readonly warnings: readonly string[] }> {
  const pgClientFactory = params.pgClientFactory ?? defaultPgClientFactory;
  const activeWsHashes = new Set(params.activeWorkspaceIds.map(buildWorkspaceHash8));
  const dropped: string[] = [];
  const warnings: string[] = [];
  const seenMaintUrls = new Set<string>();

  for (const [stateName, stateCfg] of Object.entries(params.config.state)) {
    if (stateCfg.driver !== "postgres") {
      continue;
    }
    try {
      const conn = resolvePgConnectionForSnapshot({
        stateName,
        config: stateCfg,
        meta: { kind: "postgres", strategy: "template", database: "postgres" },
        baseVars: params.baseVars,
        hostEnv: params.hostEnv,
      });
      if (seenMaintUrls.has(conn.maintenanceUrl)) {
        continue;
      }
      seenMaintUrls.add(conn.maintenanceUrl);

      await withPgClient(pgClientFactory, conn.maintenanceUrl, stateName, async (client) => {
        const versionNum = await detectPgServerVersionNum(client);
        const res = await client.query(
          "SELECT datname FROM pg_database WHERE datname LIKE $1 OR datname LIKE $2",
          [`${WTLANE_SNAP_DB_PREFIX}%`, `${WTLANE_TMP_DB_PREFIX}%`],
        );
        for (const row of res.rows) {
          const dbName = typeof row.datname === "string" ? row.datname : "";
          const isSnap = PG_SNAP_DB_PATTERN.test(dbName);
          const isTmp = PG_TMP_DB_PATTERN.test(dbName);
          if (!isSnap && !isTmp) {
            continue;
          }
          const prefixLen = isSnap ? WTLANE_SNAP_DB_PREFIX.length : WTLANE_TMP_DB_PREFIX.length;
          const wsHash8 = dbName.slice(prefixLen, prefixLen + 8);
          if (activeWsHashes.has(wsHash8)) {
            continue;
          }
          await client.query("SELECT pg_advisory_lock(hashtext($1))", [dbName]);
          try {
            await dropPgManagedHelperDb(client, dbName, isSnap ? "snap" : "tmp", versionNum);
            dropped.push(dbName);
          } finally {
            await client.query("SELECT pg_advisory_unlock(hashtext($1))", [dbName]).catch(() => {});
          }
        }
      });
    } catch (error) {
      warnings.push(
        `Failed to scan orphan PostgreSQL snapshots for "${stateName}": ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
    }
  }

  return { dropped, warnings };
}
