import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ConfigSource } from "../config/constants.js";
import { EnvPathSecurityError, resolvePathInsideRoot } from "../config/env-renderer.js";
import { resolveEffectiveConfig } from "../config/resolver.js";
import type { WtlaneConfig } from "../config/schema.js";
import {
  defaultLifecycleCommandRunner,
  type LifecycleCommandRunner,
} from "../drivers/lifecycle-cmd.js";
import { stripDirectiveEnv } from "../utils/terminal.js";
import { sanitizeDiagnosticText } from "./primary-fuse.js";
import { type RegistryOptions, readRegistry, updateRegistry } from "./registry.js";
import { evaluateRepoTrust, TRUST_APPROVAL_HINT } from "./trust.js";
import { detectWorktree, type WorktreeInfo } from "./worktree.js";

const execFileAsync = promisify(execFile);

export const SUPPORTED_LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;

export type SupportedLockfile = (typeof SUPPORTED_LOCKFILES)[number];
export type PackageManagerKind = "pnpm" | "npm" | "yarn" | "bun";

export type BootstrapCommandRunner = (
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface BootstrapHookExecution {
  readonly step: "post_create" | "post_up" | "pre_down";
  readonly command: string;
  readonly executed: boolean;
  readonly skippedReason?: string;
  readonly durationMs?: number;
}

export interface BootstrapDepsResult {
  readonly mode: "off" | "cow" | "auto";
  readonly action:
    | "skipped_off"
    | "skipped_no_source"
    | "skipped_already_exists"
    | "skipped_lockfile_mismatch"
    | "skipped_unsupported_fs"
    | "skipped_different_volume"
    | "cow_cloned"
    | "offline_installed"
    | "failed";
  readonly packageManager?: PackageManagerKind;
  readonly binSymlinksChecked?: number;
  readonly brokenBinSymlinks?: readonly string[];
}

export interface BootstrapResult {
  readonly worktree: WorktreeInfo;
  readonly status: "completed" | "skipped";
  readonly skippedReason?: "primary_worktree" | "already_bootstrapped";
  readonly copiedFiles: readonly string[];
  readonly skippedFiles: readonly string[];
  readonly deps: BootstrapDepsResult;
  readonly postCreate?: BootstrapHookExecution;
  readonly bootstrappedAt: string | null;
  readonly warnings: readonly string[];
}

export interface RunBootstrapOptions {
  readonly worktreePath?: string;
  readonly configPath?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly force?: boolean;
  readonly registry?: RegistryOptions;
  readonly env?: NodeJS.ProcessEnv;
  /** Pre-resolved worktree/config context when invoked from `runUp`. */
  readonly worktree?: WorktreeInfo;
  readonly config?: WtlaneConfig;
  readonly configSource?: ConfigSource;
  readonly resolvedConfigPath?: string | null;
  readonly repoKey?: string;
  readonly existingBootstrappedAt?: string;
  readonly hookEnv?: NodeJS.ProcessEnv;
  /** Skip updating `registry.json` directly (e.g. when `runUp` commits `bootstrapped_at` in Phase 2). */
  readonly skipRegistryWrite?: boolean;
  /**
   * Phase A only (used by `runUp` 3-way concurrent DAG): performs non-`.env`
   * file copies and CoW `node_modules` cloning without running `post_create`.
   */
  readonly phaseAOnly?: boolean;
  /** Testability overrides. */
  readonly platform?: NodeJS.Platform;
  readonly commandRunner?: BootstrapCommandRunner;
  readonly lifecycleRunner?: LifecycleCommandRunner;
  readonly statFn?: (filePath: string) => Promise<Pick<Stats, "dev" | "isDirectory" | "isFile">>;
  readonly reflinkCache?: Map<number, boolean>;
}

const defaultReflinkCache = new Map<number, boolean>();

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const res = await execFileAsync(command, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: stripDirectiveEnv(options.env ?? process.env),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function isWsl9pPath(targetPath: string): boolean {
  return /^\/mnt\/[a-z](?:\/|$)/i.test(targetPath);
}

function normalizeRelPosix(raw: string): string {
  const normalized = path.posix.normalize(raw.trim().replace(/\\/g, "/"));
  return normalized.replace(/^\.\//, "").replace(/\/+$/, "");
}

export function isPythonVenvPath(rawPath: string): boolean {
  const normalized = normalizeRelPosix(rawPath);
  if (normalized.length === 0 || normalized === ".") {
    return false;
  }
  const segments = normalized.split("/");
  return segments.some((seg) => seg === ".venv" || seg === "venv");
}

export function isEnvSecretPath(rawPath: string): boolean {
  const normalized = normalizeRelPosix(rawPath);
  if (normalized.length === 0 || normalized === ".") {
    return false;
  }
  const base = path.posix.basename(normalized);
  return /^\.env(?:\.|$)/i.test(base) || base.toLowerCase().startsWith(".env");
}

export function checkForbiddenBootstrapPath(
  rawPath: string,
  extraExcludedPaths: ReadonlySet<string>,
): { readonly forbidden: false } | { readonly forbidden: true; readonly reason: string } {
  const normalized = normalizeRelPosix(rawPath);
  if (normalized.length === 0 || normalized === "." || normalized === "..") {
    return { forbidden: true, reason: "invalid_path" };
  }
  const segments = normalized.split("/");
  if (segments.includes("..")) {
    return { forbidden: true, reason: "path_traversal" };
  }
  if (segments.includes(".git")) {
    return { forbidden: true, reason: "git_dir" };
  }
  if (segments.includes(".wtlane")) {
    return { forbidden: true, reason: "wtlane_dir" };
  }
  if (segments.includes(".venv") || segments.includes("venv")) {
    return { forbidden: true, reason: "python_venv" };
  }
  if (segments.includes("node_modules")) {
    return { forbidden: true, reason: "node_modules" };
  }
  if (isEnvSecretPath(normalized)) {
    return { forbidden: true, reason: "env_file" };
  }
  if (
    extraExcludedPaths.has(normalized) ||
    extraExcludedPaths.has(path.posix.basename(normalized))
  ) {
    return { forbidden: true, reason: "configured_env_file" };
  }
  return { forbidden: false };
}

export function parseWorktreeIncludeLines(content: string): string[] {
  const patterns: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("!")) {
      continue;
    }
    patterns.push(trimmed);
  }
  return patterns;
}

/**
 * Converts a simple `.worktreeinclude` / `.gitignore`-style glob pattern into a RegExp.
 */
function globPatternToRegex(pattern: string): RegExp {
  const cleaned = pattern.replace(/\\/g, "/").replace(/^\//, "").replace(/\/+$/, "");
  const anchored = pattern.includes("/");
  let regexStr = "";
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "*" && cleaned[i + 1] === "*") {
      if (cleaned[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 2;
      } else {
        regexStr += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      regexStr += "[^/]*";
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      continue;
    }
    if (ch && /[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      continue;
    }
    regexStr += ch ?? "";
  }

  if (anchored) {
    return new RegExp(`^${regexStr}(?:/.*)?$`);
  }
  return new RegExp(`(?:^|/)${regexStr}(?:/.*)?$`);
}

function hasGlobMeta(pattern: string): boolean {
  return /[*?[\]]/.test(pattern);
}

async function fileExistsSafe(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function detectPythonUvProject(rootDir: string): Promise<boolean> {
  const [hasPyproject, hasUvLock] = await Promise.all([
    fileExistsSafe(path.join(rootDir, "pyproject.toml")),
    fileExistsSafe(path.join(rootDir, "uv.lock")),
  ]);
  return hasPyproject && hasUvLock;
}

function lockfileToPackageManager(lockfile: SupportedLockfile): PackageManagerKind {
  switch (lockfile) {
    case "pnpm-lock.yaml":
      return "pnpm";
    case "package-lock.json":
      return "npm";
    case "yarn.lock":
      return "yarn";
    case "bun.lock":
    case "bun.lockb":
      return "bun";
  }
}

async function hashOptionalFile(filePath: string): Promise<string | null> {
  try {
    const data = await readFile(filePath);
    return createHash("sha256").update(data).digest("hex");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export interface LockfileComparisonResult {
  readonly matched: boolean;
  readonly presentLockfiles: readonly SupportedLockfile[];
  readonly mismatchedLockfiles: readonly SupportedLockfile[];
  readonly packageManager?: PackageManagerKind;
}

export async function compareLockfileHashes(
  primaryDir: string,
  targetDir: string,
): Promise<LockfileComparisonResult> {
  const presentLockfiles: SupportedLockfile[] = [];
  const mismatchedLockfiles: SupportedLockfile[] = [];

  for (const lockfile of SUPPORTED_LOCKFILES) {
    const [primaryHash, targetHash] = await Promise.all([
      hashOptionalFile(path.join(primaryDir, lockfile)),
      hashOptionalFile(path.join(targetDir, lockfile)),
    ]);

    if (primaryHash === null && targetHash === null) {
      continue;
    }
    presentLockfiles.push(lockfile);
    if (primaryHash !== targetHash) {
      mismatchedLockfiles.push(lockfile);
    }
  }

  const firstPresent = presentLockfiles[0];
  return {
    matched: mismatchedLockfiles.length === 0,
    presentLockfiles,
    mismatchedLockfiles,
    ...(firstPresent ? { packageManager: lockfileToPackageManager(firstPresent) } : {}),
  };
}

export async function inspectNodeModulesBinSymlinks(
  nodeModulesDir: string,
  maxSamples = 5,
): Promise<{ readonly checked: number; readonly broken: readonly string[] }> {
  const binDir = path.join(nodeModulesDir, ".bin");
  let entries: string[];
  try {
    entries = (await readdir(binDir)).sort((a, b) => a.localeCompare(b));
  } catch {
    return { checked: 0, broken: [] };
  }

  let checked = 0;
  const broken: string[] = [];

  for (const entryName of entries) {
    if (checked >= maxSamples) {
      break;
    }
    const fullPath = path.join(binDir, entryName);
    let linkInfo: Stats;
    try {
      linkInfo = await lstat(fullPath);
    } catch {
      continue;
    }
    if (!linkInfo.isSymbolicLink()) {
      continue;
    }
    checked += 1;
    try {
      await stat(fullPath);
    } catch {
      broken.push(entryName);
    }
  }

  return { checked, broken };
}

async function probeLinuxReflinkSupport(params: {
  readonly targetDir: string;
  readonly dev: number;
  readonly commandRunner: BootstrapCommandRunner;
  readonly cache: Map<number, boolean>;
}): Promise<boolean> {
  const cached = params.cache.get(params.dev);
  if (cached !== undefined) {
    return cached;
  }

  const suffix = `${process.pid}-${randomUUID()}`;
  const probeA = path.join(params.targetDir, `.wtlane-reflink-probe-a-${suffix}`);
  const probeB = path.join(params.targetDir, `.wtlane-reflink-probe-b-${suffix}`);

  let supported = false;
  try {
    await writeFile(probeA, "wtlane-reflink-probe\n", { mode: 0o600 });
    await params.commandRunner("cp", ["--reflink=always", probeA, probeB], {
      cwd: params.targetDir,
      timeoutMs: 10_000,
    });
    supported = true;
  } catch {
    supported = false;
  } finally {
    await Promise.all([
      rm(probeA, { force: true }).catch(() => {}),
      rm(probeB, { force: true }).catch(() => {}),
    ]);
  }

  params.cache.set(params.dev, supported);
  return supported;
}

function buildOfflineInstallCommand(packageManager: PackageManagerKind): {
  readonly bin: string;
  readonly args: readonly string[];
} {
  switch (packageManager) {
    case "pnpm":
      return { bin: "pnpm", args: ["install", "--offline", "--frozen-lockfile"] };
    case "yarn":
      return { bin: "yarn", args: ["install", "--offline", "--frozen-lockfile"] };
    case "npm":
      return { bin: "npm", args: ["ci", "--offline"] };
    case "bun":
      return { bin: "bun", args: ["install", "--frozen-lockfile"] };
  }
}

async function checkGitIgnored(
  repoDir: string,
  relPath: string,
  commandRunner: BootstrapCommandRunner,
): Promise<boolean> {
  try {
    await commandRunner("git", ["check-ignore", "-q", "--", relPath], {
      cwd: repoDir,
      timeoutMs: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

async function listGitIgnoredEntries(
  repoDir: string,
  commandRunner: BootstrapCommandRunner,
): Promise<string[]> {
  try {
    const { stdout } = await commandRunner(
      "git",
      ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      {
        cwd: repoDir,
        timeoutMs: 15_000,
      },
    );
    return stdout
      .split("\0")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

function formatForbiddenBootstrapWarning(
  relPath: string,
  reason: string,
  resolvedTargetRel?: string,
): string | null {
  const targetDetail =
    resolvedTargetRel && normalizeRelPosix(resolvedTargetRel) !== normalizeRelPosix(relPath)
      ? ` (resolves to "${normalizeRelPosix(resolvedTargetRel)}")`
      : "";
  if (reason === "python_venv") {
    return `Refused to copy Python virtualenv "${relPath}"${targetDetail}: copying .venv/venv breaks absolute interpreter paths. Use "uv sync --frozen --offline" in [bootstrap].post_create instead.`;
  }
  if (reason === "node_modules") {
    return `Skipped copying "${relPath}"${targetDetail}: node_modules is excluded from file copy and managed by [bootstrap].deps.`;
  }
  if (reason === "env_file" || reason === "configured_env_file") {
    return `Skipped copying "${relPath}"${targetDetail}: .env* and configured base/target env files are excluded to protect Primary-State Fuse.`;
  }
  if (resolvedTargetRel) {
    return `Skipped copying "${relPath}"${targetDetail}: resolved path is excluded from bootstrap copy (${reason}).`;
  }
  return null;
}

async function copyFileOrDirSafely(params: {
  readonly primaryRoot: string;
  readonly targetRoot: string;
  readonly relPath: string;
  readonly extraExcluded: ReadonlySet<string>;
  readonly copiedFiles: string[];
  readonly skippedFiles: string[];
  readonly warnings: string[];
  readonly canonicalPrimaryRoot?: string;
  readonly visitedRealDirs?: Set<string>;
}): Promise<void> {
  const { primaryRoot, targetRoot, relPath, extraExcluded, copiedFiles, skippedFiles, warnings } =
    params;

  const forbidden = checkForbiddenBootstrapPath(relPath, extraExcluded);
  if (forbidden.forbidden) {
    skippedFiles.push(relPath);
    const warning = formatForbiddenBootstrapWarning(relPath, forbidden.reason);
    if (warning) {
      warnings.push(warning);
    }
    return;
  }

  let safeSrc: string;
  let safeDst: string;
  try {
    safeSrc = await resolvePathInsideRoot(primaryRoot, relPath);
    safeDst = await resolvePathInsideRoot(targetRoot, relPath);
  } catch (error) {
    skippedFiles.push(relPath);
    if (error instanceof EnvPathSecurityError) {
      warnings.push(
        `Blocked unsafe bootstrap copy path "${relPath}": ${sanitizeDiagnosticText(error.message)}`,
      );
    }
    return;
  }

  let srcStat: Stats;
  try {
    srcStat = await lstat(safeSrc);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }

  // Re-verify realpath target inside primaryRoot against forbidden rules so intra-repo
  // symlinks (or symlinks nested inside copied directories) cannot bypass .env*/.venv/node_modules rules.
  const canonicalPrimaryRoot = params.canonicalPrimaryRoot ?? (await realpath(primaryRoot));
  let realSrc: string;
  try {
    realSrc = await realpath(safeSrc);
  } catch {
    skippedFiles.push(relPath);
    return;
  }

  const resolvedSrcRel = path.relative(canonicalPrimaryRoot, realSrc);
  if (
    resolvedSrcRel === "" ||
    resolvedSrcRel === "." ||
    resolvedSrcRel === ".." ||
    resolvedSrcRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(resolvedSrcRel)
  ) {
    skippedFiles.push(relPath);
    warnings.push(
      `Blocked unsafe bootstrap copy path "${relPath}": resolved target escapes primary worktree root.`,
    );
    return;
  }

  const realForbidden = checkForbiddenBootstrapPath(resolvedSrcRel, extraExcluded);
  if (realForbidden.forbidden) {
    skippedFiles.push(relPath);
    const warning = formatForbiddenBootstrapWarning(relPath, realForbidden.reason, resolvedSrcRel);
    if (warning) {
      warnings.push(warning);
    }
    return;
  }

  if (srcStat.isSymbolicLink()) {
    const targetStat = await stat(realSrc).catch(() => null);
    if (!targetStat) {
      skippedFiles.push(relPath);
      return;
    }
    srcStat = targetStat;
  }

  if (srcStat.isDirectory()) {
    const visitedRealDirs = params.visitedRealDirs ?? new Set<string>();
    if (visitedRealDirs.has(realSrc)) {
      skippedFiles.push(relPath);
      return;
    }
    visitedRealDirs.add(realSrc);

    const children = (await readdir(realSrc)).sort((a, b) => a.localeCompare(b));
    for (const child of children) {
      const childRel = path.posix.join(normalizeRelPosix(relPath), child);
      await copyFileOrDirSafely({
        primaryRoot,
        targetRoot,
        relPath: childRel,
        extraExcluded,
        copiedFiles,
        skippedFiles,
        warnings,
        canonicalPrimaryRoot,
        visitedRealDirs,
      });
    }
    return;
  }

  if (!srcStat.isFile()) {
    return;
  }

  if (await fileExistsSafe(safeDst)) {
    skippedFiles.push(relPath);
    return;
  }

  await mkdir(path.dirname(safeDst), { recursive: true });
  await copyFile(realSrc, safeDst);
  copiedFiles.push(normalizeRelPosix(relPath));
}

async function expandMatchingFilesInDir(
  primaryRoot: string,
  dirRel: string,
  regex: RegExp,
  out: string[],
): Promise<void> {
  const normalizedDir = normalizeRelPosix(dirRel);
  if (
    normalizedDir === "node_modules" ||
    normalizedDir.startsWith("node_modules/") ||
    isPythonVenvPath(normalizedDir) ||
    normalizedDir === ".git" ||
    normalizedDir === ".wtlane"
  ) {
    return;
  }

  let safeDir: string;
  try {
    safeDir = await resolvePathInsideRoot(primaryRoot, normalizedDir);
  } catch {
    return;
  }

  let entries: string[];
  try {
    entries = (await readdir(safeDir)).sort((a, b) => a.localeCompare(b));
  } catch {
    return;
  }

  for (const name of entries) {
    const childRel = path.posix.join(normalizedDir, name);
    let childStat: Stats;
    try {
      const safeChild = await resolvePathInsideRoot(primaryRoot, childRel);
      childStat = await lstat(safeChild);
    } catch {
      continue;
    }

    if (childStat.isDirectory()) {
      await expandMatchingFilesInDir(primaryRoot, childRel, regex, out);
    } else if (childStat.isFile() && regex.test(childRel)) {
      out.push(childRel);
    }
  }
}

export async function executeTrustedBootstrapHook(params: {
  readonly step: "post_create" | "post_up" | "pre_down";
  readonly command: string;
  readonly worktree: WorktreeInfo;
  readonly config: WtlaneConfig;
  readonly configSource: ConfigSource;
  readonly configPath: string | null;
  readonly repoKey: string;
  readonly env: NodeJS.ProcessEnv;
  readonly registryOptions?: RegistryOptions;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly lifecycleRunner?: LifecycleCommandRunner;
}): Promise<{ readonly execution: BootstrapHookExecution; readonly warnings: readonly string[] }> {
  const warnings: string[] = [];
  const trust = await evaluateRepoTrust({
    config: params.config,
    configSource: params.configSource,
    configPath: params.configPath,
    repoKey: params.repoKey,
    worktree: params.worktree,
    stateOptions: params.registryOptions,
    configPathOptions: {
      env: params.registryOptions?.env ?? params.env,
      homeDir: params.homeDir ?? params.registryOptions?.homeDir,
      configDir: params.configDir,
    },
  });

  if (!trust.allowed) {
    const reason =
      trust.status === "changed"
        ? `Repository hook bootstrap.${params.step} changed since last approval. ${TRUST_APPROVAL_HINT}.`
        : `Skipped untrusted repository hook bootstrap.${params.step}. ${TRUST_APPROVAL_HINT}.`;
    warnings.push(reason);
    return {
      execution: {
        step: params.step,
        command: sanitizeDiagnosticText(params.command),
        executed: false,
        skippedReason: trust.status,
      },
      warnings,
    };
  }

  const runner = params.lifecycleRunner ?? defaultLifecycleCommandRunner;
  const startedAt = Date.now();
  const res = await runner({
    command: params.command,
    cwd: params.worktree.path,
    env: stripDirectiveEnv(params.env),
  });
  const durationMs = Math.max(0, Date.now() - startedAt);

  if (res.exitCode !== 0) {
    const stderr = sanitizeDiagnosticText(res.stderr).trim();
    const stdout = sanitizeDiagnosticText(res.stdout).trim();
    const detail = stderr || stdout || `exit code ${res.exitCode}`;
    throw new Error(
      `Bootstrap hook "${params.step}" (${JSON.stringify(sanitizeDiagnosticText(params.command))}) failed with exit code ${res.exitCode}: ${detail}`,
    );
  }

  return {
    execution: {
      step: params.step,
      command: sanitizeDiagnosticText(params.command),
      executed: true,
      durationMs,
    },
    warnings,
  };
}

export async function runBootstrap(options: RunBootstrapOptions = {}): Promise<BootstrapResult> {
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const commandRunner = options.commandRunner ?? defaultCommandRunner;
  const statFn = options.statFn ?? stat;
  const platform = options.platform ?? process.platform;
  const reflinkCache = options.reflinkCache ?? defaultReflinkCache;

  const worktree = options.worktree ?? (await detectWorktree(options.worktreePath));
  let config: WtlaneConfig;
  let configSource: ConfigSource;
  let resolvedConfigPath: string | null;
  let repoKey: string;

  if (options.config && options.configSource && options.repoKey) {
    config = options.config;
    configSource = options.configSource;
    resolvedConfigPath = options.resolvedConfigPath ?? null;
    repoKey = options.repoKey;
  } else {
    const resolved = await resolveEffectiveConfig(worktree, {
      configPath: options.configPath,
      configDir: options.configDir,
      homeDir: options.homeDir,
      env: hostEnv,
    });
    config = resolved.config;
    configSource = resolved.configSource;
    resolvedConfigPath = resolved.configPath;
    repoKey = resolved.repoKey;
  }

  const bootstrapCfg = config.bootstrap ?? {
    respect_worktreeinclude: true,
    copy_files: [],
    deps: "cow" as const,
  };

  // Iron law 1: Primary worktree is permanently skipped.
  if (worktree.isPrimary) {
    return {
      worktree,
      status: "skipped",
      skippedReason: "primary_worktree",
      copiedFiles: [],
      skippedFiles: [],
      deps: { mode: bootstrapCfg.deps, action: "skipped_off" },
      bootstrappedAt: null,
      warnings: [],
    };
  }

  // Iron law 2: First-time only unless `--force` is passed.
  let existingBootstrappedAt = options.existingBootstrappedAt;
  if (existingBootstrappedAt === undefined) {
    const registry = await readRegistry(registryOptions);
    existingBootstrappedAt = registry.workspaces[worktree.workspaceId]?.bootstrapped_at;
  }

  if (!options.force && existingBootstrappedAt) {
    return {
      worktree,
      status: "skipped",
      skippedReason: "already_bootstrapped",
      copiedFiles: [],
      skippedFiles: [],
      deps: { mode: bootstrapCfg.deps, action: "skipped_already_exists" },
      bootstrappedAt: existingBootstrappedAt,
      warnings: [],
    };
  }

  const warnings: string[] = [];
  const copiedFiles: string[] = [];
  const skippedFiles: string[] = [];

  if (isWsl9pPath(worktree.path) || isWsl9pPath(worktree.primaryWorktreePath)) {
    warnings.push(
      `WSL2 Windows mount (${worktree.path}) detected under /mnt/<drive>/: 9P filesystem I/O is significantly slower and does not support CoW reflinks. Move your repository to the Linux native filesystem (e.g. ~/projects/) for best performance.`,
    );
  }

  // Build mandatory exclusion set (base_files, target, .env.wtlane, plus isolated SQLite targets
  // so concurrent DAG bootstrap copying never collides with SqliteDriver provisioning).
  const extraExcluded = new Set<string>([".env.wtlane"]);
  for (const baseFile of config.env.base_files) {
    extraExcluded.add(normalizeRelPosix(baseFile));
  }
  if (config.env.target) {
    extraExcluded.add(normalizeRelPosix(config.env.target));
  }
  for (const stateCfg of Object.values(config.state)) {
    if (stateCfg.driver === "sqlite" && stateCfg.target) {
      const normalizedTarget = normalizeRelPosix(stateCfg.target);
      extraExcluded.add(normalizedTarget);
      extraExcluded.add(`${normalizedTarget}-wal`);
      extraExcluded.add(`${normalizedTarget}-shm`);
      extraExcluded.add(`${normalizedTarget}-journal`);
    }
  }

  // Step 1: Copy ignored files from `.worktreeinclude` (only files matched by `git check-ignore`)
  const candidateRelPaths = new Set<string>();

  if (bootstrapCfg.respect_worktreeinclude) {
    let includeContent: string | null = null;
    try {
      const includePath = await resolvePathInsideRoot(
        worktree.primaryWorktreePath,
        ".worktreeinclude",
      );
      includeContent = await readFile(includePath, "utf8");
    } catch {
      includeContent = null;
    }

    if (includeContent !== null) {
      const patterns = parseWorktreeIncludeLines(includeContent);
      let ignoredEntries: string[] | null = null;

      for (const pattern of patterns) {
        if (isPythonVenvPath(pattern)) {
          skippedFiles.push(pattern);
          warnings.push(
            `Refused to copy Python virtualenv "${pattern}" from .worktreeinclude: copying .venv/venv breaks absolute interpreter paths. Use "uv sync --frozen --offline" in [bootstrap].post_create instead.`,
          );
          continue;
        }

        if (!hasGlobMeta(pattern)) {
          const normalized = normalizeRelPosix(pattern);
          const forbidden = checkForbiddenBootstrapPath(normalized, extraExcluded);
          if (forbidden.forbidden) {
            skippedFiles.push(normalized);
            const warning = formatForbiddenBootstrapWarning(normalized, forbidden.reason);
            if (warning) {
              warnings.push(warning);
            }
            continue;
          }

          let safeSrc: string;
          try {
            safeSrc = await resolvePathInsideRoot(worktree.primaryWorktreePath, normalized);
          } catch (error) {
            skippedFiles.push(normalized);
            if (error instanceof EnvPathSecurityError) {
              warnings.push(
                `Blocked unsafe .worktreeinclude path "${normalized}": ${sanitizeDiagnosticText(error.message)}`,
              );
            }
            continue;
          }

          if (await fileExistsSafe(safeSrc)) {
            const ignored = await checkGitIgnored(
              worktree.primaryWorktreePath,
              normalized,
              commandRunner,
            );
            if (ignored) {
              candidateRelPaths.add(normalized);
            } else {
              skippedFiles.push(normalized);
            }
          }
          continue;
        }

        // Glob pattern: match against git-ignored entries
        if (ignoredEntries === null) {
          ignoredEntries = await listGitIgnoredEntries(worktree.primaryWorktreePath, commandRunner);
        }
        const regex = globPatternToRegex(pattern);
        for (const ignoredEntry of ignoredEntries) {
          const cleanEntry = normalizeRelPosix(ignoredEntry);
          if (regex.test(cleanEntry)) {
            candidateRelPaths.add(cleanEntry);
          } else if (ignoredEntry.endsWith("/")) {
            const nestedMatches: string[] = [];
            await expandMatchingFilesInDir(
              worktree.primaryWorktreePath,
              cleanEntry,
              regex,
              nestedMatches,
            );
            for (const matchRel of nestedMatches) {
              if (await checkGitIgnored(worktree.primaryWorktreePath, matchRel, commandRunner)) {
                candidateRelPaths.add(matchRel);
              }
            }
          }
        }
      }
    }
  }

  // Step 2: Explicit `[bootstrap].copy_files`
  for (const rawCopyPath of bootstrapCfg.copy_files) {
    candidateRelPaths.add(rawCopyPath);
  }

  for (const relPath of Array.from(candidateRelPaths).sort((a, b) => a.localeCompare(b))) {
    await copyFileOrDirSafely({
      primaryRoot: worktree.primaryWorktreePath,
      targetRoot: worktree.path,
      relPath,
      extraExcluded,
      copiedFiles,
      skippedFiles,
      warnings,
    });
  }

  // Python uv recommendation (never copy .venv)
  if (await detectPythonUvProject(worktree.path)) {
    warnings.push(
      'Detected pyproject.toml + uv.lock: Python virtualenvs (.venv) are never CoW-copied. Recommended: configure [bootstrap] post_create = "uv sync --frozen --offline".',
    );
  }

  // Step 3: Dependency Cold-Start (`deps: "off" | "cow" | "auto"`)
  const depsResult = await runBootstrapDeps({
    mode: bootstrapCfg.deps,
    primaryWorktreePath: worktree.primaryWorktreePath,
    worktreePath: worktree.path,
    platform,
    commandRunner,
    statFn,
    reflinkCache,
    env: stripDirectiveEnv(options.hookEnv ?? hostEnv),
    warnings,
  });

  // Step 4: Trusted `post_create` hook (skipped when running Phase A of `runUp` DAG).
  let postCreate: BootstrapHookExecution | undefined;
  if (!options.phaseAOnly && bootstrapCfg.post_create) {
    const hookRes = await executeTrustedBootstrapHook({
      step: "post_create",
      command: bootstrapCfg.post_create,
      worktree,
      config,
      configSource,
      configPath: resolvedConfigPath,
      repoKey,
      env: stripDirectiveEnv(options.hookEnv ?? hostEnv),
      registryOptions,
      configDir: options.configDir,
      homeDir: options.homeDir,
      lifecycleRunner: options.lifecycleRunner,
    });
    postCreate = hookRes.execution;
    warnings.push(...hookRes.warnings);
  }

  // P2-2: If `post_create` was skipped because repo hooks are untrusted/changed, do NOT mark
  // `bootstrapped_at` complete so running `wtlane trust` followed by `wtlane up`/`wtlane bootstrap`
  // naturally runs `post_create` without needing `--force`.
  const postCreateBlockedByTrust = Boolean(
    postCreate &&
      !postCreate.executed &&
      (postCreate.skippedReason === "untrusted" || postCreate.skippedReason === "changed"),
  );
  const bootstrappedAt = postCreateBlockedByTrust ? null : new Date().toISOString();

  if (!options.skipRegistryWrite && bootstrappedAt !== null) {
    await updateRegistry((current) => {
      const existing = current.workspaces[worktree.workspaceId];
      if (!existing) {
        return current;
      }
      return {
        ...current,
        workspaces: {
          ...current.workspaces,
          [worktree.workspaceId]: {
            ...existing,
            bootstrapped_at: bootstrappedAt,
            updated_at: bootstrappedAt,
          },
        },
        updated_at: bootstrappedAt,
      };
    }, registryOptions);
  }

  return {
    worktree,
    status: "completed",
    copiedFiles,
    skippedFiles,
    deps: depsResult,
    ...(postCreate ? { postCreate } : {}),
    bootstrappedAt,
    warnings,
  };
}

async function runBootstrapDeps(params: {
  readonly mode: "off" | "cow" | "auto";
  readonly primaryWorktreePath: string;
  readonly worktreePath: string;
  readonly platform: NodeJS.Platform;
  readonly commandRunner: BootstrapCommandRunner;
  readonly statFn: (filePath: string) => Promise<Pick<Stats, "dev" | "isDirectory" | "isFile">>;
  readonly reflinkCache: Map<number, boolean>;
  readonly env: NodeJS.ProcessEnv;
  readonly warnings: string[];
}): Promise<BootstrapDepsResult> {
  const {
    mode,
    primaryWorktreePath,
    worktreePath,
    platform,
    commandRunner,
    statFn,
    reflinkCache,
    env,
    warnings,
  } = params;

  if (mode === "off") {
    return { mode, action: "skipped_off" };
  }

  const primaryNodeModules = path.join(primaryWorktreePath, "node_modules");
  const targetNodeModules = path.join(worktreePath, "node_modules");

  if (await fileExistsSafe(targetNodeModules)) {
    return { mode, action: "skipped_already_exists" };
  }

  const lockCheck = await compareLockfileHashes(primaryWorktreePath, worktreePath);

  const tryOfflineInstall = async (
    fallbackReason:
      | "skipped_lockfile_mismatch"
      | "skipped_unsupported_fs"
      | "skipped_different_volume",
  ): Promise<BootstrapDepsResult> => {
    if (mode !== "auto" || !lockCheck.packageManager) {
      return {
        mode,
        action: fallbackReason,
        ...(lockCheck.packageManager ? { packageManager: lockCheck.packageManager } : {}),
      };
    }

    const cmd = buildOfflineInstallCommand(lockCheck.packageManager);
    try {
      await commandRunner(cmd.bin, cmd.args, {
        cwd: worktreePath,
        env,
        timeoutMs: 180_000,
      });
      return {
        mode,
        action: "offline_installed",
        packageManager: lockCheck.packageManager,
      };
    } catch (error) {
      warnings.push(
        `Offline dependency install (${cmd.bin} ${cmd.args.join(" ")}) failed: ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
      return {
        mode,
        action: "failed",
        packageManager: lockCheck.packageManager,
      };
    }
  };

  // Check if primary node_modules exists
  let srcStat: Pick<Stats, "dev" | "isDirectory" | "isFile">;
  try {
    srcStat = await statFn(primaryNodeModules);
    if (!srcStat.isDirectory()) {
      return { mode, action: "skipped_no_source" };
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      if (mode === "auto" && lockCheck.packageManager) {
        return tryOfflineInstall("skipped_unsupported_fs");
      }
      return { mode, action: "skipped_no_source" };
    }
    throw error;
  }

  // Lockfile SHA-256 pre-check: NEVER CoW stale node_modules when lockfiles diverge!
  if (!lockCheck.matched) {
    warnings.push(
      `Lockfile SHA-256 mismatch (${lockCheck.mismatchedLockfiles.join(", ")}) between primary and linked worktree: skipping CoW clone of node_modules to prevent stale dependencies.${
        mode === "auto"
          ? " Falling back to offline package manager install."
          : ' Run your package manager install or set [bootstrap].deps = "auto".'
      }`,
    );
    return tryOfflineInstall("skipped_lockfile_mismatch");
  }

  const dstParentStat = await statFn(worktreePath);

  if (platform === "darwin") {
    // macOS APFS: verify same volume (stat.dev) so `cp -c` never silently falls back to byte copy!
    if (srcStat.dev !== dstParentStat.dev) {
      warnings.push(
        `Skipped node_modules CoW clone: primary worktree and linked worktree are on different volumes (dev ${srcStat.dev} vs ${dstParentStat.dev}); refusing byte-by-byte physical copy.`,
      );
      return tryOfflineInstall("skipped_different_volume");
    }

    const tmpDst = path.join(
      worktreePath,
      `.node_modules.wtlane-cow-${process.pid}-${randomUUID()}`,
    );
    try {
      await commandRunner("cp", ["-cRP", primaryNodeModules, tmpDst], {
        cwd: worktreePath,
        timeoutMs: 120_000,
      });
      await rename(tmpDst, targetNodeModules);
    } catch (error) {
      await rm(tmpDst, { recursive: true, force: true }).catch(() => {});
      warnings.push(
        `APFS CoW clone of node_modules failed (cleaned up staging directory): ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
      return tryOfflineInstall("skipped_unsupported_fs");
    }
  } else if (platform === "linux") {
    // P2-4: Cross-volume pre-check before reflink probing (reflinks require same filesystem).
    if (srcStat.dev !== dstParentStat.dev) {
      warnings.push(
        `Skipped node_modules CoW clone: primary worktree and linked worktree are on different volumes (dev ${srcStat.dev} vs ${dstParentStat.dev}); refusing byte-by-byte physical copy.`,
      );
      return tryOfflineInstall("skipped_different_volume");
    }

    const reflinkSupported = await probeLinuxReflinkSupport({
      targetDir: worktreePath,
      dev: dstParentStat.dev,
      commandRunner,
      cache: reflinkCache,
    });

    if (!reflinkSupported) {
      warnings.push(
        'Skipped node_modules CoW clone: target filesystem does not support reflinks (e.g. ext4/WSL2). Set [bootstrap].deps = "auto" for offline package manager install.',
      );
      return tryOfflineInstall("skipped_unsupported_fs");
    }

    const tmpDst = path.join(
      worktreePath,
      `.node_modules.wtlane-cow-${process.pid}-${randomUUID()}`,
    );
    try {
      await commandRunner("cp", ["--reflink=always", "-a", primaryNodeModules, tmpDst], {
        cwd: worktreePath,
        timeoutMs: 120_000,
      });
      await rename(tmpDst, targetNodeModules);
    } catch (error) {
      await rm(tmpDst, { recursive: true, force: true }).catch(() => {});
      warnings.push(
        `Linux reflink CoW clone of node_modules failed (cleaned up staging directory): ${sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
      return tryOfflineInstall("skipped_unsupported_fs");
    }
  } else {
    warnings.push(
      `Skipped node_modules CoW clone: CoW reflink cloning is unsupported on platform "${platform}".`,
    );
    return tryOfflineInstall("skipped_unsupported_fs");
  }

  // Post-CoW `.bin` symlink reachability spot-check (up to 5 symlinks)
  const binCheck = await inspectNodeModulesBinSymlinks(targetNodeModules, 5);
  if (binCheck.broken.length > 0) {
    warnings.push(
      `Post-CoW spot-check detected ${binCheck.broken.length} broken symlink(s) in node_modules/.bin (${binCheck.broken.join(", ")}). Consider running an offline reinstall or setting [bootstrap].deps = "auto".`,
    );
  }

  return {
    mode,
    action: "cow_cloned",
    ...(lockCheck.packageManager ? { packageManager: lockCheck.packageManager } : {}),
    binSymlinksChecked: binCheck.checked,
    brokenBinSymlinks: binCheck.broken,
  };
}
