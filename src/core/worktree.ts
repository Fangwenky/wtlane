import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { stripDirectiveEnv } from "../utils/terminal.js";
import type { Registry } from "./registry-schema.js";

const execFileAsync = promisify(execFile);

export const MAX_SLUG_LENGTH = 40;
export const FALLBACK_SLUG = "wt";
export const DEFAULT_SLUG_HASH_LENGTH = 4;

export type GitWorktreeErrorCode = "NOT_A_GIT_REPO" | "WORKTREE_PATH_NOT_FOUND" | "GIT_ERROR";

export class GitWorktreeError extends Error {
  readonly code: GitWorktreeErrorCode;

  constructor(code: GitWorktreeErrorCode, message: string) {
    super(message);
    this.name = "GitWorktreeError";
    this.code = code;
  }
}

export interface GitWorktreeEntry {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

export interface WorktreeInfo {
  readonly workspaceId: string;
  readonly gitCommonDir: string;
  readonly path: string;
  readonly primaryWorktreePath: string;
  readonly isPrimary: boolean;
  readonly branch: string | null;
  readonly head: string | null;
  readonly shortHead: string | null;
  readonly baseSlug: string;
  readonly worktrees: readonly GitWorktreeEntry[];
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Resolves symlinks for an existing path. If the leaf does not exist yet,
 * canonicalizes the deepest existing ancestor and re-joins the remaining
 * relative path segments (important on macOS where `/var` -> `/private/var`).
 */
export async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (!isErrnoException(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
      return resolved;
    }
  }

  const tailSegments: string[] = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = await realpath(cursor);
      return path.join(realAncestor, ...tailSegments);
    } catch (error) {
      if (!isErrnoException(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
        return resolved;
      }
    }
  }
}

async function execGit(args: readonly string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      env: stripDirectiveEnv(process.env),
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.replace(/(?:\r?\n)+$/, "");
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

/**
 * Parses `git worktree list --porcelain` output into structured entries.
 */
export function parseWorktreeListPorcelain(output: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  const blocks = output
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  for (const block of blocks) {
    let worktreePath = "";
    let head: string | null = null;
    let branch: string | null = null;
    let detached = false;
    let bare = false;
    let locked = false;
    let prunable = false;

    for (const rawLine of block.split(/\r?\n/)) {
      const noCr = rawLine.replace(/\r$/, "");
      if (noCr.startsWith("worktree ")) {
        worktreePath = noCr.slice("worktree ".length);
        continue;
      }
      const line = noCr.trim();
      if (line.startsWith("HEAD ")) {
        const sha = line.slice("HEAD ".length).trim();
        head = sha.length > 0 && !/^0+$/.test(sha) ? sha : null;
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
      }
    }

    if (worktreePath.length > 0) {
      entries.push({
        path: worktreePath,
        head,
        branch,
        detached,
        bare,
        locked,
        prunable,
      });
    }
  }

  return entries;
}

/**
 * Computes the deterministic 64-char lowercase hex workspace ID from the
 * canonical git common directory and worktree path.
 */
export function computeWorkspaceId(realGitCommonDir: string, realWorktreePath: string): string {
  return createHash("sha256").update(`${realGitCommonDir}\0${realWorktreePath}`).digest("hex");
}

/**
 * Converts a branch name or commit ref into a DNS-safe lowercase slug of at
 * most `maxLength` characters (default 40) with no leading or trailing hyphens.
 */
export function toDnsSafeSlug(raw: string, maxLength: number = MAX_SLUG_LENGTH): string {
  const sanitized = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  const truncated = sanitized.slice(0, maxLength).replace(/-+$/g, "");
  return truncated.length > 0 ? truncated : FALLBACK_SLUG;
}

function extractRouteSubdomain(host: string): string | null {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed || trimmed === "localhost" || trimmed === "127.0.0.1" || trimmed === "::1") {
    return null;
  }
  const dotIdx = trimmed.indexOf(".");
  if (dotIdx <= 0) {
    return trimmed;
  }
  return trimmed.slice(0, dotIdx);
}

function collectOccupiedSlugs(workspaceId: string, registry: Registry): Set<string> {
  const occupied = new Set<string>();

  for (const entry of Object.values(registry.workspaces)) {
    if (entry.workspace_id === workspaceId) {
      continue;
    }
    occupied.add(entry.slug.toLowerCase());
    for (const route of Object.values(entry.routes)) {
      const sub = extractRouteSubdomain(route.host);
      if (sub) {
        occupied.add(sub);
      }
    }
  }

  return occupied;
}

export function isSlugOccupiedByOther(
  slug: string,
  workspaceId: string,
  registry: Registry,
): boolean {
  const normalized = slug.trim().toLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  return collectOccupiedSlugs(workspaceId, registry).has(normalized);
}

/**
 * Resolves a globally unique DNS-safe slug against all other workspaces (and
 * their registered route hosts) in `registry.json`. When a collision occurs,
 * appends a deterministic short hash suffix derived from `workspaceId` while
 * staying within 40 characters and avoiding leading/trailing hyphens.
 */
export function resolveUniqueSlug(
  baseSlug: string,
  workspaceId: string,
  registry: Registry,
): string {
  const normalizedBase = toDnsSafeSlug(baseSlug, MAX_SLUG_LENGTH);
  const occupied = collectOccupiedSlugs(workspaceId, registry);

  if (!occupied.has(normalizedBase)) {
    return normalizedBase;
  }

  const normalizedId = workspaceId.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (
    let suffixLen = DEFAULT_SLUG_HASH_LENGTH;
    suffixLen <= Math.min(normalizedId.length, MAX_SLUG_LENGTH);
    suffixLen += 1
  ) {
    const suffix = normalizedId.slice(0, suffixLen);
    const maxBaseLen = MAX_SLUG_LENGTH - 1 - suffix.length;
    const trimmedBase =
      maxBaseLen > 0 ? normalizedBase.slice(0, maxBaseLen).replace(/-+$/g, "") : "";
    const candidate =
      trimmedBase.length > 0 ? `${trimmedBase}-${suffix}` : suffix.slice(0, MAX_SLUG_LENGTH);
    if (!occupied.has(candidate)) {
      return candidate;
    }
  }

  return normalizedId.slice(0, MAX_SLUG_LENGTH) || FALLBACK_SLUG;
}

export async function listGitWorktrees(repoDir: string): Promise<GitWorktreeEntry[]> {
  const porcelain = await execGit(["worktree", "list", "--porcelain"], repoDir);
  const rawEntries = parseWorktreeListPorcelain(porcelain);
  return Promise.all(
    rawEntries.map(async (entry) => ({
      ...entry,
      path: await canonicalizePath(entry.path),
    })),
  );
}

export async function detectWorktree(targetPath?: string): Promise<WorktreeInfo> {
  const requestedDir = path.resolve(targetPath ?? process.cwd());
  let cwd: string;
  try {
    cwd = await realpath(requestedDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      throw new GitWorktreeError(
        "WORKTREE_PATH_NOT_FOUND",
        `Worktree path does not exist: ${requestedDir}`,
      );
    }
    throw error;
  }

  const [revParseCombined, porcelain] = await Promise.all([
    execGit(["rev-parse", "--show-toplevel", "--git-common-dir"], cwd),
    execGit(["worktree", "list", "--porcelain"], cwd),
  ]);

  const revLines = revParseCombined
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0);
  const rawTopLevel = revLines[0] ?? cwd;
  const rawCommonDir = revLines[1] ?? ".git";

  const rawEntries = parseWorktreeListPorcelain(porcelain);
  const [worktreePath, gitCommonDir, worktrees] = await Promise.all([
    realpath(path.resolve(cwd, rawTopLevel)),
    realpath(path.resolve(cwd, rawCommonDir)),
    Promise.all(
      rawEntries.map(async (entry) => ({
        ...entry,
        path: await canonicalizePath(entry.path),
      })),
    ),
  ]);

  const primaryEntry = worktrees.find((entry) => !entry.bare) ?? worktrees[0];
  const primaryWorktreePath = primaryEntry ? primaryEntry.path : worktreePath;
  const isPrimary = worktreePath === primaryWorktreePath && !(primaryEntry?.bare ?? false);

  const currentEntry = worktrees.find((entry) => entry.path === worktreePath);
  let branch = currentEntry?.branch ?? null;
  const head = currentEntry?.head ?? null;
  // Derive 7-char short SHA directly from `git worktree list --porcelain`'s HEAD line
  // without spawning a redundant `git rev-parse --short HEAD` subprocess.
  let shortHead: string | null = head ? head.slice(0, 7) : null;

  if (!branch && !currentEntry?.detached) {
    // Handle freshly initialized repositories with an unborn HEAD branch.
    try {
      const symBranch = await execGit(["symbolic-ref", "--short", "HEAD"], worktreePath);
      if (symBranch.length > 0) {
        branch = symBranch;
      }
    } catch {
      // Detached HEAD or no symbolic ref; fall through to short SHA.
    }
  }

  if (!shortHead && (currentEntry?.detached || !branch)) {
    try {
      const revShort = await execGit(["rev-parse", "--short", "HEAD"], worktreePath);
      if (revShort.length > 0) {
        shortHead = revShort;
      }
    } catch {
      shortHead = null;
    }
  }

  const slugSource = branch ?? shortHead ?? FALLBACK_SLUG;
  const baseSlug = toDnsSafeSlug(slugSource, MAX_SLUG_LENGTH);
  const workspaceId = computeWorkspaceId(gitCommonDir, worktreePath);

  return {
    workspaceId,
    gitCommonDir,
    path: worktreePath,
    primaryWorktreePath,
    isPrimary,
    branch,
    head,
    shortHead,
    baseSlug,
    worktrees,
  };
}
