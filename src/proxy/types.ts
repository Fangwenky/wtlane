import type { ProxyConfig, ProxyMode } from "../config/index.js";
import type { RouteRegistryEntry } from "../core/registry-schema.js";
import { ProxyError } from "./errors.js";

export type ProxyBackendKind = Exclude<ProxyMode, "auto">;
export type EffectiveProxyBackend = ProxyBackendKind;
export type ProxyProtocol = "http" | "https";

export const DNS_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const MAX_DNS_SUBDOMAIN_LENGTH = 253;

/**
 * Maximum safe Unix Domain Socket `sun_path` byte length (excluding NUL terminator).
 * macOS defines `sizeof(sockaddr_un.sun_path) == 104` (103 usable bytes);
 * Linux defines 108 (107 usable bytes).
 */
export function getMaxUnixSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

export function assertValidUnixSocketPath(
  sockPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const maxBytes = getMaxUnixSocketPathBytes(platform);
  const byteLen = Buffer.byteLength(sockPath, "utf8");
  if (byteLen > maxBytes) {
    throw new ProxyError(
      "PROXY_SOCK_PATH_TOO_LONG",
      `Unix Domain Socket path "${sockPath}" is ${byteLen} bytes, exceeding the ${platform} limit of ${maxBytes} bytes. ` +
        'Set a shorter WTLANE_STATE_DIR (for example, WTLANE_STATE_DIR="/tmp/wtl").',
      {
        backend: "builtin",
        details: { sock_path: sockPath, byte_length: byteLen, max_bytes: maxBytes, platform },
      },
    );
  }
}

/**
 * Strictly validates that `subdomain` is a safe lowercase DNS name composed of
 * dot-separated labels matching `/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/`
 * with total length <= 253 and no leading hyphen, whitespace, control characters,
 * or path separators (preventing CLI argument injection into `portless`).
 */
export function isValidSubdomain(subdomain: string): boolean {
  if (typeof subdomain !== "string") {
    return false;
  }
  if (subdomain.length === 0 || subdomain.length > MAX_DNS_SUBDOMAIN_LENGTH) {
    return false;
  }
  if (subdomain.startsWith("-") || subdomain.startsWith(".") || subdomain.endsWith(".")) {
    return false;
  }
  for (let i = 0; i < subdomain.length; i += 1) {
    const code = subdomain.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return false;
    }
  }
  if (subdomain.includes("/") || subdomain.includes("\\")) {
    return false;
  }
  const labels = subdomain.split(".");
  return labels.length > 0 && labels.every((label) => DNS_LABEL_REGEX.test(label));
}

export function assertValidSubdomain(subdomain: string): string {
  if (!isValidSubdomain(subdomain)) {
    throw new ProxyError(
      "PROXY_INVALID_SUBDOMAIN",
      `Invalid proxy subdomain ${JSON.stringify(subdomain)}: each dot-separated DNS label must match ${DNS_LABEL_REGEX.toString()} with total length <= ${MAX_DNS_SUBDOMAIN_LENGTH} and no leading "-", whitespace, control, or path characters.`,
      { details: { subdomain } },
    );
  }
  return subdomain;
}

export function isStandardPort(protocol: ProxyProtocol, port: number): boolean {
  return (protocol === "http" && port === 80) || (protocol === "https" && port === 443);
}

/**
 * Formats a WHATWG URL `host` (hostname + optional `:port`), omitting standard
 * ports (`:80` for `http`, `:443` for `https`).
 */
export function formatRouteHost(protocol: ProxyProtocol, hostname: string, port: number): string {
  return isStandardPort(protocol, port) ? hostname : `${hostname}:${port}`;
}

export function formatRouteUrl(
  protocol: ProxyProtocol,
  hostname: string,
  port: number,
  routePath = "/",
): string {
  const host = formatRouteHost(protocol, hostname, port);
  const pathSuffix = routePath === "/" ? "" : routePath;
  return `${protocol}://${host}${pathSuffix}`;
}

export interface ProxyContext {
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface ProxyDetectResult {
  readonly available: boolean;
  readonly running: boolean;
  readonly protocol?: ProxyProtocol;
  readonly port?: number;
  readonly pid?: number;
  readonly binaryPath?: string;
  readonly activeRoutes?: number;
  readonly uptimeMs?: number;
  readonly reason?: string;
}

export interface ProxyStartedInfo {
  readonly kind: ProxyBackendKind;
  readonly running: boolean;
  readonly protocol: ProxyProtocol;
  readonly port: number;
  readonly pid?: number;
  readonly reusedExisting?: boolean;
  readonly fallbackReason?: string;
  readonly chainRelayPort?: number;
}

export interface ResolveRouteInput {
  readonly name: string;
  readonly service: string;
  readonly subdomain: string;
  readonly domain: string;
  readonly path: string;
  readonly upstreamPort: number;
  readonly proxyProtocol: ProxyProtocol;
  readonly proxyPort: number;
}

export interface ResolvedProxyRoute {
  readonly name: string;
  readonly service: string;
  readonly subdomain: string;
  readonly protocol: ProxyProtocol;
  readonly hostname: string;
  readonly host: string;
  readonly path: string;
  readonly port: number;
  readonly proxyPort: number;
  readonly url: string;
  readonly proxyMode: ProxyBackendKind;
}

export interface ProxyRouteTarget {
  readonly name: string;
  readonly service: string;
  readonly subdomain: string;
  readonly hostname: string;
  readonly path: string;
  readonly port: number;
}

export interface ProxyRoutesRegistration {
  readonly workspaceId: string;
  readonly routes: readonly ProxyRouteTarget[];
  readonly relayPort?: number;
}

export interface ProxyRegisterResult {
  readonly aliases: readonly string[];
  readonly reloaded?: boolean;
}

export interface ProxyRoutesUnregistration {
  readonly workspaceId: string;
  readonly aliases?: readonly string[];
  readonly routes?: readonly ProxyRouteTarget[];
}

export interface ProxyBackendStatus {
  readonly kind: ProxyBackendKind;
  readonly running: boolean;
  readonly protocol: ProxyProtocol;
  readonly port: number;
  readonly pid?: number;
  readonly activeRoutes: number;
  readonly uptimeMs?: number;
  readonly sockPath?: string;
  readonly binaryPath?: string;
  readonly reason?: string;
}

export interface ProxyBackend {
  readonly kind: ProxyBackendKind;
  detect(config: ProxyConfig, ctx?: ProxyContext): Promise<ProxyDetectResult>;
  ensureStarted(config: ProxyConfig, ctx?: ProxyContext): Promise<ProxyStartedInfo>;
  resolveRoute(input: ResolveRouteInput): ResolvedProxyRoute;
  registerRoutes(input: ProxyRoutesRegistration, ctx?: ProxyContext): Promise<ProxyRegisterResult>;
  unregisterRoutes(input: ProxyRoutesUnregistration, ctx?: ProxyContext): Promise<void>;
  status(config?: ProxyConfig, ctx?: ProxyContext): Promise<ProxyBackendStatus>;
}

export interface ProxyRegistration {
  workspaceId: string;
  routes: readonly RouteRegistryEntry[];
}

export interface ProxyStatus {
  readonly mode: ProxyMode;
  readonly backend: ProxyBackendKind;
  readonly running: boolean;
  readonly protocol: ProxyProtocol;
  readonly port: number;
  readonly pid?: number;
  readonly activeRoutes: number;
  readonly uptimeMs?: number;
  readonly fallbackReason?: string;
  readonly sockPath?: string;
  readonly binaryPath?: string;
  readonly chainRelayPort?: number;
}
