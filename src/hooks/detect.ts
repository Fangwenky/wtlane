import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

export type FastWorktreeKind = "linked" | "primary" | "not_git";

export interface FastWorktreeCheck {
  readonly kind: FastWorktreeKind;
  readonly isLinkedWorktree: boolean;
  readonly worktreeRoot: string | null;
}

const MAX_GIT_FILE_BYTES = 8192;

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
 * Parses the contents of a `.git` regular file and returns `true` ONLY when its
 * `gitdir:` target points to a real Git linked worktree admin directory
 * (`.../worktrees/<name>`), rejecting Git submodules (`.../modules/<name>`),
 * submodules inside linked worktrees (`.../worktrees/<wt>/modules/<name>`),
 * and malformed/empty files.
 */
export function isLinkedWorktreeGitFileContent(content: string): boolean {
  const cleaned = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const firstNonEmptyLine = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (!firstNonEmptyLine) {
    return false;
  }

  const match = /^gitdir:\s*(.+)$/i.exec(firstNonEmptyLine);
  if (!match?.[1]) {
    return false;
  }

  const rawGitDir = match[1].trim();
  if (rawGitDir.length === 0 || hasControlChars(rawGitDir)) {
    return false;
  }

  // Normalize both POSIX `/` and Windows `\` separators and strip trailing slashes.
  const normalized = rawGitDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) {
    return false;
  }

  const parentSegment = segments[segments.length - 2];
  const leafSegment = segments[segments.length - 1];
  if (parentSegment !== "worktrees") {
    return false;
  }
  if (!leafSegment || leafSegment === "." || leafSegment === ".." || leafSegment === "modules") {
    return false;
  }

  return true;
}

/**
 * Ultra-fast (<5ms) linked git worktree detector using ONLY local `lstatSync`
 * and bounded `readFileSync` calls walking upward from `cwd`. Never spawns
 * `git` subprocesses.
 *
 * Git invariant:
 * - Primary worktree has `.git` as a **directory**.
 * - Linked git worktree has `.git` as a **regular file** whose `gitdir:` points
 *   to `.../worktrees/<name>` (distinguished from Git submodules pointing to
 *   `.../modules/<name>`).
 * - Non-git directory has no `.git` ancestor.
 */
export function detectLinkedWorktreeFast(cwd: string): FastWorktreeCheck {
  let cursor = path.resolve(cwd);

  while (true) {
    const gitMarker = path.join(cursor, ".git");
    try {
      const info = lstatSync(gitMarker);
      if (info.isFile()) {
        if (info.size > 0 && info.size <= MAX_GIT_FILE_BYTES) {
          try {
            const raw = readFileSync(gitMarker, "utf8");
            if (isLinkedWorktreeGitFileContent(raw)) {
              return {
                kind: "linked",
                isLinkedWorktree: true,
                worktreeRoot: cursor,
              };
            }
          } catch {
            // Unreadable `.git` file degrades safely to non-linked.
          }
        }
        return {
          kind: "not_git",
          isLinkedWorktree: false,
          worktreeRoot: null,
        };
      }
      if (info.isDirectory()) {
        return {
          kind: "primary",
          isLinkedWorktree: false,
          worktreeRoot: cursor,
        };
      }
      return {
        kind: "not_git",
        isLinkedWorktree: false,
        worktreeRoot: null,
      };
    } catch {
      // `.git` does not exist in `cursor`; walk upward.
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return {
        kind: "not_git",
        isLinkedWorktree: false,
        worktreeRoot: null,
      };
    }
    cursor = parent;
  }
}
