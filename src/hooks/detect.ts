import { lstatSync } from "node:fs";
import path from "node:path";

export type FastWorktreeKind = "linked" | "primary" | "not_git";

export interface FastWorktreeCheck {
  readonly kind: FastWorktreeKind;
  readonly isLinkedWorktree: boolean;
  readonly worktreeRoot: string | null;
}

/**
 * Ultra-fast (<1ms) linked git worktree detector using ONLY local `lstatSync`
 * calls walking upward from `cwd`. Never spawns `git` subprocesses.
 *
 * Git invariant:
 * - Primary worktree has `.git` as a **directory**.
 * - Linked git worktree has `.git` as a **regular file** (`gitdir: ...`).
 * - Non-git directory has no `.git` ancestor.
 */
export function detectLinkedWorktreeFast(cwd: string): FastWorktreeCheck {
  let cursor = path.resolve(cwd);

  while (true) {
    const gitMarker = path.join(cursor, ".git");
    try {
      const info = lstatSync(gitMarker);
      if (info.isFile()) {
        return {
          kind: "linked",
          isLinkedWorktree: true,
          worktreeRoot: cursor,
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
