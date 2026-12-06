import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CliError } from "../cli/output.js";
import { writeDirectiveTarget } from "../cli/shell-init.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import {
  assertSafeLocalLaneUrl,
  type OpenBrowserResult,
  openLocalLaneUrlSafely,
} from "../ui/open-browser.js";
import { hasControlChars, sanitizeTerminalText, stripDirectiveEnv } from "../utils/terminal.js";
import { resolveGlobalConfigPath, type StatePathOptions } from "../utils/xdg.js";
import { deriveSafeLanePath, recordLaneSwitch, removeLaneFromHistory } from "./go.js";
import {
  type DownOptions,
  type DownResult,
  runDown,
  runUp,
  type UpOptions,
  type UpResult,
} from "./orchestrator.js";
import type { RegistryOptions } from "./registry.js";
import {
  canonicalizePath,
  detectWorktree,
  GitWorktreeError,
  listGitWorktrees,
} from "./worktree.js";

const execFileAsync = promisify(execFile);

const PR_NUMBER_PATTERN = /^[1-9]\d*$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d*)$/;
const GITHUB_PR_URL_PATTERN =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/)?$/;
const PR_BRANCH_PATTERN = /^wtlane-pr-([1-9]\d*)$/;

export interface ParsedPrTarget {
  readonly number: number;
  readonly owner?: string;
  readonly repo?: string;
  readonly url?: string;
}

export interface PrMetadata {
  readonly title?: string;
  readonly url?: string;
  readonly headRefName?: string;
  readonly author?: string;
  readonly source: "gh" | "git";
}

export type GhPrMetadataFetcher = (
  prNumber: number,
  cwd: string,
  env: NodeJS.ProcessEnv,
) => Promise<PrMetadata | null>;

export interface PrOptions {
  readonly target: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly registry?: RegistryOptions;
  readonly configPath?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly open?: boolean;
  readonly done?: boolean;
  readonly force?: boolean;
  readonly noUp?: boolean;
  readonly noProxy?: boolean;
  readonly skipBootstrap?: boolean;
  readonly nonInteractive?: boolean;
  readonly unsafeAllowPrimaryState?: boolean;
  readonly ghFetcher?: GhPrMetadataFetcher;
  readonly upRunner?: (options: UpOptions) => Promise<UpResult>;
  readonly downRunner?: (options: DownOptions) => Promise<DownResult>;
  readonly openBrowserFn?: (url: string) => Promise<OpenBrowserResult>;
}

export interface PrPreviewResult {
  readonly mode: "preview";
  readonly prNumber: number;
  readonly branch: string;
  readonly worktreePath: string;
  readonly slug: string;
  readonly createdWorktree: boolean;
  readonly updatedExistingWorktree: boolean;
  readonly metadata: PrMetadata;
  readonly upResult: UpResult | null;
  readonly previewUrl: string | null;
  readonly opened: boolean;
  readonly directiveWritten: boolean;
  readonly durationMs: number;
  readonly warnings: readonly string[];
}

export interface PrDoneResult {
  readonly mode: "done";
  readonly prNumber: number;
  readonly branch: string;
  readonly worktreePath: string | null;
  readonly removedWorktree: boolean;
  readonly deletedBranch: boolean;
  readonly directiveWritten: boolean;
  readonly downResult: DownResult | null;
  readonly durationMs: number;
  readonly warnings: readonly string[];
}

export type PrResult = PrPreviewResult | PrDoneResult;

/**
 * Strictly validates a `wtlane pr <num|url>` argument.
 * Accepts ONLY positive integers (`/^[1-9]\d*$/`) or canonical GitHub PR URLs
 * (`https://github.com/<owner>/<repo>/pull/<num>`).
 */
export function parsePrTarget(rawTarget: string): ParsedPrTarget {
  const trimmed = rawTarget.trim();
  if (!trimmed || hasControlChars(trimmed) || trimmed.startsWith("-")) {
    throw new CliError(
      "INVALID_PR_TARGET",
      `Invalid PR target "${rawTarget}": expected a positive integer PR number or https://github.com/<owner>/<repo>/pull/<num>.`,
    );
  }

  const hashMatch = HASH_PR_NUMBER_PATTERN.exec(trimmed);
  if (hashMatch) {
    throw new CliError(
      "INVALID_PR_TARGET",
      `Invalid PR target "${rawTarget}": pass the PR number without "#" (for example: wtlane pr ${hashMatch[1]}).`,
    );
  }

  if (PR_NUMBER_PATTERN.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(num) || num < 1) {
      throw new CliError("INVALID_PR_TARGET", `Invalid PR number "${rawTarget}".`);
    }
    return { number: num };
  }

  const urlMatch = GITHUB_PR_URL_PATTERN.exec(trimmed);
  if (urlMatch) {
    const owner = urlMatch[1] ?? "";
    const repo = urlMatch[2] ?? "";
    const rawNum = urlMatch[3] ?? "";
    if (
      !owner ||
      !repo ||
      owner === "." ||
      owner === ".." ||
      repo === "." ||
      repo === ".." ||
      owner.startsWith("-") ||
      repo.startsWith("-") ||
      !PR_NUMBER_PATTERN.test(rawNum)
    ) {
      throw new CliError("INVALID_PR_TARGET", `Invalid GitHub PR URL "${rawTarget}".`);
    }
    const num = Number.parseInt(rawNum, 10);
    if (!Number.isSafeInteger(num) || num < 1) {
      throw new CliError("INVALID_PR_TARGET", `Invalid PR number in URL "${rawTarget}".`);
    }
    const cleanRepo = repo.replace(/\.git$/i, "");
    return {
      number: num,
      owner,
      repo: cleanRepo,
      url: `https://github.com/${owner}/${cleanRepo}/pull/${num}`,
    };
  }

  throw new CliError(
    "INVALID_PR_TARGET",
    `Invalid PR target "${rawTarget}": expected a positive integer PR number or https://github.com/<owner>/<repo>/pull/<num>.`,
  );
}

/**
 * Parses a GitHub remote URL (HTTPS with or without credentials, SCP-style SSH,
 * or `ssh://` with optional port such as `ssh://git@ssh.github.com:443/...`) into
 * `{ owner, repo }`. Distinguishes local filesystem remotes from non-GitHub remotes.
 */
export function inspectOriginRemote(
  remoteUrl: string,
):
  | { readonly kind: "github"; readonly owner: string; readonly repo: string }
  | { readonly kind: "other_remote" }
  | { readonly kind: "local" } {
  const trimmed = remoteUrl.trim();

  // SCP-style SSH: `git@github.com:owner/repo(.git)`
  const sshScpMatch = /^[^/\s@]+@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshScpMatch) {
    return {
      kind: "github",
      owner: (sshScpMatch[1] ?? "").toLowerCase(),
      repo: (sshScpMatch[2] ?? "").toLowerCase(),
    };
  }

  // Standard URL forms: https://[user[:pass]@]github.com/..., ssh://git@[ssh.]github.com[:port]/..., git://github.com/...
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      if (host === "github.com" || host === "ssh.github.com") {
        const segments = parsed.pathname
          .replace(/^\/+|\/+$/g, "")
          .split("/")
          .filter((s) => s.length > 0);
        if (segments.length >= 2) {
          const owner = (segments[0] ?? "").toLowerCase();
          const repo = (segments[1] ?? "").replace(/\.git$/i, "").toLowerCase();
          if (owner.length > 0 && repo.length > 0) {
            return { kind: "github", owner, repo };
          }
        }
      }
      return { kind: "other_remote" };
    } catch {
      return { kind: "other_remote" };
    }
  }

  if (/^[^/\s]+@[^:\s]+:/.test(trimmed)) {
    return { kind: "other_remote" };
  }
  return { kind: "local" };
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

async function isWtlaneGeneratedArtifact(worktreePath: string, relPath: string): Promise<boolean> {
  if (relPath === ".wtlane/" || relPath.startsWith(".wtlane/")) {
    return true;
  }
  if (relPath === ".env.local" || relPath === ".env.wtlane" || relPath === ".env") {
    try {
      const content = await readFile(path.join(worktreePath, relPath), "utf8");
      return content.includes("Generated by wtlane") || content.includes("BEGIN WTLANE");
    } catch {
      return false;
    }
  }
  return false;
}

async function isWorktreeClean(worktreePath: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const { stdout } = await execGit(["status", "--porcelain"], worktreePath, env);
  if (stdout.length === 0) {
    return true;
  }
  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  for (const line of lines) {
    const statusCode = line.slice(0, 2);
    const relPath = line.slice(3).trim();
    if (statusCode !== "??") {
      return false;
    }
    if (!(await isWtlaneGeneratedArtifact(worktreePath, relPath))) {
      return false;
    }
  }
  return true;
}

function sanitizeMetadata(meta: PrMetadata): PrMetadata {
  const title = meta.title ? sanitizeTerminalText(meta.title).trim() : undefined;
  const author = meta.author ? sanitizeTerminalText(meta.author).trim() : undefined;
  const headRefName = meta.headRefName ? sanitizeTerminalText(meta.headRefName).trim() : undefined;
  const url = meta.url ? sanitizeTerminalText(meta.url).trim() : undefined;
  return {
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    ...(headRefName ? { headRefName } : {}),
    ...(author ? { author } : {}),
    source: meta.source,
  };
}

async function defaultGhPrMetadataFetcher(
  prNumber: number,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<PrMetadata | null> {
  try {
    const { stdout } = await execFileAsync(
      "gh",
      ["pr", "view", String(prNumber), "--json", "title,url,headRefName,author"],
      {
        cwd,
        env: stripDirectiveEnv(env),
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
      },
    );
    const parsed = JSON.parse(stdout) as {
      title?: unknown;
      url?: unknown;
      headRefName?: unknown;
      author?: { login?: unknown };
    };
    return sanitizeMetadata({
      ...(typeof parsed.title === "string" && parsed.title.trim()
        ? { title: parsed.title.trim() }
        : {}),
      ...(typeof parsed.url === "string" && parsed.url.trim() ? { url: parsed.url.trim() } : {}),
      ...(typeof parsed.headRefName === "string" && parsed.headRefName.trim()
        ? { headRefName: parsed.headRefName.trim() }
        : {}),
      ...(typeof parsed.author?.login === "string" && parsed.author.login.trim()
        ? { author: parsed.author.login.trim() }
        : {}),
      source: "gh",
    });
  } catch {
    return null;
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

function formatElapsedDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.max(1, Math.round(durationMs))}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

/**
 * Formats the 4–5 line completion receipt for `wtlane pr <num>` (Designer spec §12).
 * Zero emoji, zero exclamation marks, real measured duration only, terminal-sanitized.
 */
export function formatPrPreviewReceipt(
  result: PrPreviewResult,
  options: { readonly color?: boolean } = {},
): string {
  const color = Boolean(options.color);
  const okGlyph = color ? "\x1b[32m✓\x1b[0m" : "ok";
  const dim = (text: string): string => (color ? `\x1b[2m${text}\x1b[0m` : text);
  const underline = (text: string): string => (color ? `\x1b[4m${text}\x1b[0m` : text);
  const bold = (text: string): string => (color ? `\x1b[1m${text}\x1b[0m` : text);

  const safeTitle = result.metadata.title ? sanitizeTerminalText(result.metadata.title).trim() : "";
  const safeAuthor = result.metadata.author
    ? sanitizeTerminalText(result.metadata.author).trim()
    : "";
  const titlePart = safeTitle ? ` ${safeTitle}` : "";
  const authorPart = safeAuthor ? ` · @${safeAuthor}` : "";
  const lines: string[] = [
    `${okGlyph} ${bold(`PR #${result.prNumber}`)}${titlePart}${authorPart} · ready in ${formatElapsedDuration(result.durationMs)}`,
  ];

  const headRef = sanitizeTerminalText(result.metadata.headRefName ?? result.branch);
  const shortHead = result.upResult?.worktree.shortHead
    ? sanitizeTerminalText(result.upResult.worktree.shortHead)
    : null;
  const headPart = shortHead ? ` @ ${shortHead}` : "";
  lines.push(`  ${dim("lane")}  ${sanitizeTerminalText(result.slug)} · ${headRef}${headPart}`);

  if (result.previewUrl) {
    const openNote = result.opened ? " · opened" : "";
    lines.push(
      `  ${dim("url ")}  ${underline(sanitizeTerminalText(result.previewUrl))}${openNote}`,
    );
  }

  const resources = result.upResult ? Object.values(result.upResult.resources) : [];
  if (resources.length > 0) {
    const dbKinds = resources
      .map((r) => `${sanitizeTerminalText(r.kind ?? r.driver ?? "state")} · isolated`)
      .join(" · ");
    lines.push(`  ${dim("db  ")}  ${dbKinds}`);
  }

  lines.push(
    `  ${dim("done")}  wtlane pr ${result.prNumber} --done  removes lane, database and worktree`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Formats the 1-line cleanup receipt for `wtlane pr <num> --done` (Designer spec §12).
 */
export function formatPrDoneReceipt(
  result: PrDoneResult,
  options: { readonly color?: boolean } = {},
): string {
  const color = Boolean(options.color);
  const okGlyph = color ? "\x1b[32m✓\x1b[0m" : "ok";
  const dim = (text: string): string => (color ? `\x1b[2m${text}\x1b[0m` : text);
  const bold = (text: string): string => (color ? `\x1b[1m${text}\x1b[0m` : text);

  const parts: string[] = [`pr-${result.prNumber} removed`];
  const stoppedCount = result.downResult?.stoppedProcs.length ?? 0;
  if (stoppedCount > 0) {
    parts.push(`${stoppedCount} proc${stoppedCount === 1 ? "" : "s"} stopped`);
  }
  const tornDownCount = Object.keys(result.downResult?.tornDownResources ?? {}).length;
  if (tornDownCount > 0) {
    parts.push("state dropped");
  }
  if (result.deletedBranch) {
    parts.push(`branch ${sanitizeTerminalText(result.branch)} deleted`);
  }

  return `${okGlyph} ${dim("wtlane")} ${bold("pr")}  ${parts.join(" · ")}\n`;
}

async function runPrDone(
  prNumber: number,
  options: PrOptions,
  startedAt: number,
  dirTemplate?: string,
): Promise<PrDoneResult> {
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

  const currentWorktree = await detectWorktree(cwd);
  const prBranch = `wtlane-pr-${prNumber}`;
  if (!PR_BRANCH_PATTERN.test(prBranch)) {
    throw new CliError("INVALID_PR_TARGET", `Refusing unsafe PR branch name "${prBranch}".`);
  }

  const expectedLane = await deriveSafeLanePath({
    primaryWorktreePath: currentWorktree.primaryWorktreePath,
    leafSlug: `pr-${prNumber}`,
    dirTemplate,
  });

  const worktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
  if (worktrees.some((wt) => wt.prunable && wt.branch === prBranch)) {
    await execGit(["worktree", "prune"], currentWorktree.primaryWorktreePath, env);
  }
  const branchMatch = worktrees.find((wt) => !wt.bare && !wt.prunable && wt.branch === prBranch);
  const pathMatch = worktrees.find(
    (wt) => !wt.bare && !wt.prunable && wt.path === expectedLane.targetPath,
  );

  // If a worktree occupies the expected PR path on a DIFFERENT branch (or detached HEAD),
  // refuse immediately so we never destroy a user's unrelated worktree or database.
  if (!branchMatch && pathMatch && pathMatch.branch !== prBranch) {
    throw new CliError(
      "UNRELATED_BRANCH_FORBIDDEN",
      `Refusing wtlane pr ${prNumber} --done: worktree "${pathMatch.path}" is checked out on ${pathMatch.branch ? `branch "${pathMatch.branch}"` : "detached HEAD"} instead of "${prBranch}".`,
    );
  }

  const matchedWorktree = branchMatch;

  const warnings: string[] = [];
  let downResult: DownResult | null = null;
  let removedWorktree = false;
  let removedPath: string | null = null;
  let directiveWritten = false;

  if (matchedWorktree) {
    // ABSOLUTE SAFETY GUARDRAIL #1: Never touch the primary worktree.
    if (matchedWorktree.path === currentWorktree.primaryWorktreePath) {
      throw new CliError(
        "PRIMARY_WORKTREE_FORBIDDEN",
        `Refusing to remove primary worktree "${matchedWorktree.path}" via wtlane pr --done.`,
      );
    }

    // ABSOLUTE SAFETY GUARDRAIL #2: Strictly require exact branch === wtlane-pr-<n>.
    if (matchedWorktree.branch !== prBranch) {
      throw new CliError(
        "UNRELATED_BRANCH_FORBIDDEN",
        `Refusing to remove worktree "${matchedWorktree.path}" checked out on ${matchedWorktree.branch ? `branch "${matchedWorktree.branch}"` : "detached HEAD"} instead of "${prBranch}".`,
      );
    }

    // P1-5: Check dirty working tree BEFORE tearing down isolated state/DB!
    if (!options.force) {
      const clean = await isWorktreeClean(matchedWorktree.path, env);
      if (!clean) {
        throw new CliError(
          "DIRTY_WORKTREE",
          `PR worktree "${matchedWorktree.path}" has uncommitted changes. Commit/stash them or pass --force to remove anyway (isolated state was left untouched).`,
        );
      }
    }

    removedPath = matchedWorktree.path;

    const downFn = options.downRunner ?? runDown;
    try {
      downResult = await downFn({
        worktreePath: matchedWorktree.path,
        configPath: options.configPath,
        configDir: options.configDir,
        homeDir: options.homeDir,
        registry: registryOpts,
        env: stripDirectiveEnv(env),
        keepState: false,
      });
      warnings.push(...downResult.warnings);
    } catch (error) {
      if (options.force) {
        const msg = error instanceof Error ? error.message : String(error);
        warnings.push(`wtlane down failed prior to --force remove (continuing): ${msg}`);
      } else {
        throw error;
      }
    }

    const removeArgs = [
      "worktree",
      "remove",
      ...(options.force ? ["--force"] : []),
      "--",
      matchedWorktree.path,
    ];
    await execGit(removeArgs, currentWorktree.primaryWorktreePath, env);
    removedWorktree = true;

    await removeLaneFromHistory(
      currentWorktree.gitCommonDir,
      matchedWorktree.path,
      currentWorktree.primaryWorktreePath,
      stateOpts,
    ).catch(() => {});

    // P2-5: If user ran `--done` from inside the removed PR worktree, cd shell safely back to primary.
    if (currentWorktree.path === matchedWorktree.path) {
      const directive = await writeDirectiveTarget(currentWorktree.primaryWorktreePath, { env });
      directiveWritten = directive.written;
    }
  }

  // ABSOLUTE SAFETY GUARDRAIL #3: Only delete the strict `wtlane-pr-<n>` temporary branch,
  // and never if it is checked out by the primary or any other worktree.
  let deletedBranch = false;
  const remainingWorktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
  const stillCheckedOut = remainingWorktrees.some((wt) => !wt.prunable && wt.branch === prBranch);
  const branchExists = await gitRefExists(
    `refs/heads/${prBranch}`,
    currentWorktree.primaryWorktreePath,
    env,
  );

  if (branchExists && !stillCheckedOut) {
    await execGit(["branch", "-D", "--", prBranch], currentWorktree.primaryWorktreePath, env);
    deletedBranch = true;
  }

  return {
    mode: "done",
    prNumber,
    branch: prBranch,
    worktreePath: removedPath,
    removedWorktree,
    deletedBranch,
    directiveWritten,
    downResult,
    durationMs: Date.now() - startedAt,
    warnings,
  };
}

/**
 * One-command isolated PR preview lane (`wtlane pr <num|url> [--open|--done]`).
 */
export async function runPr(options: PrOptions): Promise<PrResult> {
  const startedAt = Date.now();
  const parsed = parsePrTarget(options.target);
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;

  const currentWorktree = await detectWorktree(cwd);
  const globalCfg = await loadGlobalConfig(
    resolveGlobalConfigPath({
      env,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.configDir ? { configDir: options.configDir } : {}),
    }),
  );
  const dirTemplate = globalCfg.config.lanes?.dir_template;

  // When a GitHub PR URL was passed, validate compatibility with `origin`.
  if (parsed.owner && parsed.repo) {
    try {
      const { stdout: originUrl } = await execGit(
        ["remote", "get-url", "origin"],
        currentWorktree.primaryWorktreePath,
        env,
      );
      const originInfo = inspectOriginRemote(originUrl);
      if (originInfo.kind === "github") {
        if (
          originInfo.owner !== parsed.owner.toLowerCase() ||
          originInfo.repo !== parsed.repo.toLowerCase()
        ) {
          throw new CliError(
            "PR_REPO_MISMATCH",
            `PR URL belongs to ${parsed.owner}/${parsed.repo}, but current repository origin points to ${originInfo.owner}/${originInfo.repo}.`,
          );
        }
      } else if (originInfo.kind === "other_remote") {
        throw new CliError(
          "PR_REPO_MISMATCH",
          `PR URL belongs to GitHub (${parsed.owner}/${parsed.repo}), but current repository origin is not a GitHub remote.`,
        );
      }
    } catch (error) {
      if (error instanceof CliError) {
        throw error;
      }
      // Missing origin remote will surface cleanly on git fetch below.
    }
  }

  if (options.done) {
    return runPrDone(parsed.number, options, startedAt, dirTemplate);
  }

  const registryOpts: RegistryOptions = {
    env,
    ...options.registry,
  };
  const stateOpts: StatePathOptions = {
    env,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(registryOpts.stateDir ? { stateDir: registryOpts.stateDir } : {}),
  };

  const prBranch = `wtlane-pr-${parsed.number}`;
  const ghFetcher = options.ghFetcher ?? defaultGhPrMetadataFetcher;
  const ghMeta = await ghFetcher(
    parsed.number,
    currentWorktree.primaryWorktreePath,
    stripDirectiveEnv(env),
  );
  const metadata: PrMetadata = sanitizeMetadata(
    ghMeta ?? {
      ...(parsed.url ? { url: parsed.url } : {}),
      source: "git",
    },
  );

  const worktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
  const hasPrunableMatch = worktrees.some((wt) => wt.prunable && wt.branch === prBranch);
  if (hasPrunableMatch) {
    await execGit(["worktree", "prune"], currentWorktree.primaryWorktreePath, env);
  }

  const existingPrWorktree = worktrees.find(
    (wt) => !wt.bare && !wt.prunable && wt.branch === prBranch,
  );

  if (existingPrWorktree && existingPrWorktree.path === currentWorktree.primaryWorktreePath) {
    throw new CliError(
      "PRIMARY_WORKTREE_FORBIDDEN",
      `Branch "${prBranch}" is currently checked out in the primary worktree "${currentWorktree.primaryWorktreePath}". Switch the primary worktree to another branch before running wtlane pr ${parsed.number}.`,
    );
  }

  const warnings: string[] = [];
  let targetWorktreePath: string;
  let createdWorktree = false;
  let createdBranch = false;
  let updatedExistingWorktree = false;

  if (existingPrWorktree) {
    await execGit(["fetch", "origin", `pull/${parsed.number}/head`], existingPrWorktree.path, env);
    const clean = await isWorktreeClean(existingPrWorktree.path, env);
    if (clean) {
      await execGit(["reset", "--hard", "FETCH_HEAD"], existingPrWorktree.path, env);
      updatedExistingWorktree = true;
    } else {
      warnings.push(
        `PR worktree "${existingPrWorktree.path}" has uncommitted changes; skipped updating "${prBranch}" to latest FETCH_HEAD.`,
      );
    }
    targetWorktreePath = existingPrWorktree.path;
  } else {
    const lanePaths = await deriveSafeLanePath({
      primaryWorktreePath: currentWorktree.primaryWorktreePath,
      leafSlug: `pr-${parsed.number}`,
      dirTemplate,
    });
    await mkdir(lanePaths.lanesDir, { recursive: true });

    const hadBranchBefore = await gitRefExists(
      `refs/heads/${prBranch}`,
      currentWorktree.primaryWorktreePath,
      env,
    );
    await execGit(
      ["fetch", "origin", `+pull/${parsed.number}/head:refs/heads/${prBranch}`],
      currentWorktree.primaryWorktreePath,
      env,
    );
    createdBranch = !hadBranchBefore;
    try {
      await execGit(
        ["worktree", "add", "--", lanePaths.targetPath, prBranch],
        currentWorktree.primaryWorktreePath,
        env,
      );
    } catch (error) {
      if (createdBranch) {
        await execGit(
          ["branch", "-D", "--", prBranch],
          currentWorktree.primaryWorktreePath,
          env,
        ).catch(() => {});
      }
      throw error;
    }
    targetWorktreePath = await canonicalizePath(lanePaths.targetPath);
    createdWorktree = true;
  }

  let upResult: UpResult | null = null;

  if (!options.noUp) {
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
    } catch (error) {
      // P1-4: Roll back ONLY worktree/branch newly created during this invocation.
      if (createdWorktree) {
        await execGit(
          ["worktree", "remove", "--force", "--", targetWorktreePath],
          currentWorktree.primaryWorktreePath,
          env,
        ).catch(() => {});
      }
      if (createdBranch) {
        await execGit(
          ["branch", "-D", "--", prBranch],
          currentWorktree.primaryWorktreePath,
          env,
        ).catch(() => {});
      }
      throw error;
    }
  }

  const slug = upResult?.slug ?? `pr-${parsed.number}`;
  await recordLaneSwitch(
    currentWorktree.gitCommonDir,
    currentWorktree.path,
    targetWorktreePath,
    stateOpts,
  );
  const directive = await writeDirectiveTarget(targetWorktreePath, { env });

  const routes = upResult ? Object.values(upResult.routes) : [];
  const primaryRoute = routes.find((r) => r.name === "web" || r.service === "web") ?? routes[0];
  const fallbackPort = upResult
    ? (upResult.ports.web ?? upResult.ports.app ?? Object.values(upResult.ports)[0])
    : undefined;
  const previewUrl =
    primaryRoute?.url ?? (fallbackPort !== undefined ? `http://127.0.0.1:${fallbackPort}/` : null);

  const allowedDomains = [globalCfg.config.proxy.domain].filter(Boolean);

  let opened = false;
  if (options.open && previewUrl) {
    const safeUrl = assertSafeLocalLaneUrl(previewUrl, { allowedDomains });
    const openRes = options.openBrowserFn
      ? await options.openBrowserFn(safeUrl)
      : await openLocalLaneUrlSafely(safeUrl, {
          env: stripDirectiveEnv(env),
          allowedDomains,
        });
    opened = openRes.opened;
  }

  return {
    mode: "preview",
    prNumber: parsed.number,
    branch: prBranch,
    worktreePath: targetWorktreePath,
    slug,
    createdWorktree,
    updatedExistingWorktree,
    metadata,
    upResult,
    previewUrl,
    opened,
    directiveWritten: directive.written,
    durationMs: Date.now() - startedAt,
    warnings,
  };
}
