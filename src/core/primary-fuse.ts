import path from "node:path";
import type { WtlaneConfig } from "../config/schema.js";
import { canonicalizePath } from "./worktree.js";

export type PrimaryFuseViolationKind = "postgres" | "redis" | "sqlite" | "docker-compose";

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

  constructor(violations: readonly PrimaryFuseViolation[]) {
    const details = violations.map((v) => `  - [${v.kind}] ${v.message}`).join("\n");
    super(
      `Primary database safety fuse tripped: linked worktree environment points to primary worktree state:\n${details}\n` +
        "Isolate these resources in wtlane.toml [env.vars], or pass --unsafe-allow-primary-state to bypass this safeguard.",
    );
    this.name = "PrimaryFuseError";
    this.violations = violations;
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

export function normalizeLoopbackHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;

  if (
    unbracketed === "" ||
    unbracketed === "localhost" ||
    unbracketed === "127.0.0.1" ||
    unbracketed === "::1" ||
    unbracketed === "0:0:0:0:0:0:0:1"
  ) {
    return "127.0.0.1";
  }

  return unbracketed;
}

function parseIntOrDefault(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function normalizeSearchPathValue(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(",");
  return cleaned.length > 0 ? cleaned : "public";
}

function extractSearchPathFromOptions(optionsStr: string | null | undefined): string | null {
  if (!optionsStr) {
    return null;
  }
  // Matches `-c search_path=foo`, `-csearch_path=foo`, `--search_path=foo`,
  // and handles quoted values like `-c search_path="my_schema, public"`.
  const match = /(?:^|\s)(?:-c\s*|--?)search_path\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))/i.exec(
    optionsStr,
  );
  const captured = match?.[1] ?? match?.[2] ?? match?.[3];
  return captured ? normalizeSearchPathValue(captured) : null;
}

function extractPostgresTargets(env: Readonly<Record<string, string>>): PostgresTarget[] {
  const targets: PostgresTarget[] = [];

  for (const [key, rawValue] of Object.entries(env)) {
    const value = rawValue.trim();
    if (!/^postgres(?:ql)?:\/\//i.test(value)) {
      continue;
    }

    try {
      const parsed = new URL(value);
      const host = normalizeLoopbackHost(parsed.hostname);
      const port = parsed.port ? parseIntOrDefault(parsed.port, 5432) : 5432;
      const pathnameDb = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).trim();
      const database = pathnameDb.length > 0 ? pathnameDb : decodeURIComponent(parsed.username);

      const schemaParam = parsed.searchParams.get("schema");
      const optionsParam = parsed.searchParams.get("options");
      const searchPath = schemaParam
        ? normalizeSearchPathValue(schemaParam)
        : (extractSearchPathFromOptions(optionsParam) ?? "public");

      targets.push({ key, host, port, database, searchPath });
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

function extractRedisTargets(env: Readonly<Record<string, string>>): RedisTarget[] {
  const targets: RedisTarget[] = [];

  for (const [key, rawValue] of Object.entries(env)) {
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
        const queryDb = parsed.searchParams.get("db");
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
    return withoutQuery;
  }

  // `file:...` (e.g. Prisma `file:./dev.db`, `file:/abs/dev.db`, `file:///abs/dev.db`)
  if (/^file:/i.test(value)) {
    const afterScheme = value.slice(5);
    const withoutQuery = afterScheme.split("?")[0]?.split("#")[0]?.trim() ?? "";
    if (!withoutQuery || withoutQuery === ":memory:") {
      return null;
    }
    const looksLikeDbKey = /(?:db|database|sqlite)/i.test(key);
    const looksLikeDbFile = /\.(?:db|sqlite|sqlite3)$/i.test(withoutQuery);
    if (!looksLikeDbKey && !looksLikeDbFile) {
      return null;
    }

    if (withoutQuery.startsWith("//localhost/")) {
      return withoutQuery.slice("//localhost".length);
    }
    if (withoutQuery.startsWith("///")) {
      return withoutQuery.slice(2);
    }
    if (withoutQuery.startsWith("//")) {
      return withoutQuery.slice(1);
    }
    return withoutQuery;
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
): Promise<SqliteTarget[]> {
  const targets: SqliteTarget[] = [];

  for (const [key, rawValue] of Object.entries(env)) {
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

  // 1. PostgreSQL equivalence check
  const primaryPg = extractPostgresTargets(input.primaryEnv);
  const candidatePg = extractPostgresTargets(input.candidateEnv);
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
  const primaryRedis = extractRedisTargets(input.primaryEnv);
  const candidateRedis = extractRedisTargets(input.candidateEnv);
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
    extractSqliteTargets(input.primaryEnv, input.primaryWorktreePath),
    extractSqliteTargets(input.candidateEnv, input.worktreePath),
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
    throw new PrimaryFuseError(result.violations);
  }
  return result;
}
