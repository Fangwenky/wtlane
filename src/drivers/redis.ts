import type { RedisStateConfig } from "../config/schema.js";
import { normalizeLoopbackHost } from "../core/primary-fuse.js";
import type { Registry, ResourceMetadata } from "../core/registry-schema.js";
import { DriverError, formatSanitizedError } from "./errors.js";
import {
  parseRedisConnectionOptions,
  type RedisClientLike,
  type RedisConnectionOptions,
  RespRedisClient,
} from "./redis-client.js";
import type {
  DriverContext,
  DriverHealthStatus,
  DriverProvisionResult,
  DriverTeardownResult,
  RedisResourceMeta,
  StateDriver,
} from "./types.js";

export type RedisClientFactory = (options: RedisConnectionOptions) => RedisClientLike;

export interface RedisDriverOptions {
  readonly clientFactory?: RedisClientFactory;
  readonly timeoutMs?: number;
}

function defaultRedisClientFactory(options: RedisConnectionOptions): RedisClientLike {
  return new RespRedisClient(options);
}

function stripBrackets(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function lookupEnvValue(key: string | undefined, ctx: DriverContext): string | undefined {
  if (!key) {
    return undefined;
  }
  const fromBase = ctx.baseVars[key]?.trim();
  if (fromBase && fromBase.length > 0) {
    return fromBase;
  }
  const fromHost = ctx.hostEnv[key]?.trim();
  if (fromHost && fromHost.length > 0) {
    return fromHost;
  }
  return undefined;
}

export function resolveRedisDbRange(
  config: RedisStateConfig | undefined,
  stateName = "redis",
): readonly [number, number] {
  const rawMin = config?.db_range ? config.db_range[0] : (config?.db_min ?? 1);
  const rawMax = config?.db_range ? config.db_range[1] : (config?.db_max ?? 15);

  if (!Number.isInteger(rawMin) || !Number.isInteger(rawMax) || rawMin < 0 || rawMax > 15) {
    throw new DriverError(
      "REDIS_INVALID_DB_RANGE",
      "redis",
      `Redis state "${stateName}" has invalid db_range [${rawMin}, ${rawMax}]; values must be integers within 0..15`,
      { stateName },
    );
  }

  // Always reserve DB 0 for the primary worktree.
  const effectiveMin = Math.max(1, rawMin);
  if (effectiveMin > rawMax) {
    throw new DriverError(
      "REDIS_INVALID_DB_RANGE",
      "redis",
      `Redis state "${stateName}" has no allocatable isolated DB indices in [${rawMin}, ${rawMax}] (DB 0 is reserved for the primary worktree)`,
      { stateName },
    );
  }

  return [effectiveMin, rawMax] as const;
}

function resolveRedisUrls(
  stateName: string,
  config: RedisStateConfig | undefined,
  meta: ResourceMetadata | undefined,
  ctx: DriverContext,
): {
  readonly connectUrl: URL;
  readonly templateBaseUrl: URL;
  readonly host: string;
  readonly port: number;
} {
  const adminRaw = config?.admin_url_env ? lookupEnvValue(config.admin_url_env, ctx) : undefined;
  const appRaw = lookupEnvValue(config?.url_env ?? "REDIS_URL", ctx);

  const fallbackHost = config?.host ?? meta?.host ?? "127.0.0.1";
  const fallbackPort = config?.port ?? meta?.port ?? 6379;
  const formattedFallbackHost =
    fallbackHost.includes(":") && !fallbackHost.startsWith("[")
      ? `[${fallbackHost}]`
      : fallbackHost;
  const fallbackUrlStr = `redis://${formattedFallbackHost}:${fallbackPort}/0`;

  const parseUrl = (raw: string, label: string): URL => {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new DriverError(
        "REDIS_URL_INVALID",
        "redis",
        `Invalid Redis URL in ${label} for state "${stateName}"`,
        { stateName },
      );
    }
    if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
      throw new DriverError(
        "REDIS_URL_INVALID",
        "redis",
        `Expected redis:// or rediss:// URL in ${label} for state "${stateName}" (got ${parsed.protocol})`,
        { stateName },
      );
    }
    return parsed;
  };

  const adminUrl = adminRaw
    ? parseUrl(adminRaw, config?.admin_url_env ?? "admin_url_env")
    : undefined;
  const appUrl = appRaw ? parseUrl(appRaw, config?.url_env ?? "REDIS_URL") : undefined;

  const connectUrl = new URL((adminUrl ?? appUrl ?? new URL(fallbackUrlStr)).toString());
  const templateBaseUrl = new URL((appUrl ?? adminUrl ?? new URL(fallbackUrlStr)).toString());

  const hostOverride = config?.host ?? meta?.host;
  const portOverride = config?.port ?? meta?.port;
  if (hostOverride) {
    const formatted =
      hostOverride.includes(":") && !hostOverride.startsWith("[")
        ? `[${hostOverride}]`
        : hostOverride;
    connectUrl.hostname = formatted;
    templateBaseUrl.hostname = formatted;
  }
  if (portOverride !== undefined) {
    connectUrl.port = String(portOverride);
    templateBaseUrl.port = String(portOverride);
  }

  const host = stripBrackets(templateBaseUrl.hostname) || "127.0.0.1";
  const parsedPort = templateBaseUrl.port ? Number.parseInt(templateBaseUrl.port, 10) : 6379;
  const port = Number.isNaN(parsedPort) ? 6379 : parsedPort;

  return { connectUrl, templateBaseUrl, host, port };
}

export function resolveRedisTargetEndpoint(
  stateName: string,
  config: RedisStateConfig | undefined,
  meta: ResourceMetadata | undefined,
  ctx: Pick<DriverContext, "baseVars" | "hostEnv">,
): {
  readonly host: string;
  readonly port: number;
  readonly range: readonly [number, number];
} {
  const { host, port } = resolveRedisUrls(stateName, config, meta, ctx as DriverContext);
  const range = resolveRedisDbRange(config, stateName);
  return { host, port, range };
}

export function buildRedisConnectionUrl(baseUrl: URL, db: number): string {
  const url = new URL(baseUrl.toString());
  url.pathname = `/${db}`;
  for (const key of Array.from(url.searchParams.keys())) {
    if (key.toLowerCase() === "db") {
      url.searchParams.delete(key);
    }
  }
  return url.toString();
}

function redisInstanceKey(host: string, port: number): string {
  return `${normalizeLoopbackHost(host)}:${port}`;
}

function getMetaDbIndex(meta: ResourceMetadata | undefined): number | undefined {
  if (!meta) {
    return undefined;
  }
  if (typeof meta.db === "number") {
    return meta.db;
  }
  if (typeof meta.db_index === "number") {
    return meta.db_index;
  }
  return undefined;
}

/**
 * Allocates or reuses a cross-worktree exclusive Redis logical DB index on the
 * normalized `(host, port)` instance, avoiding DB 0.
 */
export function allocateRedisDbIndex(params: {
  readonly stateName: string;
  readonly workspaceId: string;
  readonly host: string;
  readonly port: number;
  readonly range: readonly [number, number];
  readonly registry: Registry;
  readonly existingMeta?: ResourceMetadata;
  readonly reservedMeta?: ResourceMetadata;
}): { readonly db: number; readonly reused: boolean } {
  const { stateName, workspaceId, host, port, range, registry, existingMeta, reservedMeta } =
    params;
  const [minDb, maxDb] = range;
  const targetInstance = redisInstanceKey(host, port);

  // Collect all DB indices currently leased by OTHER workspaces (or other states
  // within this workspace) on the same Redis instance.
  const occupied = new Set<number>();
  for (const ws of Object.values(registry.workspaces)) {
    for (const [resName, res] of Object.entries(ws.resources)) {
      if (ws.workspace_id === workspaceId && resName === stateName) {
        continue;
      }
      const resKind = res.kind ?? res.driver;
      if (resKind !== "redis") {
        continue;
      }
      const resHost = res.host ?? "127.0.0.1";
      const resPort = res.port ?? 6379;
      if (redisInstanceKey(resHost, resPort) !== targetInstance) {
        continue;
      }
      const leasedDb = getMetaDbIndex(res);
      if (leasedDb !== undefined) {
        occupied.add(leasedDb);
      }
    }
  }

  // Reuse existing or pre-reserved lease if valid and not colliding.
  const candidateMeta = existingMeta ?? reservedMeta;
  const candidateDb = getMetaDbIndex(candidateMeta);
  if (
    candidateMeta &&
    candidateDb !== undefined &&
    Number.isInteger(candidateDb) &&
    candidateDb >= minDb &&
    candidateDb <= maxDb &&
    candidateDb !== 0 &&
    !occupied.has(candidateDb)
  ) {
    const prevHost = candidateMeta.host ?? host;
    const prevPort = candidateMeta.port ?? port;
    if (redisInstanceKey(prevHost, prevPort) === targetInstance) {
      return { db: candidateDb, reused: Boolean(existingMeta) };
    }
  }

  for (let db = Math.max(1, minDb); db <= maxDb; db += 1) {
    if (!occupied.has(db)) {
      return { db, reused: false };
    }
  }

  throw new DriverError(
    "REDIS_DB_EXHAUSTED",
    "redis",
    `No available Redis logical databases left in range [${minDb}, ${maxDb}] on ${targetInstance} for state "${stateName}". ` +
      'Run "wtlane gc" to clean up orphaned worktrees or expand db_range / db_max in wtlane.toml.',
    { stateName, details: { instance: targetInstance, db_range: [minDb, maxDb] } },
  );
}

/**
 * Enforces strict guardrails before running `SELECT <db>` + `FLUSHDB`:
 * - DB 0 is strictly forbidden.
 * - `db` must match the registered lease in `registryMeta`.
 * - `db` must be inside the allowed `[minDb, maxDb]` range.
 */
export function assertRedisFlushAllowed(params: {
  readonly db: number;
  readonly registryMeta: ResourceMetadata | undefined;
  readonly config?: RedisStateConfig;
  readonly stateName?: string;
}): void {
  const { db, registryMeta, config, stateName } = params;

  if (!Number.isInteger(db) || db === 0 || db < 1 || db > 15) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "redis",
      `Refusing to flush Redis DB ${db}: DB 0 is reserved for the primary worktree and isolated DBs must be in 1..15`,
      { stateName },
    );
  }

  const [minDb, maxDb] = resolveRedisDbRange(config, stateName);
  if (db < minDb || db > maxDb) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "redis",
      `Refusing to flush Redis DB ${db}: outside allowed db_range [${minDb}, ${maxDb}]`,
      { stateName },
    );
  }

  const registeredDb = getMetaDbIndex(registryMeta);
  if (registeredDb === undefined || db !== registeredDb) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "redis",
      `Refusing to flush Redis DB ${db}: does not match registered lease (${registeredDb ?? "<unregistered>"})`,
      { stateName },
    );
  }
}

function buildRedisTemplateVars(
  meta: RedisResourceMeta,
  templateBaseUrl: URL,
): Record<string, string> {
  return {
    url: buildRedisConnectionUrl(templateBaseUrl, meta.db),
    db: String(meta.db),
    host: meta.host,
    port: String(meta.port),
  };
}

function extractPrimaryRedisDb(url: URL): number {
  const pathSegment = url.pathname.replace(/^\/+/, "").split("/")[0]?.trim() ?? "";
  if (/^\d+$/.test(pathSegment)) {
    const parsed = Number.parseInt(pathSegment, 10);
    if (parsed >= 0 && parsed <= 15) {
      return parsed;
    }
  }
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() === "db" && /^\d+$/.test(value.trim())) {
      const parsed = Number.parseInt(value.trim(), 10);
      if (parsed >= 0 && parsed <= 15) {
        return parsed;
      }
    }
  }
  return 0;
}

function buildPrimaryRedisResult(
  name: string,
  config: RedisStateConfig,
  ctx: DriverContext,
): DriverProvisionResult<RedisResourceMeta> {
  const conn = resolveRedisUrls(name, config, ctx.existingMeta, ctx);
  const primaryDb = extractPrimaryRedisDb(conn.templateBaseUrl);
  const meta: RedisResourceMeta = {
    kind: "redis",
    strategy: "db_index",
    host: conn.host,
    port: conn.port,
    db: primaryDb,
  };
  return {
    meta,
    templateVars: buildRedisTemplateVars(meta, conn.templateBaseUrl),
    created: false,
  };
}

export class RedisDriver implements StateDriver<RedisStateConfig, RedisResourceMeta> {
  readonly kind = "redis" as const;
  private readonly clientFactory: RedisClientFactory;
  private readonly timeoutMs: number;

  constructor(options: RedisDriverOptions = {}) {
    this.clientFactory = options.clientFactory ?? defaultRedisClientFactory;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  validateConfig(name: string, config: RedisStateConfig): void {
    const rawStrategy = config.strategy ?? config.mode;
    if (rawStrategy !== "db_index" && rawStrategy !== "db-index") {
      throw new DriverError(
        "DRIVER_NOT_IMPLEMENTED",
        "redis",
        `Redis state "${name}" mode "${rawStrategy}" is not implemented yet; currently only "db-index" (alias "db_index") is supported`,
        { stateName: name, details: { supported_modes: ["db-index", "db_index"] } },
      );
    }
    resolveRedisDbRange(config, name);
  }

  private async withClient<T>(
    connectUrl: URL,
    stateName: string,
    fn: (client: RedisClientLike) => Promise<T>,
  ): Promise<T> {
    const connOptions = parseRedisConnectionOptions(connectUrl, this.timeoutMs);
    const client = this.clientFactory(connOptions);
    try {
      await client.connect();
      return await fn(client);
    } catch (error) {
      if (error instanceof DriverError) {
        throw error;
      }
      throw new DriverError(
        "REDIS_OPERATION_FAILED",
        "redis",
        `Redis operation failed for state "${stateName}": ${formatSanitizedError(error)}`,
        { stateName, cause: error },
      );
    } finally {
      try {
        await client.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  async provision(
    name: string,
    config: RedisStateConfig,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<RedisResourceMeta>> {
    this.validateConfig(name, config);

    if (ctx.isPrimary) {
      return buildPrimaryRedisResult(name, config, ctx);
    }

    const range = resolveRedisDbRange(config, name);
    const conn = resolveRedisUrls(name, config, ctx.existingMeta, ctx);

    const { db, reused } = allocateRedisDbIndex({
      stateName: name,
      workspaceId: ctx.workspaceId,
      host: conn.host,
      port: conn.port,
      range,
      registry: ctx.registry,
      existingMeta: ctx.existingMeta,
      reservedMeta: ctx.reservedMeta,
    });

    const shouldFlushOnAcquire =
      !ctx.isPrimary && !reused && db !== 0 && config.flush_on_acquire !== false;

    await this.withClient(conn.connectUrl, name, async (client) => {
      await client.ping();
      const selectReply = await client.select(db);
      if (selectReply !== "OK") {
        throw new DriverError(
          "REDIS_OPERATION_FAILED",
          "redis",
          `Redis SELECT ${db} returned unexpected response "${selectReply}" for state "${name}"`,
          { stateName: name },
        );
      }
      if (shouldFlushOnAcquire) {
        // Double-check DB 0 guardrail before flushing freshly acquired isolated slot.
        if (db === 0 || db < range[0] || db > range[1]) {
          throw new DriverError(
            "DRIVER_GUARDRAIL_BLOCKED",
            "redis",
            `Refusing flush_on_acquire on Redis DB ${db}: must be a non-zero isolated DB within [${range[0]}, ${range[1]}]`,
            { stateName: name },
          );
        }
        await client.flushdb();
      }
    });

    const meta: RedisResourceMeta = {
      kind: "redis",
      strategy: "db_index",
      host: conn.host,
      port: conn.port,
      db,
    };

    return {
      meta,
      templateVars: buildRedisTemplateVars(meta, conn.templateBaseUrl),
      created: !reused,
    };
  }

  async teardown(
    name: string,
    config: RedisStateConfig | undefined,
    meta: RedisResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverTeardownResult | undefined> {
    if (ctx.isPrimary) {
      return undefined;
    }

    const registryMeta =
      ctx.existingMeta ?? ctx.registry.workspaces[ctx.workspaceId]?.resources[name];
    const targetDb = getMetaDbIndex(meta) ?? -1;

    assertRedisFlushAllowed({
      db: targetDb,
      registryMeta,
      config,
      stateName: name,
    });

    const conn = resolveRedisUrls(name, config, meta, ctx);
    await this.withClient(conn.connectUrl, name, async (client) => {
      const selectReply = await client.select(targetDb);
      if (selectReply !== "OK") {
        throw new DriverError(
          "REDIS_OPERATION_FAILED",
          "redis",
          `Refusing FLUSHDB because Redis SELECT ${targetDb} returned "${selectReply}"`,
          { stateName: name },
        );
      }
      await client.flushdb();
    });
    return undefined;
  }

  async reset(
    name: string,
    config: RedisStateConfig,
    meta: RedisResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<RedisResourceMeta>> {
    this.validateConfig(name, config);

    if (ctx.isPrimary) {
      return buildPrimaryRedisResult(name, config, ctx);
    }

    // Keep the existing DB lease and only flush the isolated logical DB.
    await this.teardown(name, config, meta, ctx);

    const conn = resolveRedisUrls(name, config, meta, ctx);
    const db = getMetaDbIndex(meta) ?? meta.db;
    const normalizedMeta: RedisResourceMeta = {
      kind: "redis",
      strategy: "db_index",
      host: meta.host ?? conn.host,
      port: meta.port ?? conn.port,
      db,
    };

    return {
      meta: normalizedMeta,
      templateVars: buildRedisTemplateVars(normalizedMeta, conn.templateBaseUrl),
      created: false,
    };
  }

  async healthcheck(
    name: string,
    config: RedisStateConfig | undefined,
    meta: RedisResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverHealthStatus> {
    try {
      const conn = resolveRedisUrls(name, config, meta, ctx);
      const db = getMetaDbIndex(meta);
      if (db === undefined) {
        return { healthy: false, message: `Redis state "${name}" has no leased db index` };
      }
      await this.withClient(conn.connectUrl, name, async (client) => {
        await client.ping();
        const reply = await client.select(db);
        if (reply !== "OK") {
          throw new DriverError(
            "REDIS_OPERATION_FAILED",
            "redis",
            `Redis SELECT ${db} returned "${reply}"`,
            { stateName: name },
          );
        }
      });
      return { healthy: true };
    } catch (error) {
      return {
        healthy: false,
        message: formatSanitizedError(error),
      };
    }
  }

  async resolveTemplateVars(
    name: string,
    config: RedisStateConfig,
    meta: RedisResourceMeta | undefined,
    ctx: DriverContext,
  ): Promise<Record<string, string>> {
    this.validateConfig(name, config);
    if (ctx.isPrimary) {
      return buildPrimaryRedisResult(name, config, ctx).templateVars as Record<string, string>;
    }
    const range = resolveRedisDbRange(config, name);
    const conn = resolveRedisUrls(name, config, meta, ctx);

    const existingDb = getMetaDbIndex(meta);
    const db =
      existingDb !== undefined
        ? existingDb
        : allocateRedisDbIndex({
            stateName: name,
            workspaceId: ctx.workspaceId,
            host: conn.host,
            port: conn.port,
            range,
            registry: ctx.registry,
            existingMeta: meta,
          }).db;

    const resolvedMeta: RedisResourceMeta = {
      kind: "redis",
      strategy: "db_index",
      host: meta?.host ?? conn.host,
      port: meta?.port ?? conn.port,
      db,
    };

    return buildRedisTemplateVars(resolvedMeta, conn.templateBaseUrl);
  }
}
