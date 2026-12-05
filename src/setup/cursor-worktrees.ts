import path from "node:path";
import { CliError } from "../cli/output.js";
import { resolvePathInsideRootOrFuture } from "../config/env-renderer.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { type JsonRecord, readJsonObjectFile } from "./json-merge.js";

export const CURSOR_WORKTREE_SETUP_CMD = "wtlane up --worktree . --non-interactive" as const;

export interface CursorWorktreesMergeOptions {
  readonly projectRoot: string;
  readonly dryRun?: boolean;
}

export interface CursorWorktreesMergeResult {
  readonly status: "created" | "updated" | "unchanged" | "planned";
  readonly filePath: string;
  readonly command: string;
  readonly message: string;
}

/**
 * Non-destructively creates or merges project-level `.cursor/worktrees.json`,
 * idempotently appending `wtlane up --worktree . --non-interactive` to
 * `setup-worktree-unix` while preserving all existing commands and keys.
 * Strictly refuses to overwrite malformed or non-object JSON files.
 */
export async function mergeCursorWorktreesConfig(
  options: CursorWorktreesMergeOptions,
): Promise<CursorWorktreesMergeResult> {
  const projectRoot = path.resolve(options.projectRoot);
  let filePath: string;
  try {
    filePath = await resolvePathInsideRootOrFuture(
      projectRoot,
      path.join(".cursor", "worktrees.json"),
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError(
      "INVALID_CONFIG",
      `Refusing to write Cursor worktrees config outside project root "${projectRoot}": ${msg}`,
    );
  }
  const dryRun = Boolean(options.dryRun);

  const existing = await readJsonObjectFile(filePath);
  if (existing.kind === "invalid") {
    throw new CliError(
      "INVALID_CONFIG",
      `Refusing to overwrite invalid JSON in ${filePath}: ${existing.reason}`,
    );
  }

  const existed = existing.kind === "ok";
  const fileMode = existing.kind === "ok" ? existing.mode : 0o644;
  const root: JsonRecord = existing.kind === "ok" ? { ...existing.data } : {};

  const rawUnix = root["setup-worktree-unix"];
  let nextUnix: string[];

  if (rawUnix === undefined) {
    nextUnix = [CURSOR_WORKTREE_SETUP_CMD];
  } else if (Array.isArray(rawUnix)) {
    const hasInvalidEntry = rawUnix.some((entry) => typeof entry !== "string");
    if (hasInvalidEntry) {
      throw new CliError(
        "INVALID_CONFIG",
        `Refusing to overwrite ${filePath}: "setup-worktree-unix" must be an array of strings.`,
      );
    }
    const existingCommands = rawUnix as string[];
    const alreadyPresent = existingCommands.some((cmd) => cmd.trim() === CURSOR_WORKTREE_SETUP_CMD);
    if (alreadyPresent) {
      return {
        status: "unchanged",
        filePath,
        command: CURSOR_WORKTREE_SETUP_CMD,
        message: `${filePath} already contains "${CURSOR_WORKTREE_SETUP_CMD}" in setup-worktree-unix`,
      };
    }
    nextUnix = [...existingCommands, CURSOR_WORKTREE_SETUP_CMD];
  } else if (typeof rawUnix === "string") {
    if (rawUnix.trim() === CURSOR_WORKTREE_SETUP_CMD) {
      return {
        status: "unchanged",
        filePath,
        command: CURSOR_WORKTREE_SETUP_CMD,
        message: `${filePath} already contains "${CURSOR_WORKTREE_SETUP_CMD}" in setup-worktree-unix`,
      };
    }
    nextUnix =
      rawUnix.trim().length > 0
        ? [rawUnix, CURSOR_WORKTREE_SETUP_CMD]
        : [CURSOR_WORKTREE_SETUP_CMD];
  } else {
    throw new CliError(
      "INVALID_CONFIG",
      `Refusing to overwrite ${filePath}: "setup-worktree-unix" must be a string or string array.`,
    );
  }

  if (dryRun) {
    return {
      status: "planned",
      filePath,
      command: CURSOR_WORKTREE_SETUP_CMD,
      message: existed
        ? `Would append "${CURSOR_WORKTREE_SETUP_CMD}" to setup-worktree-unix in ${filePath}`
        : `Would create ${filePath} with setup-worktree-unix`,
    };
  }

  root["setup-worktree-unix"] = nextUnix;
  await writeFileAtomic(filePath, `${JSON.stringify(root, null, 2)}\n`, { mode: fileMode });

  return {
    status: existed ? "updated" : "created",
    filePath,
    command: CURSOR_WORKTREE_SETUP_CMD,
    message: existed
      ? `Appended "${CURSOR_WORKTREE_SETUP_CMD}" to setup-worktree-unix in ${filePath}`
      : `Created ${filePath} with Cursor worktree setup hook`,
  };
}
