import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_PROXY_PORT } from "../config/constants.js";
import type { ProxyConfig } from "../config/schema.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import { ProxyError } from "./errors.js";
import {
  assertValidSubdomain,
  formatRouteHost,
  formatRouteUrl,
  type ProxyBackend,
  type ProxyBackendStatus,
  type ProxyContext,
  type ProxyDetectResult,
  type ProxyProtocol,
  type ProxyRegisterResult,
  type ProxyRoutesRegistration,
  type ProxyRoutesUnregistration,
  type ProxyStartedInfo,
  type ResolvedProxyRoute,
  type ResolveRouteInput,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const PORTLESS_DETECT_TIMEOUT_MS = 1_500;
export const PORTLESS_COMMAND_TIMEOUT_MS = 5_000;

export interface PortlessExecOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface PortlessExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PortlessCommandRunner = (
  binaryPath: string,
  args: readonly string[],
  options?: PortlessExecOptions,
) => Promise<PortlessExecResult>;

export interface PortlessBackendOptions {
  readonly runner?: PortlessCommandRunner;
  readonly detectTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
}

async function defaultPortlessRunner(
  binaryPath: string,
  args: readonly string[],
  options: PortlessExecOptions = {},
): Promise<PortlessExecResult> {
  try {
    const result = await execFileAsync(binaryPath, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
      encoding: "utf8",
      timeout: options.timeoutMs ?? PORTLESS_COMMAND_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    return {
      exitCode: 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } catch (error) {
    const err = error as {
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    if (err.code === "ENOENT") {
      throw error;
    }
    if (err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT") {
      throw new ProxyError(
        "PORTLESS_COMMAND_FAILED",
        `portless ${args.join(" ")} timed out after ${options.timeoutMs ?? PORTLESS_COMMAND_TIMEOUT_MS}ms`,
        { backend: "portless", cause: error },
      );
    }
    const exitCode = typeof err.code === "number" ? err.code : 1;
    return {
      exitCode,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr:
        typeof err.stderr === "string"
          ? err.stderr
          : typeof err.message === "string"
            ? err.message
            : "",
    };
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Searches `node_modules/.bin/portless` (walking up from `cwd`) first, then
 * every directory in `PATH`, without invoking a shell.
 */
export async function locatePortlessBinary(ctx: ProxyContext = {}): Promise<string | null> {
  const cwd = path.resolve(ctx.cwd ?? process.cwd());
  const env = ctx.env ?? process.env;

  let cursor = cwd;
  while (true) {
    const localBin = path.join(cursor, "node_modules", ".bin", "portless");
    if (await isExecutableFile(localBin)) {
      return localBin;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  if (rawPath.length > 0) {
    for (const dir of rawPath.split(path.delimiter)) {
      const trimmed = dir.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const candidate = path.join(trimmed, "portless");
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export interface ParsedPortlessStatus {
  readonly running: boolean;
  readonly protocol?: ProxyProtocol;
  readonly port?: number;
  readonly pid?: number;
  readonly activeRoutes?: number;
}

function parsePortNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535) {
    return value;
  }
  if (typeof value === "string" && /^\d{1,5}$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return undefined;
}

function parsePidNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Parses `portless proxy status` output (JSON or human-readable text) to
 * detect whether a portless proxy is already running along with its protocol
 * (`https` / `http`) and actual listening port (e.g. `443` / `1355`).
 */
export function parsePortlessStatusOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  fallbackPort: number = DEFAULT_PROXY_PORT,
): ParsedPortlessStatus {
  const trimmedStdout = stdout.trim();
  if (trimmedStdout.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmedStdout) as Record<string, unknown>;
      const statusText = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
      const stateText = typeof obj.state === "string" ? obj.state.toLowerCase() : "";
      const running =
        typeof obj.running === "boolean"
          ? obj.running
          : statusText === "running" ||
            statusText === "active" ||
            stateText === "running" ||
            stateText === "active";
      if (!running) {
        return { running: false };
      }

      let protocol: ProxyProtocol | undefined;
      let port: number | undefined;

      if (typeof obj.url === "string") {
        try {
          const parsedUrl = new URL(obj.url);
          if (parsedUrl.protocol === "https:" || parsedUrl.protocol === "http:") {
            protocol = parsedUrl.protocol === "https:" ? "https" : "http";
            port = parsedUrl.port
              ? parsePortNumber(parsedUrl.port)
              : protocol === "https"
                ? 443
                : 80;
          }
        } catch {
          // Fall through to explicit fields.
        }
      }

      if (obj.protocol === "https" || obj.protocol === "http") {
        protocol = obj.protocol;
      } else if (obj.https === true || obj.tls === true) {
        protocol = "https";
      } else if (!protocol) {
        protocol = "http";
      }

      port = parsePortNumber(obj.port) ?? port ?? (protocol === "https" ? 443 : fallbackPort);
      const pid = parsePidNumber(obj.pid);
      const activeRoutes =
        typeof obj.activeRoutes === "number"
          ? obj.activeRoutes
          : typeof obj.routes === "number"
            ? obj.routes
            : Array.isArray(obj.routes)
              ? obj.routes.length
              : undefined;

      return {
        running: true,
        protocol,
        port,
        ...(pid !== undefined ? { pid } : {}),
        ...(activeRoutes !== undefined ? { activeRoutes } : {}),
      };
    } catch {
      // Fall through to text parsing.
    }
  }

  const combined = `${stdout}\n${stderr}`.trim();
  if (/\b(?:not\s+running|stopped|inactive|offline|not\s+started)\b/i.test(combined)) {
    return { running: false };
  }
  if (exitCode !== 0) {
    return { running: false };
  }

  let protocol: ProxyProtocol | undefined;
  let port: number | undefined;

  const urlMatch = /(https?):\/\/[^\s:/]+(?::(\d{1,5}))?/i.exec(combined);
  if (urlMatch) {
    const scheme = (urlMatch[1] ?? "http").toLowerCase();
    protocol = scheme === "https" ? "https" : "http";
    port = urlMatch[2] ? parsePortNumber(urlMatch[2]) : protocol === "https" ? 443 : 80;
  }

  if (!protocol) {
    protocol = /\b(?:https|tls)\b/i.test(combined) ? "https" : "http";
  }

  if (port === undefined) {
    const portMatch =
      /(?:port|listening(?:\s+on)?|127\.0\.0\.1|localhost)\s*[:=]?\s*(\d{1,5})\b/i.exec(combined);
    if (portMatch?.[1]) {
      port = parsePortNumber(portMatch[1]);
    }
  }

  const pidMatch = /\bpid\s*[:=#]?\s*(\d+)\b/i.exec(combined);
  const pid = pidMatch?.[1] ? parsePidNumber(pidMatch[1]) : undefined;

  const indicatesRunning =
    Boolean(urlMatch) ||
    port !== undefined ||
    /\b(?:running|active|listening|online|started)\b/i.test(combined);

  if (!indicatesRunning) {
    return { running: false };
  }

  return {
    running: true,
    protocol,
    port: port ?? (protocol === "https" ? 443 : fallbackPort),
    ...(pid !== undefined ? { pid } : {}),
  };
}

function assertValidUpstreamPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProxyError(
      "PORTLESS_COMMAND_FAILED",
      `Invalid upstream port ${String(port)} for portless alias`,
      { backend: "portless" },
    );
  }
}

export class PortlessBackend implements ProxyBackend {
  readonly kind = "portless" as const;
  private readonly runner: PortlessCommandRunner;
  private readonly detectTimeoutMs: number;
  private readonly commandTimeoutMs: number;

  constructor(options: PortlessBackendOptions = {}) {
    this.runner = options.runner ?? defaultPortlessRunner;
    this.detectTimeoutMs = options.detectTimeoutMs ?? PORTLESS_DETECT_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? PORTLESS_COMMAND_TIMEOUT_MS;
  }

  private async resolveBinaryOrThrow(ctx?: ProxyContext): Promise<string> {
    const binaryPath = await locatePortlessBinary(ctx);
    if (!binaryPath) {
      throw new ProxyError(
        "PORTLESS_NOT_AVAILABLE",
        'portless binary was not found in node_modules/.bin or PATH. Install it with "npm i -g portless" or switch [proxy].mode to "auto" or "builtin".',
        { backend: "portless" },
      );
    }
    return binaryPath;
  }

  async detect(config: ProxyConfig, ctx: ProxyContext = {}): Promise<ProxyDetectResult> {
    const binaryPath = await locatePortlessBinary(ctx);
    if (!binaryPath) {
      return {
        available: false,
        running: false,
        reason: "portless not found in node_modules/.bin or PATH",
      };
    }

    const env = ctx.env ?? process.env;
    const cwd = ctx.cwd;

    let helpRes: PortlessExecResult;
    try {
      helpRes = await this.runner(binaryPath, ["--help"], {
        env,
        cwd,
        timeoutMs: this.detectTimeoutMs,
      });
    } catch (error) {
      return {
        available: false,
        running: false,
        binaryPath,
        reason: `portless --help probe failed: ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
      };
    }

    const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
    if (helpRes.exitCode !== 0 || !/\bproxy\b/i.test(helpText) || !/\balias\b/i.test(helpText)) {
      return {
        available: false,
        running: false,
        binaryPath,
        reason: "portless binary does not advertise required 'proxy' and 'alias' subcommands",
      };
    }

    try {
      const statusRes = await this.runner(binaryPath, ["proxy", "status"], {
        env,
        cwd,
        timeoutMs: this.detectTimeoutMs,
      });
      const parsed = parsePortlessStatusOutput(
        statusRes.stdout,
        statusRes.stderr,
        statusRes.exitCode,
        config.port,
      );
      if (parsed.running) {
        return {
          available: true,
          running: true,
          protocol: parsed.protocol ?? "http",
          port: parsed.port ?? config.port,
          ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
          ...(parsed.activeRoutes !== undefined ? { activeRoutes: parsed.activeRoutes } : {}),
          binaryPath,
        };
      }
      return {
        available: true,
        running: false,
        binaryPath,
      };
    } catch (error) {
      return {
        available: false,
        running: false,
        binaryPath,
        reason: `portless proxy status probe failed: ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
      };
    }
  }

  async ensureStarted(config: ProxyConfig, ctx: ProxyContext = {}): Promise<ProxyStartedInfo> {
    const detected = await this.detect(config, ctx);
    if (!detected.available || !detected.binaryPath) {
      throw new ProxyError(
        "PORTLESS_NOT_AVAILABLE",
        `portless is not available (${detected.reason ?? "not installed"}). Install it via "npm i -g portless" or switch [proxy].mode to "auto" or "builtin".`,
        { backend: "portless" },
      );
    }

    // Never restart or alter an already-running portless proxy; reuse its active protocol & port.
    if (detected.running) {
      return {
        kind: "portless",
        running: true,
        protocol: detected.protocol ?? "http",
        port: detected.port ?? config.port,
        ...(detected.pid !== undefined ? { pid: detected.pid } : {}),
        reusedExisting: true,
      };
    }

    const env = ctx.env ?? process.env;
    const cwd = ctx.cwd;
    const startArgs = ["proxy", "start", "--port", String(config.port)];

    let startRes: PortlessExecResult;
    try {
      startRes = await this.runner(detected.binaryPath, startArgs, {
        env,
        cwd,
        timeoutMs: this.commandTimeoutMs,
      });
    } catch (error) {
      throw new ProxyError(
        "PORTLESS_START_FAILED",
        `Failed to start portless proxy on port ${config.port}: ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
        { backend: "portless", cause: error },
      );
    }

    if (startRes.exitCode !== 0) {
      const detail = sanitizeDiagnosticText((startRes.stderr || startRes.stdout).trim());
      throw new ProxyError(
        "PORTLESS_START_FAILED",
        `portless proxy start --port ${config.port} exited with code ${startRes.exitCode}${detail ? `: ${detail}` : ""}`,
        { backend: "portless" },
      );
    }

    const parsedStart = parsePortlessStatusOutput(
      startRes.stdout,
      startRes.stderr,
      startRes.exitCode,
      config.port,
    );

    if (parsedStart.running) {
      return {
        kind: "portless",
        running: true,
        protocol: parsedStart.protocol ?? "http",
        port: parsedStart.port ?? config.port,
        ...(parsedStart.pid !== undefined ? { pid: parsedStart.pid } : {}),
        reusedExisting: false,
      };
    }

    // Re-probe status after start to capture actual protocol/port/pid if available.
    const postDetect = await this.detect(config, ctx);
    return {
      kind: "portless",
      running: true,
      protocol: postDetect.protocol ?? "http",
      port: postDetect.port ?? config.port,
      ...(postDetect.pid !== undefined ? { pid: postDetect.pid } : {}),
      reusedExisting: false,
    };
  }

  resolveRoute(input: ResolveRouteInput): ResolvedProxyRoute {
    const subdomain = assertValidSubdomain(input.subdomain);
    const hostname = `${subdomain}.${input.domain}`;
    const host = formatRouteHost(input.proxyProtocol, hostname, input.proxyPort);
    const url = formatRouteUrl(input.proxyProtocol, hostname, input.proxyPort, input.path);

    return {
      name: input.name,
      service: input.service,
      subdomain,
      protocol: input.proxyProtocol,
      hostname,
      host,
      path: input.path,
      port: input.upstreamPort,
      proxyPort: input.proxyPort,
      url,
      proxyMode: "portless",
    };
  }

  async registerRoutes(
    input: ProxyRoutesRegistration,
    ctx: ProxyContext = {},
  ): Promise<ProxyRegisterResult> {
    if (input.routes.length === 0) {
      return { aliases: [] };
    }

    // Validate all subdomains and ports up front before executing any subprocess.
    if (input.relayPort !== undefined) {
      assertValidUpstreamPort(input.relayPort);
    }
    for (const route of input.routes) {
      assertValidSubdomain(route.subdomain);
      assertValidUpstreamPort(route.port);
    }

    const binaryPath = await this.resolveBinaryOrThrow(ctx);
    const env = ctx.env ?? process.env;
    const cwd = ctx.cwd;
    const aliases: string[] = [];
    const seen = new Set<string>();

    for (const route of input.routes) {
      if (seen.has(route.subdomain)) {
        continue;
      }
      const targetPort = input.relayPort ?? route.port;
      let res: PortlessExecResult;
      try {
        res = await this.runner(
          binaryPath,
          ["alias", route.subdomain, String(targetPort), "--force"],
          { env, cwd, timeoutMs: this.commandTimeoutMs },
        );
      } catch (error) {
        const message = sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        );
        throw new ProxyError(
          "PORTLESS_COMMAND_FAILED",
          `portless alias ${route.subdomain} ${targetPort} --force failed: ${message}`,
          {
            backend: "portless",
            details: {
              subdomain: route.subdomain,
              port: targetPort,
              registeredAliases: [...aliases],
            },
            cause: error,
          },
        );
      }
      if (res.exitCode !== 0) {
        const detail = sanitizeDiagnosticText((res.stderr || res.stdout).trim());
        throw new ProxyError(
          "PORTLESS_COMMAND_FAILED",
          `portless alias ${route.subdomain} ${targetPort} --force failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
          {
            backend: "portless",
            details: {
              subdomain: route.subdomain,
              port: targetPort,
              registeredAliases: [...aliases],
            },
          },
        );
      }
      seen.add(route.subdomain);
      aliases.push(route.subdomain);
    }

    return { aliases };
  }

  async unregisterRoutes(input: ProxyRoutesUnregistration, ctx: ProxyContext = {}): Promise<void> {
    const uniqueSubdomains = new Set<string>();
    for (const alias of input.aliases ?? []) {
      uniqueSubdomains.add(assertValidSubdomain(alias));
    }
    for (const route of input.routes ?? []) {
      uniqueSubdomains.add(assertValidSubdomain(route.subdomain));
    }

    if (uniqueSubdomains.size === 0) {
      return;
    }

    const binaryPath = await this.resolveBinaryOrThrow(ctx);
    const env = ctx.env ?? process.env;
    const cwd = ctx.cwd;

    for (const subdomain of uniqueSubdomains) {
      const res = await this.runner(binaryPath, ["alias", "--remove", subdomain], {
        env,
        cwd,
        timeoutMs: this.commandTimeoutMs,
      });
      if (res.exitCode !== 0) {
        const detail = sanitizeDiagnosticText((res.stderr || res.stdout).trim());
        throw new ProxyError(
          "PORTLESS_COMMAND_FAILED",
          `portless alias --remove ${subdomain} failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
          { backend: "portless", details: { subdomain } },
        );
      }
    }
  }

  async status(config?: ProxyConfig, ctx: ProxyContext = {}): Promise<ProxyBackendStatus> {
    const effectiveConfig: ProxyConfig = config ?? {
      mode: "portless",
      port: DEFAULT_PROXY_PORT,
      domain: "localhost",
    };
    const detected = await this.detect(effectiveConfig, ctx);
    return {
      kind: "portless",
      running: detected.running,
      protocol: detected.protocol ?? "http",
      port: detected.port ?? effectiveConfig.port,
      ...(detected.pid !== undefined ? { pid: detected.pid } : {}),
      activeRoutes: detected.activeRoutes ?? 0,
      ...(detected.binaryPath ? { binaryPath: detected.binaryPath } : {}),
      ...(detected.reason ? { reason: detected.reason } : {}),
    };
  }
}
