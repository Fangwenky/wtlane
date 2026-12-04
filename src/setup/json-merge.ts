import { readFile, stat } from "node:fs/promises";
import { writeFileAtomic } from "../utils/atomic-file.js";
import type { StatePathOptions } from "../utils/xdg.js";
import { createConfigBackup } from "./backup.js";

export type JsonRecord = Record<string, unknown>;

export function isPlainObject(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export type ReadJsonResult =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly data: JsonRecord; readonly mode: number }
  | { readonly kind: "invalid"; readonly reason: string };

export async function readJsonObjectFile(filePath: string): Promise<ReadJsonResult> {
  let raw: string;
  let mode = 0o644;
  try {
    const info = await stat(filePath);
    mode = info.mode & 0o777;
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { kind: "missing" };
    }
    throw error;
  }

  if (raw.trim().length === 0) {
    return { kind: "invalid", reason: "file is empty or not valid JSON" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      kind: "invalid",
      reason: `JSON.parse failed (file may contain syntax errors or JSONC comments): ${msg}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      kind: "invalid",
      reason: "top-level JSON value is not an object",
    };
  }

  return { kind: "ok", data: parsed, mode };
}

export interface JsonMergeEntryOptions {
  readonly filePath: string;
  readonly containerKey: string;
  readonly entryKey: string;
  readonly entryValue: unknown;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
  readonly manualSnippet: string;
}

export interface JsonMergeEntryResult {
  readonly status: "installed" | "updated" | "unchanged" | "skipped" | "planned";
  readonly backupPath?: string;
  readonly message: string;
  readonly manualSnippet?: string;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Safely merges `{ [containerKey]: { [entryKey]: entryValue } }` into a JSON
 * config file. Never overwrites invalid JSON, JSONC with comments, or files
 * whose container key is non-object. Always creates a backup before modifying
 * an existing file and writes atomically.
 */
export async function mergeJsonMcpEntry(
  options: JsonMergeEntryOptions,
): Promise<JsonMergeEntryResult> {
  const existing = await readJsonObjectFile(options.filePath);

  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      message: `Skipped ${options.filePath}: ${existing.reason}. Refusing to overwrite; add wtlane manually.`,
      manualSnippet: options.manualSnippet,
    };
  }

  let root: JsonRecord;
  let existed = false;
  let fileMode = 0o644;

  if (existing.kind === "missing") {
    root = {};
  } else {
    root = { ...existing.data };
    existed = true;
    fileMode = existing.mode;
  }

  const currentContainer = root[options.containerKey];
  if (currentContainer !== undefined && !isPlainObject(currentContainer)) {
    return {
      status: "skipped",
      message: `Skipped ${options.filePath}: "${options.containerKey}" is not a JSON object. Refusing to overwrite.`,
      manualSnippet: options.manualSnippet,
    };
  }

  const containerCopy: JsonRecord = currentContainer ? { ...currentContainer } : {};
  const previousEntry = containerCopy[options.entryKey];

  if (previousEntry !== undefined && deepEqualJson(previousEntry, options.entryValue)) {
    return {
      status: "unchanged",
      message: `${options.filePath} already contains "${options.containerKey}.${options.entryKey}"`,
    };
  }

  if (options.dryRun) {
    return {
      status: "planned",
      message: existed
        ? `Would back up and merge "${options.containerKey}.${options.entryKey}" into ${options.filePath}`
        : `Would create ${options.filePath} with "${options.containerKey}.${options.entryKey}"`,
    };
  }

  let backupPath: string | undefined;
  if (existed) {
    backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  }

  containerCopy[options.entryKey] = options.entryValue;
  root[options.containerKey] = containerCopy;

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: fileMode,
  });

  return {
    status: previousEntry === undefined ? "installed" : "updated",
    backupPath,
    message:
      previousEntry === undefined
        ? `Registered "${options.containerKey}.${options.entryKey}" in ${options.filePath}`
        : `Updated "${options.containerKey}.${options.entryKey}" in ${options.filePath}`,
  };
}

export interface JsonRemoveEntryOptions {
  readonly filePath: string;
  readonly containerKey: string;
  readonly entryKey: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}

export interface JsonRemoveEntryResult {
  readonly status: "removed" | "unchanged" | "skipped" | "planned";
  readonly backupPath?: string;
  readonly message: string;
}

/**
 * Safely removes only `root[containerKey][entryKey]` from a JSON config file,
 * backing up the file first and preserving all other keys untouched.
 */
export async function removeJsonMcpEntry(
  options: JsonRemoveEntryOptions,
): Promise<JsonRemoveEntryResult> {
  const existing = await readJsonObjectFile(options.filePath);

  if (existing.kind === "missing") {
    return {
      status: "unchanged",
      message: `${options.filePath} does not exist (nothing to remove)`,
    };
  }

  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      message: `Skipped uninstall on ${options.filePath}: ${existing.reason}`,
    };
  }

  const currentContainer = existing.data[options.containerKey];
  if (!isPlainObject(currentContainer) || !(options.entryKey in currentContainer)) {
    return {
      status: "unchanged",
      message: `${options.filePath} does not contain "${options.containerKey}.${options.entryKey}"`,
    };
  }

  if (options.dryRun) {
    return {
      status: "planned",
      message: `Would back up and remove "${options.containerKey}.${options.entryKey}" from ${options.filePath}`,
    };
  }

  const backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  const root: JsonRecord = { ...existing.data };
  const containerCopy: JsonRecord = { ...currentContainer };
  delete containerCopy[options.entryKey];
  root[options.containerKey] = containerCopy;

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: existing.mode,
  });

  return {
    status: "removed",
    backupPath,
    message: `Removed "${options.containerKey}.${options.entryKey}" from ${options.filePath}`,
  };
}
