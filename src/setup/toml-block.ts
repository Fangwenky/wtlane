import { readFile, stat } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import { writeFileAtomic } from "../utils/atomic-file.js";
import type { StatePathOptions } from "../utils/xdg.js";
import { createConfigBackup } from "./backup.js";

export const CODEX_MANAGED_START = "# >>> wtlane managed" as const;
export const CODEX_MANAGED_END = "# <<< wtlane managed" as const;

export const CODEX_WTLANE_MCP_SNIPPET = [
  "[mcp_servers.wtlane]",
  'command = "wtlane"',
  'args = ["mcp"]',
].join("\n");

export const CODEX_MANAGED_BLOCK = [
  CODEX_MANAGED_START,
  CODEX_WTLANE_MCP_SNIPPET,
  CODEX_MANAGED_END,
].join("\n");

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

interface BlockBounds {
  readonly found: boolean;
  readonly malformed: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly reason?: string;
}

function findManagedBlockBounds(content: string): BlockBounds {
  const startRegex = /^[ \t]*# >>> wtlane managed[ \t]*$/gm;
  const endRegex = /^[ \t]*# <<< wtlane managed[ \t]*$/gm;

  const starts: Array<{ index: number; end: number }> = [];
  let match = startRegex.exec(content);
  while (match !== null) {
    starts.push({ index: match.index, end: match.index + match[0].length });
    match = startRegex.exec(content);
  }

  const ends: Array<{ index: number; end: number }> = [];
  match = endRegex.exec(content);
  while (match !== null) {
    ends.push({ index: match.index, end: match.index + match[0].length });
    match = endRegex.exec(content);
  }

  if (starts.length === 0 && ends.length === 0) {
    return { found: false, malformed: false, startIndex: -1, endIndex: -1 };
  }

  if (starts.length !== 1 || ends.length !== 1) {
    return {
      found: false,
      malformed: true,
      startIndex: -1,
      endIndex: -1,
      reason: `Malformed wtlane managed block markers (found ${starts.length} start and ${ends.length} end marker(s))`,
    };
  }

  const start = starts[0];
  const end = ends[0];
  if (!start || !end || end.index <= start.end) {
    return {
      found: false,
      malformed: true,
      startIndex: -1,
      endIndex: -1,
      reason: "Malformed wtlane managed block markers (end marker precedes start marker)",
    };
  }

  return {
    found: true,
    malformed: false,
    startIndex: start.index,
    endIndex: end.end,
  };
}

function stripManagedBlock(content: string, bounds: BlockBounds): string {
  if (!bounds.found) {
    return content;
  }
  const before = content.slice(0, bounds.startIndex);
  const after = content.slice(bounds.endIndex);
  return `${before}${after}`;
}

/**
 * Checks whether `[mcp_servers.wtlane]` (or an equivalent table/entry) exists
 * outside the wtlane managed block. Uses both regex detection and `smol-toml`
 * parsing so comments are never confused with active sections and inline table
 * forms (`[mcp_servers]\nwtlane = { ... }`) are also caught.
 */
export function hasUserManagedCodexWtlaneSection(contentWithoutManagedBlock: string): boolean {
  const sectionHeaderPattern =
    /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:wtlane|"wtlane"|'wtlane')[ \t]*(?:\]|\.)/m;
  if (sectionHeaderPattern.test(contentWithoutManagedBlock)) {
    return true;
  }

  try {
    const parsed = parseToml(contentWithoutManagedBlock) as Record<string, unknown>;
    const mcpServers = parsed.mcp_servers;
    if (
      typeof mcpServers === "object" &&
      mcpServers !== null &&
      !Array.isArray(mcpServers) &&
      "wtlane" in mcpServers
    ) {
      return true;
    }
  } catch {
    // If the user's TOML has something unparseable, fall back to regex check above.
  }

  return false;
}

export function inspectCodexTomlStatus(content: string): "managed" | "user_managed" | "absent" {
  const bounds = findManagedBlockBounds(content);
  const outside = stripManagedBlock(content, bounds);
  if (hasUserManagedCodexWtlaneSection(outside)) {
    return "user_managed";
  }
  if (bounds.found) {
    return "managed";
  }
  return "absent";
}

export interface CodexTomlMergeResult {
  readonly status: "installed" | "updated" | "unchanged" | "skipped" | "planned";
  readonly backupPath?: string;
  readonly message: string;
  readonly manualSnippet?: string;
}

export async function mergeCodexTomlMcp(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<CodexTomlMergeResult> {
  let existed = false;
  let existingContent = "";
  let fileMode = 0o644;

  try {
    const info = await stat(options.filePath);
    fileMode = info.mode & 0o777;
    existingContent = await readFile(options.filePath, "utf8");
    existed = true;
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  const bounds = findManagedBlockBounds(existingContent);
  if (bounds.malformed) {
    return {
      status: "skipped",
      message: `Skipped ${options.filePath}: ${bounds.reason}. Refusing to overwrite.`,
      manualSnippet: CODEX_WTLANE_MCP_SNIPPET,
    };
  }

  const outsideContent = stripManagedBlock(existingContent, bounds);
  if (hasUserManagedCodexWtlaneSection(outsideContent)) {
    return {
      status: "skipped",
      message: `Skipped ${options.filePath}: user-defined [mcp_servers.wtlane] already exists outside wtlane managed block. Refusing to overwrite.`,
      manualSnippet: CODEX_WTLANE_MCP_SNIPPET,
    };
  }

  let nextContent: string;
  let isUpdate = false;

  if (bounds.found) {
    const currentBlock = existingContent.slice(bounds.startIndex, bounds.endIndex);
    if (currentBlock === CODEX_MANAGED_BLOCK) {
      return {
        status: "unchanged",
        message: `${options.filePath} already contains an up-to-date wtlane managed block`,
      };
    }
    nextContent = `${existingContent.slice(0, bounds.startIndex)}${CODEX_MANAGED_BLOCK}${existingContent.slice(bounds.endIndex)}`;
    if (!nextContent.endsWith("\n")) {
      nextContent += "\n";
    }
    isUpdate = true;
  } else if (existingContent.length === 0) {
    nextContent = `${CODEX_MANAGED_BLOCK}\n`;
  } else {
    const sep = existingContent.endsWith("\n\n")
      ? ""
      : existingContent.endsWith("\n")
        ? "\n"
        : "\n\n";
    nextContent = `${existingContent}${sep}${CODEX_MANAGED_BLOCK}\n`;
  }

  if (options.dryRun) {
    return {
      status: "planned",
      message: existed
        ? `Would back up and write wtlane managed block to ${options.filePath}`
        : `Would create ${options.filePath} with wtlane managed block`,
    };
  }

  let backupPath: string | undefined;
  if (existed) {
    backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  }

  await writeFileAtomic(options.filePath, nextContent, { mode: fileMode });

  return {
    status: isUpdate ? "updated" : "installed",
    backupPath,
    message: isUpdate
      ? `Updated wtlane managed block in ${options.filePath}`
      : `Added wtlane managed block to ${options.filePath}`,
  };
}

export interface CodexTomlRemoveResult {
  readonly status: "removed" | "unchanged" | "skipped" | "planned";
  readonly backupPath?: string;
  readonly message: string;
}

export async function removeCodexTomlMcp(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<CodexTomlRemoveResult> {
  let existingContent: string;
  let fileMode = 0o644;

  try {
    const info = await stat(options.filePath);
    fileMode = info.mode & 0o777;
    existingContent = await readFile(options.filePath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return {
        status: "unchanged",
        message: `${options.filePath} does not exist (nothing to remove)`,
      };
    }
    throw error;
  }

  const bounds = findManagedBlockBounds(existingContent);
  if (bounds.malformed) {
    return {
      status: "skipped",
      message: `Skipped uninstall on ${options.filePath}: ${bounds.reason}`,
    };
  }

  if (!bounds.found) {
    return {
      status: "unchanged",
      message: `${options.filePath} has no wtlane managed block (user config untouched)`,
    };
  }

  if (options.dryRun) {
    return {
      status: "planned",
      message: `Would back up and remove wtlane managed block from ${options.filePath}`,
    };
  }

  const backupPath = await createConfigBackup(options.filePath, options.stateOpts);

  let before = existingContent.slice(0, bounds.startIndex);
  let after = existingContent.slice(bounds.endIndex);

  // Clean up leading newline on `after` and avoid leaving triple blank lines.
  if (after.startsWith("\r\n")) {
    after = after.slice(2);
  } else if (after.startsWith("\n")) {
    after = after.slice(1);
  }

  if (before.endsWith("\n\n") && after.length === 0) {
    before = before.slice(0, -1);
  } else if (before.endsWith("\n\n") && after.startsWith("\n")) {
    after = after.slice(1);
  }

  const cleaned = `${before}${after}`;
  await writeFileAtomic(options.filePath, cleaned, { mode: fileMode });

  return {
    status: "removed",
    backupPath,
    message: `Removed wtlane managed block from ${options.filePath}`,
  };
}
