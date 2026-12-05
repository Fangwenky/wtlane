import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  DEFAULT_PROXY_PORT,
  ENV_VAR_NAME_PATTERN,
  WTLANE_CONFIG_VERSION,
  WTLANE_DB_PREFIX,
} from "./constants.js";
import {
  hasManagedFileHeader,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  parseDotenv,
  resolvePathInsideRoot,
} from "./env-renderer.js";
import { ConfigValidationError, extractZodIssues, formatZodError } from "./errors.js";
import { type GlobalConfig, getDefaultGlobalConfig } from "./global-schema.js";
import { detectMonorepo, type MonorepoDetectionResult } from "./monorepo.js";
import { type WtlaneConfig, wtlaneConfigSchema } from "./schema.js";

const COMPOSE_CANDIDATES = [
  "docker-compose.yml",
  "compose.yml",
  "docker-compose.yaml",
  "compose.yaml",
] as const;

const POSTGRES_KEY_PRIORITY = [
  "DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRESQL_URL",
  "PG_URL",
  "DB_URL",
] as const;

const REDIS_KEY_PRIORITY = ["REDIS_URL", "CACHE_URL", "UPSTASH_REDIS_URL", "KV_URL"] as const;

const SQLITE_KEY_PRIORITY = ["DATABASE_URL", "SQLITE_URL", "SQLITE_PATH", "DB_PATH"] as const;

const SQLITE_COMMON_PATHS = [
  "prisma/dev.db",
  "dev.db",
  "app.db",
  "data.db",
  "db.sqlite",
  "db.sqlite3",
  "data/dev.db",
  "data/app.db",
  "storage/database.sqlite",
] as const;

const JS_BACKEND_DEP_PATTERN = /^(?:express|fastify|hono|koa|@nestjs\/core)$/;
const JS_BACKEND_SCRIPT_PATTERN = /api|server|backend/i;
const PY_BACKEND_DEP_PATTERN =
  /\b(?:fastapi|uvicorn|flask|django|starlette|litestar|aiohttp|gunicorn)\b/i;

export interface DetectedPostgresSignal {
  readonly urlEnv: string;
}

export interface DetectedSqliteSignal {
  readonly source: string;
  readonly urlEnv?: string;
}

export interface DetectedRedisSignal {
  readonly urlEnv: string;
}

export interface DetectedStateSignals {
  readonly postgres: DetectedPostgresSignal | null;
  readonly sqlite: DetectedSqliteSignal | null;
  readonly redis: DetectedRedisSignal | null;
}

export interface AutoIsolatedStateSummary {
  readonly stateName: string;
  readonly driver: "postgres" | "sqlite" | "redis" | "docker-compose";
  readonly strategy: string;
  readonly urlEnv?: string;
  readonly source?: string;
}

export interface ProjectDetectionResult {
  readonly projectName: string;
  readonly hasPackageJson: boolean;
  readonly hasPyprojectToml: boolean;
  readonly hasUvLock?: boolean;
  readonly hasEnvExample: boolean;
  readonly hasEnvFile: boolean;
  readonly hasEnvLocal: boolean;
  readonly composeFile: string | null;
  readonly detectedServices: readonly string[];
  readonly hasApiService: boolean;
  readonly knownEnvKeys: ReadonlySet<string>;
  /** Sanitized state driver signals (env var NAMES & relative file paths only; never credentials). */
  readonly detectedState: DetectedStateSignals;
  readonly monorepo?: MonorepoDetectionResult;
  readonly warnings?: readonly string[];
}

export interface RenderInitTomlOptions {
  readonly global?: boolean;
  readonly globalConfig?: GlobalConfig;
  readonly autoIsolate?: boolean;
}

export function sanitizeProjectIdentifier(raw: string): string {
  const withoutScope = raw.trim().replace(/^@/, "").replace(/\//g, "-");
  const cleaned = withoutScope.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[^a-zA-Z0-9]+/, "");
  return cleaned.length > 0 ? cleaned : "my-app";
}

export function sanitizePrefixSegment(projectName: string): string {
  const segment = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20);
  return segment.length > 0 ? `${segment}_` : "";
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

async function readSafeTextInsideRoot(rootDir: string, relPath: string): Promise<string | null> {
  try {
    const safePath = await resolvePathInsideRoot(rootDir, relPath);
    const info = await stat(safePath);
    if (!info.isFile()) {
      return null;
    }
    return await readFile(safePath, "utf8");
  } catch {
    return null;
  }
}

async function fileExistsInsideRoot(rootDir: string, relPath: string): Promise<boolean> {
  try {
    const safePath = await resolvePathInsideRoot(rootDir, relPath);
    const info = await stat(safePath);
    return info.isFile();
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripManagedBlock(content: string): string {
  const startIdx = content.indexOf(MANAGED_BLOCK_START);
  const endIdx = content.indexOf(MANAGED_BLOCK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return content;
  }
  const afterEnd = endIdx + MANAGED_BLOCK_END.length;
  return `${content.slice(0, startIdx)}\n${content.slice(afterEnd)}`;
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractSqliteCandidatePath(key: string, rawValue: string): string | null {
  const value = rawValue.trim();
  if (value.length === 0) {
    return null;
  }
  const lower = value.toLowerCase();
  if (lower === ":memory:" || lower.includes(":memory:") || /[?&]mode=memory(?:&|$)/i.test(value)) {
    return null;
  }

  const sqliteScheme = /^sqlite3?:\/\/(.*)$/i.exec(value);
  if (sqliteScheme) {
    const withoutQuery = (sqliteScheme[1] ?? "").split("?")[0]?.split("#")[0]?.trim() ?? "";
    if (!withoutQuery || withoutQuery === ":memory:") {
      return null;
    }
    return safeDecodeUri(withoutQuery.replace(/^localhost(?=\/)/i, ""));
  }

  if (/^file:/i.test(value)) {
    const withoutQuery = value.slice(5).split("?")[0]?.split("#")[0]?.trim() ?? "";
    if (!withoutQuery || withoutQuery === ":memory:") {
      return null;
    }
    const decodedCheck = safeDecodeUri(withoutQuery);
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
    return safeDecodeUri(extracted);
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return null;
  }
  const withoutQuery = value.split("?")[0]?.trim() ?? "";
  if (/\.(?:db|sqlite|sqlite3)$/i.test(withoutQuery)) {
    return withoutQuery;
  }
  return null;
}

async function normalizeSqliteRelativeSource(
  rootDir: string,
  rawPath: string,
): Promise<string | null> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }

  let candidateRel: string;
  if (path.isAbsolute(trimmed)) {
    try {
      const realRoot = await realpath(path.resolve(rootDir));
      const rel = path.relative(realRoot, path.resolve(trimmed));
      if (
        rel === "" ||
        rel === "." ||
        rel === ".." ||
        rel.startsWith(`..${path.sep}`) ||
        path.isAbsolute(rel)
      ) {
        return null;
      }
      candidateRel = rel;
    } catch {
      return null;
    }
  } else {
    candidateRel = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  }

  try {
    const safeResolved = await resolvePathInsideRoot(rootDir, candidateRel);
    const realRoot = await realpath(path.resolve(rootDir));
    const finalRel = path.relative(realRoot, safeResolved).split(path.sep).join("/");
    return finalRel.length > 0 && finalRel !== "." ? finalRel : null;
  } catch {
    return null;
  }
}

function pickByPriority(candidates: readonly string[], priority: readonly string[]): string | null {
  if (candidates.length === 0) {
    return null;
  }
  for (const preferred of priority) {
    if (candidates.includes(preferred)) {
      return preferred;
    }
  }
  return [...candidates].sort((a, b) => a.localeCompare(b))[0] ?? null;
}

async function detectSqliteFileInProject(rootDir: string): Promise<string | null> {
  for (const candidate of SQLITE_COMMON_PATHS) {
    if (await fileExistsInsideRoot(rootDir, candidate)) {
      return candidate;
    }
  }
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    const dbFiles = entries
      .filter((entry) => entry.isFile() && /\.(?:db|sqlite|sqlite3)$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const fileName of dbFiles) {
      if (await fileExistsInsideRoot(rootDir, fileName)) {
        return fileName;
      }
    }
  } catch {
    // Ignore unreadable root dir.
  }
  return null;
}

async function detectStateSignals(
  rootDir: string,
  envValues: Readonly<Record<string, string>>,
  knownEnvKeys: ReadonlySet<string>,
): Promise<DetectedStateSignals> {
  const pgKeys: string[] = [];
  const redisKeys: string[] = [];
  const sqliteByKey = new Map<string, string>();

  for (const [key, rawValue] of Object.entries(envValues)) {
    if (key.startsWith("WTLANE_") || !ENV_VAR_NAME_PATTERN.test(key)) {
      continue;
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (/^postgres(?:ql)?:\/\//i.test(trimmed)) {
      pgKeys.push(key);
      continue;
    }
    if (/^rediss?:\/\//i.test(trimmed)) {
      redisKeys.push(key);
      continue;
    }
    const rawSqlitePath = extractSqliteCandidatePath(key, trimmed);
    if (rawSqlitePath) {
      const normalizedRel = await normalizeSqliteRelativeSource(rootDir, rawSqlitePath);
      if (normalizedRel) {
        sqliteByKey.set(key, normalizedRel);
      }
    }
  }

  const bestPgKey = pickByPriority(pgKeys, POSTGRES_KEY_PRIORITY);
  const postgres: DetectedPostgresSignal | null = bestPgKey ? { urlEnv: bestPgKey } : null;

  const bestRedisKey = pickByPriority(redisKeys, REDIS_KEY_PRIORITY);
  const redis: DetectedRedisSignal | null = bestRedisKey ? { urlEnv: bestRedisKey } : null;

  let sqlite: DetectedSqliteSignal | null = null;
  const bestSqliteKey = pickByPriority(Array.from(sqliteByKey.keys()), SQLITE_KEY_PRIORITY);
  if (bestSqliteKey) {
    const source = sqliteByKey.get(bestSqliteKey);
    if (source) {
      sqlite = { source, urlEnv: bestSqliteKey };
    }
  } else {
    const projectSqliteFile = await detectSqliteFileInProject(rootDir);
    if (projectSqliteFile) {
      const defaultEnvKey =
        !postgres && knownEnvKeys.has("DATABASE_URL") ? "DATABASE_URL" : undefined;
      sqlite = defaultEnvKey
        ? { source: projectSqliteFile, urlEnv: defaultEnvKey }
        : { source: projectSqliteFile };
    }
  }

  return { postgres, sqlite, redis };
}

/**
 * Computes the exact list of sanitized `[state.*]` blocks that `--auto-isolate`
 * will materialize for a given `ProjectDetectionResult`, resolving priorities
 * and deduplication when multiple database signals exist.
 */
export function describeAutoIsolatedStates(
  detection: ProjectDetectionResult,
): AutoIsolatedStateSummary[] {
  const summaries: AutoIsolatedStateSummary[] = [];
  const { postgres, sqlite, redis } = detection.detectedState;

  if (postgres) {
    summaries.push({
      stateName: "db",
      driver: "postgres",
      strategy: "schema",
      urlEnv: postgres.urlEnv,
    });
  }

  if (sqlite) {
    if (!postgres) {
      summaries.push({
        stateName: "db",
        driver: "sqlite",
        strategy: "copy",
        source: sqlite.source,
        ...(sqlite.urlEnv ? { urlEnv: sqlite.urlEnv } : {}),
      });
    } else if (sqlite.urlEnv && sqlite.urlEnv !== postgres.urlEnv) {
      summaries.push({
        stateName: "local",
        driver: "sqlite",
        strategy: "copy",
        source: sqlite.source,
        urlEnv: sqlite.urlEnv,
      });
    }
  }

  if (redis) {
    summaries.push({
      stateName: "cache",
      driver: "redis",
      strategy: "db-index",
      urlEnv: redis.urlEnv,
    });
  }

  if (detection.composeFile) {
    summaries.push({
      stateName: "infra",
      driver: "docker-compose",
      strategy: "ports-auto",
      source: detection.composeFile,
    });
  }

  return summaries;
}

function collectStringsRecursive(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringsRecursive(item, out);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStringsRecursive(v, out);
    }
  }
}

/**
 * Inspects a project root (all reads strictly confined via `resolvePathInsideRoot`)
 * to infer project name, service ports, high-certainty env vars, and Compose files.
 * Shared by both `wtlane init` / `wtlane init --global` and runtime Zero-Config.
 */
export async function detectProject(rootDir: string): Promise<ProjectDetectionResult> {
  let projectName: string | null = null;
  let hasPackageJson = false;
  let hasPyprojectToml = false;
  let hasEnvExample = false;
  let hasEnvFile = false;
  let hasEnvLocal = false;
  let hasJsApiSignal = false;
  let hasPyBackendSignal = false;

  const knownEnvKeys = new Set<string>();
  // In-memory only: used strictly to classify DB/Redis URL schemes into env var NAMES.
  // Secret values are NEVER returned in ProjectDetectionResult or written to TOML.
  const mergedEnvValues: Record<string, string> = {};

  // 1. package.json
  const pkgRaw = await readSafeTextInsideRoot(rootDir, "package.json");
  if (pkgRaw !== null) {
    hasPackageJson = true;
    try {
      const parsedPkg = JSON.parse(pkgRaw) as {
        name?: unknown;
        scripts?: Record<string, unknown>;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      if (typeof parsedPkg.name === "string" && parsedPkg.name.trim().length > 0) {
        projectName = sanitizeProjectIdentifier(parsedPkg.name);
      }
      const allDeps = {
        ...(isPlainObject(parsedPkg.dependencies) ? parsedPkg.dependencies : {}),
        ...(isPlainObject(parsedPkg.devDependencies) ? parsedPkg.devDependencies : {}),
      };
      const depKeys = Object.keys(allDeps);
      const scriptKeys = isPlainObject(parsedPkg.scripts) ? Object.keys(parsedPkg.scripts) : [];
      if (
        depKeys.some((d) => JS_BACKEND_DEP_PATTERN.test(d)) ||
        scriptKeys.some((s) => JS_BACKEND_SCRIPT_PATTERN.test(s))
      ) {
        hasJsApiSignal = true;
      }
    } catch {
      // Ignore malformed package.json and continue with fallbacks.
    }
  }

  // 2. pyproject.toml
  const pyprojectRaw = await readSafeTextInsideRoot(rootDir, "pyproject.toml");
  if (pyprojectRaw !== null) {
    hasPyprojectToml = true;
    try {
      const parsedPy = parseToml(pyprojectRaw) as Record<string, unknown>;
      const projectSection = parsedPy.project;
      if (
        !projectName &&
        isPlainObject(projectSection) &&
        typeof projectSection.name === "string" &&
        projectSection.name.trim().length > 0
      ) {
        projectName = sanitizeProjectIdentifier(projectSection.name);
      }
      const pyTokens: string[] = [];
      if (isPlainObject(projectSection)) {
        collectStringsRecursive(projectSection.dependencies, pyTokens);
        collectStringsRecursive(projectSection["optional-dependencies"], pyTokens);
        collectStringsRecursive(projectSection.scripts, pyTokens);
      }
      if (isPlainObject(parsedPy.tool)) {
        const poetry = parsedPy.tool.poetry;
        if (isPlainObject(poetry)) {
          collectStringsRecursive(poetry.dependencies, pyTokens);
        }
        const poe = parsedPy.tool.poe;
        if (isPlainObject(poe)) {
          collectStringsRecursive(poe.tasks, pyTokens);
        }
      }
      if (pyTokens.some((tok) => PY_BACKEND_DEP_PATTERN.test(tok))) {
        hasPyBackendSignal = true;
      }
    } catch {
      // Ignore malformed pyproject.toml.
    }
  }

  // 3. .env.example, .env, and .env.local (read-only key & state-driver scheme detection)
  const envExampleRaw = await readSafeTextInsideRoot(rootDir, ".env.example");
  if (envExampleRaw !== null) {
    hasEnvExample = true;
    const parsed = parseDotenv(envExampleRaw);
    for (const [key, value] of Object.entries(parsed)) {
      knownEnvKeys.add(key);
      mergedEnvValues[key] = value;
    }
  }

  const envRaw = await readSafeTextInsideRoot(rootDir, ".env");
  if (envRaw !== null) {
    hasEnvFile = true;
    const parsed = parseDotenv(envRaw);
    for (const [key, value] of Object.entries(parsed)) {
      knownEnvKeys.add(key);
      mergedEnvValues[key] = value;
    }
  }

  const envLocalRaw = await readSafeTextInsideRoot(rootDir, ".env.local");
  if (envLocalRaw !== null && !hasManagedFileHeader(envLocalRaw)) {
    const parsed = parseDotenv(stripManagedBlock(envLocalRaw));
    const entries = Object.entries(parsed);
    if (entries.length > 0) {
      hasEnvLocal = true;
      for (const [key, value] of entries) {
        knownEnvKeys.add(key);
        mergedEnvValues[key] = value;
      }
    }
  }

  const detectedState = await detectStateSignals(rootDir, mergedEnvValues, knownEnvKeys);

  // 4. Docker Compose & uv.lock detection
  let composeFile: string | null = null;
  for (const candidate of COMPOSE_CANDIDATES) {
    if (await fileExistsInsideRoot(rootDir, candidate)) {
      composeFile = candidate;
      break;
    }
  }
  const hasUvLock = hasPyprojectToml && (await fileExistsInsideRoot(rootDir, "uv.lock"));

  const resolvedProjectName = projectName ?? sanitizeProjectIdentifier(path.basename(rootDir));

  // 5. Two-stage monorepo & Go/Rust multi-language detection
  const monorepo = await detectMonorepo(rootDir);

  // Only add `api = 1` when explicit dual-service / API backend signals exist.
  const hasExplicitApiEnvSignal = knownEnvKeys.has("API_PORT") || knownEnvKeys.has("BACKEND_PORT");
  const hasWebFrontendSignal =
    hasPackageJson || knownEnvKeys.has("WEB_PORT") || knownEnvKeys.has("VITE_PORT");
  const hasNativeBackendSignal =
    monorepo.goFrameworks.length > 0 || monorepo.rustFrameworks.length > 0;
  const hasApiService =
    hasExplicitApiEnvSignal ||
    hasJsApiSignal ||
    ((hasPyBackendSignal || hasNativeBackendSignal) && hasWebFrontendSignal);

  let detectedServices: string[];
  if (monorepo.isMonorepo && monorepo.services.length > 0) {
    detectedServices = monorepo.services.map((s) => s.name);
  } else {
    detectedServices = ["web"];
    if (hasApiService) {
      detectedServices.push("api");
    }
  }

  return {
    projectName: resolvedProjectName,
    hasPackageJson,
    hasPyprojectToml,
    hasUvLock,
    hasEnvExample,
    hasEnvFile,
    hasEnvLocal,
    composeFile,
    detectedServices,
    hasApiService:
      monorepo.isMonorepo && monorepo.services.length > 0
        ? detectedServices.includes("api")
        : hasApiService,
    knownEnvKeys,
    detectedState,
    monorepo,
    warnings: monorepo.warnings,
  };
}

/**
 * Computes the high-certainty `[env.vars]` map from project detection.
 */
export function buildDetectedEnvVars(
  detection: ProjectDetectionResult,
  options: {
    readonly includeManualComposeProjectName: boolean;
    readonly includeApiService?: boolean;
    readonly primaryServiceName?: string;
  },
): Record<string, string> {
  const vars: Record<string, string> = {};
  const { knownEnvKeys, composeFile, projectName } = detection;
  const includeApiService = options.includeApiService ?? detection.hasApiService;
  const primarySvc = options.primaryServiceName ?? "web";

  const hasWebPort = knownEnvKeys.has("WEB_PORT");
  const hasVitePort = knownEnvKeys.has("VITE_PORT");
  const hasPort = knownEnvKeys.has("PORT");

  if (hasWebPort) {
    vars.WEB_PORT = `{{ports.${primarySvc}}}`;
  }
  if (hasVitePort) {
    vars.VITE_PORT = `{{ports.${primarySvc}}}`;
  }
  if (hasPort || (!hasWebPort && !hasVitePort)) {
    vars.PORT = `{{ports.${primarySvc}}}`;
  }

  if (includeApiService) {
    const hasBackendPort = knownEnvKeys.has("BACKEND_PORT");
    const hasApiPort = knownEnvKeys.has("API_PORT");
    if (hasBackendPort) {
      vars.BACKEND_PORT = "{{ports.api}}";
    }
    if (hasApiPort || !hasBackendPort) {
      vars.API_PORT = "{{ports.api}}";
    }
  }

  vars.APP_URL = `{{routes.${primarySvc}.url}}`;

  // Only override well-known frontend API / CORS variables if already present in `.env` or `.env.example`.
  const apiUrlTemplate = includeApiService ? "{{routes.api.url}}" : `{{routes.${primarySvc}.url}}`;
  if (knownEnvKeys.has("NEXT_PUBLIC_API_URL")) {
    vars.NEXT_PUBLIC_API_URL = apiUrlTemplate;
  }
  if (knownEnvKeys.has("VITE_API_URL")) {
    vars.VITE_API_URL = apiUrlTemplate;
  }
  if (knownEnvKeys.has("CORS_ORIGINS")) {
    vars.CORS_ORIGINS = `{{routes.${primarySvc}.url}}`;
  }

  if (composeFile && options.includeManualComposeProjectName) {
    const prefixSegment = sanitizePrefixSegment(projectName);
    vars.COMPOSE_PROJECT_NAME = `${WTLANE_DB_PREFIX}${prefixSegment}{{worktree.slug}}`;
  }

  return vars;
}

/**
 * Builds a validated runtime Zero-Config `WtlaneConfig` for a repository
 * without `wtlane.toml` or a sidecar config.
 * - Conservative by default: `env.output_mode = "none"`, `env.protect_main_db = true`.
 * - Never auto-enables `docker-compose` driver unless `globalConfig.zero_config.auto_compose === true`.
 * - Conservatively allocates only `web = 0` when `globalConfig.ports.slot_size < 2`.
 */
export async function buildZeroConfig(
  primaryWorktreePath: string,
  globalConfig: GlobalConfig = getDefaultGlobalConfig(),
): Promise<{ readonly config: WtlaneConfig; readonly detection: ProjectDetectionResult }> {
  const detection = await detectProject(primaryWorktreePath);
  const autoCompose = Boolean(detection.composeFile && globalConfig.zero_config.auto_compose);
  const monorepoServices =
    detection.monorepo?.isMonorepo && detection.monorepo.services.length > 0
      ? detection.monorepo.services.slice(0, globalConfig.ports.slot_size)
      : null;

  const services: Record<string, number> = {};
  const routes: Record<string, { subdomain: string; port_ref: string }> = {};
  let primaryServiceName = "web";
  let includeApiService = detection.hasApiService && globalConfig.ports.slot_size >= 2;

  if (monorepoServices && monorepoServices.length > 0) {
    const primarySvc = monorepoServices.find((s) => s.isPrimaryWeb) ?? monorepoServices[0];
    primaryServiceName = primarySvc?.name ?? "web";
    includeApiService = monorepoServices.some((s) => s.name === "api");
    monorepoServices.forEach((svc, idx) => {
      services[svc.name] = idx;
      routes[svc.name] = {
        subdomain:
          svc.name === primaryServiceName ? "{{worktree.slug}}" : `${svc.name}-{{worktree.slug}}`,
        port_ref: svc.name,
      };
    });
  } else {
    services.web = 0;
    routes.web = {
      subdomain: "{{worktree.slug}}",
      port_ref: "web",
    };
    if (includeApiService) {
      services.api = 1;
      routes.api = {
        subdomain: "api-{{worktree.slug}}",
        port_ref: "api",
      };
    }
  }

  const vars = buildDetectedEnvVars(detection, {
    includeManualComposeProjectName: !autoCompose,
    includeApiService,
    primaryServiceName,
  });

  const state: Record<string, unknown> = {};
  if (autoCompose && detection.composeFile) {
    const prefixSegment = sanitizePrefixSegment(detection.projectName);
    state.infra = {
      driver: "docker-compose",
      compose_files: [detection.composeFile],
      project_name_prefix: `${WTLANE_DB_PREFIX}${prefixSegment}`,
    };
  }

  const parsed = wtlaneConfigSchema.safeParse({
    version: WTLANE_CONFIG_VERSION,
    project: {
      name: detection.projectName,
    },
    ports: {
      pool: [...globalConfig.ports.pool],
      slot_size: globalConfig.ports.slot_size,
      services,
    },
    env: {
      base_files: [".env"],
      output_mode: "none",
      target: ".env.wtlane",
      vars,
      protect_main_db: true,
    },
    state,
    proxy: {
      mode: globalConfig.proxy.mode,
      port: globalConfig.proxy.port,
      domain: globalConfig.proxy.domain,
    },
    routes,
  });

  if (!parsed.success) {
    throw new ConfigValidationError(formatZodError(parsed.error), extractZodIssues(parsed.error));
  }

  return { config: parsed.data, detection };
}

/**
 * Renders a valid `wtlane.toml` (or zero-pollution sidecar `<repoKey>.toml`)
 * from shared project detection results.
 */
export function renderInitConfigToml(
  detection: ProjectDetectionResult,
  options: RenderInitTomlOptions = {},
): string {
  const isGlobal = Boolean(options.global);
  const autoIsolate = Boolean(options.autoIsolate);
  const globalConfig = options.globalConfig ?? getDefaultGlobalConfig();
  const prefixSegment = sanitizePrefixSegment(detection.projectName);

  const poolStart = globalConfig.ports.pool[0];
  const poolEnd = globalConfig.ports.pool[1];
  const slotSize = isGlobal
    ? globalConfig.ports.slot_size
    : options.globalConfig
      ? options.globalConfig.ports.slot_size
      : 10;
  const monorepoServices =
    detection.monorepo?.isMonorepo && detection.monorepo.services.length > 0
      ? detection.monorepo.services.slice(0, slotSize)
      : null;

  const primaryServiceName = monorepoServices
    ? (monorepoServices.find((s) => s.isPrimaryWeb)?.name ?? monorepoServices[0]?.name ?? "web")
    : "web";
  const includeApiService = monorepoServices
    ? monorepoServices.some((s) => s.name === "api")
    : detection.hasApiService && slotSize >= 2;

  const includeManualComposeProjectName = !(autoIsolate && Boolean(detection.composeFile));
  const vars = buildDetectedEnvVars(detection, {
    includeManualComposeProjectName,
    includeApiService,
    primaryServiceName,
  });

  const proxyMode = isGlobal ? globalConfig.proxy.mode : "auto";
  const proxyPort = isGlobal ? globalConfig.proxy.port : DEFAULT_PROXY_PORT;
  const proxyDomain = isGlobal ? globalConfig.proxy.domain : "localhost";

  const baseFiles = detection.hasEnvLocal ? '[".env", ".env.local"]' : '[".env"]';

  const lines: string[] = [
    isGlobal
      ? "# wtlane zero-pollution sidecar configuration (version 1)"
      : "# wtlane configuration (version 1)",
    "version = 1",
    "",
    "[project]",
    `name = ${tomlString(detection.projectName)}`,
    "",
    "[ports]",
    `pool = [${poolStart}, ${poolEnd}]`,
    `slot_size = ${slotSize}`,
    "",
    "[ports.services]",
  ];

  if (monorepoServices && monorepoServices.length > 0) {
    monorepoServices.forEach((svc, idx) => {
      lines.push(`${svc.name} = ${idx}`);
    });
  } else {
    lines.push("web = 0");
    if (includeApiService) {
      lines.push("api = 1");
    }
  }

  lines.push(
    "",
    "[env]",
    `base_files = ${baseFiles}`,
    isGlobal ? 'output_mode = "none"' : 'output_mode = "file"',
  );
  if (!isGlobal) {
    lines.push('target = ".env.wtlane"');
  }
  lines.push("protect_main_db = true", "", "[env.vars]");

  for (const [key, value] of Object.entries(vars)) {
    lines.push(`${key} = ${tomlString(value)}`);
  }

  const autoIsolatedStates = autoIsolate ? describeAutoIsolatedStates(detection) : [];

  if (autoIsolate && autoIsolatedStates.length > 0) {
    lines.push(
      "",
      isGlobal
        ? "# Auto-isolated state drivers stored outside this git repository under $WTLANE_STATE_DIR (credentials are referenced by env var name only, never written in plaintext):"
        : "# Auto-isolated state drivers (credentials are referenced by env var name only, never written in plaintext):",
    );
    for (const item of autoIsolatedStates) {
      lines.push("", `[state.${item.stateName}]`);
      if (item.driver === "postgres") {
        lines.push(
          'driver = "postgres"',
          'strategy = "schema"',
          `prefix = ${tomlString(`${WTLANE_DB_PREFIX}${prefixSegment}`)}`,
          `url_env = ${tomlString(item.urlEnv ?? "DATABASE_URL")}`,
        );
      } else if (item.driver === "sqlite") {
        lines.push(
          'driver = "sqlite"',
          'strategy = "copy"',
          `source = ${tomlString(item.source ?? "dev.db")}`,
        );
        if (!isGlobal) {
          lines.push(`target = ${tomlString(`.wtlane/${item.stateName}.sqlite`)}`);
        }
        if (item.urlEnv) {
          lines.push(`url_env = ${tomlString(item.urlEnv)}`);
        }
      } else if (item.driver === "redis") {
        lines.push(
          'driver = "redis"',
          'mode = "db-index"',
          `url_env = ${tomlString(item.urlEnv ?? "REDIS_URL")}`,
        );
      } else if (item.driver === "docker-compose") {
        lines.push(
          'driver = "docker-compose"',
          `compose_files = [${tomlString(item.source ?? detection.composeFile ?? "docker-compose.yml")}]`,
          `project_name_prefix = ${tomlString(`${WTLANE_DB_PREFIX}${prefixSegment}`)}`,
          'ports_mode = "auto"',
        );
      }
    }
  } else if (isGlobal) {
    lines.push(
      "",
      "# Optional isolated state drivers (stored outside this git repository under $WTLANE_STATE_DIR):",
      "# [state.db]",
      '# driver = "postgres"',
      '# strategy = "schema"',
      `# prefix = ${tomlString(`${WTLANE_DB_PREFIX}${prefixSegment}`)}`,
      '# url_env = "DATABASE_URL"',
      "",
      "# [state.cache]",
      '# driver = "redis"',
      '# mode = "db-index"',
      '# url_env = "REDIS_URL"',
      "",
      "# [state.local]",
      '# driver = "sqlite"',
      '# strategy = "copy"',
      '# source = "prisma/dev.db"',
      '# url_env = "DATABASE_URL"',
    );
  }

  if (detection.composeFile && !autoIsolate) {
    lines.push(
      "",
      "# Optional Docker Compose isolation driver (uncomment to manage Compose via wtlane).",
      '# Note: when enabling [state.infra], remove the manual COMPOSE_PROJECT_NAME above (wtlane injects it automatically) or set it to "{{state.infra.project_name}}".',
      "# [state.infra]",
      '# driver = "docker-compose"',
      `# compose_files = [${tomlString(detection.composeFile)}]`,
      `# project_name_prefix = ${tomlString(`${WTLANE_DB_PREFIX}${prefixSegment}`)}`,
      '# ports_mode = "auto"',
    );
  }

  if (detection.hasPyprojectToml && detection.hasUvLock) {
    lines.push(
      "",
      "# Python uv project detected (.venv is never CoW-copied; uncomment to hydrate offline):",
      "# [bootstrap]",
      '# post_create = "uv sync --frozen --offline"',
    );
  }

  lines.push(
    "",
    "[proxy]",
    `mode = ${tomlString(proxyMode)}`,
    `port = ${proxyPort}`,
    ...(proxyDomain !== "localhost" ? [`domain = ${tomlString(proxyDomain)}`] : []),
  );

  if (monorepoServices && monorepoServices.length > 0) {
    for (const svc of monorepoServices) {
      const sub =
        svc.name === primaryServiceName ? "{{worktree.slug}}" : `${svc.name}-{{worktree.slug}}`;
      lines.push(
        "",
        `[routes.${svc.name}]`,
        `subdomain = ${tomlString(sub)}`,
        `port_ref = ${tomlString(svc.name)}`,
      );
    }
  } else {
    lines.push("", "[routes.web]", 'subdomain = "{{worktree.slug}}"', 'port_ref = "web"');
    if (includeApiService) {
      lines.push("", "[routes.api]", 'subdomain = "api-{{worktree.slug}}"', 'port_ref = "api"');
    }
  }

  return `${lines.join("\n")}\n`;
}
