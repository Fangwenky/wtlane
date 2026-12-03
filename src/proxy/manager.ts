import { readFile } from "node:fs/promises";
import {
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  type ProxyMode,
} from "../config/constants.js";
import type { ProxyConfig } from "../config/schema.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { ensureStateDir, resolveProxyMetaPath, resolveStateDir } from "../utils/xdg.js";
import { BuiltinProxyBackend, type ProxyStopResult } from "./builtin.js";
import { ProxyError } from "./errors.js";
import { PortlessBackend } from "./portless.js";
import {
  formatRouteHost,
  formatRouteUrl,
  type ProxyBackend,
  type ProxyBackendKind,
  type ProxyBackendStatus,
  type ProxyContext,
  type ProxyDetectResult,
  type ProxyProtocol,
  type ProxyRegisterResult,
  type ProxyRoutesRegistration,
  type ProxyRoutesUnregistration,
  type ProxyStartedInfo,
  type ProxyStatus,
  type ResolvedProxyRoute,
  type ResolveRouteInput,
} from "./types.js";

export class OffProxyBackend implements ProxyBackend {
  readonly kind = "off" as const;

  async detect(_config: ProxyConfig, _ctx?: ProxyContext): Promise<ProxyDetectResult> {
    return {
      available: true,
      running: false,
      protocol: "http",
      reason: "proxy mode is disabled (off)",
    };
  }

  async ensureStarted(config: ProxyConfig, _ctx?: ProxyContext): Promise<ProxyStartedInfo> {
    return {
      kind: "off",
      running: false,
      protocol: "http",
      port: config.port,
    };
  }

  resolveRoute(input: ResolveRouteInput): ResolvedProxyRoute {
    const protocol = "http" as const;
    const hostname = "127.0.0.1";
    const host = formatRouteHost(protocol, hostname, input.upstreamPort);
    const url = formatRouteUrl(protocol, hostname, input.upstreamPort, input.path);

    return {
      name: input.name,
      service: input.service,
      subdomain: input.subdomain,
      protocol,
      hostname,
      host,
      path: input.path,
      port: input.upstreamPort,
      proxyPort: input.upstreamPort,
      url,
      proxyMode: "off",
    };
  }

  async registerRoutes(
    _input: ProxyRoutesRegistration,
    _ctx?: ProxyContext,
  ): Promise<ProxyRegisterResult> {
    return { aliases: [] };
  }

  async unregisterRoutes(_input: ProxyRoutesUnregistration, _ctx?: ProxyContext): Promise<void> {
    // No-op when proxy is off.
  }

  async status(config?: ProxyConfig, _ctx?: ProxyContext): Promise<ProxyBackendStatus> {
    return {
      kind: "off",
      running: false,
      protocol: "http",
      port: config?.port ?? DEFAULT_PROXY_PORT,
      activeRoutes: 0,
    };
  }
}

export interface PersistedProxyMeta {
  readonly mode: ProxyMode;
  readonly backend: ProxyBackendKind;
  readonly protocol: ProxyProtocol;
  readonly port: number;
  readonly fallbackReason?: string;
  readonly updatedAt: string;
}

async function readPersistedProxyMeta(ctx: ProxyContext): Promise<PersistedProxyMeta | null> {
  const stateDir = resolveStateDir({ stateDir: ctx.stateDir, env: ctx.env });
  const metaPath = resolveProxyMetaPath({ stateDir });
  try {
    const raw = await readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      (parsed.mode === "auto" ||
        parsed.mode === "portless" ||
        parsed.mode === "builtin" ||
        parsed.mode === "off") &&
      (parsed.backend === "portless" || parsed.backend === "builtin" || parsed.backend === "off") &&
      (parsed.protocol === "http" || parsed.protocol === "https") &&
      typeof parsed.port === "number" &&
      typeof parsed.updatedAt === "string"
    ) {
      return {
        mode: parsed.mode,
        backend: parsed.backend,
        protocol: parsed.protocol,
        port: parsed.port,
        ...(typeof parsed.fallbackReason === "string" && parsed.fallbackReason.length > 0
          ? { fallbackReason: parsed.fallbackReason }
          : {}),
        updatedAt: parsed.updatedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function writePersistedProxyMeta(ctx: ProxyContext, meta: PersistedProxyMeta): Promise<void> {
  const stateDir = await ensureStateDir(resolveStateDir({ stateDir: ctx.stateDir, env: ctx.env }));
  const metaPath = resolveProxyMetaPath({ stateDir });
  await writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
}

export interface PreparedProxyResolution {
  readonly mode: ProxyMode;
  readonly backend: ProxyBackend;
  readonly kind: ProxyBackendKind;
  readonly running: boolean;
  readonly protocol: ProxyProtocol;
  readonly port: number;
  readonly pid?: number;
  readonly reusedExisting?: boolean;
  readonly fallbackReason?: string;
}

export interface ProxyManagerOptions {
  readonly portless?: ProxyBackend;
  readonly builtin?: BuiltinProxyBackend;
  readonly off?: OffProxyBackend;
}

export class ProxyManager {
  readonly portless: ProxyBackend;
  readonly builtin: BuiltinProxyBackend;
  readonly off: OffProxyBackend;

  constructor(options: ProxyManagerOptions = {}) {
    this.portless = options.portless ?? new PortlessBackend();
    this.builtin = options.builtin ?? new BuiltinProxyBackend();
    this.off = options.off ?? new OffProxyBackend();
  }

  getBackend(kind: ProxyBackendKind): ProxyBackend {
    if (kind === "portless") {
      return this.portless;
    }
    if (kind === "builtin") {
      return this.builtin;
    }
    return this.off;
  }

  /**
   * Resolves and ensures the configured proxy backend is started according to
   * the 4-mode policy (`off`, `portless`, `builtin`, `auto`).
   */
  async prepare(
    config: ProxyConfig,
    ctx: ProxyContext = {},
    options: { readonly noProxy?: boolean; readonly persistMeta?: boolean } = {},
  ): Promise<PreparedProxyResolution> {
    const effectiveMode: ProxyMode = options.noProxy ? "off" : config.mode;
    const shouldPersist = options.persistMeta !== false;

    if (effectiveMode === "off") {
      const started = await this.off.ensureStarted(config, ctx);
      return {
        mode: effectiveMode,
        backend: this.off,
        kind: "off",
        running: false,
        protocol: "http",
        port: started.port,
      };
    }

    if (effectiveMode === "portless") {
      const started = await this.portless.ensureStarted(config, ctx);
      const resolution: PreparedProxyResolution = {
        mode: effectiveMode,
        backend: this.portless,
        kind: "portless",
        running: started.running,
        protocol: started.protocol,
        port: started.port,
        ...(started.pid !== undefined ? { pid: started.pid } : {}),
        ...(started.reusedExisting !== undefined ? { reusedExisting: started.reusedExisting } : {}),
      };
      if (shouldPersist) {
        await writePersistedProxyMeta(ctx, {
          mode: effectiveMode,
          backend: "portless",
          protocol: resolution.protocol,
          port: resolution.port,
          updatedAt: new Date().toISOString(),
        }).catch(() => {});
      }
      return resolution;
    }

    if (effectiveMode === "builtin") {
      const started = await this.builtin.ensureStarted(config, ctx);
      const resolution: PreparedProxyResolution = {
        mode: effectiveMode,
        backend: this.builtin,
        kind: "builtin",
        running: started.running,
        protocol: "http",
        port: started.port,
        ...(started.pid !== undefined ? { pid: started.pid } : {}),
        ...(started.reusedExisting !== undefined ? { reusedExisting: started.reusedExisting } : {}),
      };
      if (shouldPersist) {
        await writePersistedProxyMeta(ctx, {
          mode: effectiveMode,
          backend: "builtin",
          protocol: "http",
          port: resolution.port,
          updatedAt: new Date().toISOString(),
        }).catch(() => {});
      }
      return resolution;
    }

    // Mode `"auto"`: probe portless first; reuse if running, start non-privileged if
    // installed & stopped, or silently fall back to BuiltinProxyBackend recording reason.
    let fallbackReason: string | undefined;
    try {
      const detected = await this.portless.detect(config, ctx);
      if (detected.available) {
        if (detected.running) {
          const resolution: PreparedProxyResolution = {
            mode: "auto",
            backend: this.portless,
            kind: "portless",
            running: true,
            protocol: detected.protocol ?? "http",
            port: detected.port ?? config.port,
            ...(detected.pid !== undefined ? { pid: detected.pid } : {}),
            reusedExisting: true,
          };
          if (shouldPersist) {
            await writePersistedProxyMeta(ctx, {
              mode: "auto",
              backend: "portless",
              protocol: resolution.protocol,
              port: resolution.port,
              updatedAt: new Date().toISOString(),
            }).catch(() => {});
          }
          return resolution;
        }

        const started = await this.portless.ensureStarted(config, ctx);
        const resolution: PreparedProxyResolution = {
          mode: "auto",
          backend: this.portless,
          kind: "portless",
          running: started.running,
          protocol: started.protocol,
          port: started.port,
          ...(started.pid !== undefined ? { pid: started.pid } : {}),
          ...(started.reusedExisting !== undefined
            ? { reusedExisting: started.reusedExisting }
            : {}),
        };
        if (shouldPersist) {
          await writePersistedProxyMeta(ctx, {
            mode: "auto",
            backend: "portless",
            protocol: resolution.protocol,
            port: resolution.port,
            updatedAt: new Date().toISOString(),
          }).catch(() => {});
        }
        return resolution;
      }

      fallbackReason = sanitizeDiagnosticText(
        detected.reason ?? "portless is not installed or unavailable",
      );
    } catch (error) {
      fallbackReason = sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      );
    }

    // Seamless fallback to BuiltinProxyBackend
    const builtinStarted = await this.builtin.ensureStarted(config, ctx);
    const resolution: PreparedProxyResolution = {
      mode: "auto",
      backend: this.builtin,
      kind: "builtin",
      running: builtinStarted.running,
      protocol: "http",
      port: builtinStarted.port,
      ...(builtinStarted.pid !== undefined ? { pid: builtinStarted.pid } : {}),
      ...(builtinStarted.reusedExisting !== undefined
        ? { reusedExisting: builtinStarted.reusedExisting }
        : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
    };

    if (shouldPersist) {
      await writePersistedProxyMeta(ctx, {
        mode: "auto",
        backend: "builtin",
        protocol: "http",
        port: resolution.port,
        ...(fallbackReason ? { fallbackReason } : {}),
        updatedAt: new Date().toISOString(),
      }).catch(() => {});
    }

    return resolution;
  }

  /**
   * Read-only passive resolution used by `wtlane env` when a workspace has not
   * been registered yet: never starts a daemon or spawns `portless proxy start`.
   */
  async resolvePassive(
    config: ProxyConfig,
    ctx: ProxyContext = {},
  ): Promise<{
    readonly kind: ProxyBackendKind;
    readonly protocol: ProxyProtocol;
    readonly port: number;
  }> {
    if (config.mode === "off") {
      return { kind: "off", protocol: "http", port: config.port };
    }
    if (config.mode === "builtin") {
      const builtinStatus = await this.builtin.status(config, ctx);
      return {
        kind: "builtin",
        protocol: "http",
        port: builtinStatus.running ? builtinStatus.port : config.port,
      };
    }

    const portlessDetect = await this.portless.detect(config, ctx);
    if (portlessDetect.available && portlessDetect.running) {
      return {
        kind: "portless",
        protocol: portlessDetect.protocol ?? "http",
        port: portlessDetect.port ?? config.port,
      };
    }

    if (config.mode === "portless") {
      return { kind: "portless", protocol: "http", port: config.port };
    }

    const builtinStatus = await this.builtin.status(config, ctx);
    return {
      kind: "builtin",
      protocol: "http",
      port: builtinStatus.running ? builtinStatus.port : config.port,
    };
  }

  /**
   * Starts the proxy explicitly for `wtlane proxy start`.
   */
  async start(config?: Partial<ProxyConfig>, ctx: ProxyContext = {}): Promise<ProxyStatus> {
    const effectiveConfig: ProxyConfig = {
      mode: config?.mode ?? DEFAULT_PROXY_MODE,
      port: config?.port ?? DEFAULT_PROXY_PORT,
      domain: config?.domain ?? DEFAULT_PROXY_DOMAIN,
    };

    if (effectiveConfig.mode === "off") {
      throw new ProxyError(
        "PROXY_MODE_DISABLED",
        'Cannot start proxy because [proxy].mode is set to "off" in wtlane.toml. Change mode to "auto", "builtin", or "portless" to enable proxying.',
        { backend: "off" },
      );
    }

    const prepared = await this.prepare(effectiveConfig, ctx);
    const backendStatus = await prepared.backend.status(effectiveConfig, ctx);

    return {
      mode: effectiveConfig.mode,
      backend: prepared.kind,
      running: prepared.running || backendStatus.running,
      protocol: prepared.protocol,
      port: prepared.port,
      ...(prepared.pid !== undefined
        ? { pid: prepared.pid }
        : backendStatus.pid !== undefined
          ? { pid: backendStatus.pid }
          : {}),
      activeRoutes: backendStatus.activeRoutes,
      ...(backendStatus.uptimeMs !== undefined ? { uptimeMs: backendStatus.uptimeMs } : {}),
      ...(prepared.fallbackReason ? { fallbackReason: prepared.fallbackReason } : {}),
      ...(backendStatus.sockPath ? { sockPath: backendStatus.sockPath } : {}),
      ...(backendStatus.binaryPath ? { binaryPath: backendStatus.binaryPath } : {}),
    };
  }

  async stop(ctx: ProxyContext = {}): Promise<ProxyStopResult> {
    return this.builtin.stop(ctx);
  }

  async status(config?: Partial<ProxyConfig>, ctx: ProxyContext = {}): Promise<ProxyStatus> {
    const effectiveConfig: ProxyConfig = {
      mode: config?.mode ?? DEFAULT_PROXY_MODE,
      port: config?.port ?? DEFAULT_PROXY_PORT,
      domain: config?.domain ?? DEFAULT_PROXY_DOMAIN,
    };

    if (effectiveConfig.mode === "off") {
      return {
        mode: "off",
        backend: "off",
        running: false,
        protocol: "http",
        port: effectiveConfig.port,
        activeRoutes: 0,
      };
    }

    if (effectiveConfig.mode === "builtin") {
      const st = await this.builtin.status(effectiveConfig, ctx);
      return {
        mode: "builtin",
        backend: "builtin",
        running: st.running,
        protocol: st.protocol,
        port: st.port,
        ...(st.pid !== undefined ? { pid: st.pid } : {}),
        activeRoutes: st.activeRoutes,
        ...(st.uptimeMs !== undefined ? { uptimeMs: st.uptimeMs } : {}),
        ...(st.sockPath ? { sockPath: st.sockPath } : {}),
      };
    }

    if (effectiveConfig.mode === "portless") {
      const st = await this.portless.status(effectiveConfig, ctx);
      return {
        mode: "portless",
        backend: "portless",
        running: st.running,
        protocol: st.protocol,
        port: st.port,
        ...(st.pid !== undefined ? { pid: st.pid } : {}),
        activeRoutes: st.activeRoutes,
        ...(st.binaryPath ? { binaryPath: st.binaryPath } : {}),
        ...(st.reason ? { fallbackReason: st.reason } : {}),
      };
    }

    // Mode `"auto"`: inspect both portless and built-in daemon plus persisted fallback metadata.
    const [portlessDetect, builtinStatus, persisted] = await Promise.all([
      this.portless.detect(effectiveConfig, ctx),
      this.builtin.status(effectiveConfig, ctx),
      readPersistedProxyMeta(ctx),
    ]);

    if (portlessDetect.available && portlessDetect.running) {
      return {
        mode: "auto",
        backend: "portless",
        running: true,
        protocol: portlessDetect.protocol ?? "http",
        port: portlessDetect.port ?? effectiveConfig.port,
        ...(portlessDetect.pid !== undefined ? { pid: portlessDetect.pid } : {}),
        activeRoutes: portlessDetect.activeRoutes ?? 0,
        ...(portlessDetect.binaryPath ? { binaryPath: portlessDetect.binaryPath } : {}),
      };
    }

    if (builtinStatus.running) {
      const fallbackReason =
        persisted?.backend === "builtin" && persisted.fallbackReason
          ? persisted.fallbackReason
          : (portlessDetect.reason ??
            (portlessDetect.available
              ? "portless installed but not running; using built-in proxy"
              : "portless not found in node_modules/.bin or PATH"));
      return {
        mode: "auto",
        backend: "builtin",
        running: true,
        protocol: "http",
        port: builtinStatus.port,
        ...(builtinStatus.pid !== undefined ? { pid: builtinStatus.pid } : {}),
        activeRoutes: builtinStatus.activeRoutes,
        ...(builtinStatus.uptimeMs !== undefined ? { uptimeMs: builtinStatus.uptimeMs } : {}),
        fallbackReason,
        ...(builtinStatus.sockPath ? { sockPath: builtinStatus.sockPath } : {}),
      };
    }

    if (portlessDetect.available) {
      return {
        mode: "auto",
        backend: "portless",
        running: false,
        protocol: "http",
        port: effectiveConfig.port,
        activeRoutes: 0,
        ...(portlessDetect.binaryPath ? { binaryPath: portlessDetect.binaryPath } : {}),
      };
    }

    return {
      mode: "auto",
      backend: "builtin",
      running: false,
      protocol: "http",
      port: effectiveConfig.port,
      activeRoutes: 0,
      fallbackReason:
        persisted?.fallbackReason ??
        portlessDetect.reason ??
        "portless not found in node_modules/.bin or PATH",
      ...(builtinStatus.sockPath ? { sockPath: builtinStatus.sockPath } : {}),
    };
  }
}

export function createDefaultProxyManager(): ProxyManager {
  return new ProxyManager();
}
