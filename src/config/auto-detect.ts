import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { DEFAULT_PROXY_PORT, WTLANE_CONFIG_VERSION, WTLANE_DB_PREFIX } from "./constants.js";
import { parseDotenv, resolvePathInsideRoot } from "./env-renderer.js";
import { ConfigValidationError, extractZodIssues, formatZodError } from "./errors.js";
import { type GlobalConfig, getDefaultGlobalConfig } from "./global-schema.js";
import { type WtlaneConfig, wtlaneConfigSchema } from "./schema.js";

const COMPOSE_CANDIDATES = [
  "docker-compose.yml",
  "compose.yml",
  "docker-compose.yaml",
  "compose.yaml",
] as const;

const JS_BACKEND_DEP_PATTERN = /^(?:express|fastify|hono|koa|@nestjs\/core)$/;
const JS_BACKEND_SCRIPT_PATTERN = /api|server|backend/i;
const PY_BACKEND_DEP_PATTERN =
  /\b(?:fastapi|uvicorn|flask|django|starlette|litestar|aiohttp|gunicorn)\b/i;

export interface ProjectDetectionResult {
  readonly projectName: string;
  readonly hasPackageJson: boolean;
  readonly hasPyprojectToml: boolean;
  readonly hasEnvExample: boolean;
  readonly hasEnvFile: boolean;
  readonly composeFile: string | null;
  readonly detectedServices: readonly string[];
  readonly hasApiService: boolean;
  readonly knownEnvKeys: ReadonlySet<string>;
}

export interface RenderInitTomlOptions {
  readonly global?: boolean;
  readonly globalConfig?: GlobalConfig;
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
  let hasJsApiSignal = false;
  let hasPyBackendSignal = false;

  const knownEnvKeys = new Set<string>();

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

  // 3. .env.example and .env (read-only key detection)
  const envExampleRaw = await readSafeTextInsideRoot(rootDir, ".env.example");
  if (envExampleRaw !== null) {
    hasEnvExample = true;
    for (const key of Object.keys(parseDotenv(envExampleRaw))) {
      knownEnvKeys.add(key);
    }
  }

  const envRaw = await readSafeTextInsideRoot(rootDir, ".env");
  if (envRaw !== null) {
    hasEnvFile = true;
    for (const key of Object.keys(parseDotenv(envRaw))) {
      knownEnvKeys.add(key);
    }
  }

  // 4. Docker Compose file detection
  let composeFile: string | null = null;
  for (const candidate of COMPOSE_CANDIDATES) {
    if (await fileExistsInsideRoot(rootDir, candidate)) {
      composeFile = candidate;
      break;
    }
  }

  const resolvedProjectName = projectName ?? sanitizeProjectIdentifier(path.basename(rootDir));

  // Only add `api = 1` when explicit dual-service / API backend signals exist.
  const hasExplicitApiEnvSignal = knownEnvKeys.has("API_PORT") || knownEnvKeys.has("BACKEND_PORT");
  const hasWebFrontendSignal =
    hasPackageJson || knownEnvKeys.has("WEB_PORT") || knownEnvKeys.has("VITE_PORT");
  const hasApiService =
    hasExplicitApiEnvSignal || hasJsApiSignal || (hasPyBackendSignal && hasWebFrontendSignal);

  const detectedServices: string[] = ["web"];
  if (hasApiService) {
    detectedServices.push("api");
  }

  return {
    projectName: resolvedProjectName,
    hasPackageJson,
    hasPyprojectToml,
    hasEnvExample,
    hasEnvFile,
    composeFile,
    detectedServices,
    hasApiService,
    knownEnvKeys,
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
  },
): Record<string, string> {
  const vars: Record<string, string> = {};
  const { knownEnvKeys, composeFile, projectName } = detection;
  const includeApiService = options.includeApiService ?? detection.hasApiService;

  const hasWebPort = knownEnvKeys.has("WEB_PORT");
  const hasVitePort = knownEnvKeys.has("VITE_PORT");
  const hasPort = knownEnvKeys.has("PORT");

  if (hasWebPort) {
    vars.WEB_PORT = "{{ports.web}}";
  }
  if (hasVitePort) {
    vars.VITE_PORT = "{{ports.web}}";
  }
  if (hasPort || (!hasWebPort && !hasVitePort)) {
    vars.PORT = "{{ports.web}}";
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

  vars.APP_URL = "{{routes.web.url}}";

  // Only override well-known frontend API / CORS variables if already present in `.env` or `.env.example`.
  const apiUrlTemplate = includeApiService ? "{{routes.api.url}}" : "{{routes.web.url}}";
  if (knownEnvKeys.has("NEXT_PUBLIC_API_URL")) {
    vars.NEXT_PUBLIC_API_URL = apiUrlTemplate;
  }
  if (knownEnvKeys.has("VITE_API_URL")) {
    vars.VITE_API_URL = apiUrlTemplate;
  }
  if (knownEnvKeys.has("CORS_ORIGINS")) {
    vars.CORS_ORIGINS = "{{routes.web.url}}";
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
  const includeApiService = detection.hasApiService && globalConfig.ports.slot_size >= 2;

  const services: Record<string, number> = { web: 0 };
  if (includeApiService) {
    services.api = 1;
  }

  const vars = buildDetectedEnvVars(detection, {
    includeManualComposeProjectName: !autoCompose,
    includeApiService,
  });

  const routes: Record<string, { subdomain: string; port_ref: string }> = {
    web: {
      subdomain: "{{worktree.slug}}",
      port_ref: "web",
    },
  };
  if (includeApiService) {
    routes.api = {
      subdomain: "api-{{worktree.slug}}",
      port_ref: "api",
    };
  }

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
  const globalConfig = options.globalConfig ?? getDefaultGlobalConfig();
  const prefixSegment = sanitizePrefixSegment(detection.projectName);

  const poolStart = isGlobal ? globalConfig.ports.pool[0] : 40000;
  const poolEnd = isGlobal ? globalConfig.ports.pool[1] : 59999;
  const slotSize = isGlobal
    ? globalConfig.ports.slot_size
    : options.globalConfig
      ? options.globalConfig.ports.slot_size
      : 10;
  const includeApiService = detection.hasApiService && slotSize >= 2;

  const vars = buildDetectedEnvVars(detection, {
    includeManualComposeProjectName: true,
    includeApiService,
  });

  const proxyMode = isGlobal ? globalConfig.proxy.mode : "auto";
  const proxyPort = isGlobal ? globalConfig.proxy.port : DEFAULT_PROXY_PORT;
  const proxyDomain = isGlobal ? globalConfig.proxy.domain : "localhost";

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
    "web = 0",
  ];

  if (includeApiService) {
    lines.push("api = 1");
  }

  lines.push(
    "",
    "[env]",
    'base_files = [".env"]',
    isGlobal ? 'output_mode = "none"' : 'output_mode = "file"',
  );
  if (!isGlobal) {
    lines.push('target = ".env.wtlane"');
  }
  lines.push("protect_main_db = true", "", "[env.vars]");

  for (const [key, value] of Object.entries(vars)) {
    lines.push(`${key} = ${tomlString(value)}`);
  }

  if (isGlobal) {
    lines.push(
      "",
      "# Optional isolated state drivers (stored outside this git repository under $WTLANE_STATE_DIR):",
      "# [state.db]",
      '# driver = "postgres"',
      '# strategy = "template"',
      `# prefix = ${tomlString(`${WTLANE_DB_PREFIX}${prefixSegment}`)}`,
      '# url_env = "DATABASE_URL"',
      "",
      "# [state.cache]",
      '# driver = "redis"',
      '# strategy = "db_index"',
      '# url_env = "REDIS_URL"',
      "",
      "# [state.local]",
      '# driver = "sqlite"',
      '# mode = "copy"',
      '# source = "prisma/dev.db"',
      '# url_env = "DATABASE_URL"',
    );
  }

  if (detection.composeFile) {
    lines.push(
      "",
      "# Optional Docker Compose isolation driver (uncomment to manage Compose via wtlane).",
      '# Note: when enabling [state.infra], remove the manual COMPOSE_PROJECT_NAME above (wtlane injects it automatically) or set it to "{{state.infra.project_name}}".',
      "# [state.infra]",
      '# driver = "docker-compose"',
      `# compose_files = [${tomlString(detection.composeFile)}]`,
      `# project_name_prefix = ${tomlString(`${WTLANE_DB_PREFIX}${prefixSegment}`)}`,
    );
  }

  lines.push(
    "",
    "[proxy]",
    `mode = ${tomlString(proxyMode)}`,
    `port = ${proxyPort}`,
    ...(proxyDomain !== "localhost" ? [`domain = ${tomlString(proxyDomain)}`] : []),
    "",
    "[routes.web]",
    'subdomain = "{{worktree.slug}}"',
    'port_ref = "web"',
  );

  if (includeApiService) {
    lines.push("", "[routes.api]", 'subdomain = "api-{{worktree.slug}}"', 'port_ref = "api"');
  }

  return `${lines.join("\n")}\n`;
}
