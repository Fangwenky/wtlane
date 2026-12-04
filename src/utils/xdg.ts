import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GLOBAL_CONFIG_FILENAME,
  REPO_CONFIGS_DIRNAME,
  WORKSPACES_ARTIFACTS_DIRNAME,
  WTLANE_CONFIG_DIR_ENV,
  WTLANE_NAME,
  WTLANE_STATE_DIR_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_STATE_HOME_ENV,
} from "../config/constants.js";

export const REGISTRY_FILENAME = "registry.json" as const;
export const REGISTRY_LOCK_FILENAME = "registry.lock" as const;
export const PROXY_PID_FILENAME = "proxy.pid" as const;
export const PROXY_SOCK_FILENAME = "proxy.sock" as const;
export const PROXY_LOG_FILENAME = "proxy.log" as const;
export const PROXY_LOCK_FILENAME = "proxy.lock" as const;
export const PROXY_META_FILENAME = "proxy-meta.json" as const;

export const REPO_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const WORKSPACE_ID_PATTERN = /^[a-f0-9]{64}$/;

export class XdgPathSecurityError extends Error {
  readonly target: string;

  constructor(target: string, message: string) {
    super(message);
    this.name = "XdgPathSecurityError";
    this.target = target;
  }
}

export interface StatePathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stateDir?: string;
}

export interface ConfigPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  configDir?: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Synchronously canonicalizes `targetPath` via `realpathSync`, falling back to
 * canonicalizing the deepest existing ancestor when the leaf does not exist
 * (consistent with async `canonicalizePath`, including macOS `/var` -> `/private/var`).
 */
function canonicalizePathSync(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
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
      const realAncestor = realpathSync(cursor);
      return path.join(realAncestor, ...tailSegments);
    } catch (error) {
      if (!isErrnoException(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
        return resolved;
      }
    }
  }
}

/**
 * Resolves the wtlane state directory with strict precedence:
 * 1. $WTLANE_STATE_DIR (if non-empty)
 * 2. $XDG_STATE_HOME/wtlane (if $XDG_STATE_HOME is non-empty)
 * 3. ~/.local/state/wtlane
 */
export function resolveStateDir(options: StatePathOptions = {}): string {
  const explicit = options.stateDir?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }

  const env = options.env ?? process.env;

  const wtlaneStateDir = env[WTLANE_STATE_DIR_ENV]?.trim();
  if (wtlaneStateDir) {
    return path.resolve(wtlaneStateDir);
  }

  const xdgStateHome = env[XDG_STATE_HOME_ENV]?.trim();
  if (xdgStateHome) {
    return path.resolve(xdgStateHome, WTLANE_NAME);
  }

  const homeDir = options.homeDir ?? os.homedir();
  return path.resolve(homeDir, ".local", "state", WTLANE_NAME);
}

/**
 * Resolves the wtlane config directory with strict precedence:
 * 1. options.configDir (if non-empty)
 * 2. $WTLANE_CONFIG_DIR (if non-empty)
 * 3. $XDG_CONFIG_HOME/wtlane (if $XDG_CONFIG_HOME is non-empty)
 * 4. ~/.config/wtlane
 */
export function resolveConfigDir(options: ConfigPathOptions = {}): string {
  const explicit = options.configDir?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }

  const env = options.env ?? process.env;

  const wtlaneConfigDir = env[WTLANE_CONFIG_DIR_ENV]?.trim();
  if (wtlaneConfigDir) {
    return path.resolve(wtlaneConfigDir);
  }

  const xdgConfigHome = env[XDG_CONFIG_HOME_ENV]?.trim();
  if (xdgConfigHome) {
    return path.resolve(xdgConfigHome, WTLANE_NAME);
  }

  const homeDir = options.homeDir ?? os.homedir();
  return path.resolve(homeDir, ".config", WTLANE_NAME);
}

export function resolveGlobalConfigPath(options: ConfigPathOptions = {}): string {
  return path.join(resolveConfigDir(options), GLOBAL_CONFIG_FILENAME);
}

export function resolveRepoConfigsDir(options: ConfigPathOptions = {}): string {
  return path.join(resolveConfigDir(options), REPO_CONFIGS_DIRNAME);
}

/**
 * Computes a deterministic, filesystem-safe `<repoKey>` from `gitCommonDir`:
 * 1. Canonicalizes `gitCommonDir` (matching `realpath` normalization).
 * 2. Extracts the repository name (parent dir name if ending in `.git`, or
 *    basename with trailing `.git` stripped for bare repositories).
 * 3. Sanitizes the name to lowercase `[a-z0-9-]` (falling back to `"repo"`).
 * 4. Appends `-${sha256(canonicalGitCommonDir).slice(0, 8)}`.
 */
export function buildRepoKey(gitCommonDir: string): string {
  if (!gitCommonDir || gitCommonDir.trim().length === 0) {
    throw new XdgPathSecurityError(gitCommonDir, "gitCommonDir must not be empty");
  }

  const canonical = canonicalizePathSync(gitCommonDir);
  const base = path.basename(canonical);
  let rawName: string;
  if (base === ".git") {
    rawName = path.basename(path.dirname(canonical));
  } else if (base.endsWith(".git") && base.length > 4) {
    rawName = base.slice(0, -4);
  } else {
    rawName = base;
  }

  const sanitized = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");

  const safeName = sanitized.length > 0 ? sanitized : "repo";
  const hash8 = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${safeName}-${hash8}`;
}

export function assertValidRepoKey(repoKey: string): string {
  if (
    !repoKey ||
    repoKey.includes("/") ||
    repoKey.includes("\\") ||
    repoKey.includes("..") ||
    !REPO_KEY_PATTERN.test(repoKey)
  ) {
    throw new XdgPathSecurityError(
      repoKey,
      `Invalid repoKey ${JSON.stringify(repoKey)}: must match ${REPO_KEY_PATTERN.toString()} without path traversal`,
    );
  }
  return repoKey;
}

export function assertValidWorkspaceId(workspaceId: string): string {
  if (
    !workspaceId ||
    workspaceId.includes("/") ||
    workspaceId.includes("\\") ||
    workspaceId.includes("..") ||
    !WORKSPACE_ID_PATTERN.test(workspaceId)
  ) {
    throw new XdgPathSecurityError(
      workspaceId,
      `Invalid workspaceId ${JSON.stringify(workspaceId)}: must be a 64-character lowercase hex SHA-256 digest`,
    );
  }
  return workspaceId;
}

export function resolveRepoSidecarConfigPath(
  repoKey: string,
  options: ConfigPathOptions = {},
): string {
  const validKey = assertValidRepoKey(repoKey);
  const reposDir = resolveRepoConfigsDir(options);
  const target = path.resolve(reposDir, `${validKey}.toml`);
  if (path.dirname(target) !== reposDir) {
    throw new XdgPathSecurityError(
      repoKey,
      `Sidecar config path for "${repoKey}" escapes "${reposDir}"`,
    );
  }
  return target;
}

export function resolveWorkspacesArtifactsRoot(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), WORKSPACES_ARTIFACTS_DIRNAME);
}

export function resolveWorkspaceArtifactDir(
  workspaceId: string,
  options: StatePathOptions = {},
): string {
  const validId = assertValidWorkspaceId(workspaceId);
  const workspacesRoot = resolveWorkspacesArtifactsRoot(options);
  const target = path.resolve(workspacesRoot, validId);
  if (path.dirname(target) !== workspacesRoot) {
    throw new XdgPathSecurityError(
      workspaceId,
      `Workspace artifact directory for "${workspaceId}" escapes "${workspacesRoot}"`,
    );
  }
  return target;
}

export function resolveRegistryPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), REGISTRY_FILENAME);
}

export function resolveRegistryLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), REGISTRY_LOCK_FILENAME);
}

export function resolveProxyPidPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_PID_FILENAME);
}

export function resolveProxySockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_SOCK_FILENAME);
}

export function resolveProxyLogPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_LOG_FILENAME);
}

export function resolveProxyLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_LOCK_FILENAME);
}

export function resolveProxyMetaPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_META_FILENAME);
}

export async function ensureStateDir(stateDir: string): Promise<string> {
  const resolved = path.resolve(stateDir);
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  await chmod(resolved, 0o700);
  return resolved;
}

export async function ensureConfigDir(configDir: string): Promise<string> {
  const resolved = path.resolve(configDir);
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  await chmod(resolved, 0o700);
  return resolved;
}

export async function ensureRepoConfigsDir(options: ConfigPathOptions = {}): Promise<string> {
  const configDir = await ensureConfigDir(resolveConfigDir(options));
  const reposDir = path.join(configDir, REPO_CONFIGS_DIRNAME);
  await mkdir(reposDir, { recursive: true, mode: 0o700 });
  await chmod(reposDir, 0o700);
  return reposDir;
}

export async function ensureWorkspaceArtifactDir(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<string> {
  const stateDir = await ensureStateDir(resolveStateDir(options));
  const workspacesRoot = path.join(stateDir, WORKSPACES_ARTIFACTS_DIRNAME);
  await mkdir(workspacesRoot, { recursive: true, mode: 0o700 });
  await chmod(workspacesRoot, 0o700);

  const artifactDir = resolveWorkspaceArtifactDir(workspaceId, { ...options, stateDir });
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  await chmod(artifactDir, 0o700);
  return artifactDir;
}

/**
 * Safely deletes `<stateDir>/workspaces/<workspaceId>` after verifying:
 * 1. `workspaceId` strictly matches 64-char hex SHA-256 format.
 * 2. Target path is strictly a direct child of `<stateDir>/workspaces/`.
 * 3. Target is not a symlink and its canonical parent equals canonical `workspaces/`.
 */
export async function removeWorkspaceArtifactDir(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<boolean> {
  const validId = assertValidWorkspaceId(workspaceId);
  const workspacesRoot = resolveWorkspacesArtifactsRoot(options);
  const targetDir = resolveWorkspaceArtifactDir(validId, options);

  let entryStat: Awaited<ReturnType<typeof lstat>>;
  try {
    entryStat = await lstat(targetDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }

  if (entryStat.isSymbolicLink()) {
    throw new XdgPathSecurityError(
      targetDir,
      `Refusing to remove workspace artifact directory "${targetDir}": target is a symbolic link`,
    );
  }

  const [realRoot, realTarget] = await Promise.all([realpath(workspacesRoot), realpath(targetDir)]);
  if (path.dirname(realTarget) !== realRoot || path.basename(realTarget) !== validId) {
    throw new XdgPathSecurityError(
      targetDir,
      `Refusing to remove workspace artifact directory "${targetDir}": resolved path escapes "${realRoot}"`,
    );
  }

  await rm(realTarget, { recursive: true, force: true });
  return true;
}
