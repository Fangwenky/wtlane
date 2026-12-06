import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import { readFile, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import type { Client as PgClient } from "pg";
import { parse as parseToml } from "smol-toml";
import {
  type ArtifactStorage,
  type ConfigSource,
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
} from "../config/constants.js";
import {
  EnvPathSecurityError,
  loadBaseEnvFiles,
  resolvePathInsideAllowedRoots,
  resolvePathInsideRoot,
} from "../config/env-renderer.js";
import { detectMonorepo } from "../config/monorepo.js";
import { resolveEffectiveConfig } from "../config/resolver.js";
import type {
  DockerComposeStateConfig,
  PostgresStateConfig,
  ProxyConfig,
  RedisStateConfig,
  SqliteStateConfig,
  WtlaneConfig,
} from "../config/schema.js";
import {
  analyzeComposeFiles,
  assertDockerComposeVersion,
  buildStateDirSqliteRelPath,
  COMPOSE_RESET_MIN_VERSION,
  type ComposeCommandRunner,
  isComposeResetSupported,
  PG_FORCE_DROP_MIN_VERSION,
  type PostgresClientFactory,
  type PostgresClientLike,
  parseRedisConnectionOptions,
  type RedisConnectionOptions,
  RespRedisClient,
  type RespValue,
  resolvePostgresStrategy,
  resolveRedisDbRange,
  sanitizeComposeHostEnv,
} from "../drivers/index.js";
import { createDefaultProxyManager, type ProxyContext, type ProxyManager } from "../proxy/index.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { resolveWorkspaceArtifactDir, WORKSPACE_ID_PATTERN } from "../utils/xdg.js";
import { isPythonVenvPath, isWsl9pPath, parseWorktreeIncludeLines } from "./bootstrap.js";
import { runGc } from "./gc.js";
import { isPortAvailable } from "./ports.js";
import {
  normalizeLoopbackHost,
  safeDecodeURIComponent,
  sanitizeDiagnosticText,
  sanitizeUrlCredentials,
} from "./primary-fuse.js";
import type { RegistryOptions } from "./registry.js";
import { detectWorktree, GitWorktreeError, type WorktreeInfo } from "./worktree.js";

const execFileAsync = promisify(execFile);

export type DoctorCheckCategory = "git" | "compose" | "scripts" | "drivers" | "proxy" | "network";

export type DoctorCheckSeverity = "pass" | "warn" | "error";

export interface DoctorCheck {
  readonly id: string;
  readonly category: DoctorCheckCategory;
  readonly severity: DoctorCheckSeverity;
  readonly message: string;
  readonly fix_hint?: string;
  readonly fixed?: boolean;
}

export interface DoctorSummary {
  readonly total: number;
  readonly pass: number;
  readonly warn: number;
  readonly error: number;
  readonly fixed: number;
}

export interface DoctorResult {
  readonly worktree: WorktreeInfo | null;
  readonly configPath: string | null;
  readonly configSource: ConfigSource | null;
  readonly artifactStorage: ArtifactStorage | null;
  readonly checks: readonly DoctorCheck[];
  readonly summary: DoctorSummary;
  readonly hasErrors: boolean;
}

export interface DoctorRedisClientLike {
  connect(): Promise<void>;
  ping(): Promise<string>;
  command(args: readonly string[]): Promise<RespValue>;
  close(): Promise<void>;
}

export interface LoopbackBindResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface DoctorOptions {
  readonly worktreePath?: string;
  readonly configPath?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly fix?: boolean;
  readonly registry?: RegistryOptions;
  readonly env?: NodeJS.ProcessEnv;
  readonly proxyManager?: ProxyManager;
  readonly pgClientFactory?: PostgresClientFactory;
  readonly redisClientFactory?: (options: RedisConnectionOptions) => DoctorRedisClientLike;
  readonly dockerRunner?: ComposeCommandRunner;
  readonly probeNodeSqlite?: () => Promise<boolean>;
  readonly probeSqliteCli?: () => Promise<boolean>;
  readonly probePortlessVersion?: (
    binaryPath: string,
    env: NodeJS.ProcessEnv,
    cwd: string,
  ) => Promise<string | null>;
  readonly probePortAvailable?: (port: number, host?: string) => Promise<boolean>;
  readonly lookupLocalhost?: (
    hostname: string,
  ) => Promise<readonly { readonly address: string; readonly family: number }[]>;
  readonly probeLoopbackBind?: (host: string) => Promise<LoopbackBindResult>;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function defaultDoctorPgClientFactory(connectionString: string): PostgresClientLike {
  let client: PgClient | null = null;
  return {
    connect: async () => {
      const pgModule = await import("pg");
      const ClientCtor = pgModule.default?.Client ?? pgModule.Client;
      client = new ClientCtor({
        connectionString,
        connectionTimeoutMillis: 3_000,
        query_timeout: 5_000,
      });
      // Always attach an error listener so async server termination never crashes Node.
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

function defaultDoctorRedisClientFactory(options: RedisConnectionOptions): DoctorRedisClientLike {
  return new RespRedisClient({ ...options, timeoutMs: options.timeoutMs ?? 3_000 });
}

async function defaultDockerRunner(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const result = await execFileAsync(command, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 8_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function defaultProbeNodeSqlite(): Promise<boolean> {
  try {
    const mod = await import("node:sqlite");
    return typeof mod.DatabaseSync === "function";
  } catch {
    return false;
  }
}

async function defaultProbeSqliteCli(): Promise<boolean> {
  try {
    await execFileAsync("sqlite3", ["--version"], {
      encoding: "utf8",
      timeout: 3_000,
    });
    return true;
  } catch {
    return false;
  }
}

async function defaultProbePortlessVersion(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 1_500,
    });
    const combined = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return combined ? sanitizeDiagnosticText(combined) : null;
  } catch {
    return null;
  }
}

async function defaultLookupLocalhost(
  hostname: string,
): Promise<readonly { readonly address: string; readonly family: number }[]> {
  return dns.lookup(hostname, { all: true });
}

export function defaultProbeLoopbackBind(host: string): Promise<LoopbackBindResult> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    let settled = false;
    const finish = (result: LoopbackBindResult): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        error: err.code ? `${err.code}: ${err.message}` : err.message,
      });
    });

    server.once("listening", () => {
      server.close(() => {
        finish({ ok: true });
      });
    });

    server.listen({ host, port: 0, exclusive: true });
  });
}

async function isGitIgnored(worktreePath: string, relEntry: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["check-ignore", "-q", "--", relEntry], {
      cwd: worktreePath,
      encoding: "utf8",
      timeout: 5_000,
    });
    return true;
  } catch (error) {
    const err = error as { code?: unknown };
    if (err.code === 1) {
      return false;
    }
    return false;
  }
}

function normalizeGitignoreRelativePath(relPath: string): string {
  const posix = relPath.trim().replace(/\\/g, "/");
  const normalized = path.posix.normalize(posix);
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function isLineAlreadyInGitignore(existingLines: readonly string[], entry: string): boolean {
  const normalizedEntry = entry.replace(/\/+$/, "");
  for (const rawLine of existingLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed === entry || trimmed.replace(/\/+$/, "") === normalizedEntry) {
      return true;
    }
  }
  return false;
}

/**
 * Idempotently appends missing entries to `<worktreePath>/.gitignore` using
 * `resolvePathInsideRoot()` (refusing symlink escapes) and `writeFileAtomic()`,
 * preserving all existing content and trailing newlines.
 */
export async function appendMissingGitignoreEntries(
  worktreePath: string,
  entries: readonly string[],
): Promise<{ readonly gitignorePath: string; readonly added: readonly string[] }> {
  const gitignorePath = await resolvePathInsideRoot(worktreePath, ".gitignore");

  let existingContent = "";
  let fileMode = 0o644;
  try {
    const info = await stat(gitignorePath);
    fileMode = info.mode & 0o777;
    existingContent = await readFile(gitignorePath, "utf8");
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  const existingLines = existingContent.split(/\r?\n/);
  const toAdd: string[] = [];
  for (const entry of entries) {
    if (!isLineAlreadyInGitignore(existingLines, entry) && !toAdd.includes(entry)) {
      toAdd.push(entry);
    }
  }

  if (toAdd.length === 0) {
    return { gitignorePath, added: [] };
  }

  let nextContent = existingContent;
  if (nextContent.length > 0 && !nextContent.endsWith("\n")) {
    nextContent += "\n";
  }
  nextContent += `${toAdd.join("\n")}\n`;

  await writeFileAtomic(gitignorePath, nextContent, { mode: fileMode });
  return { gitignorePath, added: toAdd };
}

export interface HardcodedPortMatch {
  readonly location: string;
  readonly snippet: string;
  readonly port: number;
}

const FLAG_PORT_PATTERN =
  /(?:^|[\s"'`;&|(])(--port|-p)(?:=|\s+)(\d{1,5})(?::\d{1,5})?(?=$|[\s"'`,;)|&])/g;
const ENV_PORT_PATTERN =
  /(?:^|[\s"'`;&|(])((?:[A-Z][A-Z0-9_]*_)?PORT)=(\d{1,5})(?=$|[\s"'`,;)|&])/g;

/**
 * Scans a shell/script snippet for hardcoded numeric port flags (`-p 3000`,
 * `--port 8000`, `--port=5173`) or port env assignments (`PORT=3000`),
 * avoiding false positives on dynamic variables like `$PORT` or `${PORT:-3000}`.
 */
export function findHardcodedPortsInCommand(
  command: string,
  location: string,
): HardcodedPortMatch[] {
  const matches: HardcodedPortMatch[] = [];
  const seen = new Set<string>();

  const record = (snippet: string, rawPort: string): void => {
    const port = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return;
    }
    const key = `${snippet}\0${port}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    matches.push({ location, snippet, port });
  };

  FLAG_PORT_PATTERN.lastIndex = 0;
  let flagMatch = FLAG_PORT_PATTERN.exec(command);
  while (flagMatch !== null) {
    const rawPort = flagMatch[2] ?? "";
    const snippet = flagMatch[0].trim().replace(/^["'`;&|(]+/, "");
    record(snippet, rawPort);
    flagMatch = FLAG_PORT_PATTERN.exec(command);
  }

  ENV_PORT_PATTERN.lastIndex = 0;
  let envMatch = ENV_PORT_PATTERN.exec(command);
  while (envMatch !== null) {
    const varName = envMatch[1] ?? "PORT";
    const rawPort = envMatch[2] ?? "";
    record(`${varName}=${rawPort}`, rawPort);
    envMatch = ENV_PORT_PATTERN.exec(command);
  }

  return matches;
}

function collectTomlStringEntries(
  value: unknown,
  prefix: string,
  out: Array<{ readonly key: string; readonly value: string }>,
): void {
  if (typeof value === "string") {
    out.push({ key: prefix, value });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectTomlStringEntries(value[i], `${prefix}[${i}]`, out);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      const next = prefix ? `${prefix}.${k}` : k;
      collectTomlStringEntries(v, next, out);
    }
  }
}

async function readSafeOptionalTextFile(
  worktreePath: string,
  relPath: string,
): Promise<
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "missing" }
  | { readonly status: "security_error"; readonly message: string }
  | { readonly status: "read_error"; readonly message: string }
> {
  let resolvedPath: string;
  try {
    resolvedPath = await resolvePathInsideRoot(worktreePath, relPath);
  } catch (error) {
    if (error instanceof EnvPathSecurityError) {
      return { status: "security_error", message: sanitizeDiagnosticText(error.message) };
    }
    return {
      status: "read_error",
      message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    };
  }

  try {
    const content = await readFile(resolvedPath, "utf8");
    return { status: "ok", content };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { status: "missing" };
    }
    return {
      status: "read_error",
      message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    };
  }
}

async function runGitChecks(params: {
  readonly worktree: WorktreeInfo;
  readonly config: WtlaneConfig | null;
  readonly configSource: ConfigSource | null;
  readonly artifactStorage: ArtifactStorage | null;
  readonly configError?: string;
  readonly fix: boolean;
  readonly registryOptions: RegistryOptions;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly proxyManager: ProxyManager;
  readonly dockerRunner: ComposeCommandRunner;
}): Promise<DoctorCheck[]> {
  const {
    worktree,
    config,
    configSource,
    artifactStorage,
    configError,
    fix,
    registryOptions,
    hostEnv,
    proxyManager,
    dockerRunner,
  } = params;
  const checks: DoctorCheck[] = [];

  checks.push({
    id: "git.worktree",
    category: "git",
    severity: "pass",
    message: `Detected git ${worktree.isPrimary ? "primary" : "linked"} worktree "${worktree.baseSlug}" (${worktree.path})`,
  });

  if (configError) {
    checks.push({
      id: "git.config",
      category: "git",
      severity: "error",
      message: `Failed to load wtlane configuration: ${sanitizeDiagnosticText(configError)}`,
      fix_hint: 'Fix wtlane.toml syntax or run "wtlane init --force" to regenerate.',
    });
  } else if (!config) {
    checks.push({
      id: "git.config",
      category: "git",
      severity: "warn",
      message: "No wtlane.toml or sidecar config found and zero-config mode is disabled.",
      fix_hint: 'Run "wtlane init" or "wtlane init --global" to generate a configuration.',
    });
  }

  // 1. Check `.wtlane/` and `env.target` ignore rules (or pass immediately in zero-pollution mode)
  const isStateDirStorage = artifactStorage === "state-dir";
  const isZeroPollutionMode = isStateDirStorage && config?.env.output_mode === "none";

  if (isZeroPollutionMode) {
    checks.push({
      id: "git.ignore.wtlane",
      category: "git",
      severity: "pass",
      message: `Zero-pollution mode active (config_source="${configSource ?? "zero-config"}", artifact_storage="state-dir", env.output_mode="none"): runtime artifacts are stored under $WTLANE_STATE_DIR and env vars are injected in memory; .gitignore updates are not required.`,
    });
  } else {
    interface IgnoreCheckTarget {
      readonly id: string;
      readonly label: string;
      readonly checkPath: string;
      readonly gitignoreLine: string;
    }

    const ignoreTargets: IgnoreCheckTarget[] = [];

    if (isStateDirStorage) {
      checks.push({
        id: "git.ignore.wtlane",
        category: "git",
        severity: "pass",
        message:
          'Artifact storage is "state-dir": no ".wtlane/" artifacts are written into the repository worktree.',
      });
    } else {
      ignoreTargets.push({
        id: "git.ignore.wtlane",
        label: ".wtlane/",
        checkPath: ".wtlane/probe",
        gitignoreLine: ".wtlane/",
      });
    }

    if (config && config.env.output_mode !== "none") {
      try {
        await resolvePathInsideRoot(worktree.path, config.env.target);
        const normalizedTarget = normalizeGitignoreRelativePath(config.env.target);
        ignoreTargets.push({
          id: "git.ignore.env_target",
          label: normalizedTarget,
          checkPath: normalizedTarget,
          gitignoreLine: normalizedTarget,
        });
      } catch (error) {
        checks.push({
          id: "git.env_target_security",
          category: "git",
          severity: "error",
          message: `Configured env.target "${config.env.target}" failed path security check: ${sanitizeDiagnosticText(
            error instanceof Error ? error.message : String(error),
          )}`,
          fix_hint: "Set [env].target to a relative path strictly inside the worktree root.",
        });
      }
    }

    const missingIgnoreTargets: IgnoreCheckTarget[] = [];
    const ignoredStatus = new Map<string, boolean>();

    for (const target of ignoreTargets) {
      const ignored =
        (await isGitIgnored(worktree.path, target.gitignoreLine)) ||
        (await isGitIgnored(worktree.path, target.checkPath));
      ignoredStatus.set(target.id, ignored);
      if (!ignored) {
        missingIgnoreTargets.push(target);
      }
    }

    let gitignoreFixError: string | null = null;
    const fixedIds = new Set<string>();

    if (fix && missingIgnoreTargets.length > 0) {
      try {
        await appendMissingGitignoreEntries(
          worktree.path,
          missingIgnoreTargets.map((t) => t.gitignoreLine),
        );
        for (const target of missingIgnoreTargets) {
          const nowIgnored =
            (await isGitIgnored(worktree.path, target.gitignoreLine)) ||
            (await isGitIgnored(worktree.path, target.checkPath));
          if (nowIgnored) {
            ignoredStatus.set(target.id, true);
            fixedIds.add(target.id);
          }
        }
      } catch (error) {
        gitignoreFixError = sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    for (const target of ignoreTargets) {
      if (fixedIds.has(target.id)) {
        checks.push({
          id: target.id,
          category: "git",
          severity: "pass",
          message: `Added "${target.gitignoreLine}" to .gitignore and verified git ignore rule.`,
          fixed: true,
        });
      } else if (ignoredStatus.get(target.id)) {
        checks.push({
          id: target.id,
          category: "git",
          severity: "pass",
          message: `"${target.label}" is properly ignored by git.`,
        });
      } else {
        checks.push({
          id: target.id,
          category: "git",
          severity: "error",
          message: gitignoreFixError
            ? `"${target.label}" is not ignored by git (auto-fix refused: ${gitignoreFixError}).`
            : `"${target.label}" is not ignored by git; generated runtime files risk being committed.`,
          fix_hint: `Add "${target.gitignoreLine}" to .gitignore or run "wtlane doctor --fix".`,
        });
      }
    }
  }

  // 2. Check for orphan records in registry.json (reusing M4 `runGc` in dry-run mode)
  try {
    const gcDry = await runGc({
      cwd: worktree.path,
      all: false,
      dryRun: true,
      registry: registryOptions,
      env: hostEnv,
      proxyManager,
      dockerRunner,
    });
    if (gcDry.orphans.length > 0) {
      const slugs = gcDry.orphans.map((o) => o.slug).join(", ");
      checks.push({
        id: "git.registry.orphans",
        category: "git",
        severity: "warn",
        message: `Found ${gcDry.orphans.length} orphaned workspace record(s) in registry.json for this repository: ${slugs}.`,
        fix_hint: 'Run "wtlane gc" to clean up orphaned state resources, ports, and proxy routes.',
      });
    } else {
      checks.push({
        id: "git.registry.orphans",
        category: "git",
        severity: "pass",
        message: "No orphaned workspace records found in registry.json for this repository.",
      });
    }
  } catch (error) {
    checks.push({
      id: "git.registry.orphans",
      category: "git",
      severity: "warn",
      message: `Unable to scan registry.json for orphan records: ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
    });
  }

  // 3. Check `.worktreeinclude` and `[bootstrap].copy_files` for forbidden Python `.venv`/`venv` copies
  const includeRead = await readSafeOptionalTextFile(
    worktree.primaryWorktreePath,
    ".worktreeinclude",
  );
  if (includeRead.status === "ok") {
    const patterns = parseWorktreeIncludeLines(includeRead.content);
    const venvPatterns = patterns.filter((p) => isPythonVenvPath(p));
    if (venvPatterns.length > 0) {
      checks.push({
        id: "git.worktreeinclude.venv",
        category: "git",
        severity: "error",
        message: `.worktreeinclude contains Python virtualenv pattern(s) (${venvPatterns.join(", ")}): copying .venv/venv across worktrees breaks absolute interpreter paths.`,
        fix_hint:
          'Remove .venv/venv from .worktreeinclude and configure [bootstrap] post_create = "uv sync --frozen --offline" instead.',
      });
    }
  }
  if (config?.bootstrap?.copy_files?.length) {
    const venvCopyFiles = config.bootstrap.copy_files.filter((p) => isPythonVenvPath(p));
    if (venvCopyFiles.length > 0) {
      checks.push({
        id: "git.bootstrap.venv",
        category: "git",
        severity: "error",
        message: `[bootstrap].copy_files contains Python virtualenv path(s) (${venvCopyFiles.join(", ")}): copying .venv/venv breaks absolute interpreter paths.`,
        fix_hint:
          'Remove .venv/venv from [bootstrap].copy_files and use post_create = "uv sync --frozen --offline" instead.',
      });
    }
  }

  // 4. Warn when running on WSL2 Windows 9P mount (`/mnt/<drive>/`)
  if (isWsl9pPath(worktree.path) || isWsl9pPath(worktree.primaryWorktreePath)) {
    checks.push({
      id: "git.wsl9p_path",
      category: "git",
      severity: "warn",
      message: `Worktree path (${worktree.path}) is on a WSL2 Windows 9P mount (/mnt/<drive>/), which has slow I/O and no CoW reflink support.`,
      fix_hint:
        "Move the repository to the Linux native filesystem (e.g. ~/projects/) for best performance.",
    });
  }

  return checks;
}

async function runComposeChecks(
  worktree: WorktreeInfo,
  config: WtlaneConfig | null,
  artifactStorage: ArtifactStorage | null,
  workspaceArtifactDir: string | undefined,
  dockerRunner: ComposeCommandRunner,
  hostEnv: NodeJS.ProcessEnv,
): Promise<DoctorCheck[]> {
  if (!config) {
    return [
      {
        id: "compose.status",
        category: "compose",
        severity: "pass",
        message: "No Docker Compose state driver configured.",
      },
    ];
  }

  const composeEntries = Object.entries(config.state).filter(
    (entry): entry is [string, DockerComposeStateConfig] => entry[1].driver === "docker-compose",
  );

  if (composeEntries.length === 0) {
    return [
      {
        id: "compose.status",
        category: "compose",
        severity: "pass",
        message: "No Docker Compose state driver configured.",
      },
    ];
  }

  const checks: DoctorCheck[] = [];
  for (const [stateName, stateConfig] of composeEntries) {
    try {
      const analysis = await analyzeComposeFiles({
        worktreePath: worktree.path,
        stateName,
        config: stateConfig,
        ...(artifactStorage ? { artifactStorage } : {}),
        ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
        configRunner: dockerRunner,
        env: sanitizeComposeHostEnv(hostEnv),
      });

      if (analysis.findings.length === 0) {
        checks.push({
          id: `compose.${stateName}.static`,
          category: "compose",
          severity: "pass",
          message: `Docker Compose state "${stateName}" (${stateConfig.compose_files.join(", ")}) passed static isolation checks.`,
        });
        continue;
      }

      for (let i = 0; i < analysis.findings.length; i += 1) {
        const finding = analysis.findings[i];
        if (!finding) {
          continue;
        }
        const severity: DoctorCheckSeverity = finding.severity === "error" ? "error" : "warn";
        const kindKey = finding.id.toLowerCase();
        const svcPart = finding.service ? `.${finding.service}` : "";
        checks.push({
          id: `compose.${stateName}.${kindKey}${svcPart}.${i}`,
          category: "compose",
          severity,
          message: sanitizeDiagnosticText(finding.message),
          ...(finding.fixHint ? { fix_hint: sanitizeDiagnosticText(finding.fixHint) } : {}),
        });
      }
    } catch (error) {
      checks.push({
        id: `compose.${stateName}.analysis`,
        category: "compose",
        severity: "error",
        message: `Docker Compose static scan failed for state "${stateName}": ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
      });
    }
  }

  return checks;
}

async function runScriptsChecks(worktree: WorktreeInfo): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const findings: Array<{ readonly file: string; readonly match: HardcodedPortMatch }> = [];

  // 1. package.json (`scripts` field)
  const pkgRead = await readSafeOptionalTextFile(worktree.path, "package.json");
  if (pkgRead.status === "security_error") {
    checks.push({
      id: "scripts.package_json.security",
      category: "scripts",
      severity: "warn",
      message: `Skipped scanning package.json: ${pkgRead.message}`,
    });
  } else if (pkgRead.status === "read_error") {
    checks.push({
      id: "scripts.package_json.read_error",
      category: "scripts",
      severity: "warn",
      message: `Could not read package.json while scanning for hardcoded ports: ${pkgRead.message}`,
    });
  } else if (pkgRead.status === "ok") {
    try {
      const parsed = JSON.parse(pkgRead.content) as { scripts?: unknown };
      if (
        parsed &&
        typeof parsed.scripts === "object" &&
        parsed.scripts !== null &&
        !Array.isArray(parsed.scripts)
      ) {
        for (const [scriptName, scriptCmd] of Object.entries(
          parsed.scripts as Record<string, unknown>,
        )) {
          if (typeof scriptCmd !== "string") {
            continue;
          }
          const matches = findHardcodedPortsInCommand(
            scriptCmd,
            `package.json scripts.${scriptName}`,
          );
          for (const match of matches) {
            findings.push({ file: "package.json", match });
          }
        }
      }
    } catch {
      checks.push({
        id: "scripts.package_json.parse",
        category: "scripts",
        severity: "warn",
        message: "Could not parse package.json while scanning for hardcoded ports.",
      });
    }
  }

  // 1b. Monorepo runnable sub-package `package.json` scripts
  const monorepo = await detectMonorepo(worktree.path);
  if (monorepo.capped) {
    checks.push({
      id: "scripts.monorepo.capped",
      category: "scripts",
      severity: "warn",
      message: sanitizeDiagnosticText(
        monorepo.warnings[0] ??
          `Detected ${monorepo.totalRunnableCount} runnable monorepo services; static script scan was capped at ${monorepo.services.length}.`,
      ),
      fix_hint:
        "Configure additional services explicitly in wtlane.toml if you want wtlane doctor to scan beyond the 6 auto-detected services.",
    });
  }
  for (const svc of monorepo.services) {
    if (!svc.packageJsonRelPath || svc.packageJsonRelPath === "package.json") {
      continue;
    }
    const subPkgRead = await readSafeOptionalTextFile(worktree.path, svc.packageJsonRelPath);
    if (subPkgRead.status === "security_error") {
      const svcKey = svc.packageJsonRelPath.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      checks.push({
        id: `scripts.monorepo.security.${svcKey}`,
        category: "scripts",
        severity: "warn",
        message: sanitizeDiagnosticText(
          `Skipped scanning ${svc.packageJsonRelPath}: ${subPkgRead.message}`,
        ),
      });
      continue;
    }
    if (subPkgRead.status !== "ok") {
      continue;
    }
    try {
      const parsed = JSON.parse(subPkgRead.content) as { scripts?: unknown };
      if (
        parsed &&
        typeof parsed.scripts === "object" &&
        parsed.scripts !== null &&
        !Array.isArray(parsed.scripts)
      ) {
        for (const [scriptName, scriptCmd] of Object.entries(
          parsed.scripts as Record<string, unknown>,
        )) {
          if (typeof scriptCmd !== "string") {
            continue;
          }
          const matches = findHardcodedPortsInCommand(
            scriptCmd,
            `${svc.packageJsonRelPath} scripts.${scriptName}`,
          );
          for (const match of matches) {
            findings.push({ file: svc.packageJsonRelPath, match });
          }
        }
      }
    } catch {
      // Ignore malformed sub-package package.json.
    }
  }

  // 2. Makefile
  const makeRead = await readSafeOptionalTextFile(worktree.path, "Makefile");
  if (makeRead.status === "security_error") {
    checks.push({
      id: "scripts.makefile.security",
      category: "scripts",
      severity: "warn",
      message: `Skipped scanning Makefile: ${makeRead.message}`,
    });
  } else if (makeRead.status === "read_error") {
    checks.push({
      id: "scripts.makefile.read_error",
      category: "scripts",
      severity: "warn",
      message: `Could not read Makefile while scanning for hardcoded ports: ${makeRead.message}`,
    });
  } else if (makeRead.status === "ok") {
    const lines = makeRead.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      const matches = findHardcodedPortsInCommand(line, `Makefile:${i + 1}`);
      for (const match of matches) {
        findings.push({ file: "Makefile", match });
      }
    }
  }

  // 3. pyproject.toml
  const pyRead = await readSafeOptionalTextFile(worktree.path, "pyproject.toml");
  if (pyRead.status === "security_error") {
    checks.push({
      id: "scripts.pyproject.security",
      category: "scripts",
      severity: "warn",
      message: `Skipped scanning pyproject.toml: ${pyRead.message}`,
    });
  } else if (pyRead.status === "read_error") {
    checks.push({
      id: "scripts.pyproject.read_error",
      category: "scripts",
      severity: "warn",
      message: `Could not read pyproject.toml while scanning for hardcoded ports: ${pyRead.message}`,
    });
  } else if (pyRead.status === "ok") {
    try {
      const parsed = parseToml(pyRead.content) as Record<string, unknown>;
      const entries: Array<{ readonly key: string; readonly value: string }> = [];
      collectTomlStringEntries(parsed, "", entries);
      for (const entry of entries) {
        const matches = findHardcodedPortsInCommand(entry.value, `pyproject.toml (${entry.key})`);
        for (const match of matches) {
          findings.push({ file: "pyproject.toml", match });
        }
      }
    } catch {
      // Fallback to non-comment line scan if pyproject.toml uses an unsupported TOML feature.
      const lines = pyRead.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          continue;
        }
        const matches = findHardcodedPortsInCommand(line, `pyproject.toml:${i + 1}`);
        for (const match of matches) {
          findings.push({ file: "pyproject.toml", match });
        }
      }
    }
  }

  if (findings.length === 0) {
    checks.push({
      id: "scripts.hardcoded_ports",
      category: "scripts",
      severity: "pass",
      message: "No hardcoded port flags or assignments found in scanned project scripts.",
    });
  } else {
    for (let i = 0; i < findings.length; i += 1) {
      const item = findings[i];
      if (!item) {
        continue;
      }
      const fileKey = item.file.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      const safeSnippet = sanitizeDiagnosticText(item.match.snippet);
      const safeLocation = sanitizeDiagnosticText(item.match.location);
      checks.push({
        id: `scripts.hardcoded_port.${fileKey}.${i}`,
        category: "scripts",
        severity: "warn",
        message: `Hardcoded port "${safeSnippet}" detected in ${safeLocation}, which may collide across parallel worktrees.`,
        fix_hint: `Read the port dynamically from $PORT (e.g. \${PORT:-${item.match.port}}) or launch via "wtlane exec -- <command>".`,
      });
    }
  }

  return checks;
}

function lookupDriverEnv(
  key: string | undefined,
  baseVars: Readonly<Record<string, string>>,
  hostEnv: NodeJS.ProcessEnv,
): string | undefined {
  if (!key) {
    return undefined;
  }
  const fromBase = baseVars[key]?.trim();
  if (fromBase && fromBase.length > 0) {
    return fromBase;
  }
  const fromHost = hostEnv[key]?.trim();
  if (fromHost && fromHost.length > 0) {
    return fromHost;
  }
  return undefined;
}

function applyUrlHostPort(url: URL, host?: string, port?: number): void {
  if (host) {
    url.hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  }
  if (port !== undefined) {
    url.port = String(port);
  }
}

function extractPgDbName(url: URL | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  const raw = safeDecodeURIComponent(url.pathname.replace(/^\/+/, "")).trim();
  return raw.length > 0 ? raw : undefined;
}

async function checkPostgresDriver(params: {
  readonly stateName: string;
  readonly stateConfig: PostgresStateConfig;
  readonly baseVars: Readonly<Record<string, string>>;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly pgClientFactory: PostgresClientFactory;
}): Promise<DoctorCheck[]> {
  const { stateName, stateConfig, baseVars, hostEnv, pgClientFactory } = params;
  const checks: DoctorCheck[] = [];
  const strategy = resolvePostgresStrategy(stateConfig);

  const adminEnvKey = stateConfig.admin_url_env ?? "WTLANE_PG_ADMIN_URL";
  const appEnvKey = stateConfig.url_env ?? "DATABASE_URL";
  const adminRaw = lookupDriverEnv(adminEnvKey, baseVars, hostEnv);
  const appRaw = lookupDriverEnv(appEnvKey, baseVars, hostEnv);

  const parseSafePgUrl = (raw: string, label: string): URL | null => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
        checks.push({
          id: `drivers.${stateName}.postgres.url`,
          category: "drivers",
          severity: "error",
          message: `Invalid PostgreSQL protocol in ${label} for state "${stateName}" (${sanitizeUrlCredentials(raw)}).`,
        });
        return null;
      }
      return parsed;
    } catch {
      checks.push({
        id: `drivers.${stateName}.postgres.url`,
        category: "drivers",
        severity: "error",
        message: `Malformed PostgreSQL URL in ${label} for state "${stateName}".`,
      });
      return null;
    }
  };

  const adminUrl = adminRaw ? parseSafePgUrl(adminRaw, adminEnvKey) : null;
  const appUrl = appRaw ? parseSafePgUrl(appRaw, appEnvKey) : null;

  if (checks.length > 0) {
    return checks;
  }

  const connectBase = adminUrl ?? appUrl;
  const templateBase = appUrl ?? adminUrl;
  if (!connectBase || !templateBase) {
    checks.push({
      id: `drivers.${stateName}.postgres.url`,
      category: "drivers",
      severity: "error",
      message: `Missing PostgreSQL connection URL for state "${stateName}": neither ${adminEnvKey} nor ${appEnvKey} is set.`,
      fix_hint: `Set ${adminEnvKey} or ${appEnvKey} in your base .env or shell environment.`,
    });
    return checks;
  }

  const effectiveConnect = new URL(connectBase.toString());
  applyUrlHostPort(effectiveConnect, stateConfig.host, stateConfig.port);

  const templateDb =
    stateConfig.template ??
    stateConfig.template_db ??
    extractPgDbName(appUrl ?? undefined) ??
    "template1";

  let connectDb: string;
  if (strategy === "schema") {
    connectDb = extractPgDbName(templateBase) ?? extractPgDbName(connectBase) ?? "postgres";
  } else {
    const adminDb = extractPgDbName(adminUrl ?? undefined);
    connectDb =
      stateConfig.maintenance_db ??
      (adminDb && adminDb !== templateDb
        ? adminDb
        : templateDb !== "postgres"
          ? "postgres"
          : "template1");
  }
  effectiveConnect.pathname = `/${encodeURIComponent(connectDb)}`;
  const sanitizedTarget = sanitizeUrlCredentials(effectiveConnect.toString());

  const client = pgClientFactory(effectiveConnect.toString());
  try {
    await client.connect();

    // 1. Server version & WITH (FORCE) capability
    const verRes = await client.query("SHOW server_version_num");
    const rawVer = verRes.rows[0]?.server_version_num;
    const versionNum =
      typeof rawVer === "number" ? rawVer : Number.parseInt(String(rawVer ?? ""), 10);
    const supportsForceDrop =
      Number.isInteger(versionNum) && versionNum >= PG_FORCE_DROP_MIN_VERSION;
    const versionLabel = Number.isInteger(versionNum)
      ? `${Math.floor(versionNum / 10000)}.${Math.floor((versionNum % 10000) / 100)} (${versionNum})`
      : "unknown";

    checks.push({
      id: `drivers.${stateName}.postgres.connect`,
      category: "drivers",
      severity: "pass",
      message: supportsForceDrop
        ? `Connected to PostgreSQL ${sanitizedTarget} — server ${versionLabel}, supports PG>=13 DROP DATABASE ... WITH (FORCE).`
        : `Connected to PostgreSQL ${sanitizedTarget} — server ${versionLabel} (< 13; teardown will use 3-step terminate+DROP fallback).`,
    });

    // 2. Role privileges & template/schema readiness
    if (strategy === "template") {
      const roleRes = await client.query(
        "SELECT rolsuper, rolcreatedb FROM pg_roles WHERE rolname = current_user",
      );
      const roleRow = roleRes.rows[0];
      const canCreateDb = Boolean(roleRow?.rolsuper || roleRow?.rolcreatedb);
      if (canCreateDb) {
        checks.push({
          id: `drivers.${stateName}.postgres.privileges`,
          category: "drivers",
          severity: "pass",
          message: `PostgreSQL role for state "${stateName}" has CREATEDB privilege (strategy=template).`,
        });
      } else {
        checks.push({
          id: `drivers.${stateName}.postgres.privileges`,
          category: "drivers",
          severity: "error",
          message: `PostgreSQL role for state "${stateName}" lacks CREATEDB privilege required for template strategy.`,
          fix_hint:
            'Grant CREATEDB to the PostgreSQL role (`ALTER ROLE <user> CREATEDB;`) or switch strategy to "schema".',
        });
      }

      const tmplExistsRes = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [
        templateDb,
      ]);
      const tmplExists = (tmplExistsRes.rowCount ?? tmplExistsRes.rows.length) > 0;
      if (!tmplExists) {
        checks.push({
          id: `drivers.${stateName}.postgres.template`,
          category: "drivers",
          severity: "error",
          message: `PostgreSQL template database "${templateDb}" does not exist on ${sanitizedTarget}.`,
          fix_hint: `Create template database "${templateDb}" or update [state.${stateName}].template in wtlane.toml.`,
        });
      } else {
        const activeRes = await client.query(
          "SELECT count(*)::int AS active_count FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
          [templateDb],
        );
        const rawCount = activeRes.rows[0]?.active_count;
        const activeCount =
          typeof rawCount === "number"
            ? rawCount
            : Number.parseInt(String(rawCount ?? "0"), 10) || 0;

        if (activeCount > 0) {
          checks.push({
            id: `drivers.${stateName}.postgres.template`,
            category: "drivers",
            severity: "warn",
            message: `PostgreSQL template database "${templateDb}" exists but has ${activeCount} active connection(s), which may trigger error 55006 during CREATE DATABASE ... WITH TEMPLATE.`,
            fix_hint:
              'Close active sessions on the template DB, point to an idle template DB, or pass "--force-terminate" to wtlane up.',
          });
        } else {
          checks.push({
            id: `drivers.${stateName}.postgres.template`,
            category: "drivers",
            severity: "pass",
            message: `PostgreSQL template database "${templateDb}" exists with 0 active connections.`,
          });
        }
      }
    } else {
      const privRes = await client.query(
        "SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS can_create",
      );
      const canCreate = Boolean(privRes.rows[0]?.can_create);
      if (canCreate) {
        checks.push({
          id: `drivers.${stateName}.postgres.privileges`,
          category: "drivers",
          severity: "pass",
          message: `PostgreSQL role has CREATE privilege on database "${connectDb}" (strategy=schema).`,
        });
      } else {
        checks.push({
          id: `drivers.${stateName}.postgres.privileges`,
          category: "drivers",
          severity: "error",
          message: `PostgreSQL role lacks CREATE privilege on database "${connectDb}" required for schema strategy.`,
          fix_hint: `Run "GRANT CREATE ON DATABASE ${connectDb} TO <user>;" on the PostgreSQL server.`,
        });
      }
    }
  } catch (error) {
    checks.push({
      id: `drivers.${stateName}.postgres.connect`,
      category: "drivers",
      severity: "error",
      message: `PostgreSQL check failed for state "${stateName}" (${sanitizedTarget}): ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
      fix_hint: "Verify PostgreSQL is running, reachable, and credentials are valid.",
    });
  } finally {
    await client.end().catch(() => {});
  }

  return checks;
}

async function checkRedisDriver(params: {
  readonly stateName: string;
  readonly stateConfig: RedisStateConfig;
  readonly baseVars: Readonly<Record<string, string>>;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly redisClientFactory: (options: RedisConnectionOptions) => DoctorRedisClientLike;
}): Promise<DoctorCheck[]> {
  const { stateName, stateConfig, baseVars, hostEnv, redisClientFactory } = params;
  const checks: DoctorCheck[] = [];

  let dbRange: readonly [number, number];
  try {
    dbRange = resolveRedisDbRange(stateConfig, stateName);
  } catch (error) {
    checks.push({
      id: `drivers.${stateName}.redis.config`,
      category: "drivers",
      severity: "error",
      message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    });
    return checks;
  }

  const adminRaw = stateConfig.admin_url_env
    ? lookupDriverEnv(stateConfig.admin_url_env, baseVars, hostEnv)
    : undefined;
  const appRaw = lookupDriverEnv(stateConfig.url_env ?? "REDIS_URL", baseVars, hostEnv);

  const fallbackHost = stateConfig.host ?? "127.0.0.1";
  const fallbackPort = stateConfig.port ?? 6379;
  const formattedFallbackHost =
    fallbackHost.includes(":") && !fallbackHost.startsWith("[")
      ? `[${fallbackHost}]`
      : fallbackHost;
  const rawTarget = adminRaw ?? appRaw ?? `redis://${formattedFallbackHost}:${fallbackPort}/0`;

  let connectUrl: URL;
  try {
    connectUrl = new URL(rawTarget);
    if (connectUrl.protocol !== "redis:" && connectUrl.protocol !== "rediss:") {
      throw new Error(`Expected redis:// or rediss:// URL (got ${connectUrl.protocol})`);
    }
  } catch (error) {
    checks.push({
      id: `drivers.${stateName}.redis.url`,
      category: "drivers",
      severity: "error",
      message: `Invalid Redis URL for state "${stateName}": ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
    });
    return checks;
  }

  applyUrlHostPort(connectUrl, stateConfig.host, stateConfig.port);
  const sanitizedTarget = sanitizeUrlCredentials(connectUrl.toString());
  const connOptions = parseRedisConnectionOptions(connectUrl, 3_000);
  const client = redisClientFactory(connOptions);

  try {
    await client.connect();
    const pong = await client.ping();
    checks.push({
      id: `drivers.${stateName}.redis.connect`,
      category: "drivers",
      severity: "pass",
      message: `Connected to Redis ${sanitizedTarget} (PING -> ${pong || "PONG"}).`,
    });

    try {
      const cfgReply = await client.command(["CONFIG", "GET", "databases"]);
      let dbCount: number | null = null;
      if (Array.isArray(cfgReply)) {
        for (let i = 0; i + 1 < cfgReply.length; i += 2) {
          if (String(cfgReply[i]).toLowerCase() === "databases") {
            const parsed = Number.parseInt(String(cfgReply[i + 1]), 10);
            if (Number.isInteger(parsed) && parsed > 0) {
              dbCount = parsed;
            }
          }
        }
      }

      if (dbCount === null) {
        checks.push({
          id: `drivers.${stateName}.redis.databases`,
          category: "drivers",
          severity: "warn",
          message: `Redis CONFIG GET databases returned an unrecognized response; please manually confirm server databases cover db_range [${dbRange[0]}, ${dbRange[1]}].`,
        });
      } else if (dbCount <= dbRange[1]) {
        checks.push({
          id: `drivers.${stateName}.redis.databases`,
          category: "drivers",
          severity: "error",
          message: `Redis server reports ${dbCount} logical database(s) (0..${dbCount - 1}), which does not cover configured db_range [${dbRange[0]}, ${dbRange[1]}].`,
          fix_hint: `Increase Redis "databases" config to at least ${dbRange[1] + 1} or narrow [state.${stateName}].db_range.`,
        });
      } else {
        checks.push({
          id: `drivers.${stateName}.redis.databases`,
          category: "drivers",
          severity: "pass",
          message: `Redis server exposes ${dbCount} logical databases, covering db_range [${dbRange[0]}, ${dbRange[1]}].`,
        });
      }
    } catch (cfgError) {
      checks.push({
        id: `drivers.${stateName}.redis.databases`,
        category: "drivers",
        severity: "warn",
        message: `Could not run Redis "CONFIG GET databases" (likely restricted by ACL or disabled CONFIG command): ${sanitizeDiagnosticText(
          cfgError instanceof Error ? cfgError.message : String(cfgError),
        )}.`,
        fix_hint: `Manually verify that your Redis server supports at least ${dbRange[1] + 1} logical databases for db_range [${dbRange[0]}, ${dbRange[1]}].`,
      });
    }
  } catch (error) {
    checks.push({
      id: `drivers.${stateName}.redis.connect`,
      category: "drivers",
      severity: "error",
      message: `Redis check failed for state "${stateName}" (${sanitizedTarget}): ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
      fix_hint: "Verify Redis is running, reachable, and authentication settings are valid.",
    });
  } finally {
    await client.close().catch(() => {});
  }

  return checks;
}

async function checkSqliteDriver(params: {
  readonly stateName: string;
  readonly stateConfig: SqliteStateConfig;
  readonly worktree: WorktreeInfo;
  readonly artifactStorage: ArtifactStorage | null;
  readonly workspaceArtifactDir?: string;
  readonly probeNodeSqlite: () => Promise<boolean>;
  readonly probeSqliteCli: () => Promise<boolean>;
}): Promise<DoctorCheck[]> {
  const {
    stateName,
    stateConfig,
    worktree,
    artifactStorage,
    workspaceArtifactDir,
    probeNodeSqlite,
    probeSqliteCli,
  } = params;
  const checks: DoctorCheck[] = [];
  const strategy = stateConfig.strategy ?? stateConfig.mode;

  const useStateDir = artifactStorage === "state-dir" && Boolean(workspaceArtifactDir);
  let targetDisplay: string;
  try {
    if (useStateDir && workspaceArtifactDir) {
      const targetSpec =
        stateConfig.target && stateConfig.target.trim().length > 0
          ? stateConfig.target
          : buildStateDirSqliteRelPath(stateName);
      targetDisplay = await resolvePathInsideAllowedRoots(
        [workspaceArtifactDir, worktree.path],
        targetSpec,
      );
    } else {
      if (!stateConfig.target || stateConfig.target.trim().length === 0) {
        throw new Error(`SQLite state "${stateName}" requires a non-empty target path`);
      }
      targetDisplay = await resolvePathInsideRoot(worktree.path, stateConfig.target);
    }
  } catch (error) {
    checks.push({
      id: `drivers.${stateName}.sqlite.target`,
      category: "drivers",
      severity: "error",
      message: `SQLite target path "${stateConfig.target ?? "(default)"}" for state "${stateName}" failed security check: ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
    });
    return checks;
  }

  if (strategy === "empty") {
    checks.push({
      id: `drivers.${stateName}.sqlite.ready`,
      category: "drivers",
      severity: "pass",
      message: `SQLite state "${stateName}" (strategy=empty) target "${targetDisplay}" passed path validation.`,
    });
    return checks;
  }

  if (!stateConfig.source) {
    checks.push({
      id: `drivers.${stateName}.sqlite.source`,
      category: "drivers",
      severity: "error",
      message: `SQLite state "${stateName}" with strategy "copy" requires a non-empty source path.`,
    });
    return checks;
  }

  let resolvedSource: string;
  try {
    resolvedSource = await resolvePathInsideRoot(worktree.primaryWorktreePath, stateConfig.source);
  } catch (error) {
    checks.push({
      id: `drivers.${stateName}.sqlite.source`,
      category: "drivers",
      severity: "error",
      message: `SQLite source path "${stateConfig.source}" for state "${stateName}" failed security check: ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
    });
    return checks;
  }

  try {
    const info = await stat(resolvedSource);
    if (!info.isFile()) {
      checks.push({
        id: `drivers.${stateName}.sqlite.source`,
        category: "drivers",
        severity: "error",
        message: `SQLite source "${stateConfig.source}" is not a regular file.`,
      });
      return checks;
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      checks.push({
        id: `drivers.${stateName}.sqlite.source`,
        category: "drivers",
        severity: "error",
        message: `SQLite source database "${stateConfig.source}" does not exist in primary worktree (${resolvedSource}).`,
        fix_hint: `Create "${stateConfig.source}" in the primary worktree or switch [state.${stateName}].strategy to "empty".`,
      });
      return checks;
    }
    checks.push({
      id: `drivers.${stateName}.sqlite.source`,
      category: "drivers",
      severity: "error",
      message: `Unable to inspect SQLite source database "${stateConfig.source}" (${resolvedSource}): ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
      fix_hint: `Verify filesystem permissions for "${stateConfig.source}" in the primary worktree.`,
    });
    return checks;
  }

  let walNonEmpty = false;
  let walSize = 0;
  try {
    const walStat = await stat(`${resolvedSource}-wal`);
    if (walStat.isFile() && walStat.size > 0) {
      walNonEmpty = true;
      walSize = walStat.size;
    }
  } catch {
    walNonEmpty = false;
  }

  const [hasNodeSqlite, hasSqliteCli] = await Promise.all([probeNodeSqlite(), probeSqliteCli()]);
  const backends: string[] = [];
  if (hasNodeSqlite) {
    backends.push("node:sqlite");
  }
  if (hasSqliteCli) {
    backends.push("sqlite3 CLI");
  }

  if (walNonEmpty && backends.length === 0) {
    checks.push({
      id: `drivers.${stateName}.sqlite.backup`,
      category: "drivers",
      severity: "error",
      message: `SQLite source "${stateConfig.source}" has a non-empty WAL file (${walSize} bytes) and neither node:sqlite nor sqlite3 CLI is available for online backup.`,
      fix_hint: "Use Node.js >= 22.12 with node:sqlite or install the sqlite3 CLI tool.",
    });
  } else if (backends.length === 0) {
    checks.push({
      id: `drivers.${stateName}.sqlite.backup`,
      category: "drivers",
      severity: "warn",
      message: `SQLite source "${stateConfig.source}" exists (no active WAL), but neither node:sqlite nor sqlite3 CLI is available; static file copy fallback will be used.`,
      fix_hint: "Install sqlite3 CLI or upgrade Node.js to enable WAL-safe online backups.",
    });
  } else {
    const walNote = walNonEmpty ? `active WAL (${walSize} bytes) detected` : "no active WAL";
    checks.push({
      id: `drivers.${stateName}.sqlite.backup`,
      category: "drivers",
      severity: "pass",
      message: `SQLite source "${stateConfig.source}" is ready (${walNote}; online backup via ${backends.join(", ")}).`,
    });
  }

  return checks;
}

async function checkDockerDriver(params: {
  readonly stateNames: readonly string[];
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly dockerRunner: ComposeCommandRunner;
}): Promise<DoctorCheck[]> {
  const { stateNames, hostEnv, dockerRunner } = params;
  const sanitizedEnv = sanitizeComposeHostEnv(hostEnv);
  const checks: DoctorCheck[] = [];

  let daemonVersion = "";
  try {
    const infoRes = await dockerRunner("docker", ["info", "--format", "{{.ServerVersion}}"], {
      env: sanitizedEnv,
      timeoutMs: 8_000,
    });
    daemonVersion = infoRes.stdout.trim() || "connected";
    checks.push({
      id: "drivers.docker.daemon",
      category: "drivers",
      severity: "pass",
      message: `Docker daemon is reachable (server ${daemonVersion}) for state(s): ${stateNames.join(", ")}.`,
    });
  } catch (error) {
    checks.push({
      id: "drivers.docker.daemon",
      category: "drivers",
      severity: "error",
      message: `Docker daemon is not reachable: ${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}`,
      fix_hint: "Start Docker Desktop / dockerd before running wtlane up.",
    });
  }

  try {
    const composeVer = await assertDockerComposeVersion(dockerRunner, sanitizedEnv, stateNames[0]);
    if (isComposeResetSupported(composeVer)) {
      checks.push({
        id: "drivers.docker.compose_version",
        category: "drivers",
        severity: "pass",
        message: `Docker Compose ${composeVer.raw} meets >= ${COMPOSE_RESET_MIN_VERSION} requirement (supports !override and !reset null).`,
      });
    } else {
      checks.push({
        id: "drivers.docker.compose_version",
        category: "drivers",
        severity: "warn",
        message: `Docker Compose ${composeVer.raw} meets >= 2.20.0 (!override) but is older than ${COMPOSE_RESET_MIN_VERSION} (!reset null); hardcoded container_name will use scalar rename fallback.`,
        fix_hint: `Upgrade Docker Compose to >= ${COMPOSE_RESET_MIN_VERSION} to enable native "container_name: !reset null".`,
      });
    }
  } catch (error) {
    checks.push({
      id: "drivers.docker.compose_version",
      category: "drivers",
      severity: "error",
      message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
      fix_hint: "Install or upgrade Docker Compose v2 (>= 2.20.0).",
    });
  }

  return checks;
}

async function runDriverChecks(params: {
  readonly worktree: WorktreeInfo;
  readonly config: WtlaneConfig | null;
  readonly artifactStorage: ArtifactStorage | null;
  readonly workspaceArtifactDir?: string;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly pgClientFactory: PostgresClientFactory;
  readonly redisClientFactory: (options: RedisConnectionOptions) => DoctorRedisClientLike;
  readonly dockerRunner: ComposeCommandRunner;
  readonly probeNodeSqlite: () => Promise<boolean>;
  readonly probeSqliteCli: () => Promise<boolean>;
}): Promise<DoctorCheck[]> {
  const {
    worktree,
    config,
    artifactStorage,
    workspaceArtifactDir,
    hostEnv,
    pgClientFactory,
    redisClientFactory,
    dockerRunner,
    probeNodeSqlite,
    probeSqliteCli,
  } = params;

  if (!config) {
    return [
      {
        id: "drivers.none",
        category: "drivers",
        severity: "pass",
        message: "No state drivers configured in wtlane.toml.",
      },
    ];
  }

  const checks: DoctorCheck[] = [];
  let baseVars: Record<string, string> = {};
  try {
    baseVars = await loadBaseEnvFiles(worktree.primaryWorktreePath, config.env.base_files);
  } catch (error) {
    baseVars = {};
    if (error instanceof EnvPathSecurityError) {
      checks.push({
        id: "drivers.base_env",
        category: "drivers",
        severity: "error",
        message: `Failed to load env.base_files due to path security violation: ${sanitizeDiagnosticText(error.message)}`,
        fix_hint:
          "Ensure all entries in [env].base_files are relative paths strictly inside the primary worktree root.",
      });
    } else {
      checks.push({
        id: "drivers.base_env",
        category: "drivers",
        severity: "warn",
        message: `Could not load env.base_files while checking drivers: ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
        fix_hint: "Verify permissions and readability of files listed in [env].base_files.",
      });
    }
  }

  if (Object.keys(config.state).length === 0) {
    checks.push({
      id: "drivers.none",
      category: "drivers",
      severity: "pass",
      message: "No state drivers configured in wtlane.toml.",
    });
    return checks;
  }

  const dockerStates: string[] = [];

  for (const [stateName, stateConfig] of Object.entries(config.state)) {
    if (stateConfig.driver === "postgres") {
      checks.push(
        ...(await checkPostgresDriver({
          stateName,
          stateConfig,
          baseVars,
          hostEnv,
          pgClientFactory,
        })),
      );
    } else if (stateConfig.driver === "redis") {
      checks.push(
        ...(await checkRedisDriver({
          stateName,
          stateConfig,
          baseVars,
          hostEnv,
          redisClientFactory,
        })),
      );
    } else if (stateConfig.driver === "sqlite") {
      checks.push(
        ...(await checkSqliteDriver({
          stateName,
          stateConfig,
          worktree,
          artifactStorage,
          workspaceArtifactDir,
          probeNodeSqlite,
          probeSqliteCli,
        })),
      );
    } else if (stateConfig.driver === "docker-compose") {
      dockerStates.push(stateName);
    }
  }

  if (dockerStates.length > 0) {
    checks.push(
      ...(await checkDockerDriver({
        stateNames: dockerStates,
        hostEnv,
        dockerRunner,
      })),
    );
  }

  return checks;
}

async function runProxyChecks(params: {
  readonly proxyConfig: ProxyConfig;
  readonly proxyManager: ProxyManager;
  readonly proxyCtx: ProxyContext;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly probePortlessVersion: (
    binaryPath: string,
    env: NodeJS.ProcessEnv,
    cwd: string,
  ) => Promise<string | null>;
  readonly probePortAvailable: (port: number, host?: string) => Promise<boolean>;
}): Promise<DoctorCheck[]> {
  const {
    proxyConfig,
    proxyManager,
    proxyCtx,
    hostEnv,
    cwd,
    probePortlessVersion,
    probePortAvailable,
  } = params;
  const checks: DoctorCheck[] = [];

  const [portlessDetect, proxyStatus] = await Promise.all([
    proxyManager.portless.detect(proxyConfig, proxyCtx),
    proxyManager.status(proxyConfig, proxyCtx),
  ]);

  let portlessVersion: string | null = null;
  if (portlessDetect.available && portlessDetect.binaryPath) {
    portlessVersion = await probePortlessVersion(portlessDetect.binaryPath, hostEnv, cwd);
  }

  if (proxyConfig.mode === "off") {
    checks.push({
      id: "proxy.status",
      category: "proxy",
      severity: "pass",
      message:
        "Proxy mode is disabled (mode=off); routes will resolve directly to 127.0.0.1:<port>.",
    });
    return checks;
  }

  if (proxyConfig.mode === "portless" && !portlessDetect.available) {
    checks.push({
      id: "proxy.portless",
      category: "proxy",
      severity: "error",
      message: `Proxy mode is "portless", but portless is not available (${sanitizeDiagnosticText(
        portlessDetect.reason ?? "not found",
      )}).`,
      fix_hint:
        'Install portless (`npm i -g portless`) or switch [proxy].mode to "auto" or "builtin".',
    });
  } else if (portlessDetect.available) {
    const versionSuffix = portlessVersion ? ` (${portlessVersion})` : "";
    const runningText = portlessDetect.running
      ? `running on ${portlessDetect.protocol ?? "http"}://127.0.0.1:${portlessDetect.port ?? proxyConfig.port}`
      : "installed, currently stopped";
    checks.push({
      id: "proxy.portless",
      category: "proxy",
      severity: "pass",
      message: `portless${versionSuffix} is available (${runningText}).`,
    });
  } else {
    checks.push({
      id: "proxy.portless",
      category: "proxy",
      severity: "pass",
      message: `portless not detected (${sanitizeDiagnosticText(
        portlessDetect.reason ?? "not installed",
      )}); built-in proxy backend is ready.`,
    });
  }

  const runningSummary = proxyStatus.running
    ? `running on ${proxyStatus.protocol}://127.0.0.1:${proxyStatus.port} (${proxyStatus.activeRoutes} active route(s))`
    : `stopped (will start on demand on 127.0.0.1:${proxyConfig.port})`;
  checks.push({
    id: "proxy.backend",
    category: "proxy",
    severity: "pass",
    message: `Proxy backend "${proxyStatus.backend}" (mode=${proxyConfig.mode}): ${runningSummary}.`,
  });

  // Check whether proxy.port is occupied by a non-wtlane process when neither
  // wtlane's built-in proxy nor portless is already serving on it.
  const proxyOwnsConfiguredPort =
    (proxyStatus.running && proxyStatus.port === proxyConfig.port) ||
    (portlessDetect.available && portlessDetect.running && proxyStatus.backend === "portless");

  if (!proxyOwnsConfiguredPort) {
    const portFree = await probePortAvailable(proxyConfig.port, "127.0.0.1");
    if (!portFree) {
      checks.push({
        id: "proxy.port_conflict",
        category: "proxy",
        severity: "error",
        message: `Proxy port ${proxyConfig.port} on 127.0.0.1 is occupied by a non-wtlane process.`,
        fix_hint: `Stop the process listening on 127.0.0.1:${proxyConfig.port} or change [proxy].port in wtlane.toml.`,
      });
    } else {
      checks.push({
        id: "proxy.port_available",
        category: "proxy",
        severity: "pass",
        message: `Proxy port ${proxyConfig.port} on 127.0.0.1 is available.`,
      });
    }
  }

  return checks;
}

async function runNetworkChecks(params: {
  readonly lookupLocalhost: (
    hostname: string,
  ) => Promise<readonly { readonly address: string; readonly family: number }[]>;
  readonly probeLoopbackBind: (host: string) => Promise<LoopbackBindResult>;
}): Promise<DoctorCheck[]> {
  const { lookupLocalhost, probeLoopbackBind } = params;
  const checks: DoctorCheck[] = [];

  // 1. `.localhost` DNS resolution check
  try {
    const records = await lookupLocalhost("probe.localhost");
    if (records.length === 0) {
      checks.push({
        id: "network.localhost_dns",
        category: "network",
        severity: "warn",
        message: 'DNS lookup for "probe.localhost" returned no addresses.',
        fix_hint:
          "Ensure RFC 6761 .localhost loopback resolution works in your OS resolver, or use modern browsers/curl which resolve *.localhost locally.",
      });
    } else {
      const addresses = records.map((r) => r.address);
      const nonLoopback = addresses.filter((addr) => normalizeLoopbackHost(addr) !== "127.0.0.1");
      if (nonLoopback.length > 0) {
        checks.push({
          id: "network.localhost_dns",
          category: "network",
          severity: "error",
          message: `DNS lookup for "probe.localhost" resolved to non-loopback address(es): ${nonLoopback.join(", ")}.`,
          fix_hint:
            "Check /etc/hosts and local DNS resolver settings so *.localhost resolves only to 127.0.0.1 / ::1.",
        });
      } else {
        checks.push({
          id: "network.localhost_dns",
          category: "network",
          severity: "pass",
          message: `"probe.localhost" resolves to loopback (${addresses.join(", ")}).`,
        });
      }
    }
  } catch (error) {
    checks.push({
      id: "network.localhost_dns",
      category: "network",
      severity: "warn",
      message: `OS DNS lookup for "probe.localhost" failed (${sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      )}).`,
      fix_hint:
        "Modern browsers and curl resolve *.localhost per RFC 6761, or configure /etc/hosts / local DNS to resolve *.localhost to 127.0.0.1.",
    });
  }

  // 2. IPv4 (`127.0.0.1`) and IPv6 (`::1`) temporary bind probes
  const [ipv4Res, ipv6Res] = await Promise.all([
    probeLoopbackBind("127.0.0.1"),
    probeLoopbackBind("::1"),
  ]);

  if (ipv4Res.ok) {
    checks.push({
      id: "network.loopback_ipv4",
      category: "network",
      severity: "pass",
      message: "IPv4 loopback (127.0.0.1) ephemeral port binding succeeded.",
    });
  } else {
    checks.push({
      id: "network.loopback_ipv4",
      category: "network",
      severity: "error",
      message: `IPv4 loopback (127.0.0.1) ephemeral port binding failed: ${sanitizeDiagnosticText(
        ipv4Res.error ?? "unknown error",
      )}.`,
      fix_hint:
        "Verify loopback interface (lo / lo0) is up and not blocked by local firewall/sandbox.",
    });
  }

  if (ipv6Res.ok) {
    checks.push({
      id: "network.loopback_ipv6",
      category: "network",
      severity: "pass",
      message: "IPv6 loopback (::1) ephemeral port binding succeeded (dual-stack loopback ready).",
    });
  } else {
    checks.push({
      id: "network.loopback_ipv6",
      category: "network",
      severity: "warn",
      message: `IPv6 loopback (::1) is unavailable (${sanitizeDiagnosticText(
        ipv6Res.error ?? "bind failed",
      )}); operating in IPv4-only mode (127.0.0.1).`,
      fix_hint:
        "No action required for IPv4-only environments; enable IPv6 loopback if services bind exclusively to ::1.",
    });
  }

  return checks;
}

function summarizeChecks(checks: readonly DoctorCheck[]): DoctorSummary {
  let pass = 0;
  let warn = 0;
  let error = 0;
  let fixed = 0;
  for (const check of checks) {
    if (check.severity === "pass") {
      pass += 1;
    } else if (check.severity === "warn") {
      warn += 1;
    } else {
      error += 1;
    }
    if (check.fixed) {
      fixed += 1;
    }
  }
  return {
    total: checks.length,
    pass,
    warn,
    error,
    fixed,
  };
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const hostEnv = options.env ?? process.env;
  const cwd = options.worktreePath ?? process.cwd();
  const fix = Boolean(options.fix);
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
  const pgClientFactory = options.pgClientFactory ?? defaultDoctorPgClientFactory;
  const redisClientFactory = options.redisClientFactory ?? defaultDoctorRedisClientFactory;
  const dockerRunner = options.dockerRunner ?? defaultDockerRunner;
  const probeNodeSqlite = options.probeNodeSqlite ?? defaultProbeNodeSqlite;
  const probeSqliteCli = options.probeSqliteCli ?? defaultProbeSqliteCli;
  const probePortlessVersion = options.probePortlessVersion ?? defaultProbePortlessVersion;
  const probePortAvailable = options.probePortAvailable ?? isPortAvailable;
  const lookupLocalhost = options.lookupLocalhost ?? defaultLookupLocalhost;
  const probeLoopbackBind = options.probeLoopbackBind ?? defaultProbeLoopbackBind;

  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  const checks: DoctorCheck[] = [];

  let worktree: WorktreeInfo | null = null;
  let config: WtlaneConfig | null = null;
  let configPath: string | null = null;
  let configSource: ConfigSource | null = null;
  let artifactStorage: ArtifactStorage | null = null;
  let configError: string | undefined;

  try {
    worktree = await detectWorktree(cwd);
  } catch (error) {
    const msg =
      error instanceof GitWorktreeError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    checks.push({
      id: "git.worktree",
      category: "git",
      severity: "error",
      message: `Not inside a valid git worktree: ${sanitizeDiagnosticText(msg)}`,
      fix_hint: "Run wtlane doctor inside a git repository or pass --worktree <path>.",
    });
  }

  if (worktree) {
    try {
      const resolved = await resolveEffectiveConfig(worktree, {
        configPath: options.configPath,
        configDir: options.configDir,
        homeDir: options.homeDir,
        env: hostEnv,
      });
      config = resolved.config;
      configPath = resolved.configPath;
      configSource = resolved.configSource;
      artifactStorage = resolved.artifactStorage;
    } catch (error) {
      const errCode =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (errCode !== "CONFIG_NOT_FOUND" || options.configPath?.trim()) {
        configError = error instanceof Error ? error.message : String(error);
      }
    }

    const workspaceArtifactDir =
      artifactStorage === "state-dir" && WORKSPACE_ID_PATTERN.test(worktree.workspaceId)
        ? resolveWorkspaceArtifactDir(worktree.workspaceId, registryOptions)
        : undefined;

    const proxyCtxForGit: ProxyContext = {
      stateDir: registryOptions.stateDir,
      env: hostEnv,
      cwd: worktree.path,
    };

    const proxyConfig: ProxyConfig = config?.proxy ?? {
      mode: DEFAULT_PROXY_MODE,
      port: DEFAULT_PROXY_PORT,
      domain: DEFAULT_PROXY_DOMAIN,
    };

    // Execute all 6 diagnostic categories concurrently while preserving exact deterministic
    // output ordering: git -> compose -> scripts -> drivers -> proxy -> network.
    // Note: when `--fix` is enabled, `.gitignore` mutation lives solely in `runGitChecks`;
    // run the 5 read-only categories in parallel with the read-only git scan, or apply `--fix`
    // right after read-only checks complete so no check observes a half-written `.gitignore`.
    const runOtherFive = () =>
      Promise.all([
        runComposeChecks(
          worktree,
          config,
          artifactStorage,
          workspaceArtifactDir,
          dockerRunner,
          hostEnv,
        ),
        runScriptsChecks(worktree),
        runDriverChecks({
          worktree,
          config,
          artifactStorage,
          workspaceArtifactDir,
          hostEnv,
          pgClientFactory,
          redisClientFactory,
          dockerRunner,
          probeNodeSqlite,
          probeSqliteCli,
        }),
        runProxyChecks({
          proxyConfig,
          proxyManager,
          proxyCtx: proxyCtxForGit,
          hostEnv,
          cwd: worktree.path,
          probePortlessVersion,
          probePortAvailable,
        }),
        runNetworkChecks({
          lookupLocalhost,
          probeLoopbackBind,
        }),
      ]);

    const gitCheckParams = {
      worktree,
      config,
      configSource,
      artifactStorage,
      configError,
      fix,
      registryOptions,
      hostEnv,
      proxyManager,
      dockerRunner,
    };

    let gitChecks: DoctorCheck[];
    let composeChecks: DoctorCheck[];
    let scriptsChecks: DoctorCheck[];
    let driverChecks: DoctorCheck[];
    let proxyChecks: DoctorCheck[];
    let networkChecks: DoctorCheck[];

    if (fix) {
      [composeChecks, scriptsChecks, driverChecks, proxyChecks, networkChecks] =
        await runOtherFive();
      gitChecks = await runGitChecks(gitCheckParams);
    } else {
      [gitChecks, [composeChecks, scriptsChecks, driverChecks, proxyChecks, networkChecks]] =
        await Promise.all([runGitChecks(gitCheckParams), runOtherFive()]);
    }

    checks.push(
      ...gitChecks,
      ...composeChecks,
      ...scriptsChecks,
      ...driverChecks,
      ...proxyChecks,
      ...networkChecks,
    );
  } else {
    // Still run proxy & network diagnostics concurrently outside a git repo.
    const proxyConfig: ProxyConfig = {
      mode: DEFAULT_PROXY_MODE,
      port: DEFAULT_PROXY_PORT,
      domain: DEFAULT_PROXY_DOMAIN,
    };
    const proxyCtx: ProxyContext = {
      stateDir: registryOptions.stateDir,
      env: hostEnv,
      cwd,
    };
    const [proxyChecks, networkChecks] = await Promise.all([
      runProxyChecks({
        proxyConfig,
        proxyManager,
        proxyCtx,
        hostEnv,
        cwd,
        probePortlessVersion,
        probePortAvailable,
      }),
      runNetworkChecks({
        lookupLocalhost,
        probeLoopbackBind,
      }),
    ]);
    checks.push(...proxyChecks, ...networkChecks);
  }

  const summary = summarizeChecks(checks);

  return {
    worktree,
    configPath,
    configSource,
    artifactStorage,
    checks,
    summary,
    hasErrors: summary.error > 0,
  };
}
