import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CliError } from "../cli/output.js";
import { writeDirectiveTarget } from "../cli/shell-init.js";
import {
  assertSafeLocalLaneUrl,
  type OpenBrowserResult,
  openLocalLaneUrlSafely,
} from "../ui/open-browser.js";
import type { StatePathOptions } from "../utils/xdg.js";
import { deriveSafeLanePath, recordLaneSwitch } from "./go.js";
import { type DownResult, runDown, runUp, type UpOptions, type UpResult } from "./orchestrator.js";
import type { RegistryOptions } from "./registry.js";
import {
  canonicalizePath,
  detectWorktree,
  GitWorktreeError,
  listGitWorktrees,
} from "./worktree.js";

const execFileAsync = promisify(execFile);

const PR_NUMBER_PATTERN = /^[1-9]\d*$/;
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
  readonly openBrowserFn?: (url: string) => Promise<OpenBrowserResult>;
}

export interface PrPreviewResult {
  readonly mode: "preview";
  readonly prNumber: number;
  readonly branch: string;
  readonly worktreePath: string;
  readonly slug: string;
  readonly createdWorktree: boolean;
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
  readonly downResult: DownResult | null;
  readonly durationMs: number;
  readonly warnings: readonly string[];
}

export type PrResult = PrPreviewResult | PrDoneResult;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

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
    return {
      number: num,
      owner,
      repo: repo.replace(/\.git$/i, ""),
      url: `https://github.com/${owner}/${repo.replace(/\.git$/i, "")}/pull/${num}`,
    };
  }

  throw new CliError(
    "INVALID_PR_TARGET",
    `Invalid PR target "${rawTarget}": expected a positive integer PR number or https://github.com/<owner>/<repo>/pull/<num>.`,
  );
}

/**
 * Parses a GitHub remote URL (HTTPS or SSH) into `{ owner, repo }`.
 * Returns `null` for local filesystem remotes; returns `{ nonGitHubHost: true }`
 * for non-GitHub network remotes.
 */
export function inspectOriginRemote(
  remoteUrl: string,
):
  | { readonly kind: "github"; readonly owner: string; readonly repo: string }
  | { readonly kind: "other_remote" }
  | { readonly kind: "local" } {
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) {
    return {
      kind: "github",
      owner: (httpsMatch[1] ?? "").toLowerCase(),
      repo: (httpsMatch[2] ?? "").toLowerCase(),
    };
  }
  const sshScpMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshScpMatch) {
    return {
      kind: "github",
      owner: (sshScpMatch[1] ?? "").toLowerCase(),
      repo: (sshScpMatch[2] ?? "").toLowerCase(),
    };
  }
  const sshUrlMatch = /^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (sshUrlMatch) {
    return {
      kind: "github",
      owner: (sshUrlMatch[1] ?? "").toLowerCase(),
      repo: (sshUrlMatch[2] ?? "").toLowerCase(),
    };
  }
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed) || /^[^/\s]+@[^:\s]+:/.test(trimmed)) {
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
        env,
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
    return {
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
    };
  } catch {
    return null;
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

function formatElapsedDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.max(1, Math.round(durationMs))}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

/**
 * Formats the 4–5 line completion receipt for `wtlane pr <num>` (Designer spec §12).
 * Zero emoji, zero exclamation marks, real measured duration only.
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

  const titlePart = result.metadata.title ? ` ${result.metadata.title}` : "";
  const authorPart = result.metadata.author ? ` · @${result.metadata.author}` : "";
  const lines: string[] = [
    `${okGlyph} ${bold(`PR #${result.prNumber}`)}${titlePart}${authorPart} · ready in ${formatElapsedDuration(result.durationMs)}`,
  ];

  const headRef = result.metadata.headRefName ?? result.branch;
  const shortHead = result.upResult?.worktree.shortHead;
  const headPart = shortHead ? ` @ ${shortHead}` : "";
  lines.push(`  ${dim("lane")}  ${result.slug} · ${headRef}${headPart}`);

  if (result.previewUrl) {
    const openNote = result.opened ? " · opened" : "";
    lines.push(`  ${dim("url ")}  ${underline(result.previewUrl)}${openNote}`);
  }

  const resources = result.upResult ? Object.values(result.upResult.resources) : [];
  if (resources.length > 0) {
    const dbKinds = resources.map((r) => `${r.kind ?? r.driver ?? "state"} · isolated`).join(" · ");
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
    parts.push(`branch ${result.branch} deleted`);
  }

  return `${okGlyph} ${dim("wtlane")} ${bold("pr")}  ${parts.join(" · ")}\n`;
}

async function runPrDone(
  prNumber: number,
  options: PrOptions,
  startedAt: number,
): Promise<PrDoneResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const registryOpts: RegistryOptions = {
    env,
    ...options.registry,
  };

  const currentWorktree = await detectWorktree(cwd);
  const prBranch = `wtlane-pr-${prNumber}`;
  if (!PR_BRANCH_PATTERN.test(prBranch)) {
    throw new CliError("INVALID_PR_TARGET", `Refusing unsafe PR branch name "${prBranch}".`);
  }

  const expectedLane = await deriveSafeLanePath({
    primaryWorktreePath: currentWorktree.primaryWorktreePath,
    leafSlug: `pr-${prNumber}`,
  });

  const worktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
  const matchedWorktree = worktrees.find(
    (wt) => !wt.bare && (wt.branch === prBranch || wt.path === expectedLane.targetPath),
  );

  const warnings: string[] = [];
  let downResult: DownResult | null = null;
  let removedWorktree = false;
  let removedPath: string | null = null;

  if (matchedWorktree) {
    // ABSOLUTE SAFETY GUARDRAIL #1: Never touch the primary worktree.
    if (matchedWorktree.path === currentWorktree.primaryWorktreePath) {
      throw new CliError(
        "PRIMARY_WORKTREE_FORBIDDEN",
        `Refusing to remove primary worktree "${matchedWorktree.path}" via wtlane pr --done.`,
      );
    }

    // ABSOLUTE SAFETY GUARDRAIL #2: Never tear down a worktree checked out on main/master or unrelated branch.
    if (
      matchedWorktree.branch !== null &&
      matchedWorktree.branch !== prBranch &&
      (matchedWorktree.branch === "main" || matchedWorktree.branch === "master")
    ) {
      throw new CliError(
        "PRIMARY_BRANCH_FORBIDDEN",
        `Refusing to remove worktree checked out on protected branch "${matchedWorktree.branch}".`,
      );
    }

    removedPath = matchedWorktree.path;

    try {
      downResult = await runDown({
        worktreePath: matchedWorktree.path,
        configPath: options.configPath,
        configDir: options.configDir,
        homeDir: options.homeDir,
        registry: registryOpts,
        env,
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
  }

  // ABSOLUTE SAFETY GUARDRAIL #3: Only delete the strict `wtlane-pr-<n>` temporary branch,
  // and never if it is checked out by the primary or any other worktree.
  let deletedBranch = false;
  const remainingWorktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
  const stillCheckedOut = remainingWorktrees.some((wt) => wt.branch === prBranch);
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
    return runPrDone(parsed.number, options, startedAt);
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
  const ghMeta = await ghFetcher(parsed.number, currentWorktree.primaryWorktreePath, env);
  const metadata: PrMetadata = ghMeta ?? {
    ...(parsed.url ? { url: parsed.url } : {}),
    source: "git",
  };

  const worktrees = await listGitWorktrees(currentWorktree.primaryWorktreePath);
  const existingPrWorktree = worktrees.find((wt) => !wt.bare && wt.branch === prBranch);

  let targetWorktreePath: string;
  let createdWorktree = false;

  if (existingPrWorktree) {
    // Refresh PR ref without mutating checked-out branch directly if already checked out.
    await execGit(
      ["fetch", "origin", `pull/${parsed.number}/head`],
      currentWorktree.primaryWorktreePath,
      env,
    );
    targetWorktreePath = existingPrWorktree.path;
  } else {
    const lanePaths = await deriveSafeLanePath({
      primaryWorktreePath: currentWorktree.primaryWorktreePath,
      leafSlug: `pr-${parsed.number}`,
    });
    await mkdir(lanePaths.lanesDir, { recursive: true });

    await execGit(
      ["fetch", "origin", `+pull/${parsed.number}/head:refs/heads/${prBranch}`],
      currentWorktree.primaryWorktreePath,
      env,
    );
    await execGit(
      ["worktree", "add", "--", lanePaths.targetPath, prBranch],
      currentWorktree.primaryWorktreePath,
      env,
    );
    targetWorktreePath = await canonicalizePath(lanePaths.targetPath);
    createdWorktree = true;
  }

  let upResult: UpResult | null = null;
  const warnings: string[] = [];

  if (!options.noUp) {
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

  let opened = false;
  if (options.open && previewUrl) {
    const safeUrl = assertSafeLocalLaneUrl(previewUrl);
    const openRes = options.openBrowserFn
      ? await options.openBrowserFn(safeUrl)
      : await openLocalLaneUrlSafely(safeUrl, { env });
    opened = openRes.opened;
  }

  return {
    mode: "preview",
    prNumber: parsed.number,
    branch: prBranch,
    worktreePath: targetWorktreePath,
    slug,
    createdWorktree,
    metadata,
    upResult,
    previewUrl,
    opened,
    directiveWritten: directive.written,
    durationMs: Date.now() - startedAt,
    warnings,
  };
}
