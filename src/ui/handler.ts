import { type FSWatcher, watch } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { DEFAULT_PROXY_PORT, WTLANE_CONFIG_FILENAME } from "../config/constants.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { loadWtlaneConfig } from "../config/loader.js";
import { appendWorkspaceAuditEvent, assertSafeWorkspaceAuditTarget } from "../core/audit.js";
import { type DoctorOptions, type DoctorResult, runDoctor } from "../core/doctor.js";
import {
  type CorrelatedLaneError,
  collectAndCorrelateLaneErrors,
  type ErrorLogSource,
} from "../core/error-correlator.js";
import { type GcOptions, type GcResult, runGc } from "../core/gc.js";
import {
  type FollowRotatingLogHandle,
  followRotatingLog,
  readTailLines,
} from "../core/log-rotator.js";
import { withWorkspaceOpsLock } from "../core/ops-lock.js";
import {
  type DownOptions,
  type DownResult,
  runDown,
  runUp,
  type UpOptions,
  type UpResult,
} from "../core/orchestrator.js";
import { measurePgidRssBytes } from "../core/pid-guard.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import {
  listManagedProcessesWithStatus,
  listWorkspaceLogCandidates,
  type ManagedProcessWithStatus,
} from "../core/process-manager.js";
import { readRegistry } from "../core/registry.js";
import type {
  ResourceMetadata,
  RouteRegistryEntry,
  WorkspaceRegistryEntry,
} from "../core/registry-schema.js";
import {
  type DeleteSnapshotOptions,
  type DeleteSnapshotResult,
  deleteLaneSnapshot,
  listWorkspaceSnapshotsReadOnly,
  type RestoreSnapshotOptions,
  type RestoreSnapshotResult,
  restoreLaneSnapshot,
  type SaveSnapshotOptions,
  type SaveSnapshotResult,
  saveLaneSnapshot,
  toSnapshotSummaryItems,
} from "../core/snapshot.js";
import { canonicalizePath, detectWorktree, listGitWorktrees } from "../core/worktree.js";
import type { DriverRegistry } from "../drivers/index.js";
import {
  createDefaultProxyManager,
  formatRouteUrl,
  getBuiltinProxyTelemetry,
  type ProxyBackendKind,
  type ProxyManager,
  type ProxyProtocol,
  type ProxyTelemetryRecord,
  type ProxyTelemetrySnapshot,
  type ProxyTelemetryStore,
} from "../proxy/index.js";
import { isSensitiveEnvKey, redactEnvValue, redactText, redactTextLine } from "../utils/redact.js";
import {
  assertValidSnapshotName,
  buildRepoKey,
  PROC_ID_PATTERN,
  resolveGlobalConfigPath,
  resolveRepoSidecarConfigPath,
  SNAPSHOT_ID_PATTERN,
  WORKSPACE_ID_PATTERN,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { renderControlTowerPage } from "./page.js";
import {
  BASE_SECURITY_HEADERS,
  buildHtmlCsp,
  generateCspNonce,
  generateCsrfToken,
  InvalidJsonBodyError,
  MAX_JSON_BODY_BYTES,
  PayloadTooLargeError,
  readJsonBody,
  validateGetFetchMetadata,
  validateHostHeader,
  validateMutationRequest,
} from "./security.js";
import {
  buildSanitizedStateSummary,
  type ControlTowerSnapshot,
  type ControlTowerSnapshotOptions,
  type ControlTowerStateSummary,
  collectControlTowerSnapshot,
  deriveRepoIdentity,
} from "./snapshot.js";

export const DEFAULT_MAX_SSE_CLIENTS = 16;
export const DEFAULT_PORT_PROBE_INTERVAL_MS = 3_000;
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;
export const DEFAULT_WATCH_DEBOUNCE_MS = 150;
export const DEFAULT_TELEMETRY_THROTTLE_MS = 500;
export const DEFAULT_DOCTOR_CACHE_TTL_MS = 5_000;

export interface ControlTowerHandlerMetrics {
  readonly activeSseClients: number;
  readonly portProbeTimerActive: boolean;
  readonly keepaliveTimerActive: boolean;
  readonly stateWatcherActive: boolean;
  readonly telemetrySubscriptionActive: boolean;
}

export interface EmbeddedProxyMetadataProvider {
  readonly backend: ProxyBackendKind;
  readonly getPort: () => number;
  readonly getUptimeMs: () => number;
}

export interface ControlTowerHandlerDeps {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly getAllowedPorts: () => ReadonlySet<number> | readonly number[];
  readonly telemetryStore?: ProxyTelemetryStore;
  readonly embeddedProxy?: EmbeddedProxyMetadataProvider;
  readonly proxyManager?: ProxyManager;
  readonly driverRegistry?: DriverRegistry;
  readonly csrfToken?: string;
  readonly maxSseClients?: number;
  readonly portProbeIntervalMs?: number;
  readonly keepaliveIntervalMs?: number;
  readonly watchDebounceMs?: number;
  readonly telemetryThrottleMs?: number;
  readonly doctorCacheTtlMs?: number;
  readonly maxJsonBodyBytes?: number;
  readonly collectSnapshotFn?: (
    options?: ControlTowerSnapshotOptions,
  ) => Promise<ControlTowerSnapshot>;
  readonly runDoctorFn?: (options?: DoctorOptions) => Promise<DoctorResult>;
  readonly runDownFn?: (options?: DownOptions) => Promise<DownResult>;
  readonly runUpFn?: (options?: UpOptions) => Promise<UpResult>;
  readonly runGcFn?: (options?: GcOptions) => Promise<GcResult>;
  readonly saveSnapshotFn?: (options?: SaveSnapshotOptions) => Promise<SaveSnapshotResult>;
  readonly restoreSnapshotFn?: (options?: RestoreSnapshotOptions) => Promise<RestoreSnapshotResult>;
  readonly deleteSnapshotFn?: (options: DeleteSnapshotOptions) => Promise<DeleteSnapshotResult>;
}

export interface ControlTowerHandler {
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  dispose(): Promise<void>;
  getCsrfToken(): string;
  getActiveSseClientCount(): number;
  getActiveLogWatcherCount(): number;
  isPortProbeTimerActive(): boolean;
  isStateWatcherActive(): boolean;
  isTelemetrySubscriptionActive(): boolean;
  getMetrics(): ControlTowerHandlerMetrics;
}

interface SanitizedDoctorPayload {
  readonly ok: true;
  readonly workspace_id: string;
  readonly slug: string;
  readonly cached: boolean;
  readonly checked_at: string;
  readonly config_source: DoctorResult["configSource"];
  readonly artifact_storage: DoctorResult["artifactStorage"];
  readonly has_errors: boolean;
  readonly summary: DoctorResult["summary"];
  readonly checks: ReadonlyArray<{
    readonly id: string;
    readonly category: string;
    readonly severity: string;
    readonly message: string;
    readonly fix_hint?: string;
  }>;
}

interface DoctorCacheEntry {
  readonly storedAtMs: number;
  readonly payload: SanitizedDoctorPayload;
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    ...extraHeaders,
  });
  res.end(body);
}

function acceptsGzipEncoding(acceptEncoding: string): boolean {
  if (!acceptEncoding) {
    return false;
  }
  for (const part of acceptEncoding.split(",")) {
    const segments = part.trim().split(";");
    const coding = segments[0]?.trim().toLowerCase();
    if (coding !== "gzip") {
      continue;
    }
    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim().toLowerCase() ?? "";
      if (param.startsWith("q=")) {
        const parsed = Number.parseFloat(param.slice(2).trim());
        if (Number.isFinite(parsed)) {
          q = parsed;
        }
      }
    }
    return q > 0;
  }
  return false;
}

function writeHtml(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  html: string,
  nonce: string,
  headOnly = false,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  const rawBody = Buffer.from(html, "utf8");
  const acceptEncoding =
    typeof req.headers["accept-encoding"] === "string" ? req.headers["accept-encoding"] : "";
  const useGzip = acceptsGzipEncoding(acceptEncoding);
  const body = useGzip ? gzipSync(rawBody) : rawBody;
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    "Content-Security-Policy": buildHtmlCsp(nonce),
    "Content-Type": "text/html; charset=utf-8",
    Vary: "Accept-Encoding",
    ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
    "Content-Length": String(body.byteLength),
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

function projectStatesRecord(
  resources: Readonly<Record<string, ResourceMetadata>>,
): ControlTowerStateSummary[] {
  const out: ControlTowerStateSummary[] = [];
  for (const [name, meta] of Object.entries(resources).sort(([a], [b]) => a.localeCompare(b))) {
    const summary = buildSanitizedStateSummary(name, meta);
    if (summary) {
      out.push(summary);
    }
  }
  return out;
}

function parseRawPathname(rawUrl: string | undefined): {
  readonly rawPath: string;
  readonly searchParams: URLSearchParams;
} | null {
  const input = rawUrl ?? "/";
  const qIdx = input.indexOf("?");
  const rawPath = qIdx === -1 ? input : input.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? "" : input.slice(qIdx + 1);
  if (!rawPath.startsWith("/")) {
    return null;
  }
  return {
    rawPath,
    searchParams: new URLSearchParams(rawQuery),
  };
}

type LaneRouteAction =
  | "doctor"
  | "down"
  | "reset"
  | "logs"
  | "logs_stream"
  | "env_snippet"
  | "error_pack"
  | "snapshots_save"
  | "snapshots_restore"
  | "snapshots_delete"
  | "snapshots_delete_post";

function extractLaneActionRoute(rawPath: string): {
  readonly action: LaneRouteAction;
  readonly rawWorkspaceId: string;
  readonly rawSnapId?: string;
} | null {
  const prefix = "/api/lanes/";
  if (!rawPath.startsWith(prefix)) {
    return null;
  }
  const rest = rawPath.slice(prefix.length);

  // Match suffix-first so path-traversal workspace IDs like `../etc/passwd`
  // are still routed to `isSafeWorkspaceIdSegment()` and rejected with HTTP 400.
  const simpleSuffixes: ReadonlyArray<readonly [string, LaneRouteAction]> = [
    ["/logs/stream", "logs_stream"],
    ["/env-snippet", "env_snippet"],
    ["/error-pack", "error_pack"],
    ["/doctor", "doctor"],
    ["/down", "down"],
    ["/reset", "reset"],
    ["/logs", "logs"],
    ["/snapshots", "snapshots_save"],
  ];
  for (const [suffix, action] of simpleSuffixes) {
    if (rest.endsWith(suffix) && rest.length > suffix.length) {
      return { action, rawWorkspaceId: rest.slice(0, -suffix.length) };
    }
  }

  const snapMarker = "/snapshots/";
  const snapIdx = rest.lastIndexOf(snapMarker);
  if (snapIdx > 0) {
    const rawWorkspaceId = rest.slice(0, snapIdx);
    const snapTail = rest.slice(snapIdx + snapMarker.length);
    if (snapTail.endsWith("/restore")) {
      const rawSnapId = snapTail.slice(0, -"/restore".length);
      return { action: "snapshots_restore", rawWorkspaceId, rawSnapId };
    }
    if (snapTail.endsWith("/delete")) {
      const rawSnapId = snapTail.slice(0, -"/delete".length);
      return { action: "snapshots_delete_post", rawWorkspaceId, rawSnapId };
    }
    if (!snapTail.includes("/") && snapTail.length > 0) {
      return { action: "snapshots_delete", rawWorkspaceId, rawSnapId: snapTail };
    }
  }
  return null;
}

const MAX_ERROR_PACK_BYTES = 6 * 1024;

function isSafeSnapIdSegment(raw: string | undefined): raw is string {
  if (!raw || raw.includes("/") || raw.includes("\\") || raw.includes("..") || raw.includes("%")) {
    return false;
  }
  return SNAPSHOT_ID_PATTERN.test(raw);
}

function formatErrorPackBytes(bytes: number | null): string {
  if (bytes === null || bytes <= 0) return "—";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function routeMatchesPathname(pathname: string, routePath: string): boolean {
  if (routePath === "/") {
    return true;
  }
  const normalized = routePath.endsWith("/") ? routePath.slice(0, -1) : routePath;
  return pathname === normalized || pathname.startsWith(`${normalized}/`);
}

function selectErrorPackRoute(
  routes: Readonly<Record<string, RouteRegistryEntry>>,
  errHttp: { readonly service?: string; readonly pathname?: string } | undefined,
): RouteRegistryEntry | undefined {
  const routeEntries = Object.entries(routes);
  const primaryRoute = routeEntries[0]?.[1];
  if (!primaryRoute || !errHttp) {
    return primaryRoute;
  }

  const targetService = errHttp.service?.trim().toLowerCase() ?? "";
  const targetPathname = errHttp.pathname ?? "";

  if (targetService.length > 0) {
    const serviceMatches = routeEntries
      .filter(
        ([routeKey, route]) =>
          routeKey.toLowerCase() === targetService ||
          route.service.toLowerCase() === targetService ||
          route.host.toLowerCase() === targetService ||
          route.subdomain?.toLowerCase() === targetService,
      )
      .map(([, route]) => route);

    if (serviceMatches.length > 0) {
      if (targetPathname.length > 0) {
        const pathMatches = serviceMatches
          .filter((route) => routeMatchesPathname(targetPathname, route.path))
          .sort((a, b) => b.path.length - a.path.length);
        if (pathMatches[0]) {
          return pathMatches[0];
        }
      }
      return serviceMatches[0];
    }
  }

  if (targetPathname.length > 0) {
    const pathMatches = routeEntries
      .map(([, route]) => route)
      .filter((route) => route.path !== "/" && routeMatchesPathname(targetPathname, route.path))
      .sort((a, b) => b.path.length - a.path.length);
    if (pathMatches[0]) {
      return pathMatches[0];
    }
  }

  return primaryRoute;
}

function selectErrorPackProcess(
  trackedProcs: readonly ManagedProcessWithStatus[],
  correlatedErrors: readonly CorrelatedLaneError[],
): {
  readonly tracked: ManagedProcessWithStatus | undefined;
  readonly correlatedProc: CorrelatedLaneError["process"] | undefined;
} {
  const latestErr = correlatedErrors[0];
  const correlatedProc =
    latestErr?.process ??
    correlatedErrors.find((e) => e.kind === "process_crash" && e.process !== undefined)?.process ??
    correlatedErrors.find((e) => e.process !== undefined)?.process;

  if (correlatedProc) {
    const matchedTracked = trackedProcs.find((p) => p.entry.proc_id === correlatedProc.proc_id);
    if (matchedTracked) {
      return { tracked: matchedTracked, correlatedProc };
    }
    return { tracked: undefined, correlatedProc };
  }

  const fallbackTracked = trackedProcs.find((p) => p.alive) ?? trackedProcs[0];
  return { tracked: fallbackTracked, correlatedProc: undefined };
}

async function buildLaneErrorPack(params: {
  readonly workspaceId: string;
  readonly entry: WorkspaceRegistryEntry;
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly telemetrySnapshot: ProxyTelemetrySnapshot | null;
}): Promise<{
  readonly markdown: string;
  readonly correlated_errors: Awaited<
    ReturnType<typeof collectAndCorrelateLaneErrors>
  >["correlated_errors"];
}> {
  const { workspaceId, entry, stateDir, env, telemetrySnapshot } = params;
  const [candidates, trackedProcs, snapshots] = await Promise.all([
    listWorkspaceLogCandidates(workspaceId, { stateDir, env }).catch((err) => {
      if (err instanceof XdgPathSecurityError) throw err;
      return [];
    }),
    listManagedProcessesWithStatus(workspaceId, { stateDir, env }).catch((err) => {
      if (err instanceof XdgPathSecurityError) throw err;
      return [];
    }),
    listWorkspaceSnapshotsReadOnly(workspaceId, { stateDir, env }).catch((err) => {
      if (err instanceof XdgPathSecurityError) throw err;
      return [];
    }),
  ]);

  const laneTelemetry = (telemetrySnapshot?.recent ?? []).filter((rec) =>
    rec.workspace_id.length > 0 ? rec.workspace_id === workspaceId : rec.slug === entry.slug,
  );
  const logSources: ErrorLogSource[] = candidates.map((c) => ({
    proc_id: c.procId,
    command_display: redactTextLine(c.commandDisplay ?? "(exited process)"),
    alive: c.alive,
    log_path: c.logPath,
    ...(c.startedAt ? { started_at: c.startedAt } : {}),
    mtime_ms: c.mtimeMs,
  }));

  const correlated = await collectAndCorrelateLaneErrors({
    telemetryRecords: laneTelemetry,
    logSources,
    windowSec: 300,
    limit: 10,
  });

  const latestErr = correlated.correlated_errors[0];
  const recent5xx = laneTelemetry.filter((r) => r.status >= 500);
  const targetHttp =
    latestErr?.http ?? correlated.correlated_errors.find((e) => e.http !== undefined)?.http;
  const matchedRoute = selectErrorPackRoute(entry.routes, targetHttp);
  const routeUrl = matchedRoute
    ? formatRouteUrl(
        matchedRoute.proxy_mode === "off" ? "http" : (matchedRoute.protocol ?? "http"),
        matchedRoute.proxy_mode === "off" ? "127.0.0.1" : matchedRoute.host,
        matchedRoute.proxy_mode === "off"
          ? matchedRoute.port
          : (matchedRoute.proxy_port ?? DEFAULT_PROXY_PORT),
        latestErr?.http?.pathname ?? targetHttp?.pathname ?? matchedRoute.path,
      )
    : null;

  const { tracked: activeProc, correlatedProc } = selectErrorPackProcess(
    trackedProcs,
    correlated.correlated_errors,
  );
  const procRss = activeProc?.alive
    ? await measurePgidRssBytes(activeProc.entry.pgid).catch(() => null)
    : null;

  const stateSummaries = projectStatesRecord(entry.resources);
  const latestSnap = snapshots[0];

  const headerLines: string[] = [
    `## wtlane error pack · ${entry.slug}`,
    `- lane: ${entry.slug} · ${entry.worktree_path}`,
  ];

  if (latestErr?.http) {
    const timeStr = latestErr.ts.slice(11, 19);
    const count5xx = Math.max(1, recent5xx.length);
    headerLines.push(
      `- error: ${latestErr.http.method} ${redactTextLine(latestErr.http.pathname)} -> ${latestErr.http.status} x${count5xx} (latest ${timeStr}, ${latestErr.http.duration_ms} ms)`,
    );
  } else if (latestErr?.process) {
    headerLines.push(
      `- error: ${redactTextLine(latestErr.process.command_display)} (${latestErr.kind}) at ${latestErr.ts.slice(11, 19)}`,
    );
  } else {
    headerLines.push("- error: no recent 5xx or stderr errors in last 300s");
  }

  if (routeUrl) {
    headerLines.push(`- url: ${redactTextLine(routeUrl)}`);
  }
  if (activeProc) {
    headerLines.push(
      `- process: ${redactTextLine(activeProc.entry.command_display)} · pid ${activeProc.entry.pid} · ${activeProc.alive ? "running" : "exited"} · ${formatErrorPackBytes(procRss)}`,
    );
  } else if (correlatedProc) {
    headerLines.push(
      `- process: ${redactTextLine(correlatedProc.command_display)} · ${correlatedProc.alive ? "running" : "exited"} · ${formatErrorPackBytes(null)}`,
    );
  }
  if (stateSummaries.length > 0) {
    const dbPart = stateSummaries.map((s) => s.summary).join(", ");
    const snapPart = latestSnap
      ? ` · latest snap ${latestSnap.name} (${latestSnap.created_at.slice(11, 16)})`
      : "";
    headerLines.push(`- db: ${dbPart}${snapPart}`);
  }

  let stderrLines: string[] = [];
  if (latestErr && latestErr.stack_excerpt.length > 0) {
    stderrLines = [...latestErr.stack_excerpt];
  } else if (candidates[0]) {
    const preferredProcId = correlatedProc?.proc_id ?? activeProc?.entry.proc_id;
    const fallbackCandidate =
      (preferredProcId ? candidates.find((c) => c.procId === preferredProcId) : undefined) ??
      candidates[0];
    const tail = await readTailLines(fallbackCandidate.logPath, 30).catch((err) => {
      if (err instanceof XdgPathSecurityError) throw err;
      return {
        exists: false,
        lines: [] as string[],
        totalBytes: 0,
      };
    });
    stderrLines = tail.lines.slice(-30);
  }
  const redactedStderr =
    stderrLines.length > 0 ? redactText(stderrLines.join("\n")) : "(no stderr excerpt captured)";

  const footerLines = [
    "### next",
    "Fix the root cause. Re-check with the wtlane MCP tool `wtlane_recent_errors`.",
    "Roll back test data with `wtlane snap restore` if needed.",
  ];

  const assemble = (bodyText: string): string =>
    `${headerLines.join("\n")}\n\n### stderr +-2s around the error (redacted)\n\`\`\`text\n${bodyText}\n\`\`\`\n\n${footerLines.join("\n")}\n`;

  let markdown = redactText(assemble(redactedStderr));
  if (Buffer.byteLength(markdown, "utf8") > MAX_ERROR_PACK_BYTES) {
    const lines = redactedStderr.split("\n");
    const head = lines.slice(0, 12).join("\n");
    const tail = lines.slice(-12).join("\n");
    markdown = redactText(assemble(`${head}\n... [truncated to 6 KB limit] ...\n${tail}`));
    while (Buffer.byteLength(markdown, "utf8") > MAX_ERROR_PACK_BYTES && markdown.length > 256) {
      markdown = `${markdown.slice(0, Math.floor(markdown.length * 0.85))}\n`;
    }
  }

  return {
    markdown,
    correlated_errors: correlated.correlated_errors,
  };
}

const SAFE_PORT_ENV_VAR_NAME = /^(?:PORT|[A-Z][A-Z0-9_]*_PORT)$/;

function formatSafeEnvVarName(raw: string, suffix: string): string {
  const normalized = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${normalized || "APP"}_${suffix}`;
}

async function resolveIsPrimaryWorkspace(entry: WorkspaceRegistryEntry): Promise<boolean> {
  // 1. Live git detection directly on the worktree directory when present.
  try {
    const wt = await detectWorktree(entry.worktree_path);
    return wt.isPrimary;
  } catch {
    // Fall back to canonical repo root comparison below.
  }

  let gitWorktrees: Awaited<ReturnType<typeof listGitWorktrees>> | null = null;
  for (const probeDir of [
    entry.worktree_path,
    path.dirname(entry.repo_common_dir),
    entry.repo_common_dir,
  ]) {
    try {
      gitWorktrees = await listGitWorktrees(probeDir);
      break;
    } catch {
      // Try next probe dir.
    }
  }
  const { repoRoot } = deriveRepoIdentity(entry.repo_common_dir, gitWorktrees);
  const [canonicalWt, canonicalRoot] = await Promise.all([
    canonicalizePath(entry.worktree_path),
    canonicalizePath(repoRoot),
  ]);
  return canonicalWt === canonicalRoot;
}

async function buildSafeNonSecretEnvSnippet(
  entry: WorkspaceRegistryEntry,
  options: {
    readonly configDir?: string;
    readonly homeDir?: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<{
  readonly vars: Record<string, string>;
  readonly snippet: string;
  readonly ports: Record<string, number>;
  readonly routes: Record<string, string>;
}> {
  let proxyPort = DEFAULT_PROXY_PORT;
  const configuredPortEnvNames: Record<string, string> = {};

  try {
    const globalCfg = (
      await loadGlobalConfig(
        resolveGlobalConfigPath({
          configDir: options.configDir,
          homeDir: options.homeDir,
          env: options.env,
        }),
      )
    ).config;
    proxyPort = globalCfg.proxy.port;

    const configCandidates = [path.join(entry.worktree_path, WTLANE_CONFIG_FILENAME)];
    try {
      const repoKey = buildRepoKey(entry.repo_common_dir);
      configCandidates.push(
        resolveRepoSidecarConfigPath(repoKey, {
          configDir: options.configDir,
          homeDir: options.homeDir,
          env: options.env,
        }),
      );
    } catch {
      // Ignore invalid repo key.
    }

    for (const candidate of configCandidates) {
      try {
        const cfg = await loadWtlaneConfig(candidate, globalCfg);
        proxyPort = cfg.proxy.port;
        for (const [svc, def] of Object.entries(cfg.ports.services)) {
          if (typeof def === "object" && def.env && SAFE_PORT_ENV_VAR_NAME.test(def.env)) {
            configuredPortEnvNames[svc] = def.env;
          }
        }
        break;
      } catch {
        // Try next candidate.
      }
    }
  } catch {
    // Keep defaults if config cannot be loaded.
  }

  const vars: Record<string, string> = {};
  const safePorts: Record<string, number> = {};
  const safeRoutes: Record<string, string> = {};

  // 1. Whitelisted non-secret port variables.
  for (const [service, port] of Object.entries(entry.ports).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      continue;
    }
    safePorts[service] = port;
    const configuredKey = configuredPortEnvNames[service];
    const defaultKey =
      service === "web" || service === "app" ? "PORT" : formatSafeEnvVarName(service, "PORT");
    const envKey = configuredKey ?? defaultKey;
    if (SAFE_PORT_ENV_VAR_NAME.test(envKey) && !isSensitiveEnvKey(envKey)) {
      vars[envKey] = String(port);
    }
  }

  // 2. Whitelisted non-secret route URLs (strictly http/https, zero credentials).
  for (const [name, route] of Object.entries(entry.routes).sort(([a], [b]) => a.localeCompare(b))) {
    const protocol: ProxyProtocol =
      route.proxy_mode === "off" ? "http" : (route.protocol ?? "http");
    const effectivePort = route.proxy_mode === "off" ? route.port : (route.proxy_port ?? proxyPort);
    const hostname = route.proxy_mode === "off" ? "127.0.0.1" : route.host;
    const rawUrl = formatRouteUrl(protocol, hostname, effectivePort, route.path);

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      continue;
    }
    if (
      (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
      parsedUrl.username !== "" ||
      parsedUrl.password !== ""
    ) {
      continue;
    }
    const cleanUrl = redactTextLine(parsedUrl.toString());
    if (cleanUrl !== parsedUrl.toString()) {
      continue;
    }

    const envKey = formatSafeEnvVarName(name, "URL");
    if (isSensitiveEnvKey(envKey)) {
      continue;
    }
    const check = redactEnvValue(envKey, cleanUrl);
    if (check.redacted) {
      continue;
    }
    safeRoutes[name] = cleanUrl;
    vars[envKey] = cleanUrl;
  }

  const lines = Object.entries(vars)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);

  return {
    vars,
    ports: safePorts,
    routes: safeRoutes,
    snippet: lines.length > 0 ? `${lines.join("\n")}\n` : "",
  };
}

function isSafeWorkspaceIdSegment(rawSegment: string): boolean {
  if (
    !rawSegment ||
    rawSegment.includes("/") ||
    rawSegment.includes("\\") ||
    rawSegment.includes("..") ||
    rawSegment.includes("%")
  ) {
    return false;
  }
  return WORKSPACE_ID_PATTERN.test(rawSegment);
}

/**
 * Creates the Control Tower HTTP/SSE request handler with strict DNS-rebinding,
 * CSRF, Fetch Metadata, Origin, CSP, and workspaceId guardrails, plus on-demand
 * SSE timers/watchers that release completely when zero SSE clients are connected.
 */
export function createControlTowerHandler(deps: ControlTowerHandlerDeps): ControlTowerHandler {
  const csrfToken = deps.csrfToken ?? generateCsrfToken();
  const maxSseClients = Math.max(1, deps.maxSseClients ?? DEFAULT_MAX_SSE_CLIENTS);
  const portProbeIntervalMs = Math.max(
    25,
    deps.portProbeIntervalMs ?? DEFAULT_PORT_PROBE_INTERVAL_MS,
  );
  const keepaliveIntervalMs = Math.max(
    100,
    deps.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
  );
  const watchDebounceMs = Math.max(10, deps.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS);
  const telemetryThrottleMs = Math.max(
    25,
    deps.telemetryThrottleMs ?? DEFAULT_TELEMETRY_THROTTLE_MS,
  );
  const doctorCacheTtlMs = Math.max(0, deps.doctorCacheTtlMs ?? DEFAULT_DOCTOR_CACHE_TTL_MS);
  const maxJsonBodyBytes = Math.max(128, deps.maxJsonBodyBytes ?? MAX_JSON_BODY_BYTES);

  const hostEnv = deps.env ?? process.env;
  const proxyManager = deps.proxyManager ?? createDefaultProxyManager();
  const collectSnapshotFn = deps.collectSnapshotFn ?? collectControlTowerSnapshot;
  const runDoctorFn = deps.runDoctorFn ?? runDoctor;
  const runDownFn = deps.runDownFn ?? runDown;
  const runUpFn = deps.runUpFn ?? runUp;
  const runGcFn = deps.runGcFn ?? runGc;
  const saveSnapshotFn = deps.saveSnapshotFn ?? saveLaneSnapshot;
  const restoreSnapshotFn = deps.restoreSnapshotFn ?? restoreLaneSnapshot;
  const deleteSnapshotFn = deps.deleteSnapshotFn ?? deleteLaneSnapshot;

  const sseClients = new Set<ServerResponse>();
  const logSseStreams = new Set<{
    readonly res: ServerResponse;
    readonly close: () => void;
  }>();
  const doctorCache = new Map<string, DoctorCacheEntry>();

  let disposed = false;
  let portProbeTimer: ReturnType<typeof setInterval> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let telemetryFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let standaloneTelemetryTimer: ReturnType<typeof setInterval> | null = null;
  let stateWatcher: FSWatcher | null = null;
  let telemetryUnsubscribe: (() => void) | null = null;

  let snapshotBroadcastInFlight = false;
  let pendingTelemetryBatch: ProxyTelemetryRecord[] = [];
  let lastStandaloneTelemetrySig = "";

  const collectSnapshot = async (repoCommonDir?: string): Promise<ControlTowerSnapshot> => {
    const telemetrySnapshot: ProxyTelemetrySnapshot | undefined = deps.telemetryStore
      ? deps.telemetryStore.getSnapshot()
      : undefined;
    const proxyStatusOverride = deps.embeddedProxy
      ? {
          backend: deps.embeddedProxy.backend,
          running: true,
          port: deps.embeddedProxy.getPort(),
          uptimeMs: deps.embeddedProxy.getUptimeMs(),
        }
      : undefined;

    return collectSnapshotFn({
      cwd: deps.cwd,
      stateDir: deps.stateDir,
      configDir: deps.configDir,
      homeDir: deps.homeDir,
      env: hostEnv,
      proxyManager,
      probePorts: true,
      ...(repoCommonDir ? { repoCommonDir } : {}),
      ...(telemetrySnapshot !== undefined ? { telemetrySnapshot } : {}),
      ...(proxyStatusOverride ? { proxyStatusOverride } : {}),
    });
  };

  const writeSseFrame = (client: ServerResponse, frame: string): boolean => {
    if (client.writableEnded || client.destroyed) {
      return false;
    }
    try {
      client.write(frame);
      return true;
    } catch {
      return false;
    }
  };

  const removeSseClient = (client: ServerResponse): void => {
    if (!sseClients.delete(client)) {
      return;
    }
    if (sseClients.size === 0) {
      stopLiveResources();
    }
  };

  const broadcastSseEvent = (eventName: string, data: unknown): void => {
    if (sseClients.size === 0) {
      return;
    }
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(sseClients)) {
      if (!writeSseFrame(client, frame)) {
        removeSseClient(client);
      }
    }
  };

  const broadcastSnapshot = async (): Promise<void> => {
    if (disposed || sseClients.size === 0 || snapshotBroadcastInFlight) {
      return;
    }
    snapshotBroadcastInFlight = true;
    try {
      const snapshot = await collectSnapshot();
      if (!disposed && sseClients.size > 0) {
        broadcastSseEvent("snapshot", snapshot);
      }
    } catch {
      // Transient filesystem/probe errors should not disrupt active SSE streams.
    } finally {
      snapshotBroadcastInFlight = false;
    }
  };

  const scheduleDebouncedSnapshot = (): void => {
    if (disposed || sseClients.size === 0) {
      return;
    }
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
    }
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null;
      void broadcastSnapshot();
    }, watchDebounceMs);
    watchDebounceTimer.unref();
  };

  const flushTelemetryBatch = (): void => {
    telemetryFlushTimer = null;
    if (disposed || sseClients.size === 0 || pendingTelemetryBatch.length === 0) {
      pendingTelemetryBatch = [];
      return;
    }
    const records = pendingTelemetryBatch;
    pendingTelemetryBatch = [];
    const counts = deps.telemetryStore?.getCounts60s() ?? null;
    broadcastSseEvent("telemetry", {
      records,
      ...(counts ? { counts_60s: counts } : {}),
    });
  };

  const scheduleTelemetryFlush = (): void => {
    if (telemetryFlushTimer || disposed || sseClients.size === 0) {
      return;
    }
    telemetryFlushTimer = setTimeout(flushTelemetryBatch, telemetryThrottleMs);
    telemetryFlushTimer.unref();
  };

  const pollStandaloneTelemetry = async (): Promise<void> => {
    if (disposed || sseClients.size === 0 || deps.telemetryStore) {
      return;
    }
    try {
      const snap = await getBuiltinProxyTelemetry({ stateDir: deps.stateDir, env: hostEnv }, 1_000);
      if (!snap || disposed || sseClients.size === 0) {
        return;
      }
      const newest = snap.recent[0];
      const sig = `${newest?.ts ?? ""}|${snap.total_requests_60s}|${snap.recent.length}`;
      if (sig === lastStandaloneTelemetrySig) {
        return;
      }
      lastStandaloneTelemetrySig = sig;
      broadcastSseEvent("telemetry", {
        records: snap.recent.slice(0, 20),
        counts_60s: {
          per_lane_counts_60s: snap.per_lane_counts_60s,
          total_requests_60s: snap.total_requests_60s,
        },
      });
    } catch {
      // Built-in proxy may not be running in standalone / portless mode.
    }
  };

  const stopLiveResources = (): void => {
    if (portProbeTimer) {
      clearInterval(portProbeTimer);
      portProbeTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (telemetryFlushTimer) {
      clearTimeout(telemetryFlushTimer);
      telemetryFlushTimer = null;
    }
    pendingTelemetryBatch = [];
    if (standaloneTelemetryTimer) {
      clearInterval(standaloneTelemetryTimer);
      standaloneTelemetryTimer = null;
    }
    lastStandaloneTelemetrySig = "";
    if (stateWatcher) {
      try {
        stateWatcher.close();
      } catch {
        // Ignore watcher close errors.
      }
      stateWatcher = null;
    }
    if (telemetryUnsubscribe) {
      try {
        telemetryUnsubscribe();
      } catch {
        // Ignore unsubscribe errors.
      }
      telemetryUnsubscribe = null;
    }
  };

  const startLiveResources = (): void => {
    if (disposed) {
      return;
    }

    if (!portProbeTimer) {
      portProbeTimer = setInterval(() => {
        void broadcastSnapshot();
      }, portProbeIntervalMs);
      portProbeTimer.unref();
    }

    if (!keepaliveTimer) {
      keepaliveTimer = setInterval(() => {
        for (const client of Array.from(sseClients)) {
          if (!writeSseFrame(client, ": keepalive\n\n")) {
            removeSseClient(client);
          }
        }
      }, keepaliveIntervalMs);
      keepaliveTimer.unref();
    }

    if (!stateWatcher) {
      try {
        const watcher = watch(deps.stateDir, { persistent: false }, () => {
          scheduleDebouncedSnapshot();
        });
        watcher.on("error", () => {
          // Directory may be recreated or unavailable; close cleanly without crashing.
          if (stateWatcher === watcher) {
            stateWatcher = null;
          }
          try {
            watcher.close();
          } catch {
            // Ignore.
          }
        });
        stateWatcher = watcher;
      } catch {
        stateWatcher = null;
      }
    }

    if (deps.telemetryStore) {
      if (!telemetryUnsubscribe) {
        telemetryUnsubscribe = deps.telemetryStore.subscribe((record) => {
          if (disposed || sseClients.size === 0) {
            return;
          }
          pendingTelemetryBatch.push(record);
          scheduleTelemetryFlush();
        });
      }
    } else if (!standaloneTelemetryTimer) {
      standaloneTelemetryTimer = setInterval(
        () => {
          void pollStandaloneTelemetry();
        },
        Math.max(500, telemetryThrottleMs),
      );
      standaloneTelemetryTimer.unref();
    }
  };

  const appendUiAuditFailClosed = async (
    workspaceId: string,
    event: Parameters<typeof appendWorkspaceAuditEvent>[1],
  ): Promise<void> => {
    await assertSafeWorkspaceAuditTarget(workspaceId, {
      stateDir: deps.stateDir,
      env: hostEnv,
    });
    await appendWorkspaceAuditEvent(workspaceId, event, {
      stateDir: deps.stateDir,
      env: hostEnv,
    });
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (disposed) {
      writeJson(res, 503, { ok: false, error: "server_shutting_down" });
      return;
    }

    // 1. Strict Host header whitelist on EVERY request (HTML, API, SSE).
    const allowedPorts = deps.getAllowedPorts();
    const hostCheck = validateHostHeader(req.headers.host, allowedPorts);
    if (!hostCheck.ok) {
      writeJson(res, 403, {
        ok: false,
        error: "forbidden_host",
        message: hostCheck.reason,
      });
      return;
    }

    const parsedUrl = parseRawPathname(req.url);
    if (!parsedUrl) {
      writeJson(res, 400, {
        ok: false,
        error: "invalid_request_url",
        message: "Malformed request URL",
      });
      return;
    }

    const { rawPath, searchParams } = parsedUrl;
    const method = (req.method ?? "GET").toUpperCase();

    // 2. Enforce full 4-layer mutation guardrails on ALL POST/DELETE requests before
    //    evaluating workspace IDs or touching state.
    if (method === "POST" || method === "DELETE") {
      const mutationCheck = validateMutationRequest(req, hostCheck, allowedPorts, csrfToken);
      if (!mutationCheck.ok) {
        writeJson(res, 403, {
          ok: false,
          error: "forbidden_mutation",
          message: mutationCheck.reason,
        });
        return;
      }
    }

    // 3. Route dispatch.
    if (rawPath === "/") {
      if (method !== "GET" && method !== "HEAD") {
        writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      const getCheck = validateGetFetchMetadata(req);
      if (!getCheck.ok) {
        writeJson(res, 403, {
          ok: false,
          error: "forbidden_cross_site",
          message: getCheck.reason,
        });
        return;
      }
      const nonce = generateCspNonce();
      const html = renderControlTowerPage(csrfToken, nonce);
      writeHtml(req, res, 200, html, nonce, method === "HEAD");
      return;
    }

    if (rawPath === "/api/snapshot") {
      if (method !== "GET") {
        writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      const getCheck = validateGetFetchMetadata(req);
      if (!getCheck.ok) {
        writeJson(res, 403, {
          ok: false,
          error: "forbidden_cross_site",
          message: getCheck.reason,
        });
        return;
      }

      const repoParam = searchParams.get("repo");
      let validatedRepoDir: string | undefined;
      if (repoParam !== null && repoParam.length > 0) {
        const registry = await readRegistry({ stateDir: deps.stateDir, env: hostEnv });
        const existsInRegistry = Object.values(registry.workspaces).some(
          (entry) => entry.repo_common_dir === repoParam,
        );
        if (!existsInRegistry) {
          writeJson(res, 400, {
            ok: false,
            error: "invalid_repo_filter",
            message: "Requested repo filter is not registered in registry.json",
          });
          return;
        }
        validatedRepoDir = repoParam;
      }

      try {
        const snapshot = await collectSnapshot(validatedRepoDir);
        writeJson(res, 200, snapshot);
      } catch (error) {
        writeJson(res, 500, {
          ok: false,
          error: "snapshot_failed",
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
      }
      return;
    }

    if (rawPath === "/api/events") {
      if (method !== "GET") {
        writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      const getCheck = validateGetFetchMetadata(req);
      if (!getCheck.ok) {
        writeJson(res, 403, {
          ok: false,
          error: "forbidden_cross_site",
          message: getCheck.reason,
        });
        return;
      }
      if (sseClients.size + logSseStreams.size >= maxSseClients) {
        writeJson(res, 429, {
          ok: false,
          error: "too_many_sse_clients",
          message: `Maximum concurrent SSE client limit (${maxSseClients}) reached`,
        });
        return;
      }

      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      sseClients.add(res);
      if (sseClients.size === 1) {
        startLiveResources();
      }

      const onClose = (): void => {
        removeSseClient(res);
      };
      req.once("close", onClose);
      res.once("close", onClose);
      res.once("error", onClose);

      try {
        const initialSnapshot = await collectSnapshot();
        if (!disposed && sseClients.has(res)) {
          if (
            !writeSseFrame(res, `event: snapshot\ndata: ${JSON.stringify(initialSnapshot)}\n\n`)
          ) {
            removeSseClient(res);
          }
        }
      } catch {
        // Initial snapshot failure is non-fatal; subsequent probe ticks will push updates.
      }
      return;
    }

    if (rawPath === "/api/gc/preview") {
      if (method !== "GET") {
        writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      const getCheck = validateGetFetchMetadata(req);
      if (!getCheck.ok) {
        writeJson(res, 403, {
          ok: false,
          error: "forbidden_cross_site",
          message: getCheck.reason,
        });
        return;
      }

      try {
        const result = await runGcFn({
          dryRun: true,
          all: true,
          cwd: deps.cwd,
          registry: { stateDir: deps.stateDir, env: hostEnv },
          env: hostEnv,
          proxyManager,
          driverRegistry: deps.driverRegistry,
        });
        writeJson(res, 200, {
          ok: true,
          scope: result.scope,
          dry_run: true,
          orphan_count: result.orphans.length,
          orphans: result.orphans.map((orphan) => ({
            workspace_id: orphan.workspace_id,
            repo_common_dir: orphan.repo_common_dir,
            slug: orphan.slug,
            worktree_path: orphan.worktree_path,
            state: orphan.state,
            reason: orphan.reason,
            slot: orphan.slot,
            ports: orphan.ports,
            states: projectStatesRecord(orphan.resources),
            routes: Object.keys(orphan.routes),
            proxy_backend: orphan.proxy_backend,
            aliases: orphan.aliases,
          })),
          warnings: result.warnings.map(sanitizeDiagnosticText),
        });
      } catch (error) {
        writeJson(res, 500, {
          ok: false,
          error: "gc_preview_failed",
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
      }
      return;
    }

    if (rawPath === "/api/gc") {
      if (method !== "POST") {
        writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      try {
        await readJsonBody(req, maxJsonBodyBytes);
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          writeJson(res, 413, { ok: false, error: "payload_too_large", message: error.message });
          return;
        }
        writeJson(res, 400, {
          ok: false,
          error: "invalid_json",
          message: error instanceof Error ? error.message : "Invalid JSON body",
        });
        return;
      }

      try {
        const result = await runGcFn({
          dryRun: false,
          all: true,
          cwd: deps.cwd,
          registry: { stateDir: deps.stateDir, env: hostEnv },
          env: hostEnv,
          proxyManager,
          driverRegistry: deps.driverRegistry,
        });
        for (const cleaned of result.cleanedWorkspaces) {
          doctorCache.delete(cleaned.workspace_id);
        }
        writeJson(res, 200, {
          ok: true,
          scope: result.scope,
          dry_run: false,
          orphan_count: result.orphans.length,
          cleaned_count: result.cleanedWorkspaces.length,
          cleaned_workspaces: result.cleanedWorkspaces.map((w) => ({
            workspace_id: w.workspace_id,
            slug: w.slug,
            worktree_path: w.worktree_path,
            slot: w.slot,
            released_ports: w.released_ports,
            torn_down_states: projectStatesRecord(w.torn_down_resources),
            removed_routes: w.removed_routes,
            unregistered_aliases: w.unregistered_aliases,
          })),
          retained_workspaces: result.retainedWorkspaces,
          failures: result.failures.map((f) => ({
            workspace_id: f.workspace_id,
            slug: f.slug,
            target: f.target,
            kind: f.kind,
            message: sanitizeDiagnosticText(f.message),
          })),
          warnings: result.warnings.map(sanitizeDiagnosticText),
          proxy_reloaded: result.proxyReloaded,
        });
      } catch (error) {
        writeJson(res, 500, {
          ok: false,
          error: "gc_failed",
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
      }
      return;
    }

    const laneAction = extractLaneActionRoute(rawPath);
    if (laneAction) {
      const { action, rawWorkspaceId, rawSnapId } = laneAction;
      const isGetAction =
        action === "logs" ||
        action === "logs_stream" ||
        action === "env_snippet" ||
        action === "error_pack";

      if (isGetAction) {
        if (method !== "GET") {
          writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
          return;
        }
        const getCheck = validateGetFetchMetadata(req);
        if (!getCheck.ok) {
          writeJson(res, 403, {
            ok: false,
            error: "forbidden_cross_site",
            message: getCheck.reason,
          });
          return;
        }
      } else if (action === "snapshots_delete") {
        if (method !== "DELETE") {
          writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "DELETE" });
          return;
        }
      } else if (action === "snapshots_delete_post") {
        if (method !== "POST") {
          writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
          return;
        }
      } else if (method !== "POST") {
        writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }

      let body: Record<string, unknown> = {};
      if (!isGetAction) {
        try {
          body = await readJsonBody(req, maxJsonBodyBytes);
        } catch (error) {
          if (error instanceof PayloadTooLargeError) {
            writeJson(res, 413, { ok: false, error: "payload_too_large", message: error.message });
            return;
          }
          if (error instanceof InvalidJsonBodyError) {
            writeJson(res, 400, { ok: false, error: "invalid_json", message: error.message });
            return;
          }
          writeJson(res, 400, {
            ok: false,
            error: "invalid_body",
            message: "Invalid request body",
          });
          return;
        }
      }

      if (!isSafeWorkspaceIdSegment(rawWorkspaceId)) {
        writeJson(res, 400, {
          ok: false,
          error: "invalid_workspace_id",
          message: "workspaceId must be a 64-character lowercase hex SHA-256 digest",
        });
        return;
      }

      const registry = await readRegistry({ stateDir: deps.stateDir, env: hostEnv });
      const entry = Object.hasOwn(registry.workspaces, rawWorkspaceId)
        ? registry.workspaces[rawWorkspaceId]
        : undefined;
      if (!entry) {
        writeJson(res, 404, {
          ok: false,
          error: "workspace_not_found",
          message: "Workspace ID does not exist in registry.json",
        });
        return;
      }

      if (action === "error_pack") {
        try {
          const telemetrySnapshot: ProxyTelemetrySnapshot | null = deps.telemetryStore
            ? deps.telemetryStore.getSnapshot()
            : await getBuiltinProxyTelemetry(
                { stateDir: deps.stateDir, env: hostEnv },
                1_000,
              ).catch(() => null);
          const pack = await buildLaneErrorPack({
            workspaceId: rawWorkspaceId,
            entry,
            stateDir: deps.stateDir,
            env: hostEnv,
            telemetrySnapshot,
          });
          writeJson(res, 200, {
            ok: true,
            workspace_id: rawWorkspaceId,
            slug: entry.slug,
            markdown: pack.markdown,
            correlated_errors: pack.correlated_errors,
          });
        } catch (error) {
          const isSec = error instanceof XdgPathSecurityError;
          writeJson(res, isSec ? 403 : 500, {
            ok: false,
            error: isSec ? "path_security_violation" : "error_pack_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (action === "snapshots_save") {
        const isPrimary = await resolveIsPrimaryWorkspace(entry);
        if (isPrimary) {
          try {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_snapshot_save",
              outcome: "denied",
              actor: "ui",
              details: { reason: "primary_lane_forbidden" },
            });
          } catch (auditErr) {
            if (auditErr instanceof XdgPathSecurityError) {
              writeJson(res, 403, {
                ok: false,
                error: "path_security_violation",
                message: sanitizeDiagnosticText(auditErr.message),
              });
              return;
            }
          }
          writeJson(res, 403, {
            ok: false,
            error: "primary_lane_forbidden",
            message: "Database snapshots are forbidden on the primary worktree lane.",
          });
          return;
        }

        let snapName: string | undefined;
        if (body.name !== undefined) {
          if (typeof body.name !== "string" || body.name.trim().length === 0) {
            writeJson(res, 400, {
              ok: false,
              error: "invalid_snapshot_name",
              message: "Snapshot name must be a non-empty string",
            });
            return;
          }
          try {
            snapName = assertValidSnapshotName(body.name.trim());
          } catch (err) {
            writeJson(res, 400, {
              ok: false,
              error: "invalid_snapshot_name",
              message: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
            });
            return;
          }
        }
        if (body.force !== undefined && typeof body.force !== "boolean") {
          writeJson(res, 400, {
            ok: false,
            error: "invalid_parameter",
            message: "force must be a boolean when provided",
          });
          return;
        }
        const force = body.force === true;

        try {
          const result = await withWorkspaceOpsLock(
            rawWorkspaceId,
            async () => {
              await assertSafeWorkspaceAuditTarget(rawWorkspaceId, {
                stateDir: deps.stateDir,
                env: hostEnv,
              });
              const saved = await saveSnapshotFn({
                worktreePath: entry.worktree_path,
                registry: { stateDir: deps.stateDir, env: hostEnv },
                env: hostEnv,
                configDir: deps.configDir,
                homeDir: deps.homeDir,
                name: snapName,
                kind: "manual",
                trigger: "manual",
                force,
              });
              await appendUiAuditFailClosed(rawWorkspaceId, {
                action: "ui_snapshot_save",
                outcome: "allowed",
                actor: "ui",
                details: {
                  snapshot_id: saved.snapshot?.id ?? null,
                  snapshot_name: saved.snapshot?.name ?? null,
                  duration_ms: saved.durationMs,
                },
              });
              return saved;
            },
            { stateDir: deps.stateDir, env: hostEnv },
          );
          const allSnaps = await listWorkspaceSnapshotsReadOnly(rawWorkspaceId, {
            stateDir: deps.stateDir,
            env: hostEnv,
          }).catch(() => []);
          writeJson(res, 200, {
            ok: true,
            workspace_id: rawWorkspaceId,
            slug: result.slug,
            snapshot: result.snapshot
              ? (toSnapshotSummaryItems([result.snapshot])[0] ?? null)
              : null,
            snapshots: toSnapshotSummaryItems(allSnaps),
            duration_ms: result.durationMs,
            warnings: result.warnings.map(sanitizeDiagnosticText),
          });
        } catch (error) {
          const isSec = error instanceof XdgPathSecurityError;
          if (!isSec) {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_snapshot_save",
              outcome: "error",
              actor: "ui",
              details: {
                reason: sanitizeDiagnosticText(
                  error instanceof Error ? error.message : String(error),
                ),
              },
            }).catch(() => {});
          }
          writeJson(res, isSec ? 403 : 500, {
            ok: false,
            error: isSec ? "path_security_violation" : "snapshot_save_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (action === "snapshots_restore") {
        if (!isSafeSnapIdSegment(rawSnapId)) {
          writeJson(res, 400, {
            ok: false,
            error: "invalid_snapshot_id",
            message: "Invalid snapshot ID",
          });
          return;
        }
        const isPrimary = await resolveIsPrimaryWorkspace(entry);
        if (isPrimary) {
          try {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_snapshot_restore",
              outcome: "denied",
              actor: "ui",
              details: { reason: "primary_lane_forbidden", target_id: rawSnapId },
            });
          } catch (auditErr) {
            if (auditErr instanceof XdgPathSecurityError) {
              writeJson(res, 403, {
                ok: false,
                error: "path_security_violation",
                message: sanitizeDiagnosticText(auditErr.message),
              });
              return;
            }
          }
          writeJson(res, 403, {
            ok: false,
            error: "primary_lane_forbidden",
            message: "Restoring database snapshots is forbidden on the primary worktree lane.",
          });
          return;
        }

        try {
          const result = await withWorkspaceOpsLock(
            rawWorkspaceId,
            async () => {
              await assertSafeWorkspaceAuditTarget(rawWorkspaceId, {
                stateDir: deps.stateDir,
                env: hostEnv,
              });
              const restored = await restoreSnapshotFn({
                worktreePath: entry.worktree_path,
                registry: { stateDir: deps.stateDir, env: hostEnv },
                env: hostEnv,
                configDir: deps.configDir,
                homeDir: deps.homeDir,
                target: rawSnapId,
              });
              await appendUiAuditFailClosed(rawWorkspaceId, {
                action: "ui_snapshot_restore",
                outcome: "allowed",
                actor: "ui",
                details: {
                  restored_id: restored.restored.id,
                  restored_name: restored.restored.name,
                  safety_snapshot_id: restored.safetySnapshot?.id ?? null,
                  duration_ms: restored.durationMs,
                },
              });
              return restored;
            },
            { stateDir: deps.stateDir, env: hostEnv },
          );
          const allSnaps = await listWorkspaceSnapshotsReadOnly(rawWorkspaceId, {
            stateDir: deps.stateDir,
            env: hostEnv,
          }).catch(() => []);
          writeJson(res, 200, {
            ok: true,
            workspace_id: rawWorkspaceId,
            slug: result.slug,
            restored: toSnapshotSummaryItems([result.restored])[0] ?? null,
            safety_snapshot: result.safetySnapshot
              ? (toSnapshotSummaryItems([result.safetySnapshot])[0] ?? null)
              : null,
            safety_skipped_over_500mb: result.safetySkippedOver500Mb,
            snapshots: toSnapshotSummaryItems(allSnaps),
            duration_ms: result.durationMs,
            warnings: result.warnings.map(sanitizeDiagnosticText),
          });
        } catch (error) {
          const isSec = error instanceof XdgPathSecurityError;
          if (!isSec) {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_snapshot_restore",
              outcome: "error",
              actor: "ui",
              details: {
                target_id: rawSnapId,
                reason: sanitizeDiagnosticText(
                  error instanceof Error ? error.message : String(error),
                ),
              },
            }).catch(() => {});
          }
          writeJson(res, isSec ? 403 : 500, {
            ok: false,
            error: isSec ? "path_security_violation" : "snapshot_restore_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (action === "snapshots_delete" || action === "snapshots_delete_post") {
        if (!isSafeSnapIdSegment(rawSnapId)) {
          writeJson(res, 400, {
            ok: false,
            error: "invalid_snapshot_id",
            message: "Invalid snapshot ID",
          });
          return;
        }
        const isPrimary = await resolveIsPrimaryWorkspace(entry);
        if (isPrimary) {
          try {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_snapshot_delete",
              outcome: "denied",
              actor: "ui",
              details: { reason: "primary_lane_forbidden", target_id: rawSnapId },
            });
          } catch (auditErr) {
            if (auditErr instanceof XdgPathSecurityError) {
              writeJson(res, 403, {
                ok: false,
                error: "path_security_violation",
                message: sanitizeDiagnosticText(auditErr.message),
              });
              return;
            }
          }
          writeJson(res, 403, {
            ok: false,
            error: "primary_lane_forbidden",
            message: "Deleting database snapshots is forbidden on the primary worktree lane.",
          });
          return;
        }

        try {
          const result = await withWorkspaceOpsLock(
            rawWorkspaceId,
            async () => {
              await assertSafeWorkspaceAuditTarget(rawWorkspaceId, {
                stateDir: deps.stateDir,
                env: hostEnv,
              });
              const deleted = await deleteSnapshotFn({
                worktreePath: entry.worktree_path,
                registry: { stateDir: deps.stateDir, env: hostEnv },
                env: hostEnv,
                configDir: deps.configDir,
                homeDir: deps.homeDir,
                target: rawSnapId,
              });
              await appendUiAuditFailClosed(rawWorkspaceId, {
                action: "ui_snapshot_delete",
                outcome: "allowed",
                actor: "ui",
                details: {
                  deleted_id: deleted.deleted.id,
                  deleted_name: deleted.deleted.name,
                },
              });
              return deleted;
            },
            { stateDir: deps.stateDir, env: hostEnv },
          );
          writeJson(res, 200, {
            ok: true,
            workspace_id: rawWorkspaceId,
            slug: result.slug,
            deleted: toSnapshotSummaryItems([result.deleted])[0] ?? null,
            snapshots: toSnapshotSummaryItems(result.remaining),
            warnings: result.warnings.map(sanitizeDiagnosticText),
          });
        } catch (error) {
          const isSec = error instanceof XdgPathSecurityError;
          if (!isSec) {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_snapshot_delete",
              outcome: "error",
              actor: "ui",
              details: {
                target_id: rawSnapId,
                reason: sanitizeDiagnosticText(
                  error instanceof Error ? error.message : String(error),
                ),
              },
            }).catch(() => {});
          }
          writeJson(res, isSec ? 403 : 500, {
            ok: false,
            error: isSec ? "path_security_violation" : "snapshot_delete_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (action === "env_snippet") {
        try {
          const snippet = await buildSafeNonSecretEnvSnippet(entry, {
            configDir: deps.configDir,
            homeDir: deps.homeDir,
            env: hostEnv,
          });
          writeJson(res, 200, {
            ok: true,
            workspace_id: rawWorkspaceId,
            slug: entry.slug,
            ports: snippet.ports,
            routes: snippet.routes,
            vars: snippet.vars,
            snippet: snippet.snippet,
          });
        } catch (error) {
          writeJson(res, 500, {
            ok: false,
            error: "env_snippet_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (action === "logs" || action === "logs_stream") {
        const rawProc = searchParams.get("proc")?.trim() ?? "";
        if (
          rawProc.length > 0 &&
          (rawProc.includes("..") ||
            rawProc.includes("/") ||
            rawProc.includes("\\") ||
            !PROC_ID_PATTERN.test(rawProc))
        ) {
          writeJson(res, 400, {
            ok: false,
            error: "invalid_proc_id",
            message: "Invalid proc query parameter",
          });
          return;
        }

        const rawTail = searchParams.get("tail");
        let tail = 200;
        if (rawTail !== null && rawTail.trim().length > 0) {
          if (!/^\d+$/.test(rawTail.trim())) {
            writeJson(res, 400, {
              ok: false,
              error: "invalid_tail",
              message: "tail query parameter must be an integer between 1 and 2000",
            });
            return;
          }
          tail = Math.min(2000, Math.max(1, Number.parseInt(rawTail.trim(), 10)));
        }

        let candidates: Awaited<ReturnType<typeof listWorkspaceLogCandidates>>;
        try {
          candidates = await listWorkspaceLogCandidates(rawWorkspaceId, {
            stateDir: deps.stateDir,
            env: hostEnv,
          });
        } catch (error) {
          if (error instanceof XdgPathSecurityError) {
            writeJson(res, 403, {
              ok: false,
              error: "path_security_violation",
              message: sanitizeDiagnosticText(error.message),
            });
            return;
          }
          writeJson(res, 500, {
            ok: false,
            error: "logs_list_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
          return;
        }
        const target =
          rawProc.length > 0
            ? candidates.find((c) => c.procId === rawProc || c.procId.startsWith(rawProc))
            : candidates[0];

        if (rawProc.length > 0 && !target) {
          writeJson(res, 404, {
            ok: false,
            error: "process_not_found",
            message: `Process "${rawProc}" was not found for this workspace`,
          });
          return;
        }

        const procsMeta = candidates.map((c) => ({
          procId: c.procId,
          alive: c.alive,
          commandDisplay: c.commandDisplay ? redactTextLine(c.commandDisplay) : null,
          startedAt: c.startedAt ?? null,
        }));

        if (action === "logs") {
          if (!target) {
            writeJson(res, 200, {
              ok: true,
              workspace_id: rawWorkspaceId,
              slug: entry.slug,
              proc_id: null,
              command_display: null,
              alive: false,
              procs: procsMeta,
              lines: [],
              total_bytes: 0,
            });
            return;
          }
          try {
            const readRes = await readTailLines(target.logPath, tail);
            writeJson(res, 200, {
              ok: true,
              workspace_id: rawWorkspaceId,
              slug: entry.slug,
              proc_id: target.procId,
              command_display: target.commandDisplay ? redactTextLine(target.commandDisplay) : null,
              alive: target.alive,
              procs: procsMeta,
              lines: readRes.lines,
              total_bytes: readRes.totalBytes,
            });
          } catch (error) {
            const isSecurityErr = error instanceof XdgPathSecurityError;
            writeJson(res, isSecurityErr ? 403 : 500, {
              ok: false,
              error: isSecurityErr ? "path_security_violation" : "logs_read_failed",
              message: sanitizeDiagnosticText(
                error instanceof Error ? error.message : String(error),
              ),
            });
          }
          return;
        }

        // action === "logs_stream" (SSE)
        if (sseClients.size + logSseStreams.size >= maxSseClients) {
          writeJson(res, 429, {
            ok: false,
            error: "too_many_sse_clients",
            message: `Maximum concurrent SSE client limit (${maxSseClients}) reached`,
          });
          return;
        }

        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "text/event-stream; charset=utf-8",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders?.();

        let streamClosed = false;
        let followHandle: FollowRotatingLogHandle | null = null;
        let streamKeepaliveTimer: ReturnType<typeof setInterval> | null = null;

        const streamRecord = {
          res,
          close: (): void => {
            if (streamClosed) {
              return;
            }
            streamClosed = true;
            if (streamKeepaliveTimer) {
              clearInterval(streamKeepaliveTimer);
              streamKeepaliveTimer = null;
            }
            if (followHandle) {
              followHandle.close();
              followHandle = null;
            }
            logSseStreams.delete(streamRecord);
          },
        };

        logSseStreams.add(streamRecord);
        const onClose = (): void => {
          streamRecord.close();
        };
        req.once("close", onClose);
        res.once("close", onClose);
        res.once("error", onClose);

        const metaPayload = {
          workspace_id: rawWorkspaceId,
          slug: entry.slug,
          proc_id: target?.procId ?? null,
          command_display: target?.commandDisplay ? redactTextLine(target.commandDisplay) : null,
          alive: target?.alive ?? false,
          procs: procsMeta,
        };
        if (!writeSseFrame(res, `event: meta\ndata: ${JSON.stringify(metaPayload)}\n\n`)) {
          streamRecord.close();
          return;
        }

        streamKeepaliveTimer = setInterval(() => {
          if (streamClosed || !writeSseFrame(res, ": keepalive\n\n")) {
            streamRecord.close();
          }
        }, keepaliveIntervalMs);
        streamKeepaliveTimer.unref();

        if (target && !streamClosed) {
          try {
            const handle = await followRotatingLog({
              logPath: target.logPath,
              tailLines: tail,
              pollIntervalMs: 250,
              keepAlive: false,
              onLine: (line) => {
                if (streamClosed) {
                  return;
                }
                if (!writeSseFrame(res, `event: log\ndata: ${JSON.stringify({ line })}\n\n`)) {
                  streamRecord.close();
                }
              },
              onError: () => {
                // Non-fatal transient read error on rotating file.
              },
            });
            if (streamClosed) {
              handle.close();
            } else {
              followHandle = handle;
            }
          } catch {
            // Keep stream open with meta event if log file cannot be followed yet.
          }
        }
        return;
      }

      if (action === "reset") {
        const isPrimary = await resolveIsPrimaryWorkspace(entry);
        if (isPrimary) {
          try {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_reset",
              outcome: "denied",
              actor: "ui",
              details: { reason: "primary_lane_reset_forbidden" },
            });
          } catch (auditErr) {
            if (auditErr instanceof XdgPathSecurityError) {
              writeJson(res, 403, {
                ok: false,
                error: "path_security_violation",
                message: sanitizeDiagnosticText(auditErr.message),
              });
              return;
            }
          }
          writeJson(res, 403, {
            ok: false,
            error: "primary_lane_reset_forbidden",
            message: "Resetting isolated state is forbidden on the primary worktree lane.",
          });
          return;
        }

        const hasSnapshottableDb = Object.values(entry.resources).some(
          (r) => (r.kind ?? r.driver) === "sqlite" || (r.kind ?? r.driver) === "postgres",
        );

        try {
          const resetOutcome = await withWorkspaceOpsLock(
            rawWorkspaceId,
            async () => {
              await assertSafeWorkspaceAuditTarget(rawWorkspaceId, {
                stateDir: deps.stateDir,
                env: hostEnv,
              });

              let safetySnapshot: SaveSnapshotResult["snapshot"] = null;
              let safetySkippedOver500Mb = false;
              const preResetWarnings: string[] = [];

              if (hasSnapshottableDb) {
                try {
                  const safetyRes = await saveSnapshotFn({
                    worktreePath: entry.worktree_path,
                    registry: { stateDir: deps.stateDir, env: hostEnv },
                    env: hostEnv,
                    configDir: deps.configDir,
                    homeDir: deps.homeDir,
                    kind: "auto",
                    trigger: "pre_reset",
                    force: false,
                  });
                  safetySnapshot = safetyRes.snapshot;
                  safetySkippedOver500Mb = safetyRes.pgOver500MbSkip;
                  preResetWarnings.push(...safetyRes.warnings);
                } catch (snapErr) {
                  if (snapErr instanceof XdgPathSecurityError) {
                    throw snapErr;
                  }
                  preResetWarnings.push(
                    `Pre-reset safety snapshot skipped: ${sanitizeDiagnosticText(
                      snapErr instanceof Error ? snapErr.message : String(snapErr),
                    )}`,
                  );
                }
              }

              const upResult = await runUpFn({
                worktreePath: entry.worktree_path,
                resetState: true,
                ...(hasSnapshottableDb ? { skipPreResetSnapshot: true } : {}),
                registry: { stateDir: deps.stateDir, env: hostEnv },
                env: hostEnv,
                configDir: deps.configDir,
                homeDir: deps.homeDir,
                proxyManager,
                driverRegistry: deps.driverRegistry,
              });

              await appendUiAuditFailClosed(rawWorkspaceId, {
                action: "ui_reset",
                outcome: "allowed",
                actor: "ui",
                details: {
                  slug: upResult.slug,
                  safety_snapshot_id: safetySnapshot?.id ?? null,
                  safety_skipped_over_500mb: safetySkippedOver500Mb,
                },
              });

              return { upResult, safetySnapshot, safetySkippedOver500Mb, preResetWarnings };
            },
            { stateDir: deps.stateDir, env: hostEnv },
          );

          doctorCache.delete(rawWorkspaceId);
          const sanitizedSafety = resetOutcome.safetySnapshot
            ? (toSnapshotSummaryItems([resetOutcome.safetySnapshot])[0] ?? null)
            : null;
          writeJson(res, 200, {
            ok: true,
            workspace_id: rawWorkspaceId,
            slug: resetOutcome.upResult.slug,
            slot: resetOutcome.upResult.slot,
            ports: resetOutcome.upResult.ports,
            states: projectStatesRecord(resetOutcome.upResult.resources),
            ...(sanitizedSafety ? { safety_snapshot: sanitizedSafety } : {}),
            ...(resetOutcome.safetySkippedOver500Mb ? { safety_skipped_over_500mb: true } : {}),
            warnings: [...resetOutcome.preResetWarnings, ...resetOutcome.upResult.warnings].map(
              sanitizeDiagnosticText,
            ),
          });
        } catch (error) {
          const isSec = error instanceof XdgPathSecurityError;
          if (!isSec) {
            await appendUiAuditFailClosed(rawWorkspaceId, {
              action: "ui_reset",
              outcome: "error",
              actor: "ui",
              details: {
                reason: sanitizeDiagnosticText(
                  error instanceof Error ? error.message : String(error),
                ),
              },
            }).catch(() => {});
          }
          writeJson(res, isSec ? 403 : 500, {
            ok: false,
            error: isSec ? "path_security_violation" : "reset_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (action === "doctor") {
        const cached = doctorCache.get(rawWorkspaceId);
        if (cached && doctorCacheTtlMs > 0 && Date.now() - cached.storedAtMs < doctorCacheTtlMs) {
          writeJson(res, 200, {
            ...cached.payload,
            cached: true,
          });
          return;
        }

        try {
          // Hardcode `fix: false` — Control Tower doctor endpoint is strictly read-only.
          const doctorResult = await runDoctorFn({
            worktreePath: entry.worktree_path,
            fix: false,
            registry: { stateDir: deps.stateDir, env: hostEnv },
            env: hostEnv,
            configDir: deps.configDir,
            homeDir: deps.homeDir,
            proxyManager,
          });

          const payload: SanitizedDoctorPayload = {
            ok: true,
            workspace_id: rawWorkspaceId,
            slug: entry.slug,
            cached: false,
            checked_at: new Date().toISOString(),
            config_source: doctorResult.configSource,
            artifact_storage: doctorResult.artifactStorage,
            has_errors: doctorResult.hasErrors,
            summary: doctorResult.summary,
            checks: doctorResult.checks.map((check) => ({
              id: check.id,
              category: check.category,
              severity: check.severity,
              message: sanitizeDiagnosticText(check.message),
              ...(check.fix_hint ? { fix_hint: sanitizeDiagnosticText(check.fix_hint) } : {}),
            })),
          };
          if (doctorCacheTtlMs > 0) {
            doctorCache.set(rawWorkspaceId, { storedAtMs: Date.now(), payload });
          }
          writeJson(res, 200, payload);
        } catch (error) {
          writeJson(res, 500, {
            ok: false,
            error: "doctor_failed",
            message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      // action === "down"
      const rawKeepState = body.keep_state;
      if (rawKeepState !== undefined && typeof rawKeepState !== "boolean") {
        writeJson(res, 400, {
          ok: false,
          error: "invalid_parameter",
          message: "keep_state must be a boolean when provided",
        });
        return;
      }

      try {
        const downResult = await runDownFn({
          worktreePath: entry.worktree_path,
          keepState: Boolean(rawKeepState),
          registry: { stateDir: deps.stateDir, env: hostEnv },
          env: hostEnv,
          configDir: deps.configDir,
          homeDir: deps.homeDir,
          proxyManager,
          driverRegistry: deps.driverRegistry,
        });
        doctorCache.delete(rawWorkspaceId);
        writeJson(res, 200, {
          ok: true,
          workspace_id: rawWorkspaceId,
          slug: entry.slug,
          removed: downResult.removed,
          keep_state: downResult.keepState,
          workspace_state: downResult.workspaceState,
          released_slot: downResult.releasedSlot,
          released_ports: downResult.releasedPorts,
          stopped_procs: (downResult.stoppedProcs ?? []).map((p) => ({
            ...p,
            command_display: redactTextLine(p.command_display),
          })),
          torn_down_states: projectStatesRecord(downResult.tornDownResources),
          kept_states: projectStatesRecord(downResult.keptResources),
          unregistered_aliases: downResult.unregisteredAliases,
          proxy_reloaded: downResult.proxyReloaded,
          warnings: downResult.warnings.map(sanitizeDiagnosticText),
        });
      } catch (error) {
        writeJson(res, 500, {
          ok: false,
          error: "down_failed",
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
      }
      return;
    }

    writeJson(res, 404, {
      ok: false,
      error: "not_found",
      message: `Unknown Control Tower endpoint: ${method} ${rawPath}`,
    });
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    for (const stream of Array.from(logSseStreams)) {
      stream.close();
      try {
        if (!stream.res.writableEnded && !stream.res.destroyed) {
          stream.res.end();
        }
      } catch {
        // Ignore teardown errors.
      }
    }
    logSseStreams.clear();
    for (const client of Array.from(sseClients)) {
      try {
        if (!client.writableEnded && !client.destroyed) {
          client.end();
        }
      } catch {
        // Ignore teardown errors.
      }
    }
    sseClients.clear();
    stopLiveResources();
    doctorCache.clear();
  };

  return {
    handleRequest,
    dispose,
    getCsrfToken: () => csrfToken,
    getActiveSseClientCount: () => sseClients.size + logSseStreams.size,
    getActiveLogWatcherCount: () => logSseStreams.size,
    isPortProbeTimerActive: () => portProbeTimer !== null,
    isStateWatcherActive: () => stateWatcher !== null,
    isTelemetrySubscriptionActive: () =>
      telemetryUnsubscribe !== null || standaloneTelemetryTimer !== null,
    getMetrics: () => ({
      activeSseClients: sseClients.size + logSseStreams.size,
      portProbeTimerActive: portProbeTimer !== null,
      keepaliveTimerActive: keepaliveTimer !== null,
      stateWatcherActive: stateWatcher !== null,
      telemetrySubscriptionActive:
        telemetryUnsubscribe !== null || standaloneTelemetryTimer !== null,
    }),
  };
}
