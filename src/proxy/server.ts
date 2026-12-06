import { readFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type https from "node:https";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { RESERVED_CONTROL_TOWER_HOSTNAME } from "../config/constants.js";
import type { Registry, WorkspaceRegistryEntry } from "../core/registry-schema.js";
import { resolveRegistryPath } from "../utils/xdg.js";
import { type ProxyTelemetrySnapshot, ProxyTelemetryStore } from "./telemetry.js";
import { formatRouteUrl, type ProxyBackendKind, type ProxyProtocol } from "./types.js";

export const WTLANE_HOP_HEADER = "x-wtlane-hop" as const;

export interface ProxyMemoryRoute {
  readonly hostname: string;
  readonly path: string;
  readonly port: number;
  readonly service: string;
  readonly routeName: string;
  readonly workspaceId: string;
  readonly slug: string;
  readonly worktreePath: string;
  readonly proxyMode: ProxyBackendKind;
}

export interface DiagnosticResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  "Cache-Control": "no-store",
};

/**
 * Escapes all HTML special characters (`&`, `<`, `>`, `"`, `'`) to strictly
 * prevent XSS in 404 and 502 diagnostic pages.
 */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strips CR and LF characters from HTTP header values to prevent header
 * splitting / CRLF injection.
 */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, "");
}

/**
 * Normalizes a request `Host` header: strips port, lowercases, strips trailing
 * FQDN dot, and removes CR/LF characters.
 */
export function normalizeHostHeader(rawHost: string | undefined): string {
  if (!rawHost) {
    return "";
  }
  const cleaned = sanitizeHeaderValue(rawHost).trim().toLowerCase();
  if (cleaned.length === 0) {
    return "";
  }
  if (cleaned.startsWith("[")) {
    const closeIdx = cleaned.indexOf("]");
    if (closeIdx > 0) {
      return cleaned.slice(0, closeIdx + 1);
    }
  }
  const colonIdx = cleaned.lastIndexOf(":");
  const withoutPort = colonIdx > 0 ? cleaned.slice(0, colonIdx) : cleaned;
  return withoutPort.replace(/\.+$/, "");
}

function normalizeClientIp(remoteAddress: string | undefined): string {
  if (!remoteAddress) {
    return "127.0.0.1";
  }
  if (remoteAddress.startsWith("::ffff:")) {
    return remoteAddress.slice("::ffff:".length);
  }
  return sanitizeHeaderValue(remoteAddress);
}

export function isTrustedLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) {
    return false;
  }
  return (
    remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1"
  );
}

function readFirstHeaderValue(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return sanitizeHeaderValue(value).split(",")[0]?.trim() ?? "";
  }
  if (Array.isArray(value) && value.length > 0) {
    return (
      sanitizeHeaderValue(value[0] ?? "")
        .split(",")[0]
        ?.trim() ?? ""
    );
  }
  return "";
}

export function detectLoopHop(headers: IncomingMessage["headers"]): boolean {
  const raw = readFirstHeaderValue(headers[WTLANE_HOP_HEADER]);
  if (!raw) {
    return false;
  }
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed)) {
    return parsed >= 1;
  }
  return raw.length > 0;
}

export function resolveEffectiveForwardedProto(
  req: Pick<IncomingMessage, "headers" | "socket">,
  serverProtocol: ProxyProtocol = "http",
): ProxyProtocol {
  if (isTrustedLoopbackAddress(req.socket?.remoteAddress)) {
    const incomingProto = readFirstHeaderValue(req.headers["x-forwarded-proto"]).toLowerCase();
    if (incomingProto === "https" || incomingProto === "http") {
      return incomingProto;
    }
  }
  return serverProtocol;
}

export function wantsJsonResponse(acceptHeader: string | string[] | undefined): boolean {
  if (typeof acceptHeader === "string") {
    return acceptHeader.toLowerCase().includes("application/json");
  }
  if (Array.isArray(acceptHeader)) {
    return acceptHeader.some((entry) => entry.toLowerCase().includes("application/json"));
  }
  return false;
}

const PROTECTED_END_TO_END_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
]);

/**
 * Builds forwarded request headers with `X-Forwarded-Host`,
 * `X-Forwarded-Proto`, and `X-Forwarded-For` cleanly sanitized against CR/LF
 * injection, strips hop-by-hop headers (`keep-alive`, `proxy-connection`, and
 * any custom tokens named in the incoming `Connection` header), and forces
 * `Connection: close` so upstream HTTP/1.1 servers never hold idle sockets open.
 */
export function buildForwardedHeaders(
  req: Pick<IncomingMessage, "headers" | "socket">,
  fallbackHost: string,
  serverProtocol: ProxyProtocol = "http",
  options?: { readonly preserveForwardedHost?: boolean },
): Record<string, string | string[]> {
  const hopByHopToStrip = new Set<string>(["connection", "keep-alive", "proxy-connection"]);
  const rawConnection = req.headers.connection;
  const connectionValues = Array.isArray(rawConnection)
    ? rawConnection
    : typeof rawConnection === "string"
      ? [rawConnection]
      : [];
  for (const rawVal of connectionValues) {
    for (const token of sanitizeHeaderValue(rawVal).split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized.length > 0 && !PROTECTED_END_TO_END_HEADERS.has(normalized)) {
        hopByHopToStrip.add(normalized);
      }
    }
  }

  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (hopByHopToStrip.has(lowerKey)) {
      continue;
    }
    if (Array.isArray(value)) {
      out[lowerKey] = value.map(sanitizeHeaderValue);
    } else {
      out[lowerKey] = sanitizeHeaderValue(value);
    }
  }

  const incomingForwardedHost = readFirstHeaderValue(req.headers["x-forwarded-host"]);
  const originalHost = sanitizeHeaderValue(
    options?.preserveForwardedHost && incomingForwardedHost.length > 0
      ? incomingForwardedHost
      : typeof req.headers.host === "string" && req.headers.host.trim().length > 0
        ? req.headers.host.trim()
        : fallbackHost,
  );
  const clientIp = normalizeClientIp(req.socket?.remoteAddress);
  const priorForwardedFor =
    typeof req.headers["x-forwarded-for"] === "string"
      ? sanitizeHeaderValue(req.headers["x-forwarded-for"]).trim()
      : Array.isArray(req.headers["x-forwarded-for"])
        ? req.headers["x-forwarded-for"].map(sanitizeHeaderValue).join(", ").trim()
        : "";
  const effectiveProto = resolveEffectiveForwardedProto(req, serverProtocol);

  out.connection = "close";
  out["x-forwarded-host"] = originalHost;
  out["x-forwarded-proto"] = effectiveProto;
  out["x-forwarded-for"] = priorForwardedFor ? `${priorForwardedFor}, ${clientIp}` : clientIp;
  out[WTLANE_HOP_HEADER] = "1";

  return out;
}

export function buildRouteTableFromRegistry(registry: Registry): Map<string, ProxyMemoryRoute[]> {
  const byHost = new Map<string, ProxyMemoryRoute[]>();

  for (const entry of Object.values(registry.workspaces)) {
    // Only load active workspaces; ignore stopped entries.
    if (entry.state === "stopped") {
      continue;
    }
    for (const [routeName, route] of Object.entries(entry.routes)) {
      if (route.proxy_mode === "off") {
        continue;
      }
      const hostname = normalizeHostHeader(route.host);
      if (
        !hostname ||
        hostname === "127.0.0.1" ||
        hostname === "::1" ||
        hostname === "[::1]" ||
        hostname === RESERVED_CONTROL_TOWER_HOSTNAME
      ) {
        continue;
      }
      const memRoute: ProxyMemoryRoute = {
        hostname,
        path: route.path || "/",
        port: route.port,
        service: route.service,
        routeName,
        workspaceId: entry.workspace_id,
        slug: entry.slug,
        worktreePath: entry.worktree_path,
        proxyMode: route.proxy_mode,
      };
      const existing = byHost.get(hostname);
      if (existing) {
        existing.push(memRoute);
      } else {
        byHost.set(hostname, [memRoute]);
      }
    }
  }

  for (const list of byHost.values()) {
    list.sort((a, b) => b.path.length - a.path.length || a.routeName.localeCompare(b.routeName));
  }

  return byHost;
}

function matchPathPrefix(requestUrl: string | undefined, routePath: string): boolean {
  if (routePath === "/" || routePath === "") {
    return true;
  }
  const rawUrl = requestUrl ?? "/";
  const queryIdx = rawUrl.indexOf("?");
  const pathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);
  if (pathname === routePath) {
    return true;
  }
  const normalizedPrefix = routePath.endsWith("/") ? routePath : `${routePath}/`;
  return pathname.startsWith(normalizedPrefix);
}

export function render404Response(params: {
  readonly requestedHost: string;
  readonly routes: readonly ProxyMemoryRoute[];
  readonly proxyPort: number;
  readonly proxyProtocol?: ProxyProtocol;
  readonly accept?: string | string[];
}): DiagnosticResponse {
  const { requestedHost, routes, proxyPort, accept } = params;
  const proto = params.proxyProtocol ?? "http";
  const activeRoutesList = routes.map((route) => ({
    hostname: route.hostname,
    path: route.path,
    url: formatRouteUrl(proto, route.hostname, proxyPort, route.path),
    slug: route.slug,
    service: route.service,
    port: route.port,
    worktree_path: route.worktreePath,
  }));

  if (wantsJsonResponse(accept)) {
    return {
      statusCode: 404,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: `${JSON.stringify(
        {
          error: "route_not_found",
          status: 404,
          message: `No active wtlane route matches host "${requestedHost || "(empty)"}"`,
          requested_host: requestedHost,
          active_routes: activeRoutesList,
        },
        null,
        2,
      )}\n`,
    };
  }

  const safeRequestedHost = escapeHtml(requestedHost || "(empty)");
  const rowsHtml =
    activeRoutesList.length > 0
      ? activeRoutesList
          .map((item) => {
            const safeUrl = escapeHtml(item.url);
            const safeSlug = escapeHtml(item.slug);
            const safeService = escapeHtml(item.service);
            const safePort = escapeHtml(String(item.port));
            const safePath = escapeHtml(item.worktree_path);
            return `<li><code>${safeUrl}</code> &rarr; <strong>${safeSlug}</strong> (${safeService}, 127.0.0.1:${safePort}) <small>${safePath}</small></li>`;
          })
          .join("\n")
      : "<li>No active <code>.localhost</code> routes registered. Run <code>wtlane up</code> inside a worktree.</li>";

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>404 Route Not Found — wtlane proxy</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; color: #1f2937; }
  code { background: #f3f4f6; padding: 0.15rem 0.35rem; border-radius: 4px; }
  ul { line-height: 1.7; }
</style>
</head>
<body>
  <h1>404 Not Found — wtlane proxy</h1>
  <p>No active route matched Host <code>${safeRequestedHost}</code>.</p>
  <h2>Active <code>.localhost</code> routes (${activeRoutesList.length})</h2>
  <ul>
    ${rowsHtml}
  </ul>
</body>
</html>
`;

  return {
    statusCode: 404,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
    },
    body: html,
  };
}

export function render502Response(params: {
  readonly requestedHost: string;
  readonly route: ProxyMemoryRoute;
  readonly errorMessage: string;
  readonly accept?: string | string[];
}): DiagnosticResponse {
  const { requestedHost, route, errorMessage, accept } = params;
  const suggestion = `wtlane exec --worktree ${route.worktreePath} -- <start-command>`;

  if (wantsJsonResponse(accept)) {
    return {
      statusCode: 502,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: `${JSON.stringify(
        {
          error: "bad_gateway",
          status: 502,
          message: `Upstream service "${route.service}" on port ${route.port} refused connection`,
          requested_host: requestedHost,
          route: {
            name: route.routeName,
            service: route.service,
            slug: route.slug,
            worktree_path: route.worktreePath,
            port: route.port,
            hostname: route.hostname,
            path: route.path,
          },
          detail: errorMessage,
          hint: suggestion,
        },
        null,
        2,
      )}\n`,
    };
  }

  const safeHost = escapeHtml(requestedHost || route.hostname);
  const safeSlug = escapeHtml(route.slug);
  const safeWorktreePath = escapeHtml(route.worktreePath);
  const safeService = escapeHtml(route.service);
  const safePort = escapeHtml(String(route.port));
  const safeDetail = escapeHtml(errorMessage);
  const safeSuggestion = escapeHtml(suggestion);

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>502 Bad Gateway — wtlane proxy</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; color: #1f2937; }
  code, pre { background: #f3f4f6; padding: 0.2rem 0.4rem; border-radius: 4px; }
  pre { padding: 0.75rem 1rem; overflow-x: auto; }
  dt { font-weight: 600; margin-top: 0.5rem; }
  dd { margin-left: 0; color: #374151; }
</style>
</head>
<body>
  <h1>502 Bad Gateway — wtlane proxy</h1>
  <p>Could not connect to upstream service <code>${safeService}</code> for host <code>${safeHost}</code>.</p>
  <dl>
    <dt>Worktree slug</dt>
    <dd><code>${safeSlug}</code></dd>
    <dt>Worktree path</dt>
    <dd><code>${safeWorktreePath}</code></dd>
    <dt>Expected upstream port</dt>
    <dd><code>127.0.0.1:${safePort}</code> (with <code>[::1]:${safePort}</code> fallback)</dd>
    <dt>Error</dt>
    <dd><code>${safeDetail}</code></dd>
  </dl>
  <h2>Next step</h2>
  <p>Start the service inside this worktree using <code>wtlane exec</code>:</p>
  <pre>${safeSuggestion}</pre>
</body>
</html>
`;

  return {
    statusCode: 502,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
    },
    body: html,
  };
}

/**
 * Tracks temporary post-connect `error` guards attached to sockets returned by
 * `connectSingleTcp()` so an async `ECONNRESET` during the microtask handoff
 * between `connect` and `http.request` / `handleUpgrade` never crashes the
 * proxy daemon with an uncaught `error` event.
 */
const pendingConnectErrorGuards = new WeakMap<net.Socket, (error: Error) => void>();

function releaseConnectErrorGuard(socket: net.Socket): void {
  const guard = pendingConnectErrorGuards.get(socket);
  if (guard) {
    socket.removeListener("error", guard);
    pendingConnectErrorGuards.delete(socket);
  }
}

function connectSingleTcp(
  host: string,
  port: number,
  family: 4 | 6,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port, family });
    let settled = false;

    const onTimeout = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      const err = new Error(
        `Connection to ${host}:${port} timed out after ${timeoutMs}ms`,
      ) as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      socket.destroy();
      reject(err);
    };

    const onConnect = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.setTimeout(0);
      socket.removeListener("timeout", onTimeout);
      // Keep a safe error guard attached across the microtask boundary until
      // the caller (`http.request` or `handleUpgrade`) binds its own handler.
      const guardError = (): void => {
        if (!socket.destroyed) {
          socket.destroy();
        }
      };
      socket.on("error", guardError);
      pendingConnectErrorGuards.set(socket, guardError);
      socket.removeListener("error", onError);
      resolve(socket);
    };

    const onError = (error: NodeJS.ErrnoException): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.setTimeout(0);
      socket.removeListener("connect", onConnect);
      socket.removeListener("timeout", onTimeout);
      socket.destroy();
      reject(error);
    };

    socket.setTimeout(timeoutMs);
    socket.once("timeout", onTimeout);
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

/**
 * Connects to upstream `127.0.0.1:<port>` first; if `ECONNREFUSED` occurs
 * during the connection handshake, transparently retries `[::1]:<port>` so
 * IPv6-only listeners work seamlessly for both HTTP and WebSocket traffic.
 */
export async function connectUpstreamWithFallback(
  port: number,
  timeoutMs = 5_000,
): Promise<net.Socket> {
  try {
    return await connectSingleTcp("127.0.0.1", port, 4, timeoutMs);
  } catch (ipv4Error) {
    const errCode = (ipv4Error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode !== "ECONNREFUSED" && errCode !== "EHOSTUNREACH") {
      throw ipv4Error;
    }
    try {
      return await connectSingleTcp("::1", port, 6, timeoutMs);
    } catch (ipv6Error) {
      const v6Code = (ipv6Error as NodeJS.ErrnoException | undefined)?.code;
      // If IPv6 is disabled on the host, surface the clearer IPv4 error.
      if (v6Code === "EAFNOSUPPORT" || v6Code === "EADDRNOTAVAIL" || v6Code === "ENETUNREACH") {
        throw ipv4Error;
      }
      throw ipv6Error;
    }
  }
}

export function render508Response(params: {
  readonly requestedHost: string;
  readonly accept?: string | string[];
}): DiagnosticResponse {
  const { requestedHost, accept } = params;
  if (wantsJsonResponse(accept)) {
    return {
      statusCode: 508,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: `${JSON.stringify(
        {
          error: "loop_detected",
          status: 508,
          message: `Proxy forwarding loop detected via ${WTLANE_HOP_HEADER} for host "${requestedHost || "(empty)"}"`,
          requested_host: requestedHost,
        },
        null,
        2,
      )}\n`,
    };
  }
  const safeHost = escapeHtml(requestedHost || "(empty)");
  return {
    statusCode: 508,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
    },
    body: `508 Loop Detected — wtlane proxy refused recursive request (${WTLANE_HOP_HEADER}) for ${safeHost}\n`,
  };
}

export function buildRawUpgradeRequest(
  req: IncomingMessage,
  fallbackHost: string,
  serverProtocol: ProxyProtocol = "http",
  options?: { readonly preserveForwardedHost?: boolean },
): string {
  const method = sanitizeHeaderValue(req.method ?? "GET");
  const url = sanitizeHeaderValue(req.url ?? "/");
  const httpVersion = sanitizeHeaderValue(req.httpVersion || "1.1");

  const clientIp = normalizeClientIp(req.socket?.remoteAddress);
  const incomingForwardedHost = readFirstHeaderValue(req.headers["x-forwarded-host"]);
  const originalHost = sanitizeHeaderValue(
    options?.preserveForwardedHost && incomingForwardedHost.length > 0
      ? incomingForwardedHost
      : typeof req.headers.host === "string" && req.headers.host.trim().length > 0
        ? req.headers.host.trim()
        : fallbackHost,
  );
  const effectiveProto = resolveEffectiveForwardedProto(req, serverProtocol);

  const lines: string[] = [`${method} ${url} HTTP/${httpVersion}`];
  let priorForwardedFor = "";
  const rawHeaders = req.rawHeaders;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const rawName = sanitizeHeaderValue(rawHeaders[i] ?? "");
    const rawVal = sanitizeHeaderValue(rawHeaders[i + 1] ?? "");
    if (!rawName) {
      continue;
    }
    const lower = rawName.toLowerCase();
    if (lower === "x-forwarded-for") {
      priorForwardedFor = priorForwardedFor ? `${priorForwardedFor}, ${rawVal}` : rawVal;
      continue;
    }
    if (
      lower === "x-forwarded-host" ||
      lower === "x-forwarded-proto" ||
      lower === WTLANE_HOP_HEADER
    ) {
      continue;
    }
    lines.push(`${rawName}: ${rawVal}`);
  }

  lines.push(`X-Forwarded-Host: ${originalHost}`);
  lines.push(`X-Forwarded-Proto: ${effectiveProto}`);
  lines.push(
    `X-Forwarded-For: ${priorForwardedFor ? `${priorForwardedFor}, ${clientIp}` : clientIp}`,
  );
  lines.push("X-Wtlane-Hop: 1");
  lines.push("", "");
  return lines.join("\r\n");
}

function writeDiagnosticResponse(res: ServerResponse, diagnostic: DiagnosticResponse): void {
  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }
  const bodyBuf = Buffer.from(diagnostic.body, "utf8");
  res.writeHead(diagnostic.statusCode, {
    ...diagnostic.headers,
    "Content-Length": String(bodyBuf.byteLength),
  });
  res.end(bodyBuf);
}

export interface EmbeddedControlTowerHandler {
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  dispose(): Promise<void>;
}

export interface BuiltinProxyServerOptions {
  readonly stateDir: string;
  readonly port: number;
  readonly connectTimeoutMs?: number;
  readonly log?: (message: string) => void;
  readonly telemetry?: ProxyTelemetryStore;
  readonly startedAt?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly enableControlTower?: boolean;
  readonly controlTowerHandler?: EmbeddedControlTowerHandler;
  readonly tls?: { readonly cert: Buffer | string; readonly key: Buffer | string } | null;
}

async function readRegistryForProxy(stateDir: string): Promise<Registry> {
  const registryPath = resolveRegistryPath({ stateDir });
  let content: string;
  try {
    content = await readFile(registryPath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return { version: 1, workspaces: {}, updated_at: new Date().toISOString() };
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
    workspaces: Record<string, WorkspaceRegistryEntry>;
    updated_at?: string;
  };
  return {
    version: 1,
    workspaces: obj.workspaces,
    updated_at: typeof obj.updated_at === "string" ? obj.updated_at : new Date().toISOString(),
  };
}

export class BuiltinProxyServer {
  private readonly stateDir: string;
  private readonly port: number;
  private readonly connectTimeoutMs: number;
  private readonly log: (message: string) => void;
  private readonly telemetry: ProxyTelemetryStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly startedAtMs: number;
  private readonly enableControlTower: boolean;
  private readonly protocol: ProxyProtocol;
  private readonly tlsOptions: {
    readonly cert: Buffer | string;
    readonly key: Buffer | string;
  } | null;
  private controlTowerHandler: EmbeddedControlTowerHandler | null;
  private controlTowerHandlerInit: Promise<EmbeddedControlTowerHandler | null> | null = null;
  private server: http.Server | https.Server | null;
  private routesByHost = new Map<string, ProxyMemoryRoute[]>();
  private readonly activeUpgradeSockets = new Set<net.Socket>();
  private actualPort: number;

  constructor(options: BuiltinProxyServerOptions) {
    this.stateDir = options.stateDir;
    this.port = options.port;
    this.actualPort = options.port;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.log = options.log ?? (() => {});
    this.env = options.env ?? process.env;
    const parsedStartedAt = options.startedAt ? Date.parse(options.startedAt) : Number.NaN;
    this.startedAtMs = Number.isFinite(parsedStartedAt) ? parsedStartedAt : Date.now();
    this.enableControlTower = options.enableControlTower !== false;
    this.tlsOptions = options.tls ?? null;
    this.protocol = options.tls ? "https" : "http";
    this.controlTowerHandler = options.controlTowerHandler ?? null;
    this.telemetry =
      options.telemetry ??
      new ProxyTelemetryStore(options.startedAt ? { startedAt: options.startedAt } : {});

    if (options.tls) {
      // Defer importing `node:https` until `listen()` so HTTP-only daemons stay lean.
      this.server = null;
    } else {
      const srv = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      srv.on("upgrade", (req, socket, head) => {
        void this.handleUpgrade(req, socket as net.Socket, head);
      });
      this.server = srv;
    }
  }

  get serverProtocol(): ProxyProtocol {
    return this.protocol;
  }

  getControlTowerHandler(): EmbeddedControlTowerHandler | null {
    return this.controlTowerHandler;
  }

  private async resolveControlTowerHandler(): Promise<EmbeddedControlTowerHandler | null> {
    if (!this.enableControlTower) {
      return null;
    }
    if (this.controlTowerHandler) {
      return this.controlTowerHandler;
    }
    if (!this.controlTowerHandlerInit) {
      this.controlTowerHandlerInit = import("../ui/handler.js")
        .then(({ createControlTowerHandler }) => {
          const handler = createControlTowerHandler({
            stateDir: this.stateDir,
            env: this.env,
            getAllowedPorts: () => [this.actualPort],
            telemetryStore: this.telemetry,
            embeddedProxy: {
              backend: "builtin",
              getPort: () => this.actualPort,
              getUptimeMs: () => Math.max(0, Date.now() - this.startedAtMs),
            },
          });
          this.controlTowerHandler = handler;
          return handler;
        })
        .catch(() => {
          this.controlTowerHandlerInit = null;
          return null;
        });
    }
    return this.controlTowerHandlerInit;
  }

  get listeningPort(): number {
    return this.actualPort;
  }

  getTelemetryStore(): ProxyTelemetryStore {
    return this.telemetry;
  }

  getTelemetrySnapshot(now?: number): ProxyTelemetrySnapshot {
    return this.telemetry.getSnapshot(now);
  }

  getRoutesSnapshot(): ProxyMemoryRoute[] {
    const list: ProxyMemoryRoute[] = [];
    for (const routes of this.routesByHost.values()) {
      list.push(...routes);
    }
    return list;
  }

  getActiveRouteCount(): number {
    let count = 0;
    for (const routes of this.routesByHost.values()) {
      count += routes.length;
    }
    return count;
  }

  async reloadFromRegistry(): Promise<number> {
    const registry = await readRegistryForProxy(this.stateDir);
    const nextMap = buildRouteTableFromRegistry(registry);
    this.routesByHost = nextMap;
    return this.getActiveRouteCount();
  }

  setRoutesFromRegistry(registry: Registry): number {
    this.routesByHost = buildRouteTableFromRegistry(registry);
    return this.getActiveRouteCount();
  }

  private async ensureServer(): Promise<http.Server | https.Server> {
    if (this.server) {
      return this.server;
    }
    const { default: httpsMod } = await import("node:https");
    const srv = httpsMod.createServer(
      { cert: this.tlsOptions?.cert, key: this.tlsOptions?.key },
      (req, res) => {
        void this.handleHttpRequest(req, res);
      },
    );
    srv.on("upgrade", (req, socket, head) => {
      void this.handleUpgrade(req, socket as net.Socket, head);
    });
    this.server = srv;
    return srv;
  }

  async listen(): Promise<number> {
    const srv = await this.ensureServer();
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        srv.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        srv.removeListener("error", onError);
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        }
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      // Strictly bind 127.0.0.1 only — never 0.0.0.0.
      srv.listen({ host: "127.0.0.1", port: this.port });
    });
    return this.actualPort;
  }

  async closeGracefully(drainTimeoutMs = 3_000): Promise<void> {
    if (this.controlTowerHandler) {
      await this.controlTowerHandler.dispose().catch(() => {});
    }
    const srv = this.server;
    if (!srv) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(forceTimer);
        resolve();
      };

      const forceTimer = setTimeout(() => {
        for (const sock of this.activeUpgradeSockets) {
          sock.destroy();
        }
        this.activeUpgradeSockets.clear();
        srv.closeAllConnections();
        finish();
      }, drainTimeoutMs);
      forceTimer.unref();

      srv.close(() => {
        finish();
      });
      srv.closeIdleConnections();
    });
  }

  private matchHostCandidate(
    hostname: string,
    requestUrl: string | undefined,
  ): ProxyMemoryRoute | null {
    if (!hostname || hostname === RESERVED_CONTROL_TOWER_HOSTNAME) {
      return null;
    }
    const candidates = this.routesByHost.get(hostname);
    if (!candidates || candidates.length === 0) {
      return null;
    }
    for (const candidate of candidates) {
      if (matchPathPrefix(requestUrl, candidate.path)) {
        return candidate;
      }
    }
    return null;
  }

  private lookupRoute(req: IncomingMessage): {
    hostname: string;
    route: ProxyMemoryRoute | null;
    matchedViaForwardedHost: boolean;
  } {
    const hostname = normalizeHostHeader(req.headers.host);
    const direct = this.matchHostCandidate(hostname, req.url);
    if (direct) {
      return { hostname, route: direct, matchedViaForwardedHost: false };
    }

    // Trusted loopback chain fallback (e.g. portless rewriting Host to 127.0.0.1:<relayPort>)
    if (isTrustedLoopbackAddress(req.socket?.remoteAddress)) {
      const forwardedHost = normalizeHostHeader(
        readFirstHeaderValue(req.headers["x-forwarded-host"]),
      );
      if (forwardedHost && forwardedHost !== hostname) {
        const viaForwarded = this.matchHostCandidate(forwardedHost, req.url);
        if (viaForwarded) {
          return { hostname: forwardedHost, route: viaForwarded, matchedViaForwardedHost: true };
        }
      }
    }

    return { hostname, route: null, matchedViaForwardedHost: false };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let activeUpstreamSocket: net.Socket | undefined;
    let activeProxyReq: http.ClientRequest | undefined;

    const destroyUpstream = (): void => {
      if (activeProxyReq && !activeProxyReq.destroyed) {
        activeProxyReq.destroy();
      }
      if (activeUpstreamSocket && !activeUpstreamSocket.destroyed) {
        activeUpstreamSocket.destroy();
      }
    };

    // Guard against unhandled `error` events on client request/response streams.
    req.on("error", () => {
      destroyUpstream();
      if (!res.destroyed) {
        res.destroy();
      }
    });
    res.on("error", () => {
      destroyUpstream();
    });

    const normalizedHost = normalizeHostHeader(req.headers.host);
    if (normalizedHost === RESERVED_CONTROL_TOWER_HOSTNAME && this.enableControlTower) {
      const ctHandler = await this.resolveControlTowerHandler();
      if (ctHandler) {
        await ctHandler.handleRequest(req, res);
        return;
      }
    }

    const rawHost =
      typeof req.headers.host === "string" ? sanitizeHeaderValue(req.headers.host) : "";

    // Chain-mode loop circuit breaker: reject any request already carrying X-Wtlane-Hop >= 1.
    if (detectLoopHop(req.headers)) {
      const diag = render508Response({
        requestedHost: rawHost || normalizedHost,
        accept: req.headers.accept,
      });
      writeDiagnosticResponse(res, diag);
      return;
    }

    const startedAt = performance.now();
    const { hostname, route, matchedViaForwardedHost } = this.lookupRoute(req);

    if (!route) {
      const diag = render404Response({
        requestedHost: rawHost || hostname,
        routes: this.getRoutesSnapshot(),
        proxyPort: this.actualPort,
        proxyProtocol: this.protocol,
        accept: req.headers.accept,
      });
      writeDiagnosticResponse(res, diag);
      return;
    }

    let telemetryRecorded = false;
    const recordHttpTelemetry = (status: number): void => {
      if (telemetryRecorded) {
        return;
      }
      telemetryRecorded = true;
      this.telemetry.record({
        workspace_id: route.workspaceId,
        slug: route.slug,
        service: route.service,
        method: req.method ?? "GET",
        rawUrl: req.url ?? "/",
        status,
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        protocol: "http",
      });
    };

    let upstreamSocket: net.Socket;
    try {
      upstreamSocket = await connectUpstreamWithFallback(route.port, this.connectTimeoutMs);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.log(`502 upstream connect failed for ${hostname} -> port ${route.port}: ${errMsg}`);
      if (!res.destroyed) {
        const diag = render502Response({
          requestedHost: rawHost || hostname,
          route,
          errorMessage: errMsg,
          accept: req.headers.accept,
        });
        writeDiagnosticResponse(res, diag);
      }
      recordHttpTelemetry(502);
      return;
    }

    activeUpstreamSocket = upstreamSocket;

    if (req.destroyed || res.destroyed) {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      releaseConnectErrorGuard(upstreamSocket);
      return;
    }

    if (upstreamSocket.destroyed) {
      releaseConnectErrorGuard(upstreamSocket);
      const diag = render502Response({
        requestedHost: rawHost || hostname,
        route,
        errorMessage: "Upstream connection closed immediately after connect",
        accept: req.headers.accept,
      });
      writeDiagnosticResponse(res, diag);
      recordHttpTelemetry(502);
      return;
    }

    const forwardedHeaders = buildForwardedHeaders(req, hostname, this.protocol, {
      preserveForwardedHost: matchedViaForwardedHost,
    });
    // Note: in Node 22, passing `agent: undefined` with `createConnection` bypasses
    // `http.globalAgent` (`proxyReq.agent === undefined`) and uses `upstreamSocket`
    // directly without pooling; passing `agent: false` alongside `createConnection`
    // would instantiate a new Agent that ignores `createConnection` and leaks `upstreamSocket`.
    const proxyReq = http.request(
      {
        host: upstreamSocket.remoteAddress?.includes(":") ? "::1" : "127.0.0.1",
        port: route.port,
        method: req.method,
        path: req.url ?? "/",
        headers: forwardedHeaders,
        agent: undefined,
        createConnection: () => upstreamSocket,
      },
      (proxyRes) => {
        const responseStatus = proxyRes.statusCode ?? 502;
        const cleanupUpstreamSocket = (): void => {
          if (!upstreamSocket.destroyed) {
            upstreamSocket.destroy();
          }
        };

        proxyRes.once("end", cleanupUpstreamSocket);
        proxyRes.once("close", cleanupUpstreamSocket);
        proxyRes.on("error", () => {
          cleanupUpstreamSocket();
          if (!res.destroyed) {
            res.destroy();
          }
          recordHttpTelemetry(responseStatus);
        });

        if (res.writableEnded || res.destroyed) {
          proxyRes.resume();
          cleanupUpstreamSocket();
          recordHttpTelemetry(responseStatus);
          return;
        }
        res.once("finish", () => {
          recordHttpTelemetry(responseStatus);
        });
        res.once("close", () => {
          recordHttpTelemetry(responseStatus);
        });
        res.writeHead(responseStatus, proxyRes.statusMessage, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    activeProxyReq = proxyReq;

    proxyReq.on("error", (error) => {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.log(`502 upstream request error for ${hostname} -> port ${route.port}: ${errMsg}`);
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      if (!res.headersSent && !res.destroyed) {
        const diag = render502Response({
          requestedHost: rawHost || hostname,
          route,
          errorMessage: errMsg,
          accept: req.headers.accept,
        });
        writeDiagnosticResponse(res, diag);
      } else if (!res.destroyed) {
        res.destroy();
      }
      recordHttpTelemetry(502);
    });

    // Safe to drop temporary connect error guard now that `proxyReq` owns `upstreamSocket`.
    releaseConnectErrorGuard(upstreamSocket);

    req.once("aborted", destroyUpstream);
    res.once("close", () => {
      if (!res.writableEnded && !proxyReq.destroyed) {
        proxyReq.destroy();
      }
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
    });

    req.pipe(proxyReq);
  }

  private async handleUpgrade(
    req: IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    this.activeUpgradeSockets.add(clientSocket);
    clientSocket.once("close", () => {
      this.activeUpgradeSockets.delete(clientSocket);
    });
    clientSocket.on("error", () => {
      clientSocket.destroy();
    });

    const normalizedHost = normalizeHostHeader(req.headers.host);
    if (normalizedHost === RESERVED_CONTROL_TOWER_HOSTNAME) {
      if (!clientSocket.destroyed) {
        clientSocket.write(
          "HTTP/1.1 403 Forbidden\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "WebSocket upgrade is not supported on wtlane.localhost\n",
        );
        clientSocket.destroy();
      }
      return;
    }

    if (detectLoopHop(req.headers)) {
      if (!clientSocket.destroyed) {
        clientSocket.write(
          "HTTP/1.1 508 Loop Detected\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "Proxy loop detected\n",
        );
        clientSocket.destroy();
      }
      return;
    }

    const startedAt = performance.now();
    const { hostname, route, matchedViaForwardedHost } = this.lookupRoute(req);
    if (!route) {
      if (!clientSocket.destroyed) {
        clientSocket.write(
          "HTTP/1.1 404 Not Found\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "Route not found\n",
        );
        clientSocket.destroy();
      }
      return;
    }

    let telemetryRecorded = false;
    const recordWsTelemetry = (status: number): void => {
      if (telemetryRecorded) {
        return;
      }
      telemetryRecorded = true;
      this.telemetry.record({
        workspace_id: route.workspaceId,
        slug: route.slug,
        service: route.service,
        method: req.method ?? "GET",
        rawUrl: req.url ?? "/",
        status,
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        protocol: "ws",
      });
    };

    let upstreamSocket: net.Socket;
    try {
      upstreamSocket = await connectUpstreamWithFallback(route.port, this.connectTimeoutMs);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.log(`502 WS upstream connect failed for ${hostname} -> port ${route.port}: ${errMsg}`);
      if (!clientSocket.destroyed) {
        clientSocket.write(
          "HTTP/1.1 502 Bad Gateway\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "Upstream unavailable\n",
        );
        clientSocket.destroy();
      }
      recordWsTelemetry(502);
      return;
    }

    if (clientSocket.destroyed || upstreamSocket.destroyed) {
      if (upstreamSocket.destroyed && !clientSocket.destroyed) {
        recordWsTelemetry(502);
      }
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
      releaseConnectErrorGuard(upstreamSocket);
      return;
    }

    this.activeUpgradeSockets.add(upstreamSocket);
    upstreamSocket.once("close", () => {
      this.activeUpgradeSockets.delete(upstreamSocket);
      recordWsTelemetry(502);
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    clientSocket.once("close", () => {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
    });

    upstreamSocket.on("error", () => {
      recordWsTelemetry(502);
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
      upstreamSocket.destroy();
    });
    releaseConnectErrorGuard(upstreamSocket);

    clientSocket.on("error", () => {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      clientSocket.destroy();
    });

    const rawUpgrade = buildRawUpgradeRequest(req, hostname, this.protocol, {
      preserveForwardedHost: matchedViaForwardedHost,
    });
    upstreamSocket.write(rawUpgrade);
    if (head && head.length > 0) {
      upstreamSocket.write(head);
    }

    // Observe only the initial HTTP upgrade response status line (e.g. `HTTP/1.1 101`)
    // without touching forwarded bytes, then immediately detach.
    let statusPrefix = "";
    const onUpgradeResponseData = (chunk: Buffer): void => {
      if (telemetryRecorded) {
        upstreamSocket.off("data", onUpgradeResponseData);
        return;
      }
      statusPrefix += chunk.toString("latin1", 0, Math.min(chunk.length, 64));
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/i.exec(statusPrefix);
      if (match) {
        const parsedStatus = Number.parseInt(match[1] ?? "101", 10);
        upstreamSocket.off("data", onUpgradeResponseData);
        recordWsTelemetry(Number.isInteger(parsedStatus) ? parsedStatus : 101);
      } else if (statusPrefix.length >= 64 || statusPrefix.includes("\n")) {
        upstreamSocket.off("data", onUpgradeResponseData);
        recordWsTelemetry(101);
      }
    };

    upstreamSocket.pipe(clientSocket);
    upstreamSocket.on("data", onUpgradeResponseData);
    clientSocket.pipe(upstreamSocket);
  }
}
