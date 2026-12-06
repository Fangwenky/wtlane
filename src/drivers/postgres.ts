import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import type { Client as PgClient } from "pg";
import {
  type PgOnTemplateBusyMode,
  type PgUrlSchemaStyle,
  WTLANE_DB_PREFIX,
} from "../config/constants.js";
import type { PostgresStateConfig } from "../config/schema.js";
import {
  buildHiddenTemplateDbName,
  cleanupRepoHiddenTemplateDbs,
  ensureHiddenTemplateDb,
} from "../core/pg-template-cache.js";
import { safeDecodeURIComponent } from "../core/primary-fuse.js";
import type { ResourceMetadata } from "../core/registry-schema.js";
import { DriverError, formatSanitizedError } from "./errors.js";
import {
  executeDriverLifecycleCommand,
  type LifecycleCommandExecution,
  type LifecycleCommandRunner,
} from "./lifecycle-cmd.js";
import type {
  DriverContext,
  DriverHealthStatus,
  DriverProvisionResult,
  DriverTeardownResult,
  PostgresResourceMeta,
  StateDriver,
  StateTemplateValue,
} from "./types.js";

export const PG_MAX_IDENTIFIER_BYTES = 63;
export const PG_FORCE_DROP_MIN_VERSION = 130000;
export const PG_DROP_RETRY_BACKOFF_MS: readonly number[] = [200, 500, 1000] as const;

const PG_ERROR_OBJECT_IN_USE = "55006";
const PG_ERROR_INVALID_CATALOG_NAME = "3D000";
const PG_ERROR_SYNTAX = "42601";
const PG_ERROR_FEATURE_NOT_SUPPORTED = "0A000";

export const PROTECTED_PG_DATABASES = new Set(["postgres", "template0", "template1"]);
export const PROTECTED_PG_SCHEMAS = new Set([
  "public",
  "pg_catalog",
  "information_schema",
  "pg_toast",
]);

const MANAGED_PG_IDENT_PATTERN = /^wtlane_[a-z0-9_]*$/;

export interface PgQueryResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount?: number | null;
}

export interface PostgresClientLike {
  connect(): Promise<void>;
  query(text: string, values?: readonly unknown[]): Promise<PgQueryResult>;
  end(): Promise<void>;
}

export type PostgresClientFactory = (connectionString: string) => PostgresClientLike;
export type SleepFn = (ms: number) => Promise<void>;

export interface PgToolExecOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly input?: string;
  readonly timeoutMs?: number;
}

export interface PgToolExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type PgToolRunner = (
  command: string,
  args: readonly string[],
  options: PgToolExecOptions,
) => Promise<PgToolExecResult>;

export interface PostgresDriverOptions {
  readonly clientFactory?: PostgresClientFactory;
  readonly sleep?: SleepFn;
  readonly commandRunner?: LifecycleCommandRunner;
  /** Override `pg_dump` / `psql` invocation for `on_template_busy = "schema-dump"` testing. */
  readonly pgToolRunner?: PgToolRunner;
}

function defaultPgToolRunner(
  command: string,
  args: readonly string[],
  options: PgToolExecOptions,
): Promise<PgToolExecResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (options.input === undefined) {
    return new Promise<PgToolExecResult>((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          env: options.env,
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 20 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const outStr = typeof stdout === "string" ? stdout : String(stdout ?? "");
          const errStr = typeof stderr === "string" ? stderr : String(stderr ?? "");
          if (error) {
            const detail = errStr.trim() || error.message;
            reject(new Error(`${command} failed: ${detail}`));
            return;
          }
          resolve({ stdout: outStr, stderr: errStr });
        },
      );
    });
  }

  return new Promise<PgToolExecResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        reject(new Error(`${command} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.once("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new Error(`${command} exited with code ${code}: ${stderr.trim() || stdout.trim()}`),
          );
          return;
        }
        resolve({ stdout, stderr });
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits early; close handler reports the real error.
    });
    child.stdin.end(options.input, "utf8");
  });
}

interface PgErrorShape {
  readonly code?: unknown;
  readonly message?: unknown;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultClientFactory(connectionString: string): PostgresClientLike {
  let client: PgClient | null = null;
  return {
    connect: async () => {
      const pgModule = await import("pg");
      const ClientCtor = pgModule.default?.Client ?? pgModule.Client;
      client = new ClientCtor({
        connectionString,
        connectionTimeoutMillis: 10_000,
        query_timeout: 30_000,
      });
      // Prevent unhandled 'error' events from crashing Node if the backend
      // terminates the connection asynchronously (query promises still reject).
      client.on("error", () => {});
      await client.connect();
    },
    query: async (text: string, values?: readonly unknown[]) => {
      if (!client) {
        throw new Error("PostgreSQL client is not connected");
      }
      const res = await client.query(text, values ? [...values] : undefined);
      return { rows: res.rows as Record<string, unknown>[], rowCount: res.rowCount };
    },
    end: async () => {
      if (client) {
        const active = client;
        client = null;
        await active.end();
      }
    },
  };
}

function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as PgErrorShape).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function resolvePostgresStrategy(config: PostgresStateConfig): "template" | "schema" {
  if (config.strategy === "schema" || config.mode === "schema") {
    return "schema";
  }
  return "template";
}

export function resolvePostgresOnTemplateBusy(
  config: PostgresStateConfig,
  forceTerminate?: boolean,
): PgOnTemplateBusyMode {
  if (forceTerminate) {
    return "terminate";
  }
  if (config.on_template_busy) {
    return config.on_template_busy;
  }
  if (config.terminate_template_connections === true) {
    return "terminate";
  }
  return "error";
}

async function hasPrismaSchemaFile(
  worktreePath?: string,
  primaryWorktreePath?: string,
): Promise<boolean> {
  const candidates = [worktreePath, primaryWorktreePath].filter(
    (dir): dir is string => typeof dir === "string" && dir.length > 0,
  );
  for (const dir of candidates) {
    try {
      await access(path.join(dir, "prisma", "schema.prisma"));
      return true;
    } catch {
      // Try next candidate
    }
  }
  return false;
}

function urlHasSchemaQueryParam(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === "schema" || lower === "currentschema") {
      return true;
    }
  }
  return false;
}

export async function resolvePostgresUrlSchemaStyle(params: {
  readonly baseUrl: URL;
  readonly configuredStyle?: PgUrlSchemaStyle;
  readonly worktreePath?: string;
  readonly primaryWorktreePath?: string;
}): Promise<"search_path" | "query-schema"> {
  const style = params.configuredStyle ?? "auto";
  if (style === "query-schema") {
    return "query-schema";
  }
  if (style === "search_path") {
    return "search_path";
  }
  if (urlHasSchemaQueryParam(params.baseUrl)) {
    return "query-schema";
  }
  if (await hasPrismaSchemaFile(params.worktreePath, params.primaryWorktreePath)) {
    return "query-schema";
  }
  return "search_path";
}

function sanitizeIdentSegment(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Safely quotes a PostgreSQL SQL identifier after rejecting NUL bytes, control
 * characters, empty strings, and values exceeding PostgreSQL's 63-byte
 * `NAMEDATALEN - 1` limit.
 */
export function quotePgIdentifier(identifier: string, label = "identifier"): string {
  if (identifier.length === 0) {
    throw new DriverError(
      "PG_IDENTIFIER_INVALID",
      "postgres",
      `PostgreSQL ${label} must not be empty`,
    );
  }
  if (hasControlCharacters(identifier)) {
    throw new DriverError(
      "PG_IDENTIFIER_INVALID",
      "postgres",
      `PostgreSQL ${label} contains forbidden control or NUL characters`,
    );
  }
  if (Buffer.byteLength(identifier, "utf8") > PG_MAX_IDENTIFIER_BYTES) {
    throw new DriverError(
      "PG_IDENTIFIER_INVALID",
      "postgres",
      `PostgreSQL ${label} "${identifier}" exceeds ${PG_MAX_IDENTIFIER_BYTES} bytes`,
    );
  }
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * Generates a deterministic PostgreSQL database or schema identifier matching
 * `wtlane_<proj>_<slug>_<hash4>` (only `[a-z0-9_]`, `<= 63` bytes, starting with
 * both `wtlane_` and the configured `prefix`).
 */
export function buildPostgresIsolatedName(params: {
  readonly prefix: string;
  readonly projectName: string;
  readonly slug: string;
  readonly workspaceId: string;
  readonly stateName: string;
}): string {
  const configuredPrefix = params.prefix.toLowerCase();
  if (!MANAGED_PG_IDENT_PATTERN.test(configuredPrefix)) {
    throw new DriverError(
      "PG_IDENTIFIER_INVALID",
      "postgres",
      `Invalid PostgreSQL prefix "${params.prefix}": must start with "${WTLANE_DB_PREFIX}" and contain only [a-z0-9_]`,
    );
  }

  const basePrefix = configuredPrefix.endsWith("_") ? configuredPrefix : `${configuredPrefix}_`;
  const hash4 = createHash("sha256")
    .update(`${params.workspaceId}\0${params.stateName}`)
    .digest("hex")
    .slice(0, 4);
  const suffix = `_${hash4}`;

  const budget = PG_MAX_IDENTIFIER_BYTES - basePrefix.length - suffix.length;
  if (budget < 4) {
    throw new DriverError(
      "PG_IDENTIFIER_INVALID",
      "postgres",
      `PostgreSQL prefix "${params.prefix}" is too long (${params.prefix.length} chars); maximum prefix length is ${PG_MAX_IDENTIFIER_BYTES - 9}`,
    );
  }

  const projPart = sanitizeIdentSegment(params.projectName) || "app";
  const slugPart = sanitizeIdentSegment(params.slug) || "wt";

  const includeProj = basePrefix === WTLANE_DB_PREFIX || !basePrefix.includes(`_${projPart}_`);

  let middle: string;
  if (includeProj) {
    const maxProjLen = Math.max(1, Math.min(16, Math.floor(budget / 3)));
    const trimmedProj = projPart.slice(0, maxProjLen).replace(/_+$/g, "") || "app";
    const remainingForSlug = budget - trimmedProj.length - 1;
    if (remainingForSlug >= 2) {
      const trimmedSlug = slugPart.slice(0, remainingForSlug).replace(/_+$/g, "") || "wt";
      middle = `${trimmedProj}_${trimmedSlug}`;
    } else {
      middle = `${trimmedProj}${slugPart}`.slice(0, budget).replace(/_+$/g, "");
    }
  } else {
    middle = slugPart.slice(0, budget).replace(/_+$/g, "") || "wt";
  }

  const normalizedMiddle = middle.replace(/_+/g, "_").replace(/^_+|_+$/g, "") || "wt";
  const candidate = `${basePrefix}${normalizedMiddle}${suffix}`;

  if (
    !MANAGED_PG_IDENT_PATTERN.test(candidate) ||
    !candidate.startsWith(configuredPrefix) ||
    Buffer.byteLength(candidate, "utf8") > PG_MAX_IDENTIFIER_BYTES
  ) {
    throw new DriverError(
      "PG_IDENTIFIER_INVALID",
      "postgres",
      `Failed to generate a valid PostgreSQL identifier within ${PG_MAX_IDENTIFIER_BYTES} bytes`,
    );
  }

  return candidate;
}

/**
 * Enforces double guardrails before any destructive PostgreSQL DROP operation:
 * 1. Target must start with `wtlane_` (and configured prefix) and match `[a-z0-9_]` <= 63 bytes.
 * 2. Target must exactly match the persisted `registryMeta` database/schema.
 * 3. Target must never be a system database/schema or the configured template database.
 */
export function assertPgTeardownAllowed(params: {
  readonly strategy: "template" | "schema";
  readonly target: string;
  readonly registryMeta: ResourceMetadata | undefined;
  readonly config?: PostgresStateConfig;
  readonly templateDb?: string;
  readonly stateName?: string;
}): void {
  const { strategy, target, registryMeta, config, templateDb, stateName } = params;
  const label = strategy === "schema" ? "schema" : "database";

  if (!target?.startsWith(WTLANE_DB_PREFIX)) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to drop PostgreSQL ${label} "${target}": target must start with "${WTLANE_DB_PREFIX}"`,
      { stateName },
    );
  }

  if (
    !MANAGED_PG_IDENT_PATTERN.test(target) ||
    Buffer.byteLength(target, "utf8") > PG_MAX_IDENTIFIER_BYTES
  ) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to drop PostgreSQL ${label} "${target}": invalid identifier format`,
      { stateName },
    );
  }

  if (config?.prefix && !target.startsWith(config.prefix)) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to drop PostgreSQL ${label} "${target}": does not match configured prefix "${config.prefix}"`,
      { stateName },
    );
  }

  if (strategy === "template") {
    if (PROTECTED_PG_DATABASES.has(target.toLowerCase())) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "postgres",
        `Refusing to drop protected PostgreSQL system database "${target}"`,
        { stateName },
      );
    }
    if (templateDb && target === templateDb) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "postgres",
        `Refusing to drop PostgreSQL template database "${target}"`,
        { stateName },
      );
    }
    const registeredDb = registryMeta?.database;
    if (!registeredDb || target !== registeredDb) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "postgres",
        `Refusing to drop PostgreSQL database "${target}": does not match registered metadata (${registeredDb ?? "<unregistered>"})`,
        { stateName },
      );
    }
  } else {
    if (PROTECTED_PG_SCHEMAS.has(target.toLowerCase())) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "postgres",
        `Refusing to drop protected PostgreSQL system schema "${target}"`,
        { stateName },
      );
    }
    const registeredSchema = registryMeta?.schema;
    if (!registeredSchema || target !== registeredSchema) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "postgres",
        `Refusing to drop PostgreSQL schema "${target}": does not match registered metadata (${registeredSchema ?? "<unregistered>"})`,
        { stateName },
      );
    }
  }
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

function parsePostgresUrl(raw: string, envVarName: string, stateName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DriverError(
      "PG_URL_INVALID",
      "postgres",
      `Invalid PostgreSQL connection URL in ${envVarName} for state "${stateName}"`,
      { stateName },
    );
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new DriverError(
      "PG_URL_INVALID",
      "postgres",
      `Expected postgres:// or postgresql:// URL in ${envVarName} for state "${stateName}" (got ${parsed.protocol})`,
      { stateName },
    );
  }
  return parsed;
}

function extractDatabaseFromUrl(url: URL): string | undefined {
  const rawDb = safeDecodeURIComponent(url.pathname.replace(/^\/+/, "")).trim();
  return rawDb.length > 0 ? rawDb : undefined;
}

function stripBrackets(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function applyHostAndPort(url: URL, host?: string, port?: number): void {
  if (host) {
    url.hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  }
  if (port !== undefined) {
    url.port = String(port);
  }
}

function resolvePostgresConnectionInfo(
  stateName: string,
  config: PostgresStateConfig | undefined,
  meta: ResourceMetadata | undefined,
  ctx: DriverContext,
): {
  readonly connectBaseUrl: URL;
  readonly templateBaseUrl: URL;
  readonly adminUrl: URL | undefined;
  readonly appUrl: URL | undefined;
  readonly host: string;
  readonly port: number;
} {
  const adminEnvKey = config?.admin_url_env ?? "WTLANE_PG_ADMIN_URL";
  const appEnvKey = config?.url_env ?? "DATABASE_URL";

  const adminRaw = lookupEnvValue(adminEnvKey, ctx);
  const appRaw = lookupEnvValue(appEnvKey, ctx);

  const adminUrl = adminRaw ? parsePostgresUrl(adminRaw, adminEnvKey, stateName) : undefined;
  const appUrl = appRaw ? parsePostgresUrl(appRaw, appEnvKey, stateName) : undefined;

  const connectBase = adminUrl ?? appUrl;
  const templateBase = appUrl ?? adminUrl;

  if (!connectBase || !templateBase) {
    throw new DriverError(
      "PG_URL_MISSING",
      "postgres",
      `Missing PostgreSQL connection URL for state "${stateName}": set ${adminEnvKey} or ${appEnvKey} in your base .env or shell environment`,
      { stateName },
    );
  }

  const effectiveConnect = new URL(connectBase.toString());
  const effectiveTemplate = new URL(templateBase.toString());

  const hostOverride = config?.host ?? meta?.host;
  const portOverride = config?.port ?? meta?.port;
  applyHostAndPort(effectiveConnect, hostOverride, portOverride);
  applyHostAndPort(effectiveTemplate, hostOverride, portOverride);

  const host = stripBrackets(effectiveTemplate.hostname) || "127.0.0.1";
  const parsedPort = effectiveTemplate.port ? Number.parseInt(effectiveTemplate.port, 10) : 5432;
  const port = Number.isNaN(parsedPort) ? 5432 : parsedPort;

  return {
    connectBaseUrl: effectiveConnect,
    templateBaseUrl: effectiveTemplate,
    adminUrl,
    appUrl,
    host,
    port,
  };
}

function resolveTemplateDatabase(
  config: PostgresStateConfig | undefined,
  appUrl: URL | undefined,
): string {
  const configured = config?.template ?? config?.template_db;
  if (configured) {
    return configured;
  }
  const fromApp = appUrl ? extractDatabaseFromUrl(appUrl) : undefined;
  if (fromApp) {
    return fromApp;
  }
  return "template1";
}

function resolveMaintenanceDatabase(
  config: PostgresStateConfig | undefined,
  adminUrl: URL | undefined,
  templateDb: string,
  targetDb: string,
): string {
  if (config?.maintenance_db) {
    return config.maintenance_db;
  }
  const adminDb = adminUrl ? extractDatabaseFromUrl(adminUrl) : undefined;
  if (adminDb && adminDb !== templateDb && adminDb !== targetDb) {
    return adminDb;
  }
  if (templateDb !== "postgres" && targetDb !== "postgres") {
    return "postgres";
  }
  return "template1";
}

function withDatabasePathname(baseUrl: URL, database: string): string {
  const cloned = new URL(baseUrl.toString());
  cloned.pathname = `/${encodeURIComponent(database)}`;
  return cloned.toString();
}

/**
 * Strips any existing `search_path` option from a PostgreSQL `options` string
 * while preserving unrelated options (e.g. `-cstatement_timeout=5000`).
 */
function stripExistingSearchPathOption(rawOptions: string): string {
  return rawOptions
    .replace(/(?:^|\s)(?:-c\s*|--?)search_path\s*=\s*(?:'[^']*'|"[^"]*"|\S+)/gi, "")
    .trim();
}

/**
 * Builds the isolated PostgreSQL connection URL for `{{state.<name>.url}}`:
 * - `template` strategy replaces the database pathname while preserving auth & query params.
 * - `schema` strategy preserves existing query params (e.g. `sslmode=require`, `connect_timeout=5`):
 *   - `urlSchemaStyle = "query-schema"` sets `?schema=<schema>` and strips conflicting `options=-csearch_path`.
 *   - `urlSchemaStyle = "search_path"` (default for direct callers) sets `options=-csearch_path%3D<schema>`
 *     and strips conflicting `?schema=` / `?currentSchema=`.
 */
export function buildPostgresConnectionUrl(params: {
  readonly baseUrl: URL;
  readonly strategy: "template" | "schema";
  readonly database: string;
  readonly schema?: string;
  readonly urlSchemaStyle?: "search_path" | "query-schema";
}): string {
  const url = new URL(params.baseUrl.toString());
  url.pathname = `/${encodeURIComponent(params.database)}`;

  if (params.strategy === "schema" && params.schema) {
    // Always remove stale `schema` / `currentSchema` query params (case-insensitive)
    // and strip any existing `search_path` flag from `options` to prevent conflicts.
    for (const key of Array.from(url.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower === "schema" || lower === "currentschema") {
        url.searchParams.delete(key);
      }
    }

    let existingOptions = "";
    for (const key of Array.from(url.searchParams.keys())) {
      if (key.toLowerCase() === "options") {
        existingOptions = url.searchParams.get(key) ?? "";
        url.searchParams.delete(key);
      }
    }
    const remainingOptions = stripExistingSearchPathOption(existingOptions);

    if (params.urlSchemaStyle === "query-schema") {
      if (remainingOptions.length > 0) {
        url.searchParams.set("options", remainingOptions);
      }
      url.searchParams.set("schema", params.schema);
    } else {
      const searchPathFlag = `-csearch_path=${params.schema}`;
      const combinedOptions =
        remainingOptions.length > 0 ? `${remainingOptions} ${searchPathFlag}` : searchPathFlag;
      url.searchParams.set("options", combinedOptions);
    }
  }

  return url.toString();
}

function buildTemplateVars(
  meta: PostgresResourceMeta,
  templateBaseUrl: URL,
  urlSchemaStyle: "search_path" | "query-schema" = "search_path",
): Record<string, string> {
  const url = buildPostgresConnectionUrl({
    baseUrl: templateBaseUrl,
    strategy: meta.strategy,
    database: meta.database,
    schema: meta.schema,
    urlSchemaStyle,
  });

  return {
    url,
    database: meta.database,
    schema: meta.schema ?? "public",
    host: meta.host,
    port: String(meta.port),
  };
}

function extractPrimaryPostgresSchema(url: URL): string {
  for (const [key, value] of url.searchParams.entries()) {
    const lower = key.toLowerCase();
    if ((lower === "schema" || lower === "currentschema") && value.trim().length > 0) {
      return value.trim();
    }
  }
  const options = url.searchParams.get("options");
  if (options) {
    const match = /(?:-c\s*|--?)search_path\s*=\s*([^\s'"]+)/i.exec(options);
    if (match?.[1]) {
      return match[1];
    }
  }
  return "public";
}

function buildPrimaryPostgresResult(
  name: string,
  config: PostgresStateConfig,
  ctx: DriverContext,
): DriverProvisionResult<PostgresResourceMeta> {
  const strategy = resolvePostgresStrategy(config);
  const conn = resolvePostgresConnectionInfo(name, config, ctx.existingMeta, ctx);
  const database =
    extractDatabaseFromUrl(conn.templateBaseUrl) ??
    extractDatabaseFromUrl(conn.connectBaseUrl) ??
    "postgres";
  const schema = extractPrimaryPostgresSchema(conn.templateBaseUrl);
  const meta: PostgresResourceMeta = {
    kind: "postgres",
    strategy,
    database,
    ...(strategy === "schema" ? { schema } : {}),
    host: conn.host,
    port: conn.port,
  };
  return {
    meta,
    templateVars: {
      url: conn.templateBaseUrl.toString(),
      database,
      schema,
      host: conn.host,
      port: String(conn.port),
    },
    created: false,
  };
}

export class PostgresDriver implements StateDriver<PostgresStateConfig, PostgresResourceMeta> {
  readonly kind = "postgres" as const;
  private readonly clientFactory: PostgresClientFactory;
  private readonly sleep: SleepFn;
  private readonly commandRunner?: LifecycleCommandRunner;
  private readonly pgToolRunner: PgToolRunner;

  constructor(options: PostgresDriverOptions = {}) {
    this.clientFactory = options.clientFactory ?? defaultClientFactory;
    this.sleep = options.sleep ?? defaultSleep;
    this.commandRunner = options.commandRunner;
    this.pgToolRunner = options.pgToolRunner ?? defaultPgToolRunner;
  }

  validateConfig(name: string, config: PostgresStateConfig): void {
    if (
      !config.prefix.startsWith(WTLANE_DB_PREFIX) ||
      !MANAGED_PG_IDENT_PATTERN.test(config.prefix)
    ) {
      throw new DriverError(
        "DRIVER_CONFIG_INVALID",
        "postgres",
        `State "${name}" has invalid PostgreSQL prefix "${config.prefix}": must start with "${WTLANE_DB_PREFIX}" and contain only [a-z0-9_]`,
        { stateName: name },
      );
    }
    if (config.prefix.length > PG_MAX_IDENTIFIER_BYTES - 9) {
      throw new DriverError(
        "DRIVER_CONFIG_INVALID",
        "postgres",
        `State "${name}" PostgreSQL prefix "${config.prefix}" is too long (max ${PG_MAX_IDENTIFIER_BYTES - 9} chars)`,
        { stateName: name },
      );
    }
    const templateDb = config.template ?? config.template_db;
    if (templateDb !== undefined) {
      quotePgIdentifier(templateDb, "template database");
    }
    if (config.maintenance_db !== undefined) {
      quotePgIdentifier(config.maintenance_db, "maintenance database");
    }
  }

  private async withClient<T>(
    connectionString: string,
    stateName: string,
    fn: (client: PostgresClientLike) => Promise<T>,
  ): Promise<T> {
    const client = this.clientFactory(connectionString);
    try {
      await client.connect();
      return await fn(client);
    } catch (error) {
      if (error instanceof DriverError) {
        throw error;
      }
      throw new DriverError(
        "PG_OPERATION_FAILED",
        "postgres",
        `PostgreSQL operation failed for state "${stateName}": ${formatSanitizedError(error)}`,
        { stateName, cause: error },
      );
    } finally {
      try {
        await client.end();
      } catch {
        // Ignore close errors during cleanup.
      }
    }
  }

  private async runPostCreateCommands(
    name: string,
    config: PostgresStateConfig,
    meta: PostgresResourceMeta,
    templateVars: Record<string, string>,
    ctx: DriverContext,
  ): Promise<LifecycleCommandExecution[]> {
    if (!config.migrate_cmd && !config.seed_cmd) {
      return [];
    }

    const isolatedUrl = templateVars.url;
    if (!isolatedUrl) {
      return [];
    }

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...ctx.hostEnv,
      ...ctx.baseVars,
      ...(ctx.portEnvVars ?? {}),
      ...(ctx.mergedEnv ?? {}),
      [config.url_env]: isolatedUrl,
      PGHOST: meta.host,
      PGPORT: String(meta.port),
      PGDATABASE: meta.database,
    };
    if (meta.strategy === "schema" && meta.schema) {
      isolatedEnv.PGOPTIONS = `-csearch_path=${meta.schema}`;
    } else if (isolatedEnv.PGOPTIONS) {
      const cleanedOptions = stripExistingSearchPathOption(isolatedEnv.PGOPTIONS);
      if (cleanedOptions.length > 0) {
        isolatedEnv.PGOPTIONS = cleanedOptions;
      } else {
        delete isolatedEnv.PGOPTIONS;
      }
    }

    const executed: LifecycleCommandExecution[] = [];
    if (config.migrate_cmd) {
      executed.push(
        await executeDriverLifecycleCommand({
          driver: "postgres",
          stateName: name,
          step: "migrate_cmd",
          command: config.migrate_cmd,
          cwd: ctx.worktreePath,
          env: isolatedEnv,
          errorCode: "PG_LIFECYCLE_CMD_FAILED",
          runner: this.commandRunner,
        }),
      );
    }
    if (config.seed_cmd) {
      executed.push(
        await executeDriverLifecycleCommand({
          driver: "postgres",
          stateName: name,
          step: "seed_cmd",
          command: config.seed_cmd,
          cwd: ctx.worktreePath,
          env: isolatedEnv,
          errorCode: "PG_LIFECYCLE_CMD_FAILED",
          runner: this.commandRunner,
        }),
      );
    }
    return executed;
  }

  async provision(
    name: string,
    config: PostgresStateConfig,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<PostgresResourceMeta>> {
    this.validateConfig(name, config);

    if (ctx.isPrimary) {
      return buildPrimaryPostgresResult(name, config, ctx);
    }

    const strategy = resolvePostgresStrategy(config);
    const conn = resolvePostgresConnectionInfo(name, config, ctx.existingMeta, ctx);

    const result =
      strategy === "schema"
        ? await this.provisionSchema(name, config, conn, ctx)
        : await this.provisionTemplateDatabase(name, config, conn, ctx);

    if (result.created && !ctx.skipLifecycleCommands && (config.migrate_cmd || config.seed_cmd)) {
      try {
        const lifecycleCommands = await this.runPostCreateCommands(
          name,
          config,
          result.meta,
          result.templateVars as Record<string, string>,
          ctx,
        );
        if (lifecycleCommands.length > 0) {
          return { ...result, lifecycleCommands };
        }
      } catch (error) {
        // Best-effort rollback of the freshly created isolated DB/schema through
        // teardown guardrails so failed migrations never leak orphans or cause
        // subsequent retries to skip migrate_cmd/seed_cmd.
        await this.teardown(name, config, result.meta, {
          ...ctx,
          existingMeta: result.meta,
        }).catch(() => {});
        throw error;
      }
    }

    return result;
  }

  async runLifecycleCommands(
    name: string,
    config: PostgresStateConfig,
    meta: PostgresResourceMeta,
    templateVars: Readonly<Record<string, StateTemplateValue>>,
    ctx: DriverContext,
  ): Promise<readonly LifecycleCommandExecution[]> {
    if (ctx.isPrimary || ctx.skipLifecycleCommands || (!config.migrate_cmd && !config.seed_cmd)) {
      return [];
    }
    return this.runPostCreateCommands(
      name,
      config,
      meta,
      templateVars as Record<string, string>,
      ctx,
    );
  }

  private async provisionTemplateDatabase(
    name: string,
    config: PostgresStateConfig,
    conn: ReturnType<typeof resolvePostgresConnectionInfo>,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<PostgresResourceMeta>> {
    const existingDb = ctx.existingMeta?.database;
    const targetDb =
      existingDb?.startsWith(config.prefix) && MANAGED_PG_IDENT_PATTERN.test(existingDb)
        ? existingDb
        : buildPostgresIsolatedName({
            prefix: config.prefix,
            projectName: ctx.projectName,
            slug: ctx.slug,
            workspaceId: ctx.workspaceId,
            stateName: name,
          });

    const templateDb = resolveTemplateDatabase(config, conn.appUrl);
    if (targetDb === templateDb || PROTECTED_PG_DATABASES.has(targetDb.toLowerCase())) {
      throw new DriverError(
        "PG_IDENTIFIER_INVALID",
        "postgres",
        `Isolated PostgreSQL database name "${targetDb}" collides with template or system database`,
        { stateName: name },
      );
    }

    const maintenanceDb = resolveMaintenanceDatabase(config, conn.adminUrl, templateDb, targetDb);
    const maintenanceUrl = withDatabasePathname(conn.connectBaseUrl, maintenanceDb);
    const warnings: string[] = [];

    const created = await this.withClient(maintenanceUrl, name, async (client) => {
      const existsRes = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [
        targetDb,
      ]);
      if ((existsRes.rowCount ?? existsRes.rows.length) > 0) {
        return false;
      }

      // Optional zero-connection hidden template cache (`wtlane_tpl_*`, ALLOW_CONNECTIONS=false)
      // avoids hitting `55006 object_in_use` on the user's active primary database.
      let effectiveTemplateDb = templateDb;
      if (
        config.hidden_template === true &&
        !PROTECTED_PG_DATABASES.has(templateDb.toLowerCase())
      ) {
        const hiddenName = buildHiddenTemplateDbName({
          repoCommonDir: ctx.repoCommonDir,
          templateDb,
          host: conn.host,
          port: conn.port,
        });
        try {
          const ensured = await ensureHiddenTemplateDb(client, {
            sourceTemplateDb: templateDb,
            hiddenTemplateDb: hiddenName,
            rebuild: Boolean(ctx.resetState),
            stateName: name,
          });
          effectiveTemplateDb = ensured.hiddenTemplateDb;
        } catch (hiddenError) {
          // If initial cache seed hits 55006, fall through to normal `on_template_busy` handling.
          if (getPgErrorCode(hiddenError) !== PG_ERROR_OBJECT_IN_USE) {
            throw hiddenError;
          }
        }
      }

      const createSql = `CREATE DATABASE ${quotePgIdentifier(targetDb, "database")} WITH TEMPLATE ${quotePgIdentifier(effectiveTemplateDb, "template database")}`;

      try {
        await client.query(createSql);
        return true;
      } catch (error) {
        if (getPgErrorCode(error) !== PG_ERROR_OBJECT_IN_USE) {
          throw error;
        }

        const busyPolicy = resolvePostgresOnTemplateBusy(config, ctx.forceTerminate);

        if (busyPolicy === "error") {
          throw new DriverError(
            "PG_TEMPLATE_IN_USE",
            "postgres",
            `PostgreSQL template database "${effectiveTemplateDb}" has active connections (error 55006) while provisioning state "${name}". ` +
              "wtlane will not terminate template connections by default. " +
              'Use a dedicated template database (`template = "..."`), close active sessions on the template DB, ' +
              'set `on_template_busy = "schema-dump"` (safe DDL clone without killing sessions), ' +
              'set `on_template_busy = "terminate"` / `terminate_template_connections = true` in wtlane.toml, or re-run with `--force-terminate`.',
            {
              stateName: name,
              details: { pg_code: PG_ERROR_OBJECT_IN_USE, template_db: effectiveTemplateDb },
            },
          );
        }

        if (busyPolicy === "schema-dump") {
          if (
            !targetDb.startsWith(WTLANE_DB_PREFIX) ||
            !MANAGED_PG_IDENT_PATTERN.test(targetDb) ||
            PROTECTED_PG_DATABASES.has(targetDb.toLowerCase()) ||
            targetDb === effectiveTemplateDb ||
            targetDb === templateDb
          ) {
            throw new DriverError(
              "DRIVER_GUARDRAIL_BLOCKED",
              "postgres",
              `Refusing schema-dump fallback into unsafe target database "${targetDb}"`,
              { stateName: name },
            );
          }

          await client.query(`CREATE DATABASE ${quotePgIdentifier(targetDb, "database")}`);

          try {
            const username = safeDecodeURIComponent(conn.connectBaseUrl.username).trim();
            const password = safeDecodeURIComponent(conn.connectBaseUrl.password);
            const sslMode = conn.connectBaseUrl.searchParams.get("sslmode")?.trim();

            // Credentials are strictly passed via environment variables, NEVER in CLI argv!
            const toolEnv: NodeJS.ProcessEnv = {
              ...ctx.hostEnv,
              ...(password.length > 0 ? { PGPASSWORD: password } : {}),
              ...(sslMode ? { PGSSLMODE: sslMode } : {}),
            };

            const pgDumpArgs: string[] = [
              "--schema-only",
              "--no-owner",
              "--no-privileges",
              "-h",
              conn.host,
              "-p",
              String(conn.port),
              ...(username.length > 0 ? ["-U", username] : []),
              templateDb,
            ];

            const dumpResult = await this.pgToolRunner("pg_dump", pgDumpArgs, {
              env: toolEnv,
              timeoutMs: 120_000,
            });

            const psqlArgs: string[] = [
              "-v",
              "ON_ERROR_STOP=1",
              "-h",
              conn.host,
              "-p",
              String(conn.port),
              ...(username.length > 0 ? ["-U", username] : []),
              "-d",
              targetDb,
            ];

            await this.pgToolRunner("psql", psqlArgs, {
              env: toolEnv,
              input: dumpResult.stdout,
              timeoutMs: 120_000,
            });

            warnings.push(
              `PostgreSQL template database "${effectiveTemplateDb}" was busy (55006); cloned schema into "${targetDb}" via pg_dump --schema-only fallback.`,
            );
            return true;
          } catch (dumpError) {
            // Roll back the freshly created empty/partial database so no orphan DB leaks.
            await client
              .query(`DROP DATABASE IF EXISTS ${quotePgIdentifier(targetDb, "database")}`)
              .catch(() => {});
            throw new DriverError(
              "PG_OPERATION_FAILED",
              "postgres",
              `PostgreSQL schema-dump fallback failed for state "${name}" (rolled back "${targetDb}"): ${formatSanitizedError(dumpError)}`,
              { stateName: name, cause: dumpError },
            );
          }
        }

        // Explicitly authorized (`on_template_busy = "terminate"` / `--force-terminate`)
        // to terminate connections STRICTLY on `effectiveTemplateDb` (never on the user's
        // primary DB when cloning from a hidden `wtlane_tpl_*` cache).
        for (let attempt = 0; attempt <= PG_DROP_RETRY_BACKOFF_MS.length; attempt += 1) {
          await client.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
            [effectiveTemplateDb],
          );
          try {
            await client.query(createSql);
            return true;
          } catch (retryError) {
            if (
              getPgErrorCode(retryError) === PG_ERROR_OBJECT_IN_USE &&
              attempt < PG_DROP_RETRY_BACKOFF_MS.length
            ) {
              const delayMs = PG_DROP_RETRY_BACKOFF_MS[attempt] ?? 200;
              await this.sleep(delayMs);
              continue;
            }
            throw retryError;
          }
        }
        return true;
      }
    });

    const meta: PostgresResourceMeta = {
      kind: "postgres",
      strategy: "template",
      database: targetDb,
      host: conn.host,
      port: conn.port,
    };

    return {
      meta,
      templateVars: buildTemplateVars(meta, conn.templateBaseUrl),
      created,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  private async provisionSchema(
    name: string,
    config: PostgresStateConfig,
    conn: ReturnType<typeof resolvePostgresConnectionInfo>,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<PostgresResourceMeta>> {
    const database =
      extractDatabaseFromUrl(conn.templateBaseUrl) ?? extractDatabaseFromUrl(conn.connectBaseUrl);
    if (!database) {
      throw new DriverError(
        "PG_URL_INVALID",
        "postgres",
        `PostgreSQL URL for state "${name}" (schema strategy) must include a target database name in the URL path`,
        { stateName: name },
      );
    }

    const existingSchema = ctx.existingMeta?.schema;
    const targetSchema =
      existingSchema?.startsWith(config.prefix) && MANAGED_PG_IDENT_PATTERN.test(existingSchema)
        ? existingSchema
        : buildPostgresIsolatedName({
            prefix: config.prefix,
            projectName: ctx.projectName,
            slug: ctx.slug,
            workspaceId: ctx.workspaceId,
            stateName: name,
          });

    const dbConnUrl = withDatabasePathname(conn.connectBaseUrl, database);

    const created = await this.withClient(dbConnUrl, name, async (client) => {
      const existsRes = await client.query(
        "SELECT 1 FROM information_schema.schemata WHERE schema_name = $1",
        [targetSchema],
      );
      const alreadyExists = (existsRes.rowCount ?? existsRes.rows.length) > 0;
      await client.query(
        `CREATE SCHEMA IF NOT EXISTS ${quotePgIdentifier(targetSchema, "schema")}`,
      );
      return !alreadyExists;
    });

    const meta: PostgresResourceMeta = {
      kind: "postgres",
      strategy: "schema",
      database,
      schema: targetSchema,
      host: conn.host,
      port: conn.port,
    };

    const urlSchemaStyle = await resolvePostgresUrlSchemaStyle({
      baseUrl: conn.templateBaseUrl,
      configuredStyle: config.url_schema_style,
      worktreePath: ctx.worktreePath,
      primaryWorktreePath: ctx.primaryWorktreePath,
    });

    return {
      meta,
      templateVars: buildTemplateVars(meta, conn.templateBaseUrl, urlSchemaStyle),
      created,
    };
  }

  async teardown(
    name: string,
    config: PostgresStateConfig | undefined,
    meta: PostgresResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverTeardownResult | undefined> {
    if (ctx.isPrimary) {
      return undefined;
    }

    const strategy: "template" | "schema" =
      meta.strategy ??
      (config ? resolvePostgresStrategy(config) : meta.schema ? "schema" : "template");

    const registryMeta =
      ctx.existingMeta ?? ctx.registry.workspaces[ctx.workspaceId]?.resources[name];

    const appRawForGuard = lookupEnvValue(config?.url_env ?? "DATABASE_URL", ctx);
    let appDbForGuard: string | undefined;
    if (appRawForGuard) {
      try {
        appDbForGuard = extractDatabaseFromUrl(new URL(appRawForGuard));
      } catch {
        // Ignore malformed URL during early guardrail check; connection parsing will report it.
      }
    }
    const guardTemplateDb = config?.template ?? config?.template_db ?? appDbForGuard;

    if (strategy === "schema") {
      const targetSchema = meta.schema ?? "";
      assertPgTeardownAllowed({
        strategy: "schema",
        target: targetSchema,
        registryMeta,
        config,
        stateName: name,
      });

      const conn = resolvePostgresConnectionInfo(name, config, meta, ctx);
      const dbUrl = withDatabasePathname(conn.connectBaseUrl, meta.database);
      await this.withClient(dbUrl, name, async (client) => {
        await client.query(
          `DROP SCHEMA IF EXISTS ${quotePgIdentifier(targetSchema, "schema")} CASCADE`,
        );
      });
      return undefined;
    }

    const targetDb = meta.database;
    assertPgTeardownAllowed({
      strategy: "template",
      target: targetDb,
      registryMeta,
      config,
      templateDb: guardTemplateDb,
      stateName: name,
    });

    const conn = resolvePostgresConnectionInfo(name, config, meta, ctx);
    const templateDb = resolveTemplateDatabase(config, conn.appUrl);
    const maintenanceDb = resolveMaintenanceDatabase(config, conn.adminUrl, templateDb, targetDb);
    const maintenanceUrl = withDatabasePathname(conn.connectBaseUrl, maintenanceDb);

    await this.withClient(maintenanceUrl, name, async (client) => {
      const versionRes = await client.query("SHOW server_version_num");
      const rawVersion = versionRes.rows[0]?.server_version_num;
      const versionNum =
        typeof rawVersion === "number"
          ? rawVersion
          : typeof rawVersion === "string"
            ? Number.parseInt(rawVersion, 10)
            : 0;

      const quotedDb = quotePgIdentifier(targetDb, "database");

      if (!Number.isNaN(versionNum) && versionNum >= PG_FORCE_DROP_MIN_VERSION) {
        try {
          await client.query(`DROP DATABASE IF EXISTS ${quotedDb} WITH (FORCE)`);
          return;
        } catch (error) {
          const code = getPgErrorCode(error);
          if (code !== PG_ERROR_SYNTAX && code !== PG_ERROR_FEATURE_NOT_SUPPORTED) {
            throw new DriverError(
              "PG_DROP_FAILED",
              "postgres",
              `Failed to drop PostgreSQL database "${targetDb}" with FORCE: ${formatSanitizedError(error)}`,
              { stateName: name, cause: error },
            );
          }
          // Fall through to PG < 13 three-step drop when WITH (FORCE) is not supported.
        }
      }

      await this.dropDatabaseLegacyThreeStep(client, targetDb, quotedDb, name);
    });
    return undefined;
  }

  private async dropDatabaseLegacyThreeStep(
    client: PostgresClientLike,
    targetDb: string,
    quotedDb: string,
    stateName: string,
  ): Promise<void> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= PG_DROP_RETRY_BACKOFF_MS.length; attempt += 1) {
      try {
        await client.query(`REVOKE CONNECT ON DATABASE ${quotedDb} FROM PUBLIC`);
      } catch (error) {
        // Ignore if database already does not exist.
        if (getPgErrorCode(error) !== PG_ERROR_INVALID_CATALOG_NAME) {
          throw error;
        }
      }

      await client.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [targetDb],
      );

      try {
        await client.query(`DROP DATABASE IF EXISTS ${quotedDb}`);
        return;
      } catch (error) {
        lastError = error;
        if (
          getPgErrorCode(error) === PG_ERROR_OBJECT_IN_USE &&
          attempt < PG_DROP_RETRY_BACKOFF_MS.length
        ) {
          const delayMs = PG_DROP_RETRY_BACKOFF_MS[attempt] ?? 200;
          await this.sleep(delayMs);
          continue;
        }
        throw new DriverError(
          "PG_DROP_FAILED",
          "postgres",
          `Failed to drop PostgreSQL database "${targetDb}" after terminating connections: ${formatSanitizedError(error)}`,
          { stateName, cause: error },
        );
      }
    }

    throw new DriverError(
      "PG_DROP_FAILED",
      "postgres",
      `Failed to drop PostgreSQL database "${targetDb}" after retries: ${formatSanitizedError(lastError)}`,
      { stateName, cause: lastError },
    );
  }

  async reset(
    name: string,
    config: PostgresStateConfig,
    meta: PostgresResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<PostgresResourceMeta>> {
    if (ctx.isPrimary) {
      return this.provision(name, config, ctx);
    }
    await this.teardown(name, config, meta, ctx);
    return this.provision(name, config, {
      ...ctx,
      existingMeta: meta,
      resetState: true,
    });
  }

  /**
   * Drops all hidden template cache databases (`wtlane_tpl_<repoHash8>_*`) for
   * `ctx.repoCommonDir` (called during `wtlane gc` or when the last non-primary
   * lane of a repository is torn down).
   */
  async cleanupRepoHiddenTemplates(
    name: string,
    config: PostgresStateConfig,
    ctx: DriverContext,
  ): Promise<string[]> {
    const conn = resolvePostgresConnectionInfo(name, config, ctx.existingMeta, ctx);
    const templateDb = resolveTemplateDatabase(config, conn.appUrl);
    const maintenanceDb = resolveMaintenanceDatabase(config, conn.adminUrl, templateDb, "");
    const maintenanceUrl = withDatabasePathname(conn.connectBaseUrl, maintenanceDb);
    return this.withClient(maintenanceUrl, name, async (client) =>
      cleanupRepoHiddenTemplateDbs(client, ctx.repoCommonDir, name),
    );
  }

  async healthcheck(
    name: string,
    config: PostgresStateConfig | undefined,
    meta: PostgresResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverHealthStatus> {
    try {
      const conn = resolvePostgresConnectionInfo(name, config, meta, ctx);
      const dbUrl = withDatabasePathname(conn.connectBaseUrl, meta.database);
      return await this.withClient(dbUrl, name, async (client) => {
        await client.query("SELECT 1");
        if (meta.strategy === "schema" && meta.schema) {
          const res = await client.query(
            "SELECT 1 FROM information_schema.schemata WHERE schema_name = $1",
            [meta.schema],
          );
          if ((res.rowCount ?? res.rows.length) === 0) {
            return {
              healthy: false,
              message: `PostgreSQL schema "${meta.schema}" does not exist in "${meta.database}"`,
            };
          }
        }
        return { healthy: true };
      });
    } catch (error) {
      return {
        healthy: false,
        message: formatSanitizedError(error),
      };
    }
  }

  async resolveTemplateVars(
    name: string,
    config: PostgresStateConfig,
    meta: PostgresResourceMeta | undefined,
    ctx: DriverContext,
  ): Promise<Record<string, string>> {
    this.validateConfig(name, config);
    if (ctx.isPrimary) {
      return buildPrimaryPostgresResult(name, config, ctx).templateVars as Record<string, string>;
    }
    const strategy = resolvePostgresStrategy(config);
    const conn = resolvePostgresConnectionInfo(name, config, meta, ctx);

    const urlSchemaStyle = await resolvePostgresUrlSchemaStyle({
      baseUrl: conn.templateBaseUrl,
      configuredStyle: config.url_schema_style,
      worktreePath: ctx.worktreePath,
      primaryWorktreePath: ctx.primaryWorktreePath,
    });

    if (meta) {
      return buildTemplateVars(
        {
          kind: "postgres",
          strategy: meta.strategy ?? strategy,
          database: meta.database,
          ...(meta.schema ? { schema: meta.schema } : {}),
          host: meta.host ?? conn.host,
          port: meta.port ?? conn.port,
        },
        conn.templateBaseUrl,
        urlSchemaStyle,
      );
    }

    const generatedName = buildPostgresIsolatedName({
      prefix: config.prefix,
      projectName: ctx.projectName,
      slug: ctx.slug,
      workspaceId: ctx.workspaceId,
      stateName: name,
    });

    if (strategy === "schema") {
      const database =
        extractDatabaseFromUrl(conn.templateBaseUrl) ??
        extractDatabaseFromUrl(conn.connectBaseUrl) ??
        "postgres";
      return buildTemplateVars(
        {
          kind: "postgres",
          strategy: "schema",
          database,
          schema: generatedName,
          host: conn.host,
          port: conn.port,
        },
        conn.templateBaseUrl,
        urlSchemaStyle,
      );
    }

    return buildTemplateVars(
      {
        kind: "postgres",
        strategy: "template",
        database: generatedName,
        host: conn.host,
        port: conn.port,
      },
      conn.templateBaseUrl,
      urlSchemaStyle,
    );
  }
}
