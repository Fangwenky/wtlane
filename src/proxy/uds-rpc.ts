import { type FSWatcher, watch } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {
  type CorrelatedLaneError,
  collectAndCorrelateLaneErrors,
  DEFAULT_ERROR_LOOKBACK_SEC,
  DEFAULT_RECENT_ERRORS_LIMIT,
  type ErrorLogSource,
  filterErrorLogLines,
  MAX_RECENT_ERRORS_LIMIT,
} from "../core/error-correlator.js";
import { readTailLines } from "../core/log-rotator.js";
import {
  isTrackedProcessAlive,
  measurePgidRssBytes,
  type ProcessIdentityRecord,
} from "../core/pid-guard.js";
import type { Registry, WorkspaceRegistryEntry } from "../core/registry-schema.js";
import { hasInlineSecretInCommandArgs, redactText, redactTextLine } from "../utils/redact.js";
import {
  assertValidProcId,
  assertValidWorkspaceId,
  PROC_ID_PATTERN,
  resolveProxySockPath,
  resolveRegistryPath,
  verifyExistingWorkspaceSubdir,
  WORKSPACE_ID_PATTERN,
  WORKSPACE_LOGS_DIRNAME,
  WORKSPACE_PROCS_DIRNAME,
} from "../utils/xdg.js";
import type { ProxyTelemetryRecord, ProxyTelemetrySnapshot } from "./telemetry.js";

export const UDS_RPC_VERSION = "1" as const;
export const UDS_RPC_VERSION_HEADER = "x-wtlane-rpc-version" as const;
export const DEFAULT_UDS_RPC_TIMEOUT_MS = 300;
export const DEFAULT_PORT_PROBE_CACHE_TTL_MS = 1_500;
export const DEFAULT_FS_WATCH_DEBOUNCE_MS = 100;
export const DEFAULT_NO_WATCH_REGISTRY_TTL_MS = 1_000;
export const MAX_UDS_RPC_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface UdsSocketVerificationResult {
  readonly ok: boolean;
  readonly reason?: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Verifies UDS socket security before any client connects:
 * 1. `stateDir` exists, is not a symlink, is a directory, owned by current UID,
 *    and has no group/other permissions (`mode & 0o077 === 0` on POSIX).
 * 2. `sockPath` exists, is not a symlink, is a Unix domain socket, owned by
 *    current UID, and has strict `0o600` mode.
 * 3. `realpath(dirname(sockPath)) === realpath(stateDir)` (anti-symlink escape).
 */
export async function verifySecureUdsSocket(
  stateDir: string,
  sockPath: string,
): Promise<UdsSocketVerificationResult> {
  const resolvedDir = path.resolve(stateDir);
  const resolvedSock = path.resolve(sockPath);

  try {
    const dirStat = await lstat(resolvedDir);
    if (dirStat.isSymbolicLink()) {
      return { ok: false, reason: `State directory "${resolvedDir}" is a symbolic link` };
    }
    if (!dirStat.isDirectory()) {
      return { ok: false, reason: `State directory "${resolvedDir}" is not a directory` };
    }

    const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
    if (expectedUid !== null && dirStat.uid !== expectedUid) {
      return {
        ok: false,
        reason: `State directory "${resolvedDir}" uid (${dirStat.uid}) does not match current uid (${expectedUid})`,
      };
    }
    if (process.platform !== "win32" && (dirStat.mode & 0o077) !== 0) {
      return {
        ok: false,
        reason: `State directory "${resolvedDir}" permissions (0o${(dirStat.mode & 0o777).toString(8)}) are too permissive; expected 0o700`,
      };
    }

    const sockStat = await lstat(resolvedSock);
    if (sockStat.isSymbolicLink()) {
      return { ok: false, reason: `Control socket "${resolvedSock}" is a symbolic link` };
    }
    if (!sockStat.isSocket()) {
      return { ok: false, reason: `Control socket "${resolvedSock}" is not a Unix domain socket` };
    }
    if (expectedUid !== null && sockStat.uid !== expectedUid) {
      return {
        ok: false,
        reason: `Control socket "${resolvedSock}" uid (${sockStat.uid}) does not match current uid (${expectedUid})`,
      };
    }
    if (process.platform !== "win32" && (sockStat.mode & 0o777) !== 0o600) {
      return {
        ok: false,
        reason: `Control socket "${resolvedSock}" permissions (0o${(sockStat.mode & 0o777).toString(8)}) must be strictly 0o600`,
      };
    }

    const [realDir, realSockParent] = await Promise.all([
      realpath(resolvedDir),
      realpath(path.dirname(resolvedSock)),
    ]);
    if (realSockParent !== realDir) {
      return {
        ok: false,
        reason: `Control socket "${resolvedSock}" parent escapes state directory "${realDir}"`,
      };
    }

    // Walk canonical ancestors of stateDir to guard against untrusted writable
    // parent directories (e.g., world-writable without sticky bit or foreign owner)
    // that could allow another local user to swap stateDir with a symlink.
    if (process.platform !== "win32" && expectedUid !== null) {
      let ancestor = path.dirname(realDir);
      const seen = new Set<string>();
      while (ancestor && !seen.has(ancestor)) {
        seen.add(ancestor);
        const ancStat = await lstat(ancestor);
        const ownedBySelfOrRoot = ancStat.uid === expectedUid || ancStat.uid === 0;
        const isWorldWritable = (ancStat.mode & 0o002) !== 0;
        const hasStickyBit = (ancStat.mode & 0o1000) !== 0;
        if (!ownedBySelfOrRoot && !hasStickyBit) {
          return {
            ok: false,
            reason: `Ancestor directory "${ancestor}" uid (${ancStat.uid}) is neither current uid (${expectedUid}) nor root`,
          };
        }
        if (isWorldWritable && !hasStickyBit) {
          return {
            ok: false,
            reason: `Ancestor directory "${ancestor}" is world-writable without sticky bit (mode 0o${(ancStat.mode & 0o7777).toString(8)})`,
          };
        }
        const next = path.dirname(ancestor);
        if (next === ancestor) {
          break;
        }
        ancestor = next;
      }
    }

    return { ok: true };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { ok: false, reason: "Control socket does not exist" };
    }
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Lightweight zero-`zod` reader for `registry.json` used inside `proxy-daemon.js`
 * so the resident daemon never loads `zod` (~15-20 MB RSS savings).
 */
export async function readRegistryLite(stateDir: string): Promise<Registry> {
  const registryPath = resolveRegistryPath({ stateDir });
  let content: string;
  try {
    content = await readFile(registryPath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return {
        version: 1,
        workspaces: {},
        updated_at: new Date().toISOString(),
      };
    }
    throw error;
  }

  const parsed: unknown = JSON.parse(content);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as Record<string, unknown>).version !== 1 ||
    typeof (parsed as Record<string, unknown>).workspaces !== "object" ||
    (parsed as Record<string, unknown>).workspaces === null ||
    Array.isArray((parsed as Record<string, unknown>).workspaces)
  ) {
    throw new Error(`Invalid registry structure in ${registryPath}`);
  }

  const obj = parsed as {
    version: 1;
    workspaces: Record<string, unknown>;
    updated_at?: string;
  };
  const sanitizedWorkspaces: Record<string, WorkspaceRegistryEntry> = {};
  for (const [key, rawEntry] of Object.entries(obj.workspaces)) {
    if (
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype" ||
      typeof rawEntry !== "object" ||
      rawEntry === null ||
      Array.isArray(rawEntry)
    ) {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    if (
      typeof entry.workspace_id !== "string" ||
      !WORKSPACE_ID_PATTERN.test(entry.workspace_id) ||
      typeof entry.worktree_path !== "string" ||
      entry.worktree_path.length === 0 ||
      /[\0\r\n]/.test(entry.worktree_path) ||
      typeof entry.slug !== "string" ||
      typeof entry.repo_common_dir !== "string" ||
      entry.repo_common_dir.length === 0 ||
      /[\0\r\n]/.test(entry.repo_common_dir) ||
      typeof entry.slot !== "number" ||
      !Number.isInteger(entry.slot) ||
      typeof entry.ports !== "object" ||
      entry.ports === null ||
      Array.isArray(entry.ports)
    ) {
      continue;
    }
    Object.defineProperty(sanitizedWorkspaces, key, {
      value: rawEntry as WorkspaceRegistryEntry,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return {
    version: 1,
    workspaces: sanitizedWorkspaces,
    updated_at: typeof obj.updated_at === "string" ? obj.updated_at : new Date().toISOString(),
  };
}

interface LiteProcessEntry extends ProcessIdentityRecord {
  readonly proc_id: string;
  readonly workspace_id: string;
  readonly command_display: string;
  readonly cwd: string;
  readonly mode: "foreground" | "daemon";
  readonly log_path: string;
  readonly restartable: boolean;
}

function isValidRestartSpecLite(spec: unknown): boolean {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    return false;
  }
  const obj = spec as Record<string, unknown>;
  if (typeof obj.executable !== "string" || obj.executable.length === 0) {
    return false;
  }
  if (!Array.isArray(obj.args) || !obj.args.every((arg) => typeof arg === "string")) {
    return false;
  }
  if (hasInlineSecretInCommandArgs(obj.executable, obj.args)) {
    return false;
  }
  return true;
}

async function listWorkspaceProcessEntriesLite(
  stateDir: string,
  workspaceId: string,
): Promise<LiteProcessEntry[]> {
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    return [];
  }
  const realProcsDir = await verifyExistingWorkspaceSubdir(workspaceId, WORKSPACE_PROCS_DIRNAME, {
    stateDir,
  }).catch(() => null);
  if (!realProcsDir) {
    return [];
  }

  let files: string[];
  try {
    files = await readdir(realProcsDir);
  } catch {
    return [];
  }

  const entries: LiteProcessEntry[] = [];
  for (const fileName of files) {
    if (!fileName.endsWith(".json") || fileName.startsWith(".")) {
      continue;
    }
    const procId = fileName.slice(0, -".json".length);
    if (!PROC_ID_PATTERN.test(procId)) {
      continue;
    }
    const fullPath = path.join(realProcsDir, fileName);
    try {
      const st = await lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        continue;
      }
      const raw = await readFile(fullPath, "utf8");
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (
        obj.version !== 1 ||
        obj.workspace_id !== workspaceId ||
        obj.proc_id !== procId ||
        typeof obj.pid !== "number" ||
        typeof obj.pgid !== "number" ||
        (obj.platform !== "linux" && obj.platform !== "darwin") ||
        typeof obj.command_fingerprint !== "string" ||
        typeof obj.command_display !== "string" ||
        typeof obj.cwd !== "string" ||
        (obj.mode !== "foreground" && obj.mode !== "daemon") ||
        typeof obj.log_path !== "string" ||
        typeof obj.started_at !== "string"
      ) {
        continue;
      }
      entries.push({
        proc_id: obj.proc_id,
        workspace_id: obj.workspace_id,
        pid: obj.pid,
        pgid: obj.pgid,
        platform: obj.platform,
        ...(typeof obj.boot_id === "string" ? { boot_id: obj.boot_id } : {}),
        ...(typeof obj.start_ticks === "string" ? { start_ticks: obj.start_ticks } : {}),
        ...(typeof obj.lstart_utc === "string" ? { lstart_utc: obj.lstart_utc } : {}),
        command_fingerprint: obj.command_fingerprint,
        command_display: redactTextLine(obj.command_display),
        cwd: obj.cwd,
        mode: obj.mode,
        log_path: obj.log_path,
        started_at: obj.started_at,
        restartable: obj.restartable !== false && isValidRestartSpecLite(obj.restart_spec),
      });
    } catch {
      // Skip invalid or racing ledger files.
    }
  }

  entries.sort(
    (a, b) => b.started_at.localeCompare(a.started_at) || a.proc_id.localeCompare(b.proc_id),
  );
  return entries;
}

function probeSingleTcpListening(port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const tryHost = (host: string, family: 4 | 6, fallback?: () => void): void => {
      const socket = net.createConnection({ host, port, family });
      let settled = false;
      const done = (listening: boolean): void => {
        if (!settled) {
          settled = true;
          socket.destroy();
          resolve(listening);
        }
      };
      socket.setTimeout(timeoutMs);
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(false));
      socket.once("error", () => {
        if (!settled) {
          settled = true;
          socket.destroy();
          if (fallback) {
            fallback();
          } else {
            resolve(false);
          }
        }
      });
    };
    tryHost("127.0.0.1", 4, () => tryHost("::1", 6));
  });
}

export interface RpcStatusWorkspace {
  readonly workspace_id: string;
  readonly repo_common_dir: string;
  readonly slug: string;
  readonly path: string;
  readonly state: "active" | "stopped";
  readonly slot: number;
  readonly ports: Record<string, number>;
  readonly listening_ports: Record<string, boolean>;
  readonly routes: WorkspaceRegistryEntry["routes"];
  readonly updated_at: string;
}

export interface RpcStatusResponse {
  readonly ok: true;
  readonly rpc_version: 1;
  readonly scope: "all" | "cwd";
  readonly cached_at: string;
  readonly workspaces: readonly RpcStatusWorkspace[];
}

export interface RpcProcessItem {
  readonly proc_id: string;
  readonly workspace_id: string;
  readonly slug: string;
  readonly pid: number;
  readonly pgid: number;
  readonly mode: "foreground" | "daemon";
  readonly alive: boolean;
  readonly started_at: string;
  readonly uptime_sec: number | null;
  readonly rss_bytes: number | null;
  readonly command_display: string;
  readonly restartable: boolean;
  readonly listening_ports: readonly { readonly service: string; readonly port: number }[];
}

export interface RpcUnmanagedPortItem {
  readonly workspace_id: string;
  readonly slug: string;
  readonly service: string;
  readonly port: number;
  readonly label: "External (unmanaged)";
}

export interface RpcPsResponse {
  readonly ok: true;
  readonly rpc_version: 1;
  readonly processes: readonly RpcProcessItem[];
  readonly unmanaged_ports: readonly RpcUnmanagedPortItem[];
}

export interface RpcLogsResponse {
  readonly ok: true;
  readonly rpc_version: 1;
  readonly workspace_id: string;
  readonly proc_id: string | null;
  readonly exists: boolean;
  readonly total_bytes: number;
  readonly lines: readonly string[];
}

export interface RpcRecentErrorsResponse {
  readonly ok: true;
  readonly rpc_version: 1;
  readonly workspace_id: string;
  readonly window_sec: number;
  readonly correlated_errors: readonly CorrelatedLaneError[];
  readonly next_tool_hints: readonly string[];
}

/**
 * Hot-cached read-only RPC handler owned by `proxy-daemon.js`.
 * Uses dual cache invalidation: `fs.watch($WTLANE_STATE_DIR)` (100ms debounce)
 * plus explicit invalidation on `POST /reload`.
 */
export class ProxyUdsRpcHandler {
  private readonly stateDir: string;
  private readonly getTelemetrySnapshot: () => ProxyTelemetrySnapshot;
  private readonly portProbeTtlMs: number;
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  private cachedRegistry: {
    readonly registry: Registry;
    readonly loadedAtIso: string;
    readonly loadedAtMs: number;
    readonly mtimeMs: number | null;
  } | null = null;
  private cacheGeneration = 0;
  private readonly portProbeCache = new Map<
    number,
    { readonly listening: boolean; readonly checkedAtMs: number }
  >();

  constructor(options: {
    readonly stateDir: string;
    readonly getTelemetrySnapshot: () => ProxyTelemetrySnapshot;
    readonly portProbeTtlMs?: number;
    readonly enableWatch?: boolean;
  }) {
    this.stateDir = options.stateDir;
    this.getTelemetrySnapshot = options.getTelemetrySnapshot;
    this.portProbeTtlMs = options.portProbeTtlMs ?? DEFAULT_PORT_PROBE_CACHE_TTL_MS;

    if (options.enableWatch !== false) {
      this.startWatcher();
    }
  }

  private startWatcher(): void {
    try {
      const w = watch(this.stateDir, { persistent: false }, (_eventType, filename) => {
        if (typeof filename === "string" && filename.length > 0) {
          const base = path.basename(filename);
          if (
            base.endsWith(".log") ||
            base.endsWith(".lock") ||
            base === "proxy.sock" ||
            base === "proxy.pid"
          ) {
            return;
          }
        }
        this.scheduleInvalidate();
      });
      w.on("error", () => {
        if (this.watcher === w) {
          this.watcher = null;
        }
        try {
          w.close();
        } catch {
          // Ignore close errors.
        }
      });
      this.watcher = w;
    } catch {
      this.watcher = null;
    }
  }

  private scheduleInvalidate(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.invalidateAll();
    }, DEFAULT_FS_WATCH_DEBOUNCE_MS);
    this.debounceTimer.unref();
  }

  invalidateAll(): void {
    this.cacheGeneration += 1;
    this.cachedRegistry = null;
    this.portProbeCache.clear();
  }

  close(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore.
      }
      this.watcher = null;
    }
  }

  private async getRegistry(): Promise<{
    readonly registry: Registry;
    readonly loadedAtIso: string;
  }> {
    const registryPath = resolveRegistryPath({ stateDir: this.stateDir });
    if (this.cachedRegistry) {
      if (this.watcher !== null) {
        return this.cachedRegistry;
      }
      // Watcher unavailable: check registry mtime/TTL so cache never stays permanently stale.
      const now = Date.now();
      if (now - this.cachedRegistry.loadedAtMs < DEFAULT_NO_WATCH_REGISTRY_TTL_MS) {
        const currentMtimeMs = await stat(registryPath)
          .then((st) => st.mtimeMs)
          .catch(() => null);
        if (currentMtimeMs === this.cachedRegistry.mtimeMs) {
          return this.cachedRegistry;
        }
      }
    }

    const gen = this.cacheGeneration;
    const [registry, currentMtimeMs] = await Promise.all([
      readRegistryLite(this.stateDir),
      stat(registryPath)
        .then((st) => st.mtimeMs)
        .catch(() => null),
    ]);
    const loaded = {
      registry,
      loadedAtIso: new Date().toISOString(),
      loadedAtMs: Date.now(),
      mtimeMs: currentMtimeMs,
    };
    if (gen === this.cacheGeneration) {
      this.cachedRegistry = loaded;
    }
    return loaded;
  }

  private async isPortListeningCached(port: number): Promise<boolean> {
    const now = Date.now();
    const cached = this.portProbeCache.get(port);
    if (cached && now - cached.checkedAtMs < this.portProbeTtlMs) {
      return cached.listening;
    }
    const listening = await probeSingleTcpListening(port);
    this.portProbeCache.set(port, { listening, checkedAtMs: now });
    return listening;
  }

  private async filterWorkspaces(
    registry: Registry,
    options: {
      readonly cwd: string | null;
      readonly repoCommonDir?: string | null;
      readonly workspaceId?: string | null;
      readonly all: boolean;
    },
  ): Promise<WorkspaceRegistryEntry[]> {
    const entries = Object.values(registry.workspaces);
    if (options.all) {
      return entries.sort((a, b) => a.slug.localeCompare(b.slug));
    }

    if (options.workspaceId && WORKSPACE_ID_PATTERN.test(options.workspaceId)) {
      return entries
        .filter((entry) => entry.workspace_id === options.workspaceId)
        .sort((a, b) => a.slug.localeCompare(b.slug));
    }

    if (options.repoCommonDir) {
      let resolvedCommon = path.resolve(options.repoCommonDir);
      try {
        resolvedCommon = await realpath(resolvedCommon);
      } catch {
        // Keep resolved path.
      }
      const byRepo = entries
        .filter((entry) => entry.repo_common_dir === resolvedCommon)
        .sort((a, b) => a.slug.localeCompare(b.slug));
      if (byRepo.length > 0) {
        return byRepo;
      }
    }

    if (!options.cwd) {
      return entries.sort((a, b) => a.slug.localeCompare(b.slug));
    }
    let resolvedCwd = path.resolve(options.cwd);
    try {
      resolvedCwd = await realpath(resolvedCwd);
    } catch {
      // Keep resolved path.
    }

    // Find the longest matching worktree_path prefix (handles nested worktrees
    // and avoids `..foo` false rejections via exact `..` + path.sep boundary check).
    let matched: WorkspaceRegistryEntry | null = null;
    for (const entry of entries) {
      const rel = path.relative(entry.worktree_path, resolvedCwd);
      const isContained =
        rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
      if (!isContained) {
        continue;
      }
      if (!matched || entry.worktree_path.length > matched.worktree_path.length) {
        matched = entry;
      }
    }
    if (!matched) {
      return [];
    }
    return entries
      .filter((entry) => entry.repo_common_dir === matched.repo_common_dir)
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async handleStatus(params: URLSearchParams): Promise<RpcStatusResponse> {
    const all = params.get("all") === "1" || params.get("all") === "true";
    const cwd = params.get("cwd");
    const repoCommonDir = params.get("repo_common_dir");
    const workspaceId = params.get("workspace_id");
    const { registry, loadedAtIso } = await this.getRegistry();
    const scoped = await this.filterWorkspaces(registry, { cwd, repoCommonDir, workspaceId, all });

    const workspaces: RpcStatusWorkspace[] = await Promise.all(
      scoped.map(async (entry) => {
        const listeningPorts: Record<string, boolean> = {};
        const portPairs = Object.entries(entry.ports);
        await Promise.all(
          portPairs.map(async ([svc, port]) => {
            listeningPorts[svc] = await this.isPortListeningCached(port);
          }),
        );
        return {
          workspace_id: entry.workspace_id,
          repo_common_dir: entry.repo_common_dir,
          slug: entry.slug,
          path: entry.worktree_path,
          state: entry.state ?? "active",
          slot: entry.slot,
          ports: entry.ports,
          listening_ports: listeningPorts,
          routes: entry.routes,
          updated_at: entry.updated_at,
        };
      }),
    );

    return {
      ok: true,
      rpc_version: 1,
      scope: all ? "all" : "cwd",
      cached_at: loadedAtIso,
      workspaces,
    };
  }

  async handlePs(params: URLSearchParams): Promise<RpcPsResponse> {
    const all = params.get("all") === "1" || params.get("all") === "true";
    const cwd = params.get("cwd");
    const repoCommonDir = params.get("repo_common_dir");
    const workspaceId = params.get("workspace_id");
    const { registry } = await this.getRegistry();
    const scoped = await this.filterWorkspaces(registry, { cwd, repoCommonDir, workspaceId, all });

    const processes: RpcProcessItem[] = [];
    const unmanagedPorts: RpcUnmanagedPortItem[] = [];

    await Promise.all(
      scoped.map(async (ws) => {
        // Always refresh process directory listing to stay accurate with short-lived daemons.
        const entries = await listWorkspaceProcessEntriesLite(this.stateDir, ws.workspace_id);

        let hasLiveManaged = false;
        const checked = await Promise.all(
          entries.map(async (entry) => {
            const verify = await isTrackedProcessAlive(entry);
            const rssBytes = verify.alive ? await measurePgidRssBytes(entry.pgid) : null;
            const startedMs = Date.parse(entry.started_at);
            const uptimeSec =
              verify.alive && Number.isFinite(startedMs)
                ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
                : null;
            return { entry, alive: verify.alive, rssBytes, uptimeSec };
          }),
        );

        const listeningPorts: Array<{ service: string; port: number }> = [];
        await Promise.all(
          Object.entries(ws.ports).map(async ([service, port]) => {
            if (await this.isPortListeningCached(port)) {
              listeningPorts.push({ service, port });
            }
          }),
        );
        listeningPorts.sort((a, b) => a.service.localeCompare(b.service));

        for (const item of checked) {
          if (item.alive) {
            hasLiveManaged = true;
          }
          processes.push({
            proc_id: item.entry.proc_id,
            workspace_id: ws.workspace_id,
            slug: ws.slug,
            pid: item.entry.pid,
            pgid: item.entry.pgid,
            mode: item.entry.mode,
            alive: item.alive,
            started_at: item.entry.started_at,
            uptime_sec: item.uptimeSec,
            rss_bytes: item.rssBytes,
            command_display: item.entry.command_display,
            restartable: item.entry.restartable,
            listening_ports: item.alive ? listeningPorts : [],
          });
        }

        if (!hasLiveManaged) {
          for (const { service, port } of listeningPorts) {
            unmanagedPorts.push({
              workspace_id: ws.workspace_id,
              slug: ws.slug,
              service,
              port,
              label: "External (unmanaged)",
            });
          }
        }
      }),
    );

    processes.sort(
      (a, b) =>
        a.slug.localeCompare(b.slug) ||
        b.started_at.localeCompare(a.started_at) ||
        a.proc_id.localeCompare(b.proc_id),
    );
    unmanagedPorts.sort(
      (a, b) => a.slug.localeCompare(b.slug) || a.service.localeCompare(b.service),
    );

    return {
      ok: true,
      rpc_version: 1,
      processes,
      unmanaged_ports: unmanagedPorts,
    };
  }

  async handleLogs(params: URLSearchParams): Promise<RpcLogsResponse> {
    const rawWsId = params.get("workspace_id") ?? "";
    const workspaceId = assertValidWorkspaceId(rawWsId);
    const rawProcId = params.get("proc_id")?.trim() || undefined;
    // Always validate proc_id up front even when the logs directory does not yet exist.
    const validatedProcId = rawProcId ? assertValidProcId(rawProcId) : undefined;
    const rawTail = Number.parseInt(params.get("tail") ?? "80", 10);
    const tail = Number.isFinite(rawTail) ? Math.max(1, Math.min(500, rawTail)) : 80;
    const errorsOnly = params.get("errors_only") === "1" || params.get("errors_only") === "true";
    const grep = params.get("grep")?.trim() || undefined;

    const realLogsDir = await verifyExistingWorkspaceSubdir(workspaceId, WORKSPACE_LOGS_DIRNAME, {
      stateDir: this.stateDir,
    });
    if (!realLogsDir) {
      return {
        ok: true,
        rpc_version: 1,
        workspace_id: workspaceId,
        proc_id: validatedProcId ?? null,
        exists: false,
        total_bytes: 0,
        lines: [],
      };
    }

    let targetProcId: string | null = null;
    if (validatedProcId) {
      targetProcId = validatedProcId;
    } else {
      // Choose latest live managed process first, then fall back to newest exited process or log file.
      const entries = await listWorkspaceProcessEntriesLite(this.stateDir, workspaceId);
      if (entries.length > 0) {
        let aliveMatch: string | null = null;
        for (const entry of entries) {
          const check = await isTrackedProcessAlive(entry);
          if (check.alive) {
            aliveMatch = entry.proc_id;
            break;
          }
        }
        targetProcId = aliveMatch ?? entries[0]?.proc_id ?? null;
      } else {
        const files = await readdir(realLogsDir).catch(() => []);
        let newest: { procId: string; mtimeMs: number } | null = null;
        for (const fileName of files) {
          if (!fileName.endsWith(".log")) {
            continue;
          }
          const pid = fileName.slice(0, -4);
          if (!PROC_ID_PATTERN.test(pid)) {
            continue;
          }
          const st = await lstat(path.join(realLogsDir, fileName)).catch(() => null);
          if (st && !st.isSymbolicLink() && st.isFile()) {
            if (!newest || st.mtimeMs > newest.mtimeMs) {
              newest = { procId: pid, mtimeMs: st.mtimeMs };
            }
          }
        }
        targetProcId = newest?.procId ?? null;
      }
    }

    if (!targetProcId) {
      return {
        ok: true,
        rpc_version: 1,
        workspace_id: workspaceId,
        proc_id: null,
        exists: false,
        total_bytes: 0,
        lines: [],
      };
    }

    const logPath = path.join(realLogsDir, `${targetProcId}.log`);
    const readCount = errorsOnly || grep ? Math.max(tail * 4, 400) : tail;
    const res = await readTailLines(logPath, readCount);
    if (!res.exists) {
      return {
        ok: true,
        rpc_version: 1,
        workspace_id: workspaceId,
        proc_id: targetProcId,
        exists: false,
        total_bytes: 0,
        lines: [],
      };
    }

    let lines = res.lines.length > 0 ? redactText(res.lines.join("\n")).split("\n") : [];
    if (errorsOnly) {
      lines = filterErrorLogLines(lines);
    }
    if (grep) {
      const needle = grep.toLowerCase();
      lines = lines.filter((line) => line.toLowerCase().includes(needle));
    }

    return {
      ok: true,
      rpc_version: 1,
      workspace_id: workspaceId,
      proc_id: targetProcId,
      exists: true,
      total_bytes: res.totalBytes,
      lines: lines.slice(-tail).map(redactTextLine),
    };
  }

  async handleRecentErrors(params: URLSearchParams): Promise<RpcRecentErrorsResponse> {
    const rawWsId = params.get("workspace_id") ?? "";
    const workspaceId = assertValidWorkspaceId(rawWsId);
    const rawWindow = Number.parseInt(
      params.get("window_sec") ?? String(DEFAULT_ERROR_LOOKBACK_SEC),
      10,
    );
    const windowSec = Number.isFinite(rawWindow)
      ? Math.max(1, Math.min(86_400, rawWindow))
      : DEFAULT_ERROR_LOOKBACK_SEC;
    const rawLimit = Number.parseInt(
      params.get("limit") ?? String(DEFAULT_RECENT_ERRORS_LIMIT),
      10,
    );
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_RECENT_ERRORS_LIMIT, rawLimit))
      : DEFAULT_RECENT_ERRORS_LIMIT;

    const telemetry = this.getTelemetrySnapshot();
    const laneTelemetry: ProxyTelemetryRecord[] = telemetry.recent.filter(
      (rec) => rec.workspace_id === workspaceId,
    );

    const realLogsDir = await verifyExistingWorkspaceSubdir(workspaceId, WORKSPACE_LOGS_DIRNAME, {
      stateDir: this.stateDir,
    }).catch(() => null);

    const logSources: ErrorLogSource[] = [];
    if (realLogsDir) {
      const procEntries = await listWorkspaceProcessEntriesLite(this.stateDir, workspaceId);
      const seenProcIds = new Set<string>();

      for (const entry of procEntries) {
        seenProcIds.add(entry.proc_id);
        const verify = await isTrackedProcessAlive(entry);
        logSources.push({
          proc_id: entry.proc_id,
          command_display: entry.command_display,
          alive: verify.alive,
          log_path: path.join(realLogsDir, `${entry.proc_id}.log`),
          started_at: entry.started_at,
        });
      }

      const files = await readdir(realLogsDir).catch(() => []);
      for (const fileName of files) {
        if (!fileName.endsWith(".log")) {
          continue;
        }
        const procId = fileName.slice(0, -4);
        if (!PROC_ID_PATTERN.test(procId) || seenProcIds.has(procId)) {
          continue;
        }
        logSources.push({
          proc_id: procId,
          command_display: "(exited process)",
          alive: false,
          log_path: path.join(realLogsDir, fileName),
        });
      }
    }

    const correlated = await collectAndCorrelateLaneErrors({
      telemetryRecords: laneTelemetry,
      logSources,
      windowSec,
      limit,
    });

    return {
      ok: true,
      rpc_version: 1,
      workspace_id: workspaceId,
      window_sec: windowSec,
      correlated_errors: correlated.correlated_errors,
      next_tool_hints: correlated.next_tool_hints,
    };
  }
}

/**
 * Low-level secure UDS RPC client with strict 300ms default timeout,
 * pre-connect symlink/UID/0o600 verification, protocol version header check,
 * and transparent `null` return on any error/timeout for seamless fallback.
 */
export async function requestUdsRpc<T>(
  stateDir: string,
  requestPath: string,
  options: {
    readonly sockPath?: string;
    readonly timeoutMs?: number;
  } = {},
): Promise<T | null> {
  const sockPath = options.sockPath ?? resolveProxySockPath({ stateDir });
  const timeoutMs = options.timeoutMs ?? DEFAULT_UDS_RPC_TIMEOUT_MS;

  const verification = await verifySecureUdsSocket(stateDir, sockPath);
  if (!verification.ok) {
    return null;
  }

  return new Promise<T | null>((resolve) => {
    let settled = false;
    const finish = (value: T | null): void => {
      if (!settled) {
        settled = true;
        clearTimeout(hardTimer);
        resolve(value);
      }
    };

    const req = http.request(
      {
        socketPath: sockPath,
        agent: false,
        method: "GET",
        path: requestPath,
        headers: {
          Accept: "application/json",
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const versionHeader = res.headers[UDS_RPC_VERSION_HEADER];
        if (res.statusCode !== 200 || versionHeader !== UDS_RPC_VERSION) {
          res.resume();
          finish(null);
          return;
        }

        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        let ended = false;
        res.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.byteLength;
          if (receivedBytes > MAX_UDS_RPC_RESPONSE_BYTES) {
            req.destroy();
            res.destroy();
            finish(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          ended = true;
          try {
            const text = Buffer.concat(chunks).toString("utf8").trim();
            const parsed = JSON.parse(text) as T;
            finish(parsed);
          } catch {
            finish(null);
          }
        });
        res.on("close", () => {
          if (!ended) {
            finish(null);
          }
        });
        res.on("error", () => finish(null));
      },
    );

    const hardTimer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);
    hardTimer.unref();

    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

export function queryProxyRpcStatus(
  stateDir: string,
  options: {
    readonly cwd?: string;
    readonly repoCommonDir?: string;
    readonly workspaceId?: string;
    readonly all?: boolean;
    readonly timeoutMs?: number;
  } = {},
): Promise<RpcStatusResponse | null> {
  const qs = new URLSearchParams();
  if (options.cwd) {
    qs.set("cwd", options.cwd);
  }
  if (options.repoCommonDir) {
    qs.set("repo_common_dir", options.repoCommonDir);
  }
  if (options.workspaceId) {
    qs.set("workspace_id", options.workspaceId);
  }
  if (options.all) {
    qs.set("all", "1");
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return requestUdsRpc<RpcStatusResponse>(stateDir, `/rpc/status${suffix}`, {
    timeoutMs: options.timeoutMs,
  });
}

export function queryProxyRpcPs(
  stateDir: string,
  options: {
    readonly cwd?: string;
    readonly repoCommonDir?: string;
    readonly workspaceId?: string;
    readonly all?: boolean;
    readonly timeoutMs?: number;
  } = {},
): Promise<RpcPsResponse | null> {
  const qs = new URLSearchParams();
  if (options.cwd) {
    qs.set("cwd", options.cwd);
  }
  if (options.repoCommonDir) {
    qs.set("repo_common_dir", options.repoCommonDir);
  }
  if (options.workspaceId) {
    qs.set("workspace_id", options.workspaceId);
  }
  if (options.all) {
    qs.set("all", "1");
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return requestUdsRpc<RpcPsResponse>(stateDir, `/rpc/ps${suffix}`, {
    timeoutMs: options.timeoutMs,
  });
}

export function queryProxyRpcLogs(
  stateDir: string,
  options: {
    readonly workspaceId: string;
    readonly procId?: string;
    readonly tail?: number;
    readonly errorsOnly?: boolean;
    readonly grep?: string;
    readonly timeoutMs?: number;
  },
): Promise<RpcLogsResponse | null> {
  const qs = new URLSearchParams();
  qs.set("workspace_id", options.workspaceId);
  if (options.procId) {
    qs.set("proc_id", options.procId);
  }
  if (options.tail !== undefined) {
    qs.set("tail", String(options.tail));
  }
  if (options.errorsOnly) {
    qs.set("errors_only", "1");
  }
  if (options.grep) {
    qs.set("grep", options.grep);
  }
  return requestUdsRpc<RpcLogsResponse>(stateDir, `/rpc/logs?${qs.toString()}`, {
    timeoutMs: options.timeoutMs,
  });
}

export function queryProxyRpcRecentErrors(
  stateDir: string,
  options: {
    readonly workspaceId: string;
    readonly windowSec?: number;
    readonly limit?: number;
    readonly timeoutMs?: number;
  },
): Promise<RpcRecentErrorsResponse | null> {
  const qs = new URLSearchParams();
  qs.set("workspace_id", options.workspaceId);
  if (options.windowSec !== undefined) {
    qs.set("window_sec", String(options.windowSec));
  }
  if (options.limit !== undefined) {
    qs.set("limit", String(options.limit));
  }
  return requestUdsRpc<RpcRecentErrorsResponse>(stateDir, `/rpc/recent-errors?${qs.toString()}`, {
    timeoutMs: options.timeoutMs,
  });
}
