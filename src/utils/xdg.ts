import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BACKUPS_DIRNAME,
  GLOBAL_CONFIG_FILENAME,
  REPO_CONFIGS_DIRNAME,
  SETUP_MANIFEST_FILENAME,
  WORKSPACES_ARTIFACTS_DIRNAME,
  WTLANE_CONFIG_DIR_ENV,
  WTLANE_NAME,
  WTLANE_STATE_DIR_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_STATE_HOME_ENV,
} from "../config/constants.js";

export const REGISTRY_FILENAME = "registry.json" as const;
export const REGISTRY_LOCK_FILENAME = "registry.lock" as const;
export const TRUST_FILENAME = "trust.json" as const;
export const PROXY_PID_FILENAME = "proxy.pid" as const;
export const PROXY_SOCK_FILENAME = "proxy.sock" as const;
export const PROXY_LOG_FILENAME = "proxy.log" as const;
export const PROXY_LOCK_FILENAME = "proxy.lock" as const;
export const PROXY_META_FILENAME = "proxy-meta.json" as const;
export const UI_PID_FILENAME = "ui.pid" as const;
export const UI_LOCK_FILENAME = "ui.lock" as const;
export const UI_LOG_FILENAME = "ui.log" as const;
export const WORKSPACE_PROCS_DIRNAME = "procs" as const;
export const WORKSPACE_LOGS_DIRNAME = "logs" as const;
export const WORKSPACE_SNAPSHOTS_DIRNAME = "snapshots" as const;
export const SNAPSHOT_INDEX_FILENAME = "index.json" as const;
export const STATS_FILENAME = "stats.json" as const;
export const STATS_LOCK_FILENAME = "stats.lock" as const;
export const CERTS_DIRNAME = "certs" as const;
export const BIN_DIRNAME = "bin" as const;
export const HOOK_FAST_SH_FILENAME = "wtlane-hook-fast.sh" as const;
export const WORKSPACE_OPS_LOCK_FILENAME = "ops.lock" as const;
export const WORKSPACE_AUDIT_LOG_FILENAME = "audit.jsonl" as const;
export const LAST_LANE_FILENAME = "last-lane.json" as const;
export const LAST_LANE_LOCK_FILENAME = "last-lane.lock" as const;

export const REPO_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const WORKSPACE_ID_PATTERN = /^[a-f0-9]{64}$/;
export const PROC_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const SNAPSHOT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SNAPSHOT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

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

export function assertValidProcId(procId: string): string {
  if (
    !procId ||
    procId.includes("/") ||
    procId.includes("\\") ||
    procId.includes("..") ||
    procId.includes("\0") ||
    !PROC_ID_PATTERN.test(procId)
  ) {
    throw new XdgPathSecurityError(
      procId,
      `Invalid procId ${JSON.stringify(procId)}: must match ${PROC_ID_PATTERN.toString()} without path traversal`,
    );
  }
  return procId;
}

export function assertValidSnapshotId(snapshotId: string): string {
  if (
    !snapshotId ||
    snapshotId.includes("/") ||
    snapshotId.includes("\\") ||
    snapshotId.includes("..") ||
    snapshotId.includes("\0") ||
    !SNAPSHOT_ID_PATTERN.test(snapshotId)
  ) {
    throw new XdgPathSecurityError(
      snapshotId,
      `Invalid snapshotId ${JSON.stringify(snapshotId)}: must match ${SNAPSHOT_ID_PATTERN.toString()} without path traversal`,
    );
  }
  return snapshotId;
}

export function assertValidSnapshotName(name: string): string {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.toLowerCase() === "latest" ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes("\0") ||
    !SNAPSHOT_NAME_PATTERN.test(name)
  ) {
    throw new XdgPathSecurityError(
      name,
      `Invalid snapshot name ${JSON.stringify(name)}: must match ${SNAPSHOT_NAME_PATTERN.toString()} and must not be "latest" or contain path traversal`,
    );
  }
  return name;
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

export function resolveWorkspaceProcsDir(
  workspaceId: string,
  options: StatePathOptions = {},
): string {
  const wsDir = resolveWorkspaceArtifactDir(workspaceId, options);
  const target = path.resolve(wsDir, WORKSPACE_PROCS_DIRNAME);
  if (path.dirname(target) !== wsDir) {
    throw new XdgPathSecurityError(
      workspaceId,
      `Workspace procs directory for "${workspaceId}" escapes "${wsDir}"`,
    );
  }
  return target;
}

export function resolveWorkspaceLogsDir(
  workspaceId: string,
  options: StatePathOptions = {},
): string {
  const wsDir = resolveWorkspaceArtifactDir(workspaceId, options);
  const target = path.resolve(wsDir, WORKSPACE_LOGS_DIRNAME);
  if (path.dirname(target) !== wsDir) {
    throw new XdgPathSecurityError(
      workspaceId,
      `Workspace logs directory for "${workspaceId}" escapes "${wsDir}"`,
    );
  }
  return target;
}

export function resolveWorkspaceSnapshotsDir(
  workspaceId: string,
  options: StatePathOptions = {},
): string {
  const wsDir = resolveWorkspaceArtifactDir(workspaceId, options);
  const target = path.resolve(wsDir, WORKSPACE_SNAPSHOTS_DIRNAME);
  if (path.dirname(target) !== wsDir) {
    throw new XdgPathSecurityError(
      workspaceId,
      `Workspace snapshots directory for "${workspaceId}" escapes "${wsDir}"`,
    );
  }
  return target;
}

export function resolveWorkspaceProcFilePath(
  workspaceId: string,
  procId: string,
  options: StatePathOptions = {},
): string {
  const validProcId = assertValidProcId(procId);
  const procsDir = resolveWorkspaceProcsDir(workspaceId, options);
  const target = path.resolve(procsDir, `${validProcId}.json`);
  if (path.dirname(target) !== procsDir) {
    throw new XdgPathSecurityError(
      procId,
      `Process ledger path for "${procId}" escapes "${procsDir}"`,
    );
  }
  return target;
}

export function resolveWorkspaceLogFilePath(
  workspaceId: string,
  procId: string,
  options: StatePathOptions = {},
): string {
  const validProcId = assertValidProcId(procId);
  const logsDir = resolveWorkspaceLogsDir(workspaceId, options);
  const target = path.resolve(logsDir, `${validProcId}.log`);
  if (path.dirname(target) !== logsDir) {
    throw new XdgPathSecurityError(procId, `Process log path for "${procId}" escapes "${logsDir}"`);
  }
  return target;
}

export function resolveRegistryPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), REGISTRY_FILENAME);
}

export function resolveRegistryLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), REGISTRY_LOCK_FILENAME);
}

export function resolveTrustPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), TRUST_FILENAME);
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

export function resolveUiPidPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), UI_PID_FILENAME);
}

export function resolveUiLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), UI_LOCK_FILENAME);
}

export function resolveUiLogPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), UI_LOG_FILENAME);
}

export function resolveSetupManifestPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), SETUP_MANIFEST_FILENAME);
}

export function resolveBackupDir(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), BACKUPS_DIRNAME);
}

export function resolveProxyCertsDir(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), CERTS_DIRNAME);
}

export function resolveBinDir(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), BIN_DIRNAME);
}

export function resolveHookFastShPath(options: StatePathOptions = {}): string {
  return path.join(resolveBinDir(options), HOOK_FAST_SH_FILENAME);
}

export function resolveLastLanePath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), LAST_LANE_FILENAME);
}

export function resolveLastLaneLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), LAST_LANE_LOCK_FILENAME);
}

export function resolveStatsPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), STATS_FILENAME);
}

export function resolveStatsLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), STATS_LOCK_FILENAME);
}

export function resolveWorkspaceOpsLockPath(
  workspaceId: string,
  options: StatePathOptions = {},
): string {
  const wsDir = resolveWorkspaceArtifactDir(workspaceId, options);
  const target = path.resolve(wsDir, WORKSPACE_OPS_LOCK_FILENAME);
  if (path.dirname(target) !== wsDir) {
    throw new XdgPathSecurityError(
      workspaceId,
      `Workspace ops lock path for "${workspaceId}" escapes "${wsDir}"`,
    );
  }
  return target;
}

export function resolveWorkspaceAuditLogPath(
  workspaceId: string,
  options: StatePathOptions = {},
): string {
  const wsDir = resolveWorkspaceArtifactDir(workspaceId, options);
  const target = path.resolve(wsDir, WORKSPACE_AUDIT_LOG_FILENAME);
  if (path.dirname(target) !== wsDir) {
    throw new XdgPathSecurityError(
      workspaceId,
      `Workspace audit log path for "${workspaceId}" escapes "${wsDir}"`,
    );
  }
  return target;
}

async function ensureSecureLeafDir(dirPath: string, mode = 0o700): Promise<string> {
  const resolved = path.resolve(dirPath);
  let entry: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    entry = await lstat(resolved);
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;

  if (entry) {
    if (entry.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        resolved,
        `Refusing to use directory "${resolved}": path is a symbolic link`,
      );
    }
    if (!entry.isDirectory()) {
      throw new XdgPathSecurityError(
        resolved,
        `Refusing to use directory "${resolved}": path exists and is not a directory`,
      );
    }
    if (expectedUid !== null && entry.uid !== expectedUid) {
      throw new XdgPathSecurityError(
        resolved,
        `Refusing to use directory "${resolved}": owner uid (${entry.uid}) does not match current uid (${expectedUid})`,
      );
    }
  } else {
    await mkdir(resolved, { recursive: true, mode });
    const created = await lstat(resolved);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new XdgPathSecurityError(
        resolved,
        `Refusing to use directory "${resolved}": path is a symbolic link or not a directory`,
      );
    }
    if (expectedUid !== null && created.uid !== expectedUid) {
      throw new XdgPathSecurityError(
        resolved,
        `Refusing to use directory "${resolved}": owner uid (${created.uid}) does not match current uid (${expectedUid})`,
      );
    }
  }

  const realDir = await realpath(resolved);
  await chmod(realDir, mode);
  return realDir;
}

/**
 * Ensures a single direct child subdirectory `childName` inside an already
 * canonicalized `parentRealDir`, explicitly rejecting symlinks via `lstat`
 * BEFORE any `mkdir`/`chmod`, verifying `realpath` ownership against
 * `parentRealDir`, and applying `chmod(mode)` only after verification succeeds.
 */
export async function ensureSecureNonSymlinkSubdir(
  parentRealDir: string,
  childName: string,
  mode = 0o700,
): Promise<string> {
  if (
    !childName ||
    childName === "." ||
    childName === ".." ||
    childName.includes("/") ||
    childName.includes("\\") ||
    childName.includes("\0")
  ) {
    throw new XdgPathSecurityError(
      childName,
      `Invalid directory segment ${JSON.stringify(childName)}`,
    );
  }

  const realParent = await realpath(path.resolve(parentRealDir));
  const targetPath = path.join(realParent, childName);

  let entry: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    entry = await lstat(targetPath);
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;

  if (entry) {
    if (entry.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use directory "${targetPath}": path is a symbolic link`,
      );
    }
    if (!entry.isDirectory()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use directory "${targetPath}": path exists and is not a directory`,
      );
    }
    if (expectedUid !== null && entry.uid !== expectedUid) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use directory "${targetPath}": owner uid (${entry.uid}) does not match current uid (${expectedUid})`,
      );
    }
  } else {
    try {
      await mkdir(targetPath, { mode });
    } catch (error) {
      if (!(isErrnoException(error) && error.code === "EEXIST")) {
        throw error;
      }
    }
    const postStat = await lstat(targetPath);
    if (postStat.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use directory "${targetPath}": path is a symbolic link`,
      );
    }
    if (!postStat.isDirectory()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use directory "${targetPath}": path exists and is not a directory`,
      );
    }
    if (expectedUid !== null && postStat.uid !== expectedUid) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to use directory "${targetPath}": owner uid (${postStat.uid}) does not match current uid (${expectedUid})`,
      );
    }
  }

  const realTarget = await realpath(targetPath);
  if (path.dirname(realTarget) !== realParent || path.basename(realTarget) !== childName) {
    throw new XdgPathSecurityError(
      targetPath,
      `Refusing to use directory "${targetPath}": resolved path "${realTarget}" escapes "${realParent}"`,
    );
  }

  await chmod(realTarget, mode);
  return realTarget;
}

export async function ensureStateDir(stateDir: string): Promise<string> {
  return ensureSecureLeafDir(stateDir, 0o700);
}

export async function ensureConfigDir(configDir: string): Promise<string> {
  return ensureSecureLeafDir(configDir, 0o700);
}

export async function ensureRepoConfigsDir(options: ConfigPathOptions = {}): Promise<string> {
  const realConfigDir = await ensureConfigDir(resolveConfigDir(options));
  return ensureSecureNonSymlinkSubdir(realConfigDir, REPO_CONFIGS_DIRNAME, 0o700);
}

/**
 * Safely creates/verifies `<stateDir>/backups` (`0o700`), rejecting symlinks
 * via `lstat` and verifying `realpath` ownership strictly under `<stateDir>`.
 */
export async function ensureBackupDir(options: StatePathOptions = {}): Promise<string> {
  const realStateDir = await ensureStateDir(resolveStateDir(options));
  return ensureSecureNonSymlinkSubdir(realStateDir, BACKUPS_DIRNAME, 0o700);
}

/**
 * Safely creates/verifies `<stateDir>/certs` (`0o700`), rejecting symlinks
 * via `lstat` and verifying `realpath` ownership strictly under `<stateDir>`.
 */
export async function ensureProxyCertsDir(options: StatePathOptions = {}): Promise<string> {
  const realStateDir = await ensureStateDir(resolveStateDir(options));
  return ensureSecureNonSymlinkSubdir(realStateDir, CERTS_DIRNAME, 0o700);
}

/**
 * Safely creates/verifies `<stateDir>/bin` (`0o700`), rejecting symlinks
 * via `lstat` and verifying `realpath` ownership strictly under `<stateDir>`.
 */
export async function ensureBinDir(options: StatePathOptions = {}): Promise<string> {
  const realStateDir = await ensureStateDir(resolveStateDir(options));
  return ensureSecureNonSymlinkSubdir(realStateDir, BIN_DIRNAME, 0o700);
}

/**
 * Safely creates/verifies `<stateDir>/workspaces/<workspaceId>` (`0o700`),
 * explicitly rejecting symlinks at `workspaces` and `<workspaceId>` via `lstat`
 * and verifying `realpath` ownership strictly under `<stateDir>/workspaces/`
 * BEFORE any `chmod(0o700)` or file write.
 */
export async function ensureWorkspaceArtifactDir(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<string> {
  const validId = assertValidWorkspaceId(workspaceId);
  const realStateDir = await ensureStateDir(resolveStateDir(options));
  const realWorkspacesRoot = await ensureSecureNonSymlinkSubdir(
    realStateDir,
    WORKSPACES_ARTIFACTS_DIRNAME,
    0o700,
  );
  return ensureSecureNonSymlinkSubdir(realWorkspacesRoot, validId, 0o700);
}

/**
 * Safely creates/verifies `<stateDir>/workspaces/<workspaceId>/procs` (`0o700`),
 * enforcing `lstat` non-symlink and `realpath` ownership checks on every segment.
 */
export async function ensureWorkspaceProcsDir(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<string> {
  const realWsDir = await ensureWorkspaceArtifactDir(workspaceId, options);
  return ensureSecureNonSymlinkSubdir(realWsDir, WORKSPACE_PROCS_DIRNAME, 0o700);
}

/**
 * Safely creates/verifies `<stateDir>/workspaces/<workspaceId>/logs` (`0o700`),
 * enforcing `lstat` non-symlink and `realpath` ownership checks on every segment.
 */
export async function ensureWorkspaceLogsDir(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<string> {
  const realWsDir = await ensureWorkspaceArtifactDir(workspaceId, options);
  return ensureSecureNonSymlinkSubdir(realWsDir, WORKSPACE_LOGS_DIRNAME, 0o700);
}

/**
 * Safely creates/verifies `<stateDir>/workspaces/<workspaceId>/snapshots` (`0o700`),
 * enforcing `lstat` non-symlink and `realpath` ownership checks on every segment.
 */
export async function ensureWorkspaceSnapshotsDir(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<string> {
  const realWsDir = await ensureWorkspaceArtifactDir(workspaceId, options);
  return ensureSecureNonSymlinkSubdir(realWsDir, WORKSPACE_SNAPSHOTS_DIRNAME, 0o700);
}

/**
 * Read-only verification of `<stateDir>/workspaces/<workspaceId>/<subdir>` that
 * returns the canonical directory path if it exists and is non-symlink + owned
 * strictly under `<stateDir>/workspaces/<workspaceId>`, or `null` if missing.
 * Throws `XdgPathSecurityError` if any segment is a symlink or escapes ownership.
 */
export async function verifyExistingWorkspaceSubdir(
  workspaceId: string,
  subdir:
    | typeof WORKSPACE_PROCS_DIRNAME
    | typeof WORKSPACE_LOGS_DIRNAME
    | typeof WORKSPACE_SNAPSHOTS_DIRNAME,
  options: StatePathOptions = {},
): Promise<string | null> {
  const validId = assertValidWorkspaceId(workspaceId);
  const stateDir = resolveStateDir(options);
  const workspacesRoot = resolveWorkspacesArtifactsRoot(options);
  const wsDir = resolveWorkspaceArtifactDir(validId, options);
  const leafDir = path.join(wsDir, subdir);

  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;

  const checkDir = async (dirPath: string): Promise<boolean> => {
    try {
      const st = await lstat(dirPath);
      if (st.isSymbolicLink()) {
        throw new XdgPathSecurityError(
          dirPath,
          `Refusing to use directory "${dirPath}": path is a symbolic link`,
        );
      }
      if (!st.isDirectory()) {
        throw new XdgPathSecurityError(
          dirPath,
          `Refusing to use directory "${dirPath}": path exists and is not a directory`,
        );
      }
      if (expectedUid !== null && st.uid !== expectedUid) {
        throw new XdgPathSecurityError(
          dirPath,
          `Refusing to use directory "${dirPath}": owner uid (${st.uid}) does not match current uid (${expectedUid})`,
        );
      }
      return true;
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  };

  if (!(await checkDir(stateDir))) return null;
  if (!(await checkDir(workspacesRoot))) return null;
  if (!(await checkDir(wsDir))) return null;
  if (!(await checkDir(leafDir))) return null;

  const [realStateDir, realRoot, realWs, realLeaf] = await Promise.all([
    realpath(stateDir),
    realpath(workspacesRoot),
    realpath(wsDir),
    realpath(leafDir),
  ]);
  if (
    path.dirname(realRoot) !== realStateDir ||
    path.basename(realRoot) !== WORKSPACES_ARTIFACTS_DIRNAME ||
    path.dirname(realWs) !== realRoot ||
    path.basename(realWs) !== validId ||
    path.dirname(realLeaf) !== realWs ||
    path.basename(realLeaf) !== subdir
  ) {
    throw new XdgPathSecurityError(
      leafDir,
      `Refusing to use directory "${leafDir}": resolved path escapes "${realWs}"`,
    );
  }
  return realLeaf;
}

/**
 * Safely ensures a workspace artifact root directory (delegating directly to
 * `ensureWorkspaceArtifactDir` whenever the path has the canonical
 * `<stateDir>/workspaces/<workspaceId>` structure, and enforcing non-symlink +
 * `realpath` ownership checks otherwise) before any `chmod(0o700)` or write.
 */
export async function ensureSecureArtifactRoot(workspaceArtifactDir: string): Promise<string> {
  const resolved = path.resolve(workspaceArtifactDir);
  const parentDir = path.dirname(resolved);
  const leafName = path.basename(resolved);

  if (
    path.basename(parentDir) === WORKSPACES_ARTIFACTS_DIRNAME &&
    WORKSPACE_ID_PATTERN.test(leafName)
  ) {
    return ensureWorkspaceArtifactDir(leafName, { stateDir: path.dirname(parentDir) });
  }

  let existing: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    existing = await lstat(resolved);
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }
  if (existing?.isSymbolicLink()) {
    throw new XdgPathSecurityError(
      resolved,
      `Refusing to use workspace artifact directory "${resolved}": path is a symbolic link`,
    );
  }

  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  return ensureSecureNonSymlinkSubdir(realParent, leafName, 0o700);
}

/**
 * Safely creates/verifies all subdirectories between an already verified
 * canonical `rootDir` and `targetDir` segment-by-segment, rejecting any
 * symlink intermediate directory BEFORE any `chmod` or write.
 */
export async function ensureSecureSubdirsInsideRoot(
  rootDir: string,
  targetDir: string,
  mode = 0o700,
): Promise<string> {
  const realRoot = await realpath(path.resolve(rootDir));
  const resolvedTarget = path.resolve(targetDir);
  if (resolvedTarget === realRoot) {
    return realRoot;
  }

  const rel = path.relative(realRoot, resolvedTarget);
  if (rel === "" || rel === ".") {
    return realRoot;
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new XdgPathSecurityError(
      targetDir,
      `Subdirectory "${targetDir}" escapes allowed root "${realRoot}"`,
    );
  }

  const segments = rel.split(path.sep).filter((segment) => segment.length > 0);
  let cursor = realRoot;
  for (const segment of segments) {
    cursor = await ensureSecureNonSymlinkSubdir(cursor, segment, mode);
  }
  return cursor;
}

/**
 * Safely deletes `<stateDir>/workspaces/<workspaceId>` after verifying:
 * 1. `workspaceId` strictly matches 64-char hex SHA-256 format.
 * 2. Neither `<stateDir>/workspaces` nor `<stateDir>/workspaces/<workspaceId>` is a symlink.
 * 3. Canonical `realpath` ownership matches `<stateDir>/workspaces/<workspaceId>`.
 */
export async function removeWorkspaceArtifactDir(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<boolean> {
  const validId = assertValidWorkspaceId(workspaceId);
  const stateDir = resolveStateDir(options);
  const workspacesRoot = resolveWorkspacesArtifactsRoot(options);
  const targetDir = resolveWorkspaceArtifactDir(validId, options);

  let rootStat: Awaited<ReturnType<typeof lstat>>;
  try {
    rootStat = await lstat(workspacesRoot);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }

  if (rootStat.isSymbolicLink()) {
    throw new XdgPathSecurityError(
      workspacesRoot,
      `Refusing to remove workspace artifact directory "${targetDir}": "${workspacesRoot}" is a symbolic link`,
    );
  }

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

  const [realStateDir, realRoot, realTarget] = await Promise.all([
    realpath(stateDir),
    realpath(workspacesRoot),
    realpath(targetDir),
  ]);
  if (
    path.dirname(realRoot) !== realStateDir ||
    path.basename(realRoot) !== WORKSPACES_ARTIFACTS_DIRNAME ||
    path.dirname(realTarget) !== realRoot ||
    path.basename(realTarget) !== validId
  ) {
    throw new XdgPathSecurityError(
      targetDir,
      `Refusing to remove workspace artifact directory "${targetDir}": resolved path escapes "${realRoot}"`,
    );
  }

  await rm(realTarget, { recursive: true, force: true });
  return true;
}
