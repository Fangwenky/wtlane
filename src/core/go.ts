import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CliError } from "../cli/output.js";
import { writeDirectiveTarget } from "../cli/shell-init.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import {
  ensureStateDir,
  resolveGlobalConfigPath,
  resolveLastLanePath,
  type StatePathOptions,
} from "../utils/xdg.js";
import { runUp, type UpOptions, type UpResult } from "./orchestrator.js";
import type { RegistryOptions } from "./registry.js";
import {
  canonicalizePath,
  detectWorktree,
  GitWorktreeError,
  listGitWorktrees,
  MAX_SLUG_LENGTH,
  toDnsSafeSlug,
  type WorktreeInfo,
} from "./worktree.js";

const execFileAsync = promisify(execFile);

const MAX_BRANCH_LENGTH = 200;
const INVALID_GIT_REF_CHAR_PATTERN = /[~^:?*[\\\s]/;

export type GoProgressStep = "worktree" | "deps" | "db" | "ports";
export type GoProgressStatus = "running" | "done" | "failed" | "skipped";

export type GoProgressCallback = (step: GoProgressStep, status: GoProgressStatus) => void;

export interface LastLaneRepoRecord {
  readonly current: string;
  readonly previous?: string;
  readonly updated_at: string;
}

export interface LastLaneHistory {
  readonly version: 1;
  readonly repos: Readonly<Record<string, LastLaneRepoRecord>>;
}

export interface GoOptions {
  readonly target: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly registry?: RegistryOptions;
  readonly configPath?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly noUp?: boolean;
  readonly noProxy?: boolean;
  readonly skipBootstrap?: boolean;
  readonly nonInteractive?: boolean;
  readonly unsafeAllowPrimaryState?: boolean;
  readonly onProgress?: GoProgressCallback;
  readonly upRunner?: (options: UpOptions) => Promise<UpResult>;
}

export interface GoResult {
  readonly branch: string;
  readonly worktreePath: string;
  readonly primaryWorktreePath: string;
  readonly slug: string;
  readonly createdWorktree: boolean;
  readonly switchedToPrevious: boolean;
  readonly upSkipped: boolean;
  readonly upResult: UpResult | null;
  readonly directiveWritten: boolean;
  readonly durationMs: number;
  readonly warnings: readonly string[];
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Strictly validates a git branch name for `wtlane go <branch>` to prevent
 * flag injection (`-evil`), path traversal (`..`), control chars, and invalid
 * git refnames (`HEAD`, `@`, `foo.lock`, etc.).
 */
export function validateLaneBranchName(rawBranch: string): string {
  const branch = rawBranch;
  if (!branch || branch.length === 0) {
    throw new CliError("INVALID_BRANCH_NAME", "Branch name must not be empty.");
  }
  if (branch.length > MAX_BRANCH_LENGTH) {
    throw new CliError(
      "INVALID_BRANCH_NAME",
      `Branch name exceeds maximum length (${MAX_BRANCH_LENGTH} characters).`,
    );
  }
  if (hasControlChars(branch)) {
    throw new CliError(
      "INVALID_BRANCH_NAME",
      "Branch name must not contain NUL or ASCII control characters.",
    );
  }
  if (branch.startsWith("-")) {
    throw new CliError(
      "INVALID_BRANCH_NAME",
      `Invalid branch name "${branch}": branch names must not start with "-".`,
    );
  }
  if (branch === "HEAD" || branch === "@") {
    throw new CliError(
      "INVALID_BRANCH_NAME",
      `Invalid branch name "${branch}": reserved git ref name is not allowed.`,
    );
  }
  if (
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("//") ||
    INVALID_GIT_REF_CHAR_PATTERN.test(branch) ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".")
  ) {
    throw new CliError(
      "INVALID_BRANCH_NAME",
      `Invalid git branch name "${branch}": contains disallowed characters or sequences.`,
    );
  }

  const segments = branch.split("/");
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      seg.startsWith(".") ||
      seg.endsWith(".lock")
    ) {
      throw new CliError(
        "INVALID_BRANCH_NAME",
        `Invalid git branch name "${branch}": path segment "${seg}" is not a valid git ref component.`,
      );
    }
  }

  return branch;
}

function isStrictChildPath(parentRealDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentRealDir, candidatePath);
  return (
    rel.length > 0 &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Derives a safe sibling worktree directory under `<primaryParent>/<repoName>.lanes/<leaf>`
 * (or custom `[lanes].dir_template`), strictly preventing path traversal and symlink escape.
 */
export async function deriveSafeLanePath(options: {
  readonly primaryWorktreePath: string;
  readonly leafSlug: string;
  readonly dirTemplate?: string;
}): Promise<{ readonly lanesDir: string; readonly targetPath: string }> {
  const canonicalPrimary = await canonicalizePath(options.primaryWorktreePath);
  const primaryParent = await canonicalizePath(path.dirname(canonicalPrimary));
  const rawRepoName = path.basename(canonicalPrimary);
  const safeRepoName =
    rawRepoName
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^\.+|\.+$/g, "")
      .slice(0, 64) || "repo";
  const safeLeaf = toDnsSafeSlug(options.leafSlug, MAX_SLUG_LENGTH);

  let lanesDir: string;
  let targetPath: string;

  if (options.dirTemplate && options.dirTemplate.trim().length > 0) {
    const template = options.dirTemplate.trim();
    if (hasControlChars(template)) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        "Configured [lanes].dir_template contains control characters.",
      );
    }
    const expanded = template.replaceAll("{{repo}}", safeRepoName).replaceAll("{{slug}}", safeLeaf);
    if (hasControlChars(expanded)) {
      throw new CliError("PATH_SECURITY_ERROR", "Expanded lane path contains control characters.");
    }
    const resolvedTarget = path.resolve(primaryParent, expanded);
    if (!isStrictChildPath(primaryParent, resolvedTarget)) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lane path "${resolvedTarget}": escapes repository parent directory "${primaryParent}".`,
      );
    }
    targetPath = resolvedTarget;
    lanesDir = path.dirname(resolvedTarget);
  } else {
    lanesDir = path.resolve(primaryParent, `${safeRepoName}.lanes`);
    targetPath = path.resolve(lanesDir, safeLeaf);
  }

  // Verify lanesDir does not traverse outside primaryParent and is not a symlink.
  if (lanesDir !== primaryParent && !isStrictChildPath(primaryParent, lanesDir)) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing lanes directory "${lanesDir}": escapes repository parent "${primaryParent}".`,
    );
  }

  try {
    const lanesStat = await lstat(lanesDir);
    if (lanesStat.isSymbolicLink()) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lanes directory "${lanesDir}": symbolic links are not allowed.`,
      );
    }
    if (!lanesStat.isDirectory()) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lanes directory "${lanesDir}": path exists and is not a directory.`,
      );
    }
    const realLanesDir = await realpath(lanesDir);
    if (realLanesDir !== primaryParent && !isStrictChildPath(primaryParent, realLanesDir)) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lanes directory "${lanesDir}": resolves to "${realLanesDir}" outside "${primaryParent}".`,
      );
    }
    lanesDir = realLanesDir;
    targetPath = path.resolve(lanesDir, path.basename(targetPath));
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  if (!isStrictChildPath(lanesDir, targetPath) || path.dirname(targetPath) !== lanesDir) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing lane target "${targetPath}": escapes lanes directory "${lanesDir}".`,
    );
  }

  try {
    const targetStat = await lstat(targetPath);
    if (targetStat.isSymbolicLink()) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lane target "${targetPath}": symbolic links are not allowed.`,
      );
    }
    const realTarget = await realpath(targetPath);
    if (path.dirname(realTarget) !== lanesDir) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lane target "${targetPath}": resolves to "${realTarget}" outside "${lanesDir}".`,
      );
    }
    targetPath = realTarget;
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  return { lanesDir, targetPath };
}

/**
 * Reads per-repository last-lane switch history from `$WTLANE_STATE_DIR/last-lane.json`.
 */
export async function readLastLaneHistory(
  options: StatePathOptions = {},
): Promise<LastLaneHistory> {
  const filePath = resolveLastLanePath(options);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      repos?: Record<string, { current?: unknown; previous?: unknown; updated_at?: unknown }>;
    };
    if (parsed && parsed.version === 1 && parsed.repos && typeof parsed.repos === "object") {
      const repos: Record<string, LastLaneRepoRecord> = {};
      for (const [repoKey, rec] of Object.entries(parsed.repos)) {
        if (rec && typeof rec.current === "string" && rec.current.length > 0) {
          repos[repoKey] = {
            current: rec.current,
            ...(typeof rec.previous === "string" && rec.previous.length > 0
              ? { previous: rec.previous }
              : {}),
            updated_at:
              typeof rec.updated_at === "string" ? rec.updated_at : new Date().toISOString(),
          };
        }
      }
      return { version: 1, repos };
    }
  } catch {
    // Missing or unreadable last-lane history: start empty.
  }
  return { version: 1, repos: {} };
}

/**
 * Records a lane transition (`fromPath -> toPath`) in `$WTLANE_STATE_DIR/last-lane.json`.
 */
export async function recordLaneSwitch(
  gitCommonDir: string,
  fromPath: string,
  toPath: string,
  options: StatePathOptions = {},
): Promise<void> {
  const [realCommon, realFrom, realTo] = await Promise.all([
    canonicalizePath(gitCommonDir),
    canonicalizePath(fromPath),
    canonicalizePath(toPath),
  ]);
  const history = await readLastLaneHistory(options);
  const existing = history.repos[realCommon];
  const nextPrevious =
    realFrom !== realTo ? realFrom : existing?.previous !== realTo ? existing?.previous : undefined;

  const nextHistory: LastLaneHistory = {
    version: 1,
    repos: {
      ...history.repos,
      [realCommon]: {
        current: realTo,
        ...(nextPrevious ? { previous: nextPrevious } : {}),
        updated_at: new Date().toISOString(),
      },
    },
  };

  await ensureStateDir(path.dirname(resolveLastLanePath(options)));
  await writeFileAtomic(resolveLastLanePath(options), `${JSON.stringify(nextHistory, null, 2)}\n`, {
    mode: 0o600,
  });
}

async function execGit(
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      env: env ?? process.env,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error
        ? String((error as { stderr: unknown }).stderr).trim()
        : "";
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/i.test(stderr) || /not a git repository/i.test(message)) {
      throw new GitWorktreeError(
        "NOT_A_GIT_REPO",
        `Directory "${cwd}" is not inside a git repository`,
      );
    }
    throw new GitWorktreeError(
      "GIT_ERROR",
      stderr
        ? `git ${args.join(" ")} failed: ${stderr}`
        : `git ${args.join(" ")} failed: ${message}`,
    );
  }
}

async function gitRefExists(ref: string, cwd: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync("git", ["show-ref", "--verify", "--quiet", ref], {
      cwd,
      env: env ?? process.env,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure non-shell tokenizer for a single-argument `-x "pnpm dev"` invocation.
 * Never executes a shell or expands variables/metacharacters — only splits
 * whitespace and basic matching single/double quotes into an argv array.
 */
function tokenizeCommandStringSafely(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (hasToken || current.length > 0) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    throw new CliError("INVALID_ARGUMENT", "Unterminated quote in -x command.");
  }
  if (hasToken || current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parses `-x <cmd...>` tokens into `{ command, args }` suitable for direct
 * `spawn(command, args, { shell: false })` — NEVER invokes a shell.
 */
export function parseGoExecTokens(rawTokens: readonly string[]): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const trimmedTokens = rawTokens[0] === "--" ? rawTokens.slice(1) : [...rawTokens];
  if (trimmedTokens.length === 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "Missing command after -x/--exec. Usage: wtlane go <branch> -x <cmd...>",
    );
  }

  let finalTokens: string[];
  if (trimmedTokens.length === 1) {
    const single = (trimmedTokens[0] ?? "").trim();
    if (!single) {
      throw new CliError("INVALID_ARGUMENT", "Command after -x/--exec must not be empty.");
    }
    if (/\s/.test(single) && !existsSync(single)) {
      finalTokens = tokenizeCommandStringSafely(single);
    } else {
      finalTokens = [single];
    }
  } else {
    finalTokens = [...trimmedTokens];
  }

  const [command, ...args] = finalTokens;
  if (!command || command.length === 0 || hasControlChars(command)) {
    throw new CliError("INVALID_ARGUMENT", "Invalid executable name after -x/--exec.");
  }

  return { command, args };
}

/**
 * Spawns a command directly via `spawn(bin, args, { shell: false })` in the
 * target lane directory with isolated environment variables (zero shell injection).
 */
export function spawnDirectNoShell(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
      shell: false,
    });
    child.on("error", (err) => {
      reject(
        new CliError("EXEC_SPAWN_FAILED", `Failed to launch "${options.command}": ${err.message}`),
      );
    });
    child.on("close", (code, signal) => {
      if (signal) {
        resolve(128);
      } else {
        resolve(code ?? 0);
      }
    });
  });
}

function formatElapsedDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.max(1, Math.round(durationMs))}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function summarizeDbResources(upResult: UpResult | null): string | null {
  if (!upResult) {
    return null;
  }
  const entries = Object.entries(upResult.resources);
  if (entries.length === 0) {
    return null;
  }
  const parts: string[] = [];
  for (const [, meta] of entries) {
    const kind = meta.kind ?? meta.driver ?? "state";
    if (kind === "postgres") {
      const target = meta.schema
        ? `${meta.database ?? ""}/${meta.schema}`
        : (meta.database ?? meta.name ?? "");
      parts.push(`postgres ${target} · isolated`.trim());
    } else if (kind === "sqlite") {
      parts.push("sqlite · isolated");
    } else if (kind === "redis") {
      const dbIdx = meta.db ?? meta.db_index;
      parts.push(`redis db${dbIdx ?? "?"} · isolated`);
    } else {
      parts.push(`${kind} ${meta.project_name ?? meta.name ?? ""} · isolated`.trim());
    }
  }
  return parts.join(" · ");
}

/**
 * Formats the restrained 4–6 line completion receipt for `wtlane go` (Designer spec §12).
 * Zero emoji, zero exclamation marks, real measured duration only.
 */
export function formatGoReceipt(
  result: GoResult,
  options: { readonly color?: boolean; readonly execDisplay?: string } = {},
): string {
  const color = Boolean(options.color);
  const okGlyph = color ? "\x1b[32m✓\x1b[0m" : "ok";
  const dim = (text: string): string => (color ? `\x1b[2m${text}\x1b[0m` : text);
  const underline = (text: string): string => (color ? `\x1b[4m${text}\x1b[0m` : text);
  const bold = (text: string): string => (color ? `\x1b[1m${text}\x1b[0m` : text);

  const lines: string[] = [];
  lines.push(
    `${okGlyph} ${bold(result.slug)} ready in ${formatElapsedDuration(result.durationMs)}`,
  );

  const routeEntries = result.upResult ? Object.values(result.upResult.routes) : [];
  const primaryRoute =
    routeEntries.find((r) => r.name === "web" || r.service === "web") ?? routeEntries[0];
  if (primaryRoute) {
    lines.push(`  ${dim("url  ")}  ${underline(primaryRoute.url)}`);
  }

  const dbSummary = summarizeDbResources(result.upResult);
  if (dbSummary) {
    lines.push(`  ${dim("db   ")}  ${dbSummary}`);
  }

  const portEntries = result.upResult ? Object.entries(result.upResult.ports) : [];
  if (portEntries.length > 0) {
    const portText = portEntries.map(([k, v]) => `${k} ${v}`).join(" · ");
    lines.push(`  ${dim("ports")}  ${portText}`);
  }

  if (options.execDisplay) {
    lines.push(`  ${dim("next ")}  opening ${options.execDisplay} in ${result.worktreePath}`);
  } else {
    lines.push(`  ${dim("next ")}  wtlane run <cmd>`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Single primary entry point `wtlane go <branch|->`:
 * creates or switches to the branch's isolated worktree lane, runs idempotent
 * `wtlane up`, updates `last-lane.json`, and writes `WTLANE_DIRECTIVE_FILE`.
 */
export async function runGo(options: GoOptions): Promise<GoResult> {
  const startedAt = Date.now();
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const registryOpts: RegistryOptions = {
    env,
    ...options.registry,
  };
  const stateOpts: StatePathOptions = {
    env,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(registryOpts.stateDir ? { stateDir: registryOpts.stateDir } : {}),
  };

  const currentWorktree: WorktreeInfo = await detectWorktree(cwd);
  const isSwitchPrevious = options.target.trim() === "-";

  let targetBranch: string;
  let targetWorktreePath: string;
  let createdWorktree = false;

  options.onProgress?.("worktree", "running");

  if (isSwitchPrevious) {
    const history = await readLastLaneHistory(stateOpts);
    const repoRec = history.repos[currentWorktree.gitCommonDir];
    const candidatePath =
      repoRec?.current === currentWorktree.path
        ? repoRec.previous
        : (repoRec?.current ?? repoRec?.previous);

    if (!candidatePath) {
      options.onProgress?.("worktree", "failed");
      throw new CliError(
        "NO_PREVIOUS_LANE",
        'No previous lane recorded for this repository yet. Run "wtlane go <branch>" first.',
      );
    }

    const canonicalCandidate = await canonicalizePath(candidatePath);
    const worktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
    const matched = worktrees.find((wt) => wt.path === canonicalCandidate && !wt.bare);
    if (!matched) {
      options.onProgress?.("worktree", "failed");
      throw new CliError(
        "NO_PREVIOUS_LANE",
        `Previous lane "${canonicalCandidate}" no longer exists as a git worktree.`,
      );
    }

    targetWorktreePath = matched.path;
    targetBranch = matched.branch ?? matched.head?.slice(0, 7) ?? path.basename(matched.path);
    options.onProgress?.("worktree", "done");
  } else {
    targetBranch = validateLaneBranchName(options.target);
    const worktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
    const existingByBranch = worktrees.find((wt) => wt.branch === targetBranch && !wt.bare);

    if (existingByBranch) {
      targetWorktreePath = existingByBranch.path;
      options.onProgress?.("worktree", "done");
    } else {
      const globalCfg = await loadGlobalConfig(
        resolveGlobalConfigPath({
          env,
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          ...(options.configDir ? { configDir: options.configDir } : {}),
        }),
      ).catch(() => null);

      const baseSlug = toDnsSafeSlug(targetBranch, MAX_SLUG_LENGTH);
      let resolved = await deriveSafeLanePath({
        primaryWorktreePath: currentWorktree.primaryWorktreePath,
        leafSlug: baseSlug,
        dirTemplate: globalCfg?.config.lanes?.dir_template,
      });

      // Avoid colliding with an existing directory belonging to a different branch.
      if (existsSync(resolved.targetPath)) {
        const branchHash = createHash("sha256").update(targetBranch).digest("hex").slice(0, 6);
        const disambiguatedSlug = `${baseSlug.slice(0, MAX_SLUG_LENGTH - 7)}-${branchHash}`;
        resolved = await deriveSafeLanePath({
          primaryWorktreePath: currentWorktree.primaryWorktreePath,
          leafSlug: disambiguatedSlug,
          dirTemplate: globalCfg?.config.lanes?.dir_template,
        });
      }

      await mkdir(resolved.lanesDir, { recursive: true });

      const hasLocalBranch = await gitRefExists(
        `refs/heads/${targetBranch}`,
        currentWorktree.primaryWorktreePath,
        env,
      );
      const hasRemoteBranch =
        !hasLocalBranch &&
        (await gitRefExists(
          `refs/remotes/origin/${targetBranch}`,
          currentWorktree.primaryWorktreePath,
          env,
        ));

      const addArgs = hasLocalBranch
        ? ["worktree", "add", "--", resolved.targetPath, targetBranch]
        : hasRemoteBranch
          ? [
              "worktree",
              "add",
              "-b",
              targetBranch,
              "--",
              resolved.targetPath,
              `origin/${targetBranch}`,
            ]
          : ["worktree", "add", "-b", targetBranch, "--", resolved.targetPath];

      try {
        await execGit(addArgs, currentWorktree.primaryWorktreePath, env);
      } catch (error) {
        options.onProgress?.("worktree", "failed");
        throw error;
      }

      targetWorktreePath = await canonicalizePath(resolved.targetPath);
      createdWorktree = true;
      options.onProgress?.("worktree", "done");
    }
  }

  let upResult: UpResult | null = null;
  const warnings: string[] = [];

  if (!options.noUp) {
    options.onProgress?.("deps", "running");
    options.onProgress?.("db", "running");
    options.onProgress?.("ports", "running");
    try {
      const upFn = options.upRunner ?? runUp;
      upResult = await upFn({
        worktreePath: targetWorktreePath,
        configPath: options.configPath,
        configDir: options.configDir,
        homeDir: options.homeDir,
        registry: registryOpts,
        env,
        noProxy: Boolean(options.noProxy),
        skipBootstrap: Boolean(options.skipBootstrap),
        nonInteractive: Boolean(options.nonInteractive),
        unsafeAllowPrimaryState: Boolean(options.unsafeAllowPrimaryState),
      });
      warnings.push(...upResult.warnings);
      options.onProgress?.("deps", "done");
      options.onProgress?.("db", "done");
      options.onProgress?.("ports", "done");
    } catch (error) {
      options.onProgress?.("db", "failed");
      throw error;
    }
  } else {
    options.onProgress?.("deps", "skipped");
    options.onProgress?.("db", "skipped");
    options.onProgress?.("ports", "skipped");
  }

  const slug = upResult?.slug ?? toDnsSafeSlug(targetBranch, MAX_SLUG_LENGTH);
  await recordLaneSwitch(
    currentWorktree.gitCommonDir,
    currentWorktree.path,
    targetWorktreePath,
    stateOpts,
  );
  const directive = await writeDirectiveTarget(targetWorktreePath, { env });

  return {
    branch: targetBranch,
    worktreePath: targetWorktreePath,
    primaryWorktreePath: currentWorktree.primaryWorktreePath,
    slug,
    createdWorktree,
    switchedToPrevious: isSwitchPrevious,
    upSkipped: Boolean(options.noUp),
    upResult,
    directiveWritten: directive.written,
    durationMs: Date.now() - startedAt,
    warnings,
  };
}
