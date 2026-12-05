import path from "node:path";
import type { ConfigSource } from "../config/constants.js";
import type { WtlaneConfig } from "../config/schema.js";
import { canonicalizePath } from "./worktree.js";

export type PrimaryFuseViolationKind = "postgres" | "redis" | "sqlite" | "docker-compose";

export const PRIMARY_FUSE_SIDECAR_HINT =
  'Run "wtlane init --global --auto-isolate" to automatically generate a zero-pollution sidecar config with isolated state drivers (leaving your repository untouched), then re-run your command. Or pass --unsafe-allow-primary-state if intentionally sharing primary state.' as const;

export const PRIMARY_FUSE_REPO_HINT =
  'Configure isolated [state.*] drivers in wtlane.toml (or run "wtlane init --auto-isolate --force") / override database variables in [env.vars], or pass --unsafe-allow-primary-state to bypass this safeguard.' as const;

export interface PrimaryFuseViolation {
  readonly kind: PrimaryFuseViolationKind;
  readonly candidateKey: string;
  readonly primaryKey: string;
  /** Sanitized canonical target descriptor (never contains passwords/userinfo). */
  readonly target: string;
  readonly message: string;
}

export class PrimaryFuseError extends Error {
  readonly violations: readonly PrimaryFuseViolation[];
  readonly nextSteps: readonly string[];

  constructor(
    violations: readonly PrimaryFuseViolation[],
    hint: string = PRIMARY_FUSE_REPO_HINT,
    nextSteps: readonly string[] = [],
  ) {
    const details = violations.map((v) => `  - [${v.kind}] ${v.message}`).join("\n");
    super(
      `Primary database safety fuse tripped: linked worktree environment points to primary worktree state:\n${details}\n${hint}`,
    );
    this.name = "PrimaryFuseError";
    this.violations = violations;
    this.nextSteps = nextSteps;
  }
}

export interface EvaluatePrimaryFuseInput {
  readonly config: WtlaneConfig;
  readonly isPrimary: boolean;
  readonly primaryWorktreePath: string;
  readonly worktreePath: string;
  readonly primaryEnv: Readonly<Record<string, string>>;
  readonly candidateEnv: Readonly<Record<string, string>>;
  readonly allowPrimaryState?: boolean;
  readonly configSource?: ConfigSource;
}

export interface PrimaryFuseResult {
  readonly blocked: boolean;
  readonly violations: readonly PrimaryFuseViolation[];
  readonly warnings: readonly string[];
}

interface PostgresTarget {
  readonly key: string;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly searchPath: string;
}

interface RedisTarget {
  readonly key: string;
  readonly host: string;
  readonly port: number;
  readonly db: number;
}

interface SqliteTarget {
  readonly key: string;
  readonly resolvedPath: string;
}

const SENSITIVE_QUERY_KEYS = new Set([
  "password",
  "passwd",
  "pwd",
  "token",
  "secret",
  "auth",
  "api_key",
  "apikey",
  "access_token",
]);

const LOOPBACK_CANONICAL_IPV6 = new Set([
  "0:0:0:0:0:0:0:1", // ::1
  "0:0:0:0:0:0:0:0", // ::
  "0:0:0:0:0:ffff:7f00:1", // ::ffff:127.0.0.1 / ::ffff:7f00:1
  "0:0:0:0:0:ffff:0:0", // ::ffff:0.0.0.0
]);

/**
 * Safely decodes percent-encoded URI components without throwing `URIError` on
 * malformed `%` sequences (such as `%ZZ`).
 */
export function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Strips any userinfo (`user:pass@`) and masks sensitive query parameters from
 * a URL string so diagnostics never leak plaintext credentials.
 */
export function sanitizeUrlCredentials(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "***");
      }
    }
    return parsed.toString();
  } catch {
    return raw.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***@");
  }
}

/**
 * Redacts credentials from any URIs or sensitive query parameters embedded
 * inside arbitrary diagnostic strings or error messages.
 */
export function sanitizeDiagnosticText(text: string): string {
  const scrubbedUrls = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/gi, (match) =>
    sanitizeUrlCredentials(match),
  );
  return scrubbedUrls.replace(
    /([?&](?:password|passwd|pwd|token|secret|auth|api[_-]?key|access[_-]?token)=)[^&#\s"'`]+/gi,
    "$1***",
  );
}

function expandCanonicalIpv6(rawIp: string): string | null {
  if (!rawIp.includes(":")) {
    return null;
  }

  let normalized = rawIp;
  // Convert embedded IPv4 suffix (e.g. `::ffff:127.0.0.1`) into two 16-bit hex groups.
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".");
    if (octets.length !== 4) {
      return null;
    }
    const nums = octets.map((part) => Number.parseInt(part, 10));
    if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = (((nums[0] ?? 0) << 8) | (nums[1] ?? 0)).toString(16);
    const lo = (((nums[2] ?? 0) << 8) | (nums[3] ?? 0)).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const left = (doubleColonParts[0] ?? "").split(":").filter((g) => g.length > 0);
    const right = (doubleColonParts[1] ?? "").split(":").filter((g) => g.length > 0);
    const missing = 8 - (left.length + right.length);
    if (missing < 0) {
      return null;
    }
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) {
      return null;
    }
  }

  const canonicalGroups: string[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return null;
    }
    canonicalGroups.push(group.replace(/^0+/, "") || "0");
  }

  return canonicalGroups.join(":");
}

/**
 * Normalizes hostnames and local IPv4/IPv6 loopback or unspecified addresses
 * (`localhost`, `localhost.`, `127.0.0.1`, `0.0.0.0`, `::1`, `::`,
 * `::ffff:127.0.0.1`, `::ffff:7f00:1`, and expanded IPv6 forms) to `127.0.0.1`.
 */
export function normalizeLoopbackHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const withoutTrailingDot = unbracketed.replace(/\.+$/, "");

  if (
    withoutTrailingDot === "" ||
    withoutTrailingDot === "localhost" ||
    withoutTrailingDot === "127.0.0.1" ||
    withoutTrailingDot === "0.0.0.0"
  ) {
    return "127.0.0.1";
  }

  const canonicalIpv6 = expandCanonicalIpv6(withoutTrailingDot);
  if (canonicalIpv6 && LOOPBACK_CANONICAL_IPV6.has(canonicalIpv6)) {
    return "127.0.0.1";
  }

  return withoutTrailingDot;
}

function parseIntOrDefault(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function getQueryParamCaseInsensitive(
  searchParams: URLSearchParams,
  ...candidateKeys: readonly string[]
): string | null {
  const targets = new Set(candidateKeys.map((k) => k.toLowerCase()));
  let match: string | null = null;
  for (const [key, value] of searchParams.entries()) {
    if (targets.has(key.toLowerCase())) {
      match = value;
    }
  }
  return match;
}

/**
 * Splits a PostgreSQL `search_path` list on unquoted commas, preserving the
 * exact case of double-quoted identifiers (e.g. `"MySchema"`) while folding
 * unquoted identifiers to lowercase (e.g. `Public` -> `public`).
 */
export function normalizeSearchPathValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "public";
  }

  const parts: string[] = [];
  let current = "";
  let inDoubleQuotes = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '"') {
      if (inDoubleQuotes && trimmed[i + 1] === '"') {
        // Escaped double-quote inside PostgreSQL quoted identifier.
        current += '""';
        i += 1;
      } else {
        inDoubleQuotes = !inDoubleQuotes;
        current += ch;
      }
      continue;
    }
    if (ch === "," && !inDoubleQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);

  const normalizedParts = parts
    .map((segment) => {
      const token = segment.trim();
      if (token.length === 0) {
        return "";
      }
      if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
        return token;
      }
      return token.toLowerCase();
    })
    .filter((token) => token.length > 0);

  return normalizedParts.length > 0 ? normalizedParts.join(",") : "public";
}

/**
 * Extracts the LAST effective `search_path` value from a PostgreSQL `options`
 * / `PGOPTIONS` string containing one or more `-c` / `--` parameters.
 */
function extractSearchPathFromOptions(optionsStr: string | null | undefined): string | null {
  if (!optionsStr) {
    return null;
  }

  const flagPattern = /(?:^|\s)(?:-c\s*|--?)search_path\s*=\s*/gi;
  let lastRawValue: string | null = null;

  let match = flagPattern.exec(optionsStr);
  while (match !== null) {
    const valueStart = match.index + match[0].length;
    if (valueStart < optionsStr.length) {
      let cursor = valueStart;
      let captured = "";

      if (optionsStr[cursor] === "'") {
        // Single-quoted option value: read until closing `'`.
        cursor += 1;
        const innerStart = cursor;
        while (cursor < optionsStr.length && optionsStr[cursor] !== "'") {
          cursor += 1;
        }
        captured = optionsStr.slice(innerStart, cursor);
        if (cursor < optionsStr.length && optionsStr[cursor] === "'") {
          cursor += 1;
        }
      } else {
        // Read until unquoted whitespace, preserving double-quoted PG identifiers.
        let inDoubleQuotes = false;
        while (cursor < optionsStr.length) {
          const ch = optionsStr[cursor];
          if (ch === '"') {
            inDoubleQuotes = !inDoubleQuotes;
            captured += ch;
            cursor += 1;
            continue;
          }
          if (!inDoubleQuotes && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
            break;
          }
          captured += ch;
          cursor += 1;
        }
      }

      if (captured.trim().length > 0) {
        lastRawValue = captured;
      }
      flagPattern.lastIndex = cursor;
    }
    match = flagPattern.exec(optionsStr);
  }

  return lastRawValue !== null ? normalizeSearchPathValue(lastRawValue) : null;
}

interface ControlPlaneFilter {
  readonly ignoredKeys: ReadonlySet<string>;
  readonly appUrlEnvKeys: ReadonlySet<string>;
}

function collectControlPlaneEnvFilter(config: WtlaneConfig): ControlPlaneFilter {
  const appUrlEnvKeys = new Set<string>();
  for (const stateDef of Object.values(config.state)) {
    if ("url_env" in stateDef && stateDef.url_env) {
      appUrlEnvKeys.add(stateDef.url_env);
    }
  }

  const ignoredKeys = new Set<string>();
  if (!appUrlEnvKeys.has("WTLANE_PG_ADMIN_URL")) {
    ignoredKeys.add("WTLANE_PG_ADMIN_URL");
  }
  for (const stateDef of Object.values(config.state)) {
    if (
      "admin_url_env" in stateDef &&
      stateDef.admin_url_env &&
      !appUrlEnvKeys.has(stateDef.admin_url_env)
    ) {
      ignoredKeys.add(stateDef.admin_url_env);
    }
  }
  return { ignoredKeys, appUrlEnvKeys };
}

function isControlPlaneEnvKey(key: string, filter: ControlPlaneFilter): boolean {
  if (filter.appUrlEnvKeys.has(key)) {
    return false;
  }
  return filter.ignoredKeys.has(key) || key.startsWith("WTLANE_");
}

function extractPostgresTargets(
  env: Readonly<Record<string, string>>,
  filter: ControlPlaneFilter,
): PostgresTarget[] {
  const targets: PostgresTarget[] = [];

  for (const [key, rawValue] of Object.entries(env)) {
    if (isControlPlaneEnvKey(key, filter)) {
      continue;
    }
    const value = rawValue.trim();
    if (!/^postgres(?:ql)?:\/\//i.test(value)) {
      continue;
    }

    try {
      const parsed = new URL(value);
      const host = normalizeLoopbackHost(parsed.hostname);
      const port = parsed.port ? parseIntOrDefault(parsed.port, 5432) : 5432;
      const pathnameDb = safeDecodeURIComponent(parsed.pathname.replace(/^\/+/, "")).trim();
      const database = pathnameDb.length > 0 ? pathnameDb : safeDecodeURIComponent(parsed.username);

      const schemaParam = getQueryParamCaseInsensitive(
        parsed.searchParams,
        "schema",
        "currentschema",
      );
      const optionsParam = getQueryParamCaseInsensitive(parsed.searchParams, "options");
      const querySchema =
        schemaParam !== null && schemaParam.trim().length > 0
          ? normalizeSearchPathValue(schemaParam)
          : null;
      const optionsSearchPath = extractSearchPathFromOptions(optionsParam);

      // Emit normalized targets for BOTH `?schema=` (Prisma) and `options=-csearch_path`
      // (libpq/pg) when both are specified and diverge so neither driver can bypass the fuse.
      const effectiveSearchPaths = new Set<string>();
      if (querySchema !== null) {
        effectiveSearchPaths.add(querySchema);
      }
      if (optionsSearchPath !== null) {
        effectiveSearchPaths.add(optionsSearchPath);
      }
      if (effectiveSearchPaths.size === 0) {
        effectiveSearchPaths.add("public");
      }

      for (const searchPath of effectiveSearchPaths) {
        targets.push({ key, host, port, database, searchPath });
      }
    } catch {
      // Ignore malformed URLs.
    }
  }

  const hasSplitPg =
    Boolean(env.PGHOST?.trim()) ||
    Boolean(env.PGDATABASE?.trim()) ||
    Boolean(env.PGPORT?.trim()) ||
    Boolean(env.PGOPTIONS?.trim());

  if (hasSplitPg && (Boolean(env.PGDATABASE?.trim()) || Boolean(env.PGHOST?.trim()))) {
    const presentKeys = ["PGHOST", "PGPORT", "PGDATABASE", "PGOPTIONS"].filter((k) =>
      Boolean(env[k]?.trim()),
    );
    targets.push({
      key: presentKeys.join("/"),
      host: normalizeLoopbackHost(env.PGHOST ?? ""),
      port: parseIntOrDefault(env.PGPORT, 5432),
      database: (env.PGDATABASE ?? env.PGUSER ?? "").trim(),
      searchPath: extractSearchPathFromOptions(env.PGOPTIONS) ?? "public",
    });
  }

  return targets;
}

function extractRedisTargets(
  env: Readonly<Record<string, string>>,
  filter: ControlPlaneFilter,
): RedisTarget[] {
  const targets: RedisTarget[] = [];

  for (const [key, rawValue] of Object.entries(env)) {
    if (isControlPlaneEnvKey(key, filter)) {
      continue;
    }
    const value = rawValue.trim();
    if (!/^rediss?:\/\//i.test(value)) {
      continue;
    }

    try {
      const parsed = new URL(value);
      const host = normalizeLoopbackHost(parsed.hostname);
      const port = parsed.port ? parseIntOrDefault(parsed.port, 6379) : 6379;

      const pathDbSegment = parsed.pathname.replace(/^\/+/, "").split("/")[0]?.trim() ?? "";
      let db = 0;
      if (/^\d+$/.test(pathDbSegment)) {
        db = Number.parseInt(pathDbSegment, 10);
      } else {
        const queryDb = getQueryParamCaseInsensitive(parsed.searchParams, "db");
        if (queryDb !== null && /^\d+$/.test(queryDb.trim())) {
          db = Number.parseInt(queryDb.trim(), 10);
        }
      }

      targets.push({ key, host, port, db });
    } catch {
      // Ignore malformed URLs.
    }
  }

  const hasSplitRedis =
    Boolean(env.REDIS_HOST?.trim()) ||
    Boolean(env.REDIS_PORT?.trim()) ||
    Boolean(env.REDIS_DB?.trim());

  if (hasSplitRedis) {
    const presentKeys = ["REDIS_HOST", "REDIS_PORT", "REDIS_DB"].filter((k) =>
      Boolean(env[k]?.trim()),
    );
    targets.push({
      key: presentKeys.join("/"),
      host: normalizeLoopbackHost(env.REDIS_HOST ?? ""),
      port: parseIntOrDefault(env.REDIS_PORT, 6379),
      db: parseIntOrDefault(env.REDIS_DB, 0),
    });
  }

  return targets;
}

function extractSqliteRawPath(key: string, rawValue: string): string | null {
  const value = rawValue.trim();
  if (value.length === 0) {
    return null;
  }

  const lower = value.toLowerCase();
  if (lower === ":memory:" || lower.includes(":memory:") || /[?&]mode=memory(?:&|$)/i.test(value)) {
    return null;
  }

  // `sqlite://...` or `sqlite3://...`
  const sqliteSchemeMatch = /^sqlite3?:\/\/(.*)$/i.exec(value);
  if (sqliteSchemeMatch) {
    const withoutQuery = (sqliteSchemeMatch[1] ?? "").split("?")[0]?.split("#")[0]?.trim() ?? "";
    if (!withoutQuery || withoutQuery === ":memory:") {
      return null;
    }
    const strippedLocalhost = withoutQuery.replace(/^localhost(?=\/)/i, "");
    return safeDecodeURIComponent(strippedLocalhost);
  }

  // `file:...` (e.g. Prisma `file:./dev.db`, `file:/abs/dev.db`, `file:///abs/dev.db`, `file://LOCALHOST/abs/dev.db`)
  if (/^file:/i.test(value)) {
    const afterScheme = value.slice(5);
    const withoutQuery = afterScheme.split("?")[0]?.split("#")[0]?.trim() ?? "";
    if (!withoutQuery || withoutQuery === ":memory:") {
      return null;
    }
    const decodedCheck = safeDecodeURIComponent(withoutQuery);
    const looksLikeDbKey = /(?:db|database|sqlite)/i.test(key);
    const looksLikeDbFile = /\.(?:db|sqlite|sqlite3)$/i.test(decodedCheck);
    if (!looksLikeDbKey && !looksLikeDbFile) {
      return null;
    }

    let extracted = withoutQuery;
    if (/^\/\/localhost(?=\/)/i.test(extracted)) {
      extracted = extracted.replace(/^\/\/localhost(?=\/)/i, "");
    } else if (extracted.startsWith("///")) {
      extracted = extracted.slice(2);
    } else if (extracted.startsWith("//")) {
      extracted = extracted.slice(1);
    }
    return safeDecodeURIComponent(extracted);
  }

  // Plain filesystem paths ending in `.db`, `.sqlite`, or `.sqlite3` (excluding non-sqlite URLs).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return null;
  }
  const withoutQuery = value.split("?")[0]?.trim() ?? "";
  if (/\.(?:db|sqlite|sqlite3)$/i.test(withoutQuery)) {
    return withoutQuery;
  }

  return null;
}

async function extractSqliteTargets(
  env: Readonly<Record<string, string>>,
  baseDir: string,
  filter: ControlPlaneFilter,
): Promise<SqliteTarget[]> {
  const targets: SqliteTarget[] = [];

  for (const [key, rawValue] of Object.entries(env)) {
    if (isControlPlaneEnvKey(key, filter)) {
      continue;
    }
    const rawPath = extractSqliteRawPath(key, rawValue);
    if (!rawPath) {
      continue;
    }
    const resolved = path.resolve(baseDir, rawPath);
    const canonical = await canonicalizePath(resolved);
    targets.push({ key, resolvedPath: canonical });
  }

  return targets;
}

function normalizeComposeProjectName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
}

/**
 * Evaluates whether a linked worktree's rendered environment points at any
 * primary worktree stateful backend (PostgreSQL, Redis, SQLite, or Docker
 * Compose project). When `allowPrimaryState` is false and any violation is
 * found, returns `blocked: true` (and `assertPrimaryFuse` throws).
 */
export async function evaluatePrimaryFuse(
  input: EvaluatePrimaryFuseInput,
): Promise<PrimaryFuseResult> {
  if (input.config.env.protect_main_db === false || input.isPrimary) {
    return { blocked: false, violations: [], warnings: [] };
  }

  const violations: PrimaryFuseViolation[] = [];
  const seenViolations = new Set<string>();
  const addViolation = (violation: PrimaryFuseViolation): void => {
    const dedupeKey = `${violation.kind}\0${violation.candidateKey}\0${violation.target}`;
    if (!seenViolations.has(dedupeKey)) {
      seenViolations.add(dedupeKey);
      violations.push(violation);
    }
  };

  const controlPlaneFilter = collectControlPlaneEnvFilter(input.config);

  // 1. PostgreSQL equivalence check
  const primaryPg = extractPostgresTargets(input.primaryEnv, controlPlaneFilter);
  const candidatePg = extractPostgresTargets(input.candidateEnv, controlPlaneFilter);
  for (const cand of candidatePg) {
    for (const prim of primaryPg) {
      if (
        cand.host === prim.host &&
        cand.port === prim.port &&
        cand.database === prim.database &&
        cand.searchPath === prim.searchPath
      ) {
        const sanitizedTarget = `postgres://${cand.host}:${cand.port}/${cand.database}?search_path=${cand.searchPath}`;
        addViolation({
          kind: "postgres",
          candidateKey: cand.key,
          primaryKey: prim.key,
          target: sanitizedTarget,
          message: `${cand.key} resolves to the same PostgreSQL target as primary ${prim.key} (${sanitizedTarget})`,
        });
      }
    }
  }

  // 2. Redis equivalence check
  const primaryRedis = extractRedisTargets(input.primaryEnv, controlPlaneFilter);
  const candidateRedis = extractRedisTargets(input.candidateEnv, controlPlaneFilter);
  for (const cand of candidateRedis) {
    for (const prim of primaryRedis) {
      if (cand.host === prim.host && cand.port === prim.port && cand.db === prim.db) {
        const sanitizedTarget = `redis://${cand.host}:${cand.port}/${cand.db}`;
        addViolation({
          kind: "redis",
          candidateKey: cand.key,
          primaryKey: prim.key,
          target: sanitizedTarget,
          message: `${cand.key} resolves to the same Redis target as primary ${prim.key} (${sanitizedTarget})`,
        });
      }
    }
  }

  // 3. SQLite canonical file path equivalence check
  const [primarySqlite, candidateSqlite] = await Promise.all([
    extractSqliteTargets(input.primaryEnv, input.primaryWorktreePath, controlPlaneFilter),
    extractSqliteTargets(input.candidateEnv, input.worktreePath, controlPlaneFilter),
  ]);
  for (const cand of candidateSqlite) {
    for (const prim of primarySqlite) {
      if (cand.resolvedPath === prim.resolvedPath) {
        const sanitizedTarget = `sqlite:${cand.resolvedPath}`;
        addViolation({
          kind: "sqlite",
          candidateKey: cand.key,
          primaryKey: prim.key,
          target: sanitizedTarget,
          message: `${cand.key} resolves to the same SQLite database file as primary ${prim.key} (${cand.resolvedPath})`,
        });
      }
    }
  }

  // 4. Docker Compose project name isolation check
  const hasComposeDriver = Object.values(input.config.state).some(
    (driver) => driver.driver === "docker-compose",
  );
  const primaryExplicitCompose = input.primaryEnv.COMPOSE_PROJECT_NAME?.trim() ?? "";
  const candidateComposeRaw = input.candidateEnv.COMPOSE_PROJECT_NAME?.trim() ?? "";

  if (hasComposeDriver || primaryExplicitCompose.length > 0 || candidateComposeRaw.length > 0) {
    const primaryImplicitName = normalizeComposeProjectName(
      path.basename(input.primaryWorktreePath),
    );
    const primaryExplicitName = primaryExplicitCompose
      ? normalizeComposeProjectName(primaryExplicitCompose)
      : "";
    const candidateName = normalizeComposeProjectName(candidateComposeRaw);

    if (candidateName.length === 0) {
      addViolation({
        kind: "docker-compose",
        candidateKey: "COMPOSE_PROJECT_NAME",
        primaryKey: primaryExplicitCompose ? "COMPOSE_PROJECT_NAME" : "<primary-dir>",
        target: `docker-compose:${primaryExplicitName || primaryImplicitName}`,
        message:
          "COMPOSE_PROJECT_NAME is empty/unset in linked worktree; set a worktree-scoped project name to avoid sharing primary Docker Compose containers and volumes",
      });
    } else if (
      (primaryExplicitName.length > 0 && candidateName === primaryExplicitName) ||
      (primaryImplicitName.length > 0 && candidateName === primaryImplicitName)
    ) {
      addViolation({
        kind: "docker-compose",
        candidateKey: "COMPOSE_PROJECT_NAME",
        primaryKey:
          primaryExplicitName === candidateName ? "COMPOSE_PROJECT_NAME" : "<primary-dir>",
        target: `docker-compose:${candidateName}`,
        message: `COMPOSE_PROJECT_NAME ("${candidateName}") matches the primary worktree Docker Compose project`,
      });
    }
  }

  if (violations.length === 0) {
    return { blocked: false, violations: [], warnings: [] };
  }

  if (input.allowPrimaryState) {
    const warnings = violations.map(
      (v) => `WARNING (--unsafe-allow-primary-state): bypassed [${v.kind}] fuse — ${v.message}`,
    );
    return { blocked: false, violations, warnings };
  }

  return { blocked: true, violations, warnings: [] };
}

export async function assertPrimaryFuse(
  input: EvaluatePrimaryFuseInput,
): Promise<PrimaryFuseResult> {
  const result = await evaluatePrimaryFuse(input);
  if (result.blocked) {
    const configuredDrivers = new Set(Object.values(input.config.state).map((s) => s.driver));
    const hasUnconfiguredStateViolation = result.violations.some(
      (v) => !configuredDrivers.has(v.kind),
    );
    const useSidecarHint =
      input.configSource !== "repo" &&
      (input.configSource === "zero-config" || hasUnconfiguredStateViolation);
    const hint = useSidecarHint ? PRIMARY_FUSE_SIDECAR_HINT : PRIMARY_FUSE_REPO_HINT;
    const nextSteps = useSidecarHint
      ? [
          "wtlane init --global --auto-isolate",
          "Re-run your command once the sidecar isolation config is generated",
        ]
      : [
          "Configure isolated [state.*] drivers or [env.vars] overrides in wtlane.toml (or run `wtlane init --auto-isolate --force`)",
          "Re-run your command once isolation is configured",
        ];
    throw new PrimaryFuseError(result.violations, hint, nextSteps);
  }
  return result;
}
