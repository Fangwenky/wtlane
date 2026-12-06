import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../utils/atomic-file.js";
import {
  ensureStateDir,
  resolveStateDir,
  resolveStatsLockPath,
  resolveStatsPath,
  STATS_FILENAME,
  type StatePathOptions,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { withFileLock } from "./lock.js";

export const STATS_STORE_VERSION = 1 as const;
const MAX_MONTHLY_BUCKETS = 12;
const MAX_COLD_INSTALL_REPOS = 64;

export interface WtlaneStatsCounters {
  readonly guard_blocks: number;
  readonly fuse_blocks: number;
  readonly auto_snapshots: number;
  readonly manual_snapshots: number;
  readonly snapshots_restored: number;
  readonly gc_runs: number;
  readonly orphans_reclaimed: number;
  readonly ports_reclaimed: number;
  readonly bytes_reclaimed: number;
}

export interface WtlaneMonthlyStats extends WtlaneStatsCounters {
  readonly month: string;
}

export interface WtlaneStatsStore {
  readonly version: typeof STATS_STORE_VERSION;
  readonly total: WtlaneStatsCounters;
  readonly monthly: Readonly<Record<string, WtlaneMonthlyStats>>;
  /** Anonymous 8-hex repo hash -> last measured cold bootstrap duration (ms). Zero paths stored. */
  readonly last_cold_install_ms: Readonly<Record<string, number>>;
  readonly updated_at: string;
}

export interface WtlaneStatsSummary {
  readonly guard_blocks_30d: number;
  readonly fuse_blocks_30d: number;
  readonly auto_snapshots_30d: number;
  readonly snapshots_restored_30d: number;
  readonly orphans_reclaimed_30d: number;
  readonly ports_reclaimed_30d: number;
  readonly bytes_reclaimed_30d: number;
  readonly total_guard_blocks: number;
  readonly total_auto_snapshots: number;
  readonly total_gc_runs: number;
}

export interface WtlaneStatIncrement {
  readonly guard_blocks?: number;
  readonly fuse_blocks?: number;
  readonly auto_snapshots?: number;
  readonly manual_snapshots?: number;
  readonly snapshots_restored?: number;
  readonly gc_runs?: number;
  readonly orphans_reclaimed?: number;
  readonly ports_reclaimed?: number;
  readonly bytes_reclaimed?: number;
  /** Optional raw repoCommonDir; immediately hashed to 8-hex before storing (path never persisted). */
  readonly repoCommonDir?: string;
  readonly coldInstallDurationMs?: number;
  readonly now?: Date;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function getNoFollowFlag(): number {
  return typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
}

function sanitizeNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

export function createEmptyStatsCounters(): WtlaneStatsCounters {
  return {
    guard_blocks: 0,
    fuse_blocks: 0,
    auto_snapshots: 0,
    manual_snapshots: 0,
    snapshots_restored: 0,
    gc_runs: 0,
    orphans_reclaimed: 0,
    ports_reclaimed: 0,
    bytes_reclaimed: 0,
  };
}

export function createEmptyStatsStore(now = new Date()): WtlaneStatsStore {
  return {
    version: STATS_STORE_VERSION,
    total: createEmptyStatsCounters(),
    monthly: {},
    last_cold_install_ms: {},
    updated_at: now.toISOString(),
  };
}

function formatUtcMonth(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function hashRepoAnonymousId(repoCommonDir: string): string {
  return createHash("sha256").update(repoCommonDir).digest("hex").slice(0, 8);
}

async function assertSafeStatsFile(realStateDir: string, statsPath: string): Promise<void> {
  try {
    const st = await lstat(statsPath);
    if (st.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        statsPath,
        `Refusing to access stats store "${statsPath}": path is a symbolic link`,
      );
    }
    if (!st.isFile()) {
      throw new XdgPathSecurityError(
        statsPath,
        `Refusing to access stats store "${statsPath}": path is not a regular file`,
      );
    }
    const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
    if (expectedUid !== null && st.uid !== expectedUid) {
      throw new XdgPathSecurityError(
        statsPath,
        `Refusing to access stats store "${statsPath}": owner uid (${st.uid}) does not match current uid (${expectedUid})`,
      );
    }
    const realFile = await realpath(statsPath);
    if (path.dirname(realFile) !== realStateDir || path.basename(realFile) !== STATS_FILENAME) {
      throw new XdgPathSecurityError(
        statsPath,
        `Refusing to access stats store "${statsPath}": resolved path escapes "${realStateDir}"`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function assertSafeLockPath(lockPath: string): Promise<void> {
  try {
    const st = await lstat(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new XdgPathSecurityError(
        lockPath,
        `Refusing to use stats lock "${lockPath}": path is a symbolic link or not a regular file`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

function parseCounters(raw: unknown): WtlaneStatsCounters {
  const obj =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    guard_blocks: sanitizeNonNegativeInt(obj.guard_blocks),
    fuse_blocks: sanitizeNonNegativeInt(obj.fuse_blocks),
    auto_snapshots: sanitizeNonNegativeInt(obj.auto_snapshots),
    manual_snapshots: sanitizeNonNegativeInt(obj.manual_snapshots),
    snapshots_restored: sanitizeNonNegativeInt(obj.snapshots_restored),
    gc_runs: sanitizeNonNegativeInt(obj.gc_runs),
    orphans_reclaimed: sanitizeNonNegativeInt(obj.orphans_reclaimed),
    ports_reclaimed: sanitizeNonNegativeInt(obj.ports_reclaimed),
    bytes_reclaimed: sanitizeNonNegativeInt(obj.bytes_reclaimed),
  };
}

function parseStatsStore(raw: string): WtlaneStatsStore {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return createEmptyStatsStore();
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== STATS_STORE_VERSION) {
      return createEmptyStatsStore();
    }

    const monthly: Record<string, WtlaneMonthlyStats> = {};
    if (typeof obj.monthly === "object" && obj.monthly !== null && !Array.isArray(obj.monthly)) {
      for (const [monthKey, bucket] of Object.entries(obj.monthly as Record<string, unknown>)) {
        if (!/^\d{4}-\d{2}$/.test(monthKey)) {
          continue;
        }
        monthly[monthKey] = {
          month: monthKey,
          ...parseCounters(bucket),
        };
      }
    }

    const lastCold: Record<string, number> = {};
    if (
      typeof obj.last_cold_install_ms === "object" &&
      obj.last_cold_install_ms !== null &&
      !Array.isArray(obj.last_cold_install_ms)
    ) {
      for (const [repoHash, ms] of Object.entries(
        obj.last_cold_install_ms as Record<string, unknown>,
      )) {
        if (!/^[a-f0-9]{8}$/.test(repoHash)) {
          continue;
        }
        const safeMs = sanitizeNonNegativeInt(ms);
        if (safeMs > 0) {
          lastCold[repoHash] = safeMs;
        }
      }
    }

    return {
      version: STATS_STORE_VERSION,
      total: parseCounters(obj.total),
      monthly,
      last_cold_install_ms: lastCold,
      updated_at: typeof obj.updated_at === "string" ? obj.updated_at : new Date().toISOString(),
    };
  } catch {
    return createEmptyStatsStore();
  }
}

/**
 * Safely reads `$WTLANE_STATE_DIR/stats.json` using `lstat` + `O_NOFOLLOW` +
 * `realpath` verification. Throws `XdgPathSecurityError` on symlink tampering.
 */
export async function readWtlaneStats(options: StatePathOptions = {}): Promise<WtlaneStatsStore> {
  const stateDir = resolveStateDir(options);
  try {
    const dirSt = await lstat(stateDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw new XdgPathSecurityError(
        stateDir,
        `Refusing to read stats: state directory "${stateDir}" is a symbolic link or not a directory`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return createEmptyStatsStore();
    }
    throw error;
  }

  const realStateDir = await realpath(stateDir);
  const statsPath = path.join(realStateDir, STATS_FILENAME);
  await assertSafeStatsFile(realStateDir, statsPath);

  let raw: string;
  try {
    const handle = await open(statsPath, fsConstants.O_RDONLY | getNoFollowFlag());
    try {
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return createEmptyStatsStore();
    }
    if (isErrnoException(error) && error.code === "ELOOP") {
      throw new XdgPathSecurityError(
        statsPath,
        `Refusing to read stats store "${statsPath}": path is a symbolic link`,
      );
    }
    throw error;
  }

  return parseStatsStore(raw);
}

export interface RecordStatEventOptions extends StatePathOptions {
  /** Optional file-lock acquisition timeout in ms (e.g., short 250ms budget for hook deny paths). */
  readonly lockTimeoutMs?: number;
}

/**
 * Atomically increments local privacy-free usage counts in `$WTLANE_STATE_DIR/stats.json`
 * (`0o600`, anti-symlink, lock-serialized). Never stores credentials, tokens, or file paths.
 */
export async function recordWtlaneStatEvent(
  increment: WtlaneStatIncrement,
  options: RecordStatEventOptions = {},
): Promise<{ readonly store: WtlaneStatsStore; readonly summary: WtlaneStatsSummary }> {
  const realStateDir = await ensureStateDir(resolveStateDir(options));
  const statsPath = resolveStatsPath({ ...options, stateDir: realStateDir });
  const lockPath = resolveStatsLockPath({ ...options, stateDir: realStateDir });

  await assertSafeStatsFile(realStateDir, statsPath);
  await assertSafeLockPath(lockPath);

  const lockOpts =
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined;
  const updated = await withFileLock(
    lockPath,
    async () => {
      await assertSafeStatsFile(realStateDir, statsPath);
      const current = await readWtlaneStats({ ...options, stateDir: realStateDir });
      const now = increment.now ?? new Date();
      const monthKey = formatUtcMonth(now);

      const addCounters = (base: WtlaneStatsCounters): WtlaneStatsCounters => ({
        guard_blocks: base.guard_blocks + sanitizeNonNegativeInt(increment.guard_blocks),
        fuse_blocks: base.fuse_blocks + sanitizeNonNegativeInt(increment.fuse_blocks),
        auto_snapshots: base.auto_snapshots + sanitizeNonNegativeInt(increment.auto_snapshots),
        manual_snapshots:
          base.manual_snapshots + sanitizeNonNegativeInt(increment.manual_snapshots),
        snapshots_restored:
          base.snapshots_restored + sanitizeNonNegativeInt(increment.snapshots_restored),
        gc_runs: base.gc_runs + sanitizeNonNegativeInt(increment.gc_runs),
        orphans_reclaimed:
          base.orphans_reclaimed + sanitizeNonNegativeInt(increment.orphans_reclaimed),
        ports_reclaimed: base.ports_reclaimed + sanitizeNonNegativeInt(increment.ports_reclaimed),
        bytes_reclaimed: base.bytes_reclaimed + sanitizeNonNegativeInt(increment.bytes_reclaimed),
      });

      const existingBucket = current.monthly[monthKey] ?? {
        month: monthKey,
        ...createEmptyStatsCounters(),
      };
      const nextMonthlyMap: Record<string, WtlaneMonthlyStats> = {
        ...current.monthly,
        [monthKey]: {
          month: monthKey,
          ...addCounters(existingBucket),
        },
      };

      // Prune oldest monthly buckets beyond 12 months.
      const sortedMonths = Object.keys(nextMonthlyMap).sort();
      while (sortedMonths.length > MAX_MONTHLY_BUCKETS) {
        const oldest = sortedMonths.shift();
        if (oldest) {
          delete nextMonthlyMap[oldest];
        }
      }

      const nextCold: Record<string, number> = { ...current.last_cold_install_ms };
      if (
        increment.repoCommonDir &&
        increment.coldInstallDurationMs !== undefined &&
        increment.coldInstallDurationMs > 0
      ) {
        const repoHash = hashRepoAnonymousId(increment.repoCommonDir);
        nextCold[repoHash] = Math.round(increment.coldInstallDurationMs);
        const keys = Object.keys(nextCold);
        if (keys.length > MAX_COLD_INSTALL_REPOS) {
          const dropKey = keys[0];
          if (dropKey && dropKey !== repoHash) {
            delete nextCold[dropKey];
          }
        }
      }

      const nextStore: WtlaneStatsStore = {
        version: STATS_STORE_VERSION,
        total: addCounters(current.total),
        monthly: nextMonthlyMap,
        last_cold_install_ms: nextCold,
        updated_at: now.toISOString(),
      };

      await writeFileAtomic(statsPath, `${JSON.stringify(nextStore, null, 2)}\n`, { mode: 0o600 });
      return nextStore;
    },
    lockOpts,
  );

  return {
    store: updated,
    summary: summarizeWtlaneStats(updated, increment.now),
  };
}

/**
 * Projects `WtlaneStatsStore` into the privacy-free summary exposed by Control Tower
 * `GET /api/snapshot` (`stats`) and CLI micro-receipts.
 */
export function summarizeWtlaneStats(
  store: WtlaneStatsStore,
  now = new Date(),
): WtlaneStatsSummary {
  const currentMonth = formatUtcMonth(now);
  const bucket = store.monthly[currentMonth];

  return {
    guard_blocks_30d: bucket?.guard_blocks ?? 0,
    fuse_blocks_30d: bucket?.fuse_blocks ?? 0,
    auto_snapshots_30d: bucket?.auto_snapshots ?? 0,
    snapshots_restored_30d: bucket?.snapshots_restored ?? 0,
    orphans_reclaimed_30d: bucket?.orphans_reclaimed ?? 0,
    ports_reclaimed_30d: bucket?.ports_reclaimed ?? 0,
    bytes_reclaimed_30d: bucket?.bytes_reclaimed ?? 0,
    total_guard_blocks: store.total.guard_blocks,
    total_auto_snapshots: store.total.auto_snapshots,
    total_gc_runs: store.total.gc_runs,
  };
}

/**
 * Returns the last real measured cold install/bootstrap duration (in ms) for a repo,
 * or `null` when never measured locally. Never fabricates estimates.
 */
export async function getLastMeasuredColdInstallMs(
  repoCommonDir: string,
  options: StatePathOptions = {},
): Promise<number | null> {
  try {
    const store = await readWtlaneStats(options);
    const key = hashRepoAnonymousId(repoCommonDir);
    const val = store.last_cold_install_ms[key];
    return typeof val === "number" && val > 0 ? val : null;
  } catch {
    return null;
  }
}
