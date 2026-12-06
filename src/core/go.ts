import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CliError } from "../cli/output.js";
import { writeDirectiveTarget } from "../cli/shell-init.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { hasControlChars, sanitizeTerminalText, stripDirectiveEnv } from "../utils/terminal.js";
import {
  ensureStateDir,
  resolveGlobalConfigPath,
  resolveLastLaneLockPath,
  resolveLastLanePath,
  type StatePathOptions,
} from "../utils/xdg.js";
import { withFileLock } from "./lock.js";
import { runUp, type UpOptions, type UpResult } from "./orchestrator.js";
import { runInteractivePassthroughProcess } from "./process-manager.js";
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

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Strictly validates a git branch name for `wtlane go <branch>` to prevent
 * flag injection (`-evil`), path traversal (`..`), control chars (C0/DEL/C1),
 * `refs/` prefixes, and invalid git refnames (`HEAD`, `@`, `foo.lock`, etc.).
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
      "Branch name must not contain NUL or ASCII/C1 control characters.",
    );
  }
  if (branch.startsWith("-")) {
    throw new CliError(
      "INVALID_BRANCH_NAME",
      `Invalid branch name "${branch}": branch names must not start with "-".`,
    );
  }
  if (branch === "HEAD" || branch === "@" || branch.startsWith("refs/")) {
    throw new CliError(
      "INVALID_BRANCH_NAME",
      `Invalid branch name "${branch}": reserved git ref name or "refs/" prefix is not allowed.`,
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

function isSameOrInsidePath(baseRealDir: string, candidatePath: string): boolean {
  return candidatePath === baseRealDir || isStrictChildPath(baseRealDir, candidatePath);
}

function validateDirTemplateRuntime(template: string): void {
  if (hasControlChars(template)) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      "Configured [lanes].dir_template contains control characters.",
    );
  }
  if (template.startsWith("/") || template.startsWith("\\") || /^[A-Za-z]:/.test(template)) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing [lanes].dir_template "${template}": must be a relative path under the repository parent directory.`,
    );
  }
  const segments = template.split(/[\\/]+/);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing [lanes].dir_template "${template}": "." and ".." path segments are forbidden.`,
    );
  }
  if (!template.includes("{{slug}}")) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing [lanes].dir_template "${template}": template must include "{{slug}}".`,
    );
  }
}

/**
 * Verifies every existing path segment strictly below `primaryParent` down to
 * `candidatePath` via `lstat`, rejecting any intermediate or leaf symbolic link
 * or non-directory intermediate component, and confirming `realpath` stays strictly
 * inside `primaryParent`.
 */
async function assertNoSymlinkSegmentsUnderParent(
  primaryParent: string,
  candidatePath: string,
): Promise<void> {
  const rel = path.relative(primaryParent, candidatePath);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing lane path "${candidatePath}": escapes repository parent directory "${primaryParent}".`,
    );
  }

  const segments = rel.split(path.sep).filter((seg) => seg.length > 0);
  let cursor = primaryParent;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    cursor = path.join(cursor, seg);
    const isLeaf = i === segments.length - 1;
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(cursor);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        // Remaining segments do not exist yet; safe.
        break;
      }
      throw error;
    }

    if (st.isSymbolicLink()) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lane path "${candidatePath}": ${isLeaf ? "target" : "intermediate directory"} "${cursor}" is a symbolic link.`,
      );
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lane path "${candidatePath}": intermediate path "${cursor}" exists and is not a directory.`,
      );
    }

    const realCursor = await realpath(cursor);
    if (!isStrictChildPath(primaryParent, realCursor)) {
      throw new CliError(
        "PATH_SECURITY_ERROR",
        `Refusing lane path "${candidatePath}": "${cursor}" resolves to "${realCursor}" outside "${primaryParent}".`,
      );
    }
  }
}

/**
 * Derives a safe sibling worktree directory under `<primaryParent>/<repoName>.lanes/<leaf>`
 * (or custom `[lanes].dir_template`), strictly preventing path traversal, intermediate
 * symlink escape, and nesting inside the primary worktree.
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

  let targetPath: string;
  if (options.dirTemplate && options.dirTemplate.trim().length > 0) {
    const template = options.dirTemplate.trim();
    validateDirTemplateRuntime(template);
    const expanded = template.replaceAll("{{repo}}", safeRepoName).replaceAll("{{slug}}", safeLeaf);
    if (hasControlChars(expanded)) {
      throw new CliError("PATH_SECURITY_ERROR", "Expanded lane path contains control characters.");
    }
    targetPath = path.resolve(primaryParent, expanded);
  } else {
    targetPath = path.resolve(primaryParent, `${safeRepoName}.lanes`, safeLeaf);
  }

  if (!isStrictChildPath(primaryParent, targetPath)) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing lane path "${targetPath}": escapes repository parent directory "${primaryParent}".`,
    );
  }

  // Never allow targetPath to equal or nest inside the primary worktree directory.
  if (isSameOrInsidePath(canonicalPrimary, targetPath)) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing lane path "${targetPath}": lane directory must not equal or nest inside primary worktree "${canonicalPrimary}".`,
    );
  }

  // Walk EVERY existing segment from primaryParent down to targetPath rejecting symlinks.
  await assertNoSymlinkSegmentsUnderParent(primaryParent, targetPath);

  const canonicalTarget = await canonicalizePath(targetPath);
  if (!isStrictChildPath(primaryParent, canonicalTarget)) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing lane path "${targetPath}": canonical path "${canonicalTarget}" escapes "${primaryParent}".`,
    );
  }
  if (isSameOrInsidePath(canonicalPrimary, canonicalTarget)) {
    throw new CliError(
      "PATH_SECURITY_ERROR",
      `Refusing lane path "${targetPath}": canonical path "${canonicalTarget}" nests inside primary worktree "${canonicalPrimary}".`,
    );
  }

  const lanesDir = path.dirname(canonicalTarget);
  return { lanesDir, targetPath: canonicalTarget };
}

/**
 * Safely reads per-repository last-lane switch history from `$WTLANE_STATE_DIR/last-lane.json`
 * using `lstat` + `O_NOFOLLOW` to reject symlinked history files.
 */
export async function readLastLaneHistory(
  options: StatePathOptions = {},
): Promise<LastLaneHistory> {
  const filePath = resolveLastLanePath(options);
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { version: 1, repos: {} };
    }
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    const handle = await open(filePath, flags);
    let raw: string;
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        return { version: 1, repos: {} };
      }
      raw = await handle.readFile({ encoding: "utf8" });
    } finally {
      await handle.close();
    }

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
 * Records a lane transition (`fromPath -> toPath`) under file lock in
 * `$WTLANE_STATE_DIR/last-lane.json`.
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
  const filePath = resolveLastLanePath(options);
  await ensureStateDir(path.dirname(filePath));

  await withFileLock(resolveLastLaneLockPath(options), async () => {
    const history = await readLastLaneHistory(options);
    const existing = history.repos[realCommon];
    const nextPrevious =
      realFrom !== realTo
        ? realFrom
        : existing?.previous !== realTo
          ? existing?.previous
          : undefined;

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

    await writeFileAtomic(filePath, `${JSON.stringify(nextHistory, null, 2)}\n`, {
      mode: 0o600,
    });
  });
}

/**
 * Clears references to a removed lane path from `$WTLANE_STATE_DIR/last-lane.json`
 * (used by `wtlane pr --done` so `wtlane go -` never points at a deleted PR worktree).
 */
export async function removeLaneFromHistory(
  gitCommonDir: string,
  removedPath: string,
  fallbackPath: string,
  options: StatePathOptions = {},
): Promise<void> {
  const [realCommon, realRemoved, realFallback] = await Promise.all([
    canonicalizePath(gitCommonDir),
    canonicalizePath(removedPath),
    canonicalizePath(fallbackPath),
  ]);
  const filePath = resolveLastLanePath(options);
  await ensureStateDir(path.dirname(filePath));

  await withFileLock(resolveLastLaneLockPath(options), async () => {
    const history = await readLastLaneHistory(options);
    const existing = history.repos[realCommon];
    if (!existing) {
      return;
    }
    const nextCurrent = existing.current === realRemoved ? realFallback : existing.current;
    const nextPrevious =
      existing.previous === realRemoved || existing.previous === nextCurrent
        ? undefined
        : existing.previous;

    const nextHistory: LastLaneHistory = {
      version: 1,
      repos: {
        ...history.repos,
        [realCommon]: {
          current: nextCurrent,
          ...(nextPrevious ? { previous: nextPrevious } : {}),
          updated_at: new Date().toISOString(),
        },
      },
    };

    await writeFileAtomic(filePath, `${JSON.stringify(nextHistory, null, 2)}\n`, {
      mode: 0o600,
    });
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
      env: stripDirectiveEnv(env ?? process.env),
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
      env: stripDirectiveEnv(env ?? process.env),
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
 * Spawns a command directly via `runInteractivePassthroughProcess` (`shell: false`,
 * `WTLANE_DIRECTIVE_FILE` stripped, full `SIGINT`/`SIGTERM` forwarding, listener
 * cleanup, and standard `128 + os.constants.signals[signal]` exit code mapping).
 */
export function spawnDirectNoShell(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly writeStderr?: (chunk: string) => void;
}): Promise<number> {
  return runInteractivePassthroughProcess({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: stripDirectiveEnv(options.env),
    ...(options.writeStderr ? { writeStderr: options.writeStderr } : {}),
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

  const safeSlug = sanitizeTerminalText(result.slug);
  const safePath = sanitizeTerminalText(result.worktreePath);
  const lines: string[] = [];
  lines.push(`${okGlyph} ${bold(safeSlug)} ready in ${formatElapsedDuration(result.durationMs)}`);

  const routeEntries = result.upResult ? Object.values(result.upResult.routes) : [];
  const primaryRoute =
    routeEntries.find((r) => r.name === "web" || r.service === "web") ?? routeEntries[0];
  if (primaryRoute) {
    lines.push(`  ${dim("url  ")}  ${underline(sanitizeTerminalText(primaryRoute.url))}`);
  }

  const dbSummary = summarizeDbResources(result.upResult);
  if (dbSummary) {
    lines.push(`  ${dim("db   ")}  ${sanitizeTerminalText(dbSummary)}`);
  }

  const portEntries = result.upResult ? Object.entries(result.upResult.ports) : [];
  if (portEntries.length > 0) {
    const portText = portEntries.map(([k, v]) => `${sanitizeTerminalText(k)} ${v}`).join(" · ");
    lines.push(`  ${dim("ports")}  ${portText}`);
  }

  if (options.execDisplay) {
    lines.push(
      `  ${dim("next ")}  opening ${sanitizeTerminalText(options.execDisplay)} in ${safePath}`,
    );
  } else {
    lines.push(`  ${dim("next ")}  wtlane run <cmd>`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Single primary entry point `wtlane go <branch|->`:
 * creates or switches to the branch's isolated worktree lane, runs idempotent
 * `wtlane up` (rolling back newly created worktree/branch on failure), updates
 * `last-lane.json`, and writes `WTLANE_DIRECTIVE_FILE`.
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
  let createdBranch = false;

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
    const matched = worktrees.find(
      (wt) => wt.path === canonicalCandidate && !wt.bare && !wt.prunable,
    );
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
    const existingByBranch = worktrees.find(
      (wt) => wt.branch === targetBranch && !wt.bare && !wt.prunable,
    );

    if (existingByBranch) {
      targetWorktreePath = existingByBranch.path;
      options.onProgress?.("worktree", "done");
    } else {
      if (worktrees.some((wt) => wt.prunable && wt.branch === targetBranch)) {
        await execGit(["worktree", "prune"], currentWorktree.primaryWorktreePath, env);
      }

      // Do not silently swallow invalid global config TOML syntax errors (ENOENT already returns defaults).
      const globalCfg = await loadGlobalConfig(
        resolveGlobalConfigPath({
          env,
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          ...(options.configDir ? { configDir: options.configDir } : {}),
        }),
      );

      const baseSlug = toDnsSafeSlug(targetBranch, MAX_SLUG_LENGTH);
      let resolved = await deriveSafeLanePath({
        primaryWorktreePath: currentWorktree.primaryWorktreePath,
        leafSlug: baseSlug,
        dirTemplate: globalCfg.config.lanes?.dir_template,
      });

      // Avoid colliding with an existing directory belonging to a different branch.
      if (existsSync(resolved.targetPath)) {
        const branchHash = createHash("sha256").update(targetBranch).digest("hex").slice(0, 6);
        const disambiguatedSlug = `${baseSlug.slice(0, MAX_SLUG_LENGTH - 7)}-${branchHash}`;
        resolved = await deriveSafeLanePath({
          primaryWorktreePath: currentWorktree.primaryWorktreePath,
          leafSlug: disambiguatedSlug,
          dirTemplate: globalCfg.config.lanes?.dir_template,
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
      createdBranch = !hasLocalBranch;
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
        env: stripDirectiveEnv(env),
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
      // Roll back ONLY worktree/branch newly created during this invocation.
      if (createdWorktree) {
        await execGit(
          ["worktree", "remove", "--force", "--", targetWorktreePath],
          currentWorktree.primaryWorktreePath,
          env,
        ).catch(() => {});
      }
      if (createdBranch) {
        await execGit(
          ["branch", "-D", "--", targetBranch],
          currentWorktree.primaryWorktreePath,
          env,
        ).catch(() => {});
      }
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
