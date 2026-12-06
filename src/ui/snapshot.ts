import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import {
  type ArtifactStorage,
  type ConfigSource,
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  type StateDriverKind,
  WTLANE_CONFIG_FILENAME,
} from "../config/constants.js";
import { type GlobalConfig, loadGlobalConfig } from "../config/global-schema.js";
import { loadWtlaneConfig } from "../config/loader.js";
import { resolveEffectiveConfig } from "../config/resolver.js";
import type { ProxyConfig } from "../config/schema.js";
import {
  type CorrelatedLaneError,
  collectAndCorrelateLaneErrors,
  type ErrorLogSource,
} from "../core/error-correlator.js";
import { measurePgidRssBytesBatch } from "../core/pid-guard.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import type { ProcessMode } from "../core/process-ledger.js";
import {
  listManagedProcessesWithStatus,
  listWorkspaceLogCandidates,
} from "../core/process-manager.js";
import { readRegistry } from "../core/registry.js";
import type { ResourceMetadata, WorkspaceRegistryEntry } from "../core/registry-schema.js";
import {
  listWorkspaceSnapshotsReadOnly,
  type SnapshotSummaryItem,
  toSnapshotSummaryItems,
} from "../core/snapshot.js";
import {
  createEmptyStatsStore,
  readWtlaneStats,
  summarizeWtlaneStats,
  type WtlaneStatsSummary,
} from "../core/stats.js";
import {
  canonicalizePath,
  detectWorktree,
  type GitWorktreeEntry,
  GitWorktreeError,
  listGitWorktrees,
  type WorktreeInfo,
} from "../core/worktree.js";
import {
  createDefaultProxyManager,
  formatRouteUrl,
  type ProxyBackendKind,
  type ProxyContext,
  type ProxyManager,
  type ProxyProtocol,
  type ProxyTelemetryRecord,
  type ProxyTelemetrySnapshot,
  stripAnsiAndControlChars,
} from "../proxy/index.js";
import { redactTextLine } from "../utils/redact.js";
import { hasControlChars } from "../utils/terminal.js";
import {
  buildRepoKey,
  type ConfigPathOptions,
  resolveGlobalConfigPath,
  resolveRepoSidecarConfigPath,
  resolveStateDir,
  WORKSPACE_ID_PATTERN,
} from "../utils/xdg.js";
import { type PortProbeResult, probePorts } from "./probe.js";

export type ControlTowerLaneStatus = "active" | "stopped" | "orphaned";

export interface ControlTowerPortInfo {
  readonly service: string;
  readonly port: number;
  readonly listening: boolean;
  readonly latency_ms: number | null;
  readonly unmanaged?: boolean;
}

export interface ControlTowerProcessInfo {
  readonly procId: string;
  readonly pid: number;
  readonly pgid: number;
  readonly mode: ProcessMode;
  readonly commandDisplay: string;
  readonly startedAt: string;
  readonly alive: boolean;
  readonly rss_bytes: number | null;
}

export interface ControlTowerRouteInfo {
  readonly name: string;
  readonly service: string;
  readonly hostname: string;
  readonly path: string;
  readonly port: number;
  readonly proxy_mode: ProxyBackendKind;
  readonly url: string;
}

export interface ControlTowerStateSummary {
  readonly name: string;
  readonly driver: StateDriverKind;
  readonly summary: string;
  readonly database?: string;
  readonly schema?: string;
  readonly db?: number;
  readonly path?: string;
  readonly project_name?: string;
  readonly mode?: string;
  readonly strategy?: string;
}

export interface ControlTowerEditorTargets {
  readonly worktree_path: string;
  readonly repo_root: string;
}

export interface ControlTowerPrInfo {
  readonly number: number;
}

export interface ControlTowerLane {
  readonly workspace_id: string;
  readonly slug: string;
  readonly worktree_path: string;
  readonly repo_name: string;
  readonly repo_common_dir: string;
  readonly status: ControlTowerLaneStatus;
  readonly slot: number;
  readonly is_current: boolean;
  readonly is_primary: boolean;
  readonly branch: string | null;
  readonly config_source: ConfigSource | null;
  readonly artifact_storage: ArtifactStorage | null;
  readonly ports: readonly ControlTowerPortInfo[];
  readonly routes: readonly ControlTowerRouteInfo[];
  readonly states: readonly ControlTowerStateSummary[];
  readonly processes?: readonly ControlTowerProcessInfo[];
  readonly rss_bytes?: number;
  readonly idle_seconds?: number | null;
  readonly recent_errors?: readonly CorrelatedLaneError[];
  readonly snapshots?: readonly SnapshotSummaryItem[];
  readonly editor_targets?: ControlTowerEditorTargets | null;
  readonly pr?: ControlTowerPrInfo;
  readonly requests_60s: number;
  readonly primary_fuse_protected: boolean;
  readonly updated_at: string;
}

export interface ControlTowerRepoGroup {
  readonly repo_name: string;
  readonly repo_common_dir: string;
  readonly repo_root: string;
  readonly lanes: readonly ControlTowerLane[];
}

export interface ControlTowerSummary {
  readonly active_lanes: number;
  readonly stopped_lanes: number;
  readonly orphaned_lanes: number;
  readonly listening_ports: number;
  readonly total_requests_60s: number;
}

export interface ControlTowerProxyInfo {
  readonly backend: ProxyBackendKind;
  readonly running: boolean;
  readonly port: number;
  readonly uptime_ms: number | null;
  readonly telemetry_available: boolean;
}

export interface ControlTowerSnapshot {
  readonly collected_at: string;
  readonly scope: "all" | "repo";
  readonly current_repo_common_dir: string | null;
  readonly current_repo_name: string | null;
  readonly summary: ControlTowerSummary;
  readonly proxy: ControlTowerProxyInfo;
  readonly repos: readonly ControlTowerRepoGroup[];
  readonly lanes: readonly ControlTowerLane[];
  readonly recent_requests: readonly ProxyTelemetryRecord[];
  readonly stats?: WtlaneStatsSummary;
}

export interface ControlTowerSnapshotOptions {
  readonly cwd?: string;
  readonly repoOnly?: boolean;
  readonly repoCommonDir?: string;
  readonly probePorts?: boolean;
  readonly probeTimeoutMs?: number;
  readonly probeConcurrency?: number;
  readonly stateDir?: string;
  readonly configDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly proxyManager?: ProxyManager;
  readonly telemetrySnapshot?: ProxyTelemetrySnapshot | null;
  readonly proxyStatusOverride?: {
    readonly backend: ProxyBackendKind;
    readonly running: boolean;
    readonly port: number;
    readonly uptimeMs?: number | null;
  };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isExistingDirectory(targetPath: string): Promise<boolean> {
  try {
    const st = await stat(targetPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

function sanitizeSafeText(raw: string): string {
  return stripAnsiAndControlChars(sanitizeDiagnosticText(raw)).trim();
}

export function deriveRepoIdentity(
  repoCommonDir: string,
  gitWorktrees: readonly GitWorktreeEntry[] | null,
): { readonly repoName: string; readonly repoRoot: string } {
  const primaryEntry = gitWorktrees?.find((wt) => !wt.bare) ?? gitWorktrees?.[0];
  const base = path.basename(repoCommonDir);
  let repoRoot: string;
  if (primaryEntry) {
    repoRoot = primaryEntry.path;
  } else if (base === ".git") {
    repoRoot = path.dirname(repoCommonDir);
  } else {
    repoRoot = repoCommonDir;
  }

  let rawName: string;
  if (base === ".git") {
    rawName = path.basename(path.dirname(repoCommonDir));
  } else if (base.endsWith(".git") && base.length > 4) {
    rawName = base.slice(0, -4);
  } else {
    rawName = path.basename(repoRoot) || base;
  }

  const repoName = stripAnsiAndControlChars(rawName).trim() || "repo";
  return { repoName, repoRoot };
}

/**
 * Projects a registry `ResourceMetadata` entry into a strictly whitelisted,
 * credential-free state summary for control tower snapshots and UI rendering.
 * Never exposes database/Redis passwords, userinfo, or raw connection URIs.
 */
export function buildSanitizedStateSummary(
  name: string,
  meta: ResourceMetadata,
): ControlTowerStateSummary | null {
  const driver = meta.driver ?? meta.kind;
  if (!driver) {
    return null;
  }

  const safeName = sanitizeSafeText(name) || driver;

  if (driver === "postgres") {
    const database = meta.database ? sanitizeSafeText(meta.database) : undefined;
    const schema = meta.schema ? sanitizeSafeText(meta.schema) : undefined;
    const strategy = meta.strategy ? sanitizeSafeText(meta.strategy) : undefined;
    const mode = meta.mode ? sanitizeSafeText(meta.mode) : undefined;
    const target =
      database && schema
        ? `${database}/${schema}`
        : (database ?? schema ?? (meta.name ? sanitizeSafeText(meta.name) : safeName));
    return {
      name: safeName,
      driver: "postgres",
      summary: `pg:${target}`,
      ...(database ? { database } : {}),
      ...(schema ? { schema } : {}),
      ...(mode ? { mode } : {}),
      ...(strategy ? { strategy } : {}),
    };
  }

  if (driver === "redis") {
    const db = meta.db ?? meta.db_index;
    const mode = meta.mode ? sanitizeSafeText(meta.mode) : undefined;
    const strategy = meta.strategy ? sanitizeSafeText(meta.strategy) : undefined;
    return {
      name: safeName,
      driver: "redis",
      summary: db !== undefined ? `redis:db${db}` : `redis:${safeName}`,
      ...(db !== undefined ? { db } : {}),
      ...(mode ? { mode } : {}),
      ...(strategy ? { strategy } : {}),
    };
  }

  if (driver === "sqlite") {
    const filePath = meta.path ? sanitizeSafeText(meta.path) : undefined;
    const mode = meta.mode ? sanitizeSafeText(meta.mode) : undefined;
    const strategy = meta.strategy ? sanitizeSafeText(meta.strategy) : undefined;
    const shortTarget = filePath ? path.basename(filePath) : safeName;
    return {
      name: safeName,
      driver: "sqlite",
      summary: `sqlite:${shortTarget}`,
      ...(filePath ? { path: filePath } : {}),
      ...(mode ? { mode } : {}),
      ...(strategy ? { strategy } : {}),
    };
  }

  // docker-compose
  const projectName = meta.project_name ? sanitizeSafeText(meta.project_name) : undefined;
  return {
    name: safeName,
    driver: "docker-compose",
    summary: `compose:${projectName ?? safeName}`,
    ...(projectName ? { project_name: projectName } : {}),
  };
}

interface LaneConfigInfo {
  readonly protectMainDb: boolean;
  readonly proxyPort: number;
}

const STATUS_SORT_ORDER: Readonly<Record<ControlTowerLaneStatus, number>> = {
  active: 0,
  stopped: 1,
  orphaned: 2,
};

/**
 * Strictly read-only aggregator that inspects `registry.json`, live git
 * worktrees, TCP port listeners, and built-in proxy telemetry without mutating
 * disk state or starting any background daemon.
 */
export async function collectControlTowerSnapshot(
  options: ControlTowerSnapshotOptions = {},
): Promise<ControlTowerSnapshot> {
  const hostEnv = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const repoOnly = Boolean(options.repoOnly);
  const shouldProbePorts = options.probePorts !== false;
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();

  const effectiveStateDir = resolveStateDir({
    stateDir: options.stateDir,
    env: hostEnv,
    homeDir: options.homeDir,
  });
  const configPathOpts: ConfigPathOptions = {
    env: hostEnv,
    ...(options.configDir ? { configDir: options.configDir } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  };
  const proxyCtx: ProxyContext = {
    stateDir: effectiveStateDir,
    env: hostEnv,
    cwd,
  };

  let currentWorktree: WorktreeInfo | null = null;
  try {
    currentWorktree = await detectWorktree(cwd);
  } catch (error) {
    if (repoOnly) {
      throw error;
    }
    if (!(error instanceof GitWorktreeError && error.code === "NOT_A_GIT_REPO")) {
      // Non-fatal in global mode if cwd is missing or unreadable; proceed globally.
      currentWorktree = null;
    }
  }

  let globalConfig: GlobalConfig | undefined;
  try {
    globalConfig = (await loadGlobalConfig(resolveGlobalConfigPath(configPathOpts))).config;
  } catch {
    globalConfig = undefined;
  }

  // Resolve effective proxy configuration passively (read-only).
  let effectiveProxyConfig: ProxyConfig = globalConfig?.proxy ?? {
    mode: DEFAULT_PROXY_MODE,
    port: DEFAULT_PROXY_PORT,
    domain: DEFAULT_PROXY_DOMAIN,
  };
  if (currentWorktree) {
    try {
      const resolved = await resolveEffectiveConfig(currentWorktree, configPathOpts);
      effectiveProxyConfig = resolved.config.proxy;
    } catch {
      // Keep global/default proxy config when repo config fails to load.
    }
  }

  const [registry, proxyStatus, statsStore] = await Promise.all([
    readRegistry({ stateDir: effectiveStateDir, env: hostEnv }),
    options.proxyStatusOverride
      ? Promise.resolve({
          backend: options.proxyStatusOverride.backend,
          running: options.proxyStatusOverride.running,
          port: options.proxyStatusOverride.port,
          uptimeMs: options.proxyStatusOverride.uptimeMs ?? undefined,
        })
      : proxyManager.status(effectiveProxyConfig, proxyCtx),
    readWtlaneStats({ stateDir: effectiveStateDir, env: hostEnv }).catch(() =>
      createEmptyStatsStore(),
    ),
  ]);

  const rawTelemetry =
    options.telemetrySnapshot !== undefined
      ? options.telemetrySnapshot
      : (proxyStatus.backend === "builtin" || proxyStatus.backend === "portless") &&
          proxyStatus.running
        ? await proxyManager.builtin.getTelemetry(proxyCtx)
        : null;

  const telemetryAvailable = rawTelemetry !== null;

  const allEntries = Object.values(registry.workspaces);
  const explicitRepoFilter = options.repoCommonDir;
  const scopedEntries = explicitRepoFilter
    ? allEntries.filter((entry) => entry.repo_common_dir === explicitRepoFilter)
    : repoOnly
      ? allEntries.filter((entry) => entry.repo_common_dir === currentWorktree?.gitCommonDir)
      : allEntries;

  // Cache `git worktree list --porcelain` per repo_common_dir.
  const repoWorktreesCache = new Map<string, readonly GitWorktreeEntry[] | null>();
  async function getLiveGitWorktrees(
    entry: WorkspaceRegistryEntry,
  ): Promise<readonly GitWorktreeEntry[] | null> {
    if (repoWorktreesCache.has(entry.repo_common_dir)) {
      return repoWorktreesCache.get(entry.repo_common_dir) ?? null;
    }

    if (currentWorktree && entry.repo_common_dir === currentWorktree.gitCommonDir) {
      repoWorktreesCache.set(entry.repo_common_dir, currentWorktree.worktrees);
      return currentWorktree.worktrees;
    }

    const probeDirs = [
      entry.worktree_path,
      path.dirname(entry.repo_common_dir),
      entry.repo_common_dir,
    ];
    for (const dir of probeDirs) {
      if (await pathExists(dir)) {
        try {
          const list = await listGitWorktrees(dir);
          repoWorktreesCache.set(entry.repo_common_dir, list);
          return list;
        } catch {
          // Try next probe directory.
        }
      }
    }

    repoWorktreesCache.set(entry.repo_common_dir, null);
    return null;
  }

  // Read-only cache for `protect_main_db` and `proxy.port` per worktree/repo.
  const laneConfigCache = new Map<string, LaneConfigInfo>();
  async function getLaneConfigInfo(
    entry: WorkspaceRegistryEntry,
    repoRoot: string,
    pathPresent: boolean,
  ): Promise<LaneConfigInfo> {
    const worktreeConfigPath = path.join(entry.worktree_path, WTLANE_CONFIG_FILENAME);
    if (pathPresent && (await pathExists(worktreeConfigPath))) {
      const cached = laneConfigCache.get(worktreeConfigPath);
      if (cached) {
        return cached;
      }
      try {
        const cfg = await loadWtlaneConfig(worktreeConfigPath, globalConfig);
        const info: LaneConfigInfo = {
          protectMainDb: cfg.env.protect_main_db !== false,
          proxyPort: cfg.proxy.port,
        };
        laneConfigCache.set(worktreeConfigPath, info);
        return info;
      } catch {
        // Fall through to repo/sidecar lookup.
      }
    }

    const repoCacheKey = `repo:${entry.repo_common_dir}`;
    const cachedRepo = laneConfigCache.get(repoCacheKey);
    if (cachedRepo) {
      return cachedRepo;
    }

    const primaryConfigPath = path.join(repoRoot, WTLANE_CONFIG_FILENAME);
    if (await pathExists(primaryConfigPath)) {
      try {
        const cfg = await loadWtlaneConfig(primaryConfigPath, globalConfig);
        const info: LaneConfigInfo = {
          protectMainDb: cfg.env.protect_main_db !== false,
          proxyPort: cfg.proxy.port,
        };
        laneConfigCache.set(repoCacheKey, info);
        return info;
      } catch {
        // Fall through to sidecar lookup.
      }
    }

    try {
      const repoKey = buildRepoKey(entry.repo_common_dir);
      const sidecarPath = resolveRepoSidecarConfigPath(repoKey, configPathOpts);
      if (await pathExists(sidecarPath)) {
        const cfg = await loadWtlaneConfig(sidecarPath, globalConfig);
        const info: LaneConfigInfo = {
          protectMainDb: cfg.env.protect_main_db !== false,
          proxyPort: cfg.proxy.port,
        };
        laneConfigCache.set(repoCacheKey, info);
        return info;
      }
    } catch {
      // Ignore invalid repo key or unreadable sidecar.
    }

    const fallback: LaneConfigInfo = {
      protectMainDb: true,
      proxyPort: globalConfig?.proxy.port ?? DEFAULT_PROXY_PORT,
    };
    laneConfigCache.set(repoCacheKey, fallback);
    return fallback;
  }

  // Batch-probe all allocated ports across scoped lanes with bounded concurrency.
  const allPortsToProbe: number[] = [];
  if (shouldProbePorts) {
    for (const entry of scopedEntries) {
      for (const port of Object.values(entry.ports)) {
        allPortsToProbe.push(port);
      }
    }
  }

  const probeMap = new Map<number, PortProbeResult>();
  if (shouldProbePorts && allPortsToProbe.length > 0) {
    const probeResults = await probePorts(allPortsToProbe, {
      timeoutMs: options.probeTimeoutMs,
      concurrency: options.probeConcurrency,
    });
    for (const res of probeResults) {
      probeMap.set(res.port, res);
    }
  }

  // Pre-collect managed processes for all scoped lanes and batch-measure RSS in ONE OS scan
  // (single `/proc` scan on Linux or single `ps -ax` on macOS) to avoid N-process spawn storms.
  const trackedProcsEntries = await Promise.all(
    scopedEntries.map(async (entry) => {
      const procs = await listManagedProcessesWithStatus(entry.workspace_id, {
        stateDir: effectiveStateDir,
        env: hostEnv,
      });
      return [entry.workspace_id, procs] as const;
    }),
  );
  const trackedProcsByWs = new Map(trackedProcsEntries);
  const alivePgids = new Set<number>();
  for (const [, procs] of trackedProcsEntries) {
    for (const proc of procs) {
      if (proc.alive && Number.isSafeInteger(proc.entry.pgid) && proc.entry.pgid > 1) {
        alivePgids.add(proc.entry.pgid);
      }
    }
  }
  const rssByPgid = await measurePgidRssBytesBatch(Array.from(alivePgids)).catch(
    () => new Map<number, number>(),
  );

  const repoBuckets = new Map<
    string,
    {
      readonly repo_name: string;
      readonly repo_common_dir: string;
      readonly repo_root: string;
      readonly lanes: ControlTowerLane[];
    }
  >();

  for (const entry of scopedEntries) {
    const [pathPresent, worktreeIsDir, canonicalWorktreePath, gitWorktrees] = await Promise.all([
      pathExists(entry.worktree_path),
      isExistingDirectory(entry.worktree_path),
      canonicalizePath(entry.worktree_path),
      getLiveGitWorktrees(entry),
    ]);

    const matchedGitWt = gitWorktrees?.find((wt) => wt.path === canonicalWorktreePath) ?? null;

    let status: ControlTowerLaneStatus;
    if (!pathPresent) {
      status = "orphaned";
    } else if (gitWorktrees !== null && (!matchedGitWt || matchedGitWt.prunable)) {
      status = "orphaned";
    } else if (entry.state === "stopped") {
      status = "stopped";
    } else {
      status = "active";
    }

    const { repoName, repoRoot } = deriveRepoIdentity(entry.repo_common_dir, gitWorktrees);
    const [canonicalRepoRoot, repoRootIsDir] = await Promise.all([
      canonicalizePath(repoRoot),
      isExistingDirectory(repoRoot),
    ]);
    const isPrimary = canonicalWorktreePath === canonicalRepoRoot;
    const isCurrent =
      currentWorktree !== null && entry.workspace_id === currentWorktree.workspaceId;

    const laneConfig = await getLaneConfigInfo(entry, repoRoot, pathPresent);
    const nowMs = Date.now();
    const isValidWsId = WORKSPACE_ID_PATTERN.test(entry.workspace_id);

    const trackedProcs = trackedProcsByWs.get(entry.workspace_id) ?? [];
    const [logCandidates, rawSnapshots] = await Promise.all([
      isValidWsId
        ? listWorkspaceLogCandidates(entry.workspace_id, {
            stateDir: effectiveStateDir,
            env: hostEnv,
          }).catch(() => [])
        : Promise.resolve([]),
      isValidWsId
        ? listWorkspaceSnapshotsReadOnly(entry.workspace_id, {
            stateDir: effectiveStateDir,
            env: hostEnv,
          }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const processes: ControlTowerProcessInfo[] = trackedProcs.map((item) => ({
      procId: item.entry.proc_id,
      pid: item.entry.pid,
      pgid: item.entry.pgid,
      mode: item.entry.mode,
      commandDisplay: sanitizeSafeText(item.entry.command_display),
      startedAt: item.entry.started_at,
      alive: item.alive,
      rss_bytes: item.alive ? (rssByPgid.get(item.entry.pgid) ?? null) : null,
    }));
    const hasAliveManagedProcess = processes.some((p) => p.alive);
    const laneRssBytes = processes.reduce(
      (sum, p) =>
        sum + (p.alive && typeof p.rss_bytes === "number" && p.rss_bytes > 0 ? p.rss_bytes : 0),
      0,
    );

    const laneTelemetryRecords = (rawTelemetry?.recent ?? []).filter((rec) =>
      rec.workspace_id.length > 0
        ? rec.workspace_id === entry.workspace_id
        : rec.slug === entry.slug,
    );

    const logSources: ErrorLogSource[] = logCandidates.map((c) => ({
      proc_id: c.procId,
      command_display: redactTextLine(c.commandDisplay ?? "(exited process)"),
      alive: c.alive,
      log_path: c.logPath,
      ...(c.startedAt ? { started_at: c.startedAt } : {}),
      mtime_ms: c.mtimeMs,
    }));
    const correlatedRes =
      laneTelemetryRecords.some((r) => r.status >= 500) || logSources.length > 0
        ? await collectAndCorrelateLaneErrors({
            telemetryRecords: laneTelemetryRecords,
            logSources,
            nowMs,
            windowSec: 300,
            limit: 5,
          }).catch(() => ({
            correlated_errors: [] as readonly CorrelatedLaneError[],
            next_tool_hints: [],
          }))
        : { correlated_errors: [] as readonly CorrelatedLaneError[], next_tool_hints: [] };

    let lastActivityMs = Date.parse(entry.updated_at);
    if (!Number.isFinite(lastActivityMs)) {
      lastActivityMs = 0;
    }
    for (const rec of laneTelemetryRecords) {
      const tsMs = Date.parse(rec.ts);
      if (Number.isFinite(tsMs) && tsMs > lastActivityMs) {
        lastActivityMs = tsMs;
      }
    }
    for (const c of logCandidates) {
      if (
        typeof c.mtimeMs === "number" &&
        Number.isFinite(c.mtimeMs) &&
        c.mtimeMs > lastActivityMs
      ) {
        lastActivityMs = c.mtimeMs;
      }
    }
    const idleSeconds =
      lastActivityMs > 0 ? Math.max(0, Math.floor((nowMs - lastActivityMs) / 1_000)) : null;

    const editorTargets: ControlTowerEditorTargets | null =
      status !== "orphaned" &&
      worktreeIsDir &&
      repoRootIsDir &&
      path.isAbsolute(canonicalWorktreePath) &&
      path.isAbsolute(canonicalRepoRoot) &&
      !hasControlChars(canonicalWorktreePath) &&
      !hasControlChars(canonicalRepoRoot)
        ? { worktree_path: canonicalWorktreePath, repo_root: canonicalRepoRoot }
        : null;

    const prMatch = matchedGitWt?.branch
      ? /^wtlane-pr-([1-9]\d*)$/.exec(matchedGitWt.branch)
      : null;
    const prInfo: ControlTowerPrInfo | undefined = prMatch?.[1]
      ? { number: Number.parseInt(prMatch[1], 10) }
      : undefined;

    const ports: ControlTowerPortInfo[] = Object.entries(entry.ports)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([service, port]) => {
        const probed = shouldProbePorts ? probeMap.get(port) : undefined;
        const listening = probed?.listening ?? false;
        return {
          service,
          port,
          listening,
          latency_ms: probed?.latency_ms ?? null,
          ...(listening && !hasAliveManagedProcess ? { unmanaged: true } : {}),
        };
      });

    const routes: ControlTowerRouteInfo[] = Object.entries(entry.routes)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, route]) => {
        const protocol: ProxyProtocol =
          route.proxy_mode === "off" ? "http" : (route.protocol ?? "http");
        const effectivePort =
          route.proxy_mode === "off" ? route.port : (route.proxy_port ?? laneConfig.proxyPort);
        const hostname = route.proxy_mode === "off" ? "127.0.0.1" : route.host;
        const url = formatRouteUrl(protocol, hostname, effectivePort, route.path);
        return {
          name,
          service: route.service,
          hostname,
          path: route.path,
          port: route.port,
          proxy_mode: route.proxy_mode,
          url,
        };
      });

    const states: ControlTowerStateSummary[] = [];
    for (const [resName, resMeta] of Object.entries(entry.resources).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const summary = buildSanitizedStateSummary(resName, resMeta);
      if (summary) {
        states.push(summary);
      }
    }

    const countsMap = rawTelemetry?.per_lane_counts_60s;
    const requests60s = countsMap
      ? Object.hasOwn(countsMap, entry.workspace_id)
        ? (countsMap[entry.workspace_id] ?? 0)
        : Object.hasOwn(countsMap, entry.slug)
          ? (countsMap[entry.slug] ?? 0)
          : 0
      : 0;

    const lane: ControlTowerLane = {
      workspace_id: entry.workspace_id,
      slug: entry.slug,
      worktree_path: entry.worktree_path,
      repo_name: repoName,
      repo_common_dir: entry.repo_common_dir,
      status,
      slot: entry.slot,
      is_current: isCurrent,
      is_primary: isPrimary,
      branch: matchedGitWt?.branch ?? null,
      config_source: entry.config_source ?? null,
      artifact_storage: entry.artifact_storage ?? null,
      ports,
      routes,
      states,
      processes,
      rss_bytes: laneRssBytes,
      idle_seconds: idleSeconds,
      recent_errors: correlatedRes.correlated_errors,
      snapshots: toSnapshotSummaryItems(rawSnapshots),
      editor_targets: editorTargets,
      ...(prInfo ? { pr: prInfo } : {}),
      requests_60s: requests60s,
      primary_fuse_protected: laneConfig.protectMainDb,
      updated_at: entry.updated_at,
    };

    const existingBucket = repoBuckets.get(entry.repo_common_dir);
    if (existingBucket) {
      existingBucket.lanes.push(lane);
    } else {
      repoBuckets.set(entry.repo_common_dir, {
        repo_name: repoName,
        repo_common_dir: entry.repo_common_dir,
        repo_root: repoRoot,
        lanes: [lane],
      });
    }
  }

  const repos: ControlTowerRepoGroup[] = Array.from(repoBuckets.values())
    .sort(
      (a, b) =>
        a.repo_name.localeCompare(b.repo_name) ||
        a.repo_common_dir.localeCompare(b.repo_common_dir),
    )
    .map((group) => {
      const sortedLanes = [...group.lanes].sort(
        (a, b) =>
          STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status] ||
          Number(b.is_current) - Number(a.is_current) ||
          a.slug.localeCompare(b.slug),
      );
      return {
        repo_name: group.repo_name,
        repo_common_dir: group.repo_common_dir,
        repo_root: group.repo_root,
        lanes: sortedLanes,
      };
    });

  const lanes: ControlTowerLane[] = repos.flatMap((group) => group.lanes);

  let activeLanes = 0;
  let stoppedLanes = 0;
  let orphanedLanes = 0;
  let listeningPorts = 0;
  let scopedRequests60s = 0;

  for (const lane of lanes) {
    if (lane.status === "active") {
      activeLanes += 1;
    } else if (lane.status === "stopped") {
      stoppedLanes += 1;
    } else {
      orphanedLanes += 1;
    }
    for (const portInfo of lane.ports) {
      if (portInfo.listening) {
        listeningPorts += 1;
      }
    }
    scopedRequests60s += lane.requests_60s;
  }

  let recentRequests: readonly ProxyTelemetryRecord[] = [];
  let totalRequests60s = 0;

  if (rawTelemetry) {
    if (repoOnly || explicitRepoFilter) {
      const scopedWorkspaceIds = new Set(lanes.map((lane) => lane.workspace_id));
      const scopedSlugs = new Set(lanes.map((lane) => lane.slug));
      recentRequests = rawTelemetry.recent.filter((rec) =>
        rec.workspace_id.length > 0
          ? scopedWorkspaceIds.has(rec.workspace_id)
          : scopedSlugs.has(rec.slug),
      );
      totalRequests60s = scopedRequests60s;
    } else {
      recentRequests = rawTelemetry.recent;
      totalRequests60s = rawTelemetry.total_requests_60s;
    }
  }

  const currentRepoIdentity = currentWorktree
    ? deriveRepoIdentity(currentWorktree.gitCommonDir, currentWorktree.worktrees)
    : null;

  return {
    collected_at: new Date().toISOString(),
    scope: repoOnly || explicitRepoFilter ? "repo" : "all",
    current_repo_common_dir: currentWorktree?.gitCommonDir ?? null,
    current_repo_name: currentRepoIdentity?.repoName ?? null,
    summary: {
      active_lanes: activeLanes,
      stopped_lanes: stoppedLanes,
      orphaned_lanes: orphanedLanes,
      listening_ports: listeningPorts,
      total_requests_60s: totalRequests60s,
    },
    proxy: {
      backend: proxyStatus.backend,
      running: proxyStatus.running,
      port: proxyStatus.port,
      uptime_ms: proxyStatus.uptimeMs ?? null,
      telemetry_available: telemetryAvailable,
    },
    repos,
    lanes,
    recent_requests: recentRequests,
    stats: summarizeWtlaneStats(statsStore),
  };
}
