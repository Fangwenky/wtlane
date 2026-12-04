import { type FSWatcher, watch } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type DoctorOptions, type DoctorResult, runDoctor } from "../core/doctor.js";
import { type GcOptions, type GcResult, runGc } from "../core/gc.js";
import { type DownOptions, type DownResult, runDown } from "../core/orchestrator.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import { readRegistry } from "../core/registry.js";
import type { ResourceMetadata } from "../core/registry-schema.js";
import type { DriverRegistry } from "../drivers/index.js";
import {
  createDefaultProxyManager,
  getBuiltinProxyTelemetry,
  type ProxyBackendKind,
  type ProxyManager,
  type ProxyTelemetryRecord,
  type ProxyTelemetrySnapshot,
  type ProxyTelemetryStore,
} from "../proxy/index.js";
import { WORKSPACE_ID_PATTERN } from "../utils/xdg.js";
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
  readonly runGcFn?: (options?: GcOptions) => Promise<GcResult>;
}

export interface ControlTowerHandler {
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  dispose(): Promise<void>;
  getCsrfToken(): string;
  getActiveSseClientCount(): number;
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

function writeHtml(
  res: ServerResponse,
  statusCode: number,
  html: string,
  nonce: string,
  headOnly = false,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  const body = Buffer.from(html, "utf8");
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    "Content-Security-Policy": buildHtmlCsp(nonce),
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.byteLength),
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

function renderControlTowerShellHtml(csrfToken: string, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="wtlane-csrf" content="${csrfToken}">
<title>wtlane Control Tower</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 2rem; background: #0f172a; color: #e2e8f0; }
  main { max-width: 820px; margin: 0 auto; }
  h1 { margin: 0 0 0.5rem; font-size: 1.5rem; }
  p { color: #94a3b8; }
  code { background: #1e293b; padding: 0.15rem 0.4rem; border-radius: 4px; color: #38bdf8; }
</style>
</head>
<body>
  <main id="app" data-wtlane-control-tower="ready">
    <h1>wtlane Control Tower</h1>
    <p>Local Control Tower API &amp; SSE backend is active. Endpoints: <code>/api/snapshot</code>, <code>/api/events</code>, <code>/api/gc/preview</code>.</p>
  </main>
  <script nonce="${nonce}">
    (() => {
      const meta = document.querySelector('meta[name="wtlane-csrf"]');
      if (meta && meta.getAttribute("content")) {
        document.documentElement.dataset.wtlaneCsrfReady = "1";
      }
    })();
  </script>
</body>
</html>
`;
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

function extractLaneActionRoute(
  rawPath: string,
): { readonly action: "doctor" | "down"; readonly rawWorkspaceId: string } | null {
  const prefix = "/api/lanes/";
  if (!rawPath.startsWith(prefix)) {
    return null;
  }
  if (rawPath.endsWith("/doctor")) {
    return {
      action: "doctor",
      rawWorkspaceId: rawPath.slice(prefix.length, rawPath.length - "/doctor".length),
    };
  }
  if (rawPath.endsWith("/down")) {
    return {
      action: "down",
      rawWorkspaceId: rawPath.slice(prefix.length, rawPath.length - "/down".length),
    };
  }
  return null;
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
  const runGcFn = deps.runGcFn ?? runGc;

  const sseClients = new Set<ServerResponse>();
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

    // 2. Enforce full 4-layer mutation guardrails on ALL POST requests before
    //    evaluating workspace IDs or touching state.
    if (method === "POST") {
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
      const html = renderControlTowerShellHtml(csrfToken, nonce);
      writeHtml(res, 200, html, nonce, method === "HEAD");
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
      if (sseClients.size >= maxSseClients) {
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
      if (method !== "POST") {
        writeJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }

      let body: Record<string, unknown>;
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
        writeJson(res, 400, { ok: false, error: "invalid_body", message: "Invalid request body" });
        return;
      }

      const { action, rawWorkspaceId } = laneAction;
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
    getActiveSseClientCount: () => sseClients.size,
    isPortProbeTimerActive: () => portProbeTimer !== null,
    isStateWatcherActive: () => stateWatcher !== null,
    isTelemetrySubscriptionActive: () =>
      telemetryUnsubscribe !== null || standaloneTelemetryTimer !== null,
    getMetrics: () => ({
      activeSseClients: sseClients.size,
      portProbeTimerActive: portProbeTimer !== null,
      keepaliveTimerActive: keepaliveTimer !== null,
      stateWatcherActive: stateWatcher !== null,
      telemetrySubscriptionActive:
        telemetryUnsubscribe !== null || standaloneTelemetryTimer !== null,
    }),
  };
}
