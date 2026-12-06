import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  type ArtifactStorage,
  WTLANE_CONFIG_FILENAME,
  WTLANE_DB_PREFIX,
} from "../config/constants.js";
import { loadBaseEnvFiles } from "../config/env-renderer.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { loadWtlaneConfig } from "../config/loader.js";
import { resolveEffectiveConfig } from "../config/resolver.js";
import type { WtlaneConfig } from "../config/schema.js";
import {
  type ComposeCommandRunner,
  createDefaultDriverRegistry,
  type DriverContext,
  type DriverRegistry,
  sanitizeComposeHostEnv,
} from "../drivers/index.js";
import type { PostgresClientFactory } from "../drivers/postgres.js";
import {
  createDefaultProxyManager,
  isValidSubdomain,
  type ProxyBackendKind,
  type ProxyContext,
  type ProxyManager,
  reloadBuiltinProxyIfRunning,
} from "../proxy/index.js";
import {
  buildRepoKey,
  removeWorkspaceArtifactDir,
  resolveGlobalConfigPath,
  resolveRepoSidecarConfigPath,
  resolveWorkspaceArtifactDir,
  WORKSPACE_ID_PATTERN,
} from "../utils/xdg.js";
import { sanitizeDiagnosticText } from "./primary-fuse.js";
import { type StoppedProcessSummary, stopWorkspaceProcesses } from "./process-manager.js";
import { type RegistryOptions, readRegistryLocked, updateRegistry } from "./registry.js";
import type {
  Registry,
  ResourceMetadata,
  RouteRegistryEntry,
  WorkspaceRegistryEntry,
} from "./registry-schema.js";
import { cleanupOrphanPgSnapshotDbs, cleanupWorkspaceSnapshots } from "./snapshot.js";
import { recordWtlaneStatEvent } from "./stats.js";
import {
  canonicalizePath,
  detectWorktree,
  type GitWorktreeEntry,
  GitWorktreeError,
  listGitWorktrees,
  type WorktreeInfo,
} from "./worktree.js";

export type GcOrphanReason =
  | "worktree_directory_missing"
  | "repository_missing"
  | "git_worktree_prunable"
  | "not_in_git_worktree_list";

export type PathAccessResult =
  | { readonly state: "exists" }
  | { readonly state: "missing" }
  | { readonly state: "error"; readonly code?: string; readonly message: string };

export type PathAccessChecker = (filePath: string) => Promise<PathAccessResult>;

export interface GcOptions {
  readonly cwd?: string;
  readonly all?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly registry?: RegistryOptions;
  readonly env?: NodeJS.ProcessEnv;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly driverRegistry?: DriverRegistry;
  readonly proxyManager?: ProxyManager;
  /** Optional filesystem check override (primarily for deterministic EACCES/EPERM testing). */
  readonly pathChecker?: PathAccessChecker;
  /** Optional Docker CLI runner override for label-based orphan GC scanning and testing. */
  readonly dockerRunner?: ComposeCommandRunner;
  /** Skip Docker label fallback scan when set to false (defaults to true). */
  readonly scanDockerLabels?: boolean;
  /** Graceful SIGTERM-to-SIGKILL timeout when stopping orphaned managed processes. */
  readonly stopTimeoutMs?: number;
  /** Optional PostgreSQL client factory override for orphan snapshot DB GC testing. */
  readonly pgClientFactory?: PostgresClientFactory;
}

export interface GcDockerLabelOrphan {
  readonly project_name: string;
  readonly workspace_id?: string;
  readonly worktree_path?: string;
  readonly repo_common_dir?: string;
  readonly containers: readonly string[];
  readonly volumes: readonly string[];
}

export interface GcOrphanSummary {
  readonly workspace_id: string;
  readonly repo_common_dir: string;
  readonly slug: string;
  readonly worktree_path: string;
  readonly state: "active" | "stopped";
  readonly reason: GcOrphanReason;
  readonly slot: number;
  readonly ports: Record<string, number>;
  readonly resources: Record<string, ResourceMetadata>;
  readonly routes: Record<string, RouteRegistryEntry>;
  readonly proxy_backend: ProxyBackendKind;
  readonly aliases: readonly string[];
}

export interface GcCleanedWorkspace {
  readonly workspace_id: string;
  readonly slug: string;
  readonly worktree_path: string;
  readonly slot: number;
  readonly released_ports: Record<string, number>;
  readonly stopped_procs: readonly StoppedProcessSummary[];
  readonly torn_down_resources: Record<string, ResourceMetadata>;
  readonly removed_routes: readonly string[];
  readonly unregistered_aliases: readonly string[];
}

export interface GcRetainedWorkspace {
  readonly workspace_id: string;
  readonly slug: string;
  readonly worktree_path: string;
  readonly cleaned_resources: readonly string[];
  readonly retained_resources: readonly string[];
  readonly retained_aliases: readonly string[];
}

export interface GcFailureItem {
  readonly workspace_id: string;
  readonly slug: string;
  readonly target: string;
  readonly kind: string;
  readonly message: string;
}

export interface GcResult {
  readonly currentWorktree: WorktreeInfo | null;
  readonly scope: "repo" | "all";
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly orphans: readonly GcOrphanSummary[];
  readonly cleanedWorkspaces: readonly GcCleanedWorkspace[];
  readonly retainedWorkspaces: readonly GcRetainedWorkspace[];
  readonly dockerOrphans?: readonly GcDockerLabelOrphan[];
  readonly cleanedDockerOrphans?: readonly GcDockerLabelOrphan[];
  readonly failures: readonly GcFailureItem[];
  readonly warnings: readonly string[];
  readonly proxyReloaded: boolean;
}

const execFileAsync = promisify(execFile);
const VALID_DOCKER_PROJECT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

async function defaultGcDockerRunner(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const result = await execFileAsync(command, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: 5 * 1024 * 1024,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function parseDockerLabelsField(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw === "string") {
    for (const pair of raw.split(",")) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) {
        continue;
      }
      const key = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (key.length > 0) {
        out[key] = val;
      }
    }
  } else if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
  }
  return out;
}

function parseNdjsonObjects(stdout: string): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        items.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed lines
    }
  }
  return items;
}

async function scanAndCleanDockerLabelOrphans(params: {
  readonly dockerRunner: ComposeCommandRunner;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly activeRegistryWorkspaces: Readonly<Record<string, WorkspaceRegistryEntry>>;
  readonly currentWorktree: WorktreeInfo | null;
  readonly scope: "repo" | "all";
  readonly pathChecker: PathAccessChecker;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly warnings: string[];
  readonly failures: GcFailureItem[];
}): Promise<{
  readonly dockerOrphans: GcDockerLabelOrphan[];
  readonly cleanedDockerOrphans: GcDockerLabelOrphan[];
}> {
  const {
    dockerRunner,
    hostEnv,
    activeRegistryWorkspaces,
    currentWorktree,
    scope,
    pathChecker,
    dryRun,
    force,
    warnings,
    failures,
  } = params;

  const sanitizedEnv = sanitizeComposeHostEnv(hostEnv);

  let psStdout = "";
  let volStdout = "";
  try {
    const psRes = await dockerRunner(
      "docker",
      ["ps", "-a", "--filter", "label=com.wtlane.managed=true", "--format", "{{json .}}"],
      { env: sanitizedEnv, timeoutMs: 15_000 },
    );
    psStdout = psRes.stdout;
    const volRes = await dockerRunner(
      "docker",
      ["volume", "ls", "--filter", "label=com.wtlane.managed=true", "--format", "{{json .}}"],
      { env: sanitizedEnv, timeoutMs: 15_000 },
    );
    volStdout = volRes.stdout;
  } catch {
    // Docker CLI or daemon unavailable: gracefully skip label fallback scan.
    return { dockerOrphans: [], cleanedDockerOrphans: [] };
  }

  interface LabelGroup {
    readonly projectName: string;
    workspaceId?: string;
    worktreePath?: string;
    repoCommonDir?: string;
    readonly containers: string[];
    readonly volumes: string[];
  }

  const groups = new Map<string, LabelGroup>();

  const addGroupResource = (
    labels: Record<string, string>,
    kind: "container" | "volume",
    resourceId: string,
  ): void => {
    // Guardrail 1: com.wtlane.managed === "true" and valid com.wtlane.project
    if (labels["com.wtlane.managed"] !== "true") {
      return;
    }
    const projectName = labels["com.wtlane.project"]?.trim() ?? "";
    if (
      !projectName ||
      projectName.length > 63 ||
      !VALID_DOCKER_PROJECT_PATTERN.test(projectName)
    ) {
      return;
    }
    // Guardrail 2: project name strictly starts with `wtlane_`
    if (!projectName.startsWith(WTLANE_DB_PREFIX)) {
      return;
    }

    // Hard volume guardrail (P0): never delete fixed-name shared volumes or cross-project volumes.
    if (kind === "volume") {
      if (!resourceId.startsWith(`${projectName}_`)) {
        warnings.push(
          `Skipped Docker volume "${resourceId}" for project "${projectName}": volume name does not start with "${projectName}_" (refusing to delete fixed-name or shared volume).`,
        );
        return;
      }
      const composeProjectLabel = labels["com.docker.compose.project"]?.trim();
      if (composeProjectLabel && composeProjectLabel !== projectName) {
        warnings.push(
          `Skipped Docker volume "${resourceId}" for project "${projectName}": com.docker.compose.project="${composeProjectLabel}" does not match "${projectName}".`,
        );
        return;
      }
    }

    const repoCommonDir = labels["com.wtlane.repo_common_dir"]?.trim() || undefined;
    let group = groups.get(projectName);
    if (!group) {
      group = {
        projectName,
        workspaceId: labels["com.wtlane.workspace_id"]?.trim() || undefined,
        worktreePath: labels["com.wtlane.worktree_path"]?.trim() || undefined,
        repoCommonDir,
        containers: [],
        volumes: [],
      };
      groups.set(projectName, group);
    } else {
      if (!group.workspaceId && labels["com.wtlane.workspace_id"]?.trim()) {
        group.workspaceId = labels["com.wtlane.workspace_id"].trim();
      }
      if (!group.worktreePath && labels["com.wtlane.worktree_path"]?.trim()) {
        group.worktreePath = labels["com.wtlane.worktree_path"].trim();
      }
      if (!group.repoCommonDir && repoCommonDir) {
        group.repoCommonDir = repoCommonDir;
      }
    }

    if (kind === "container" && !group.containers.includes(resourceId)) {
      group.containers.push(resourceId);
    } else if (kind === "volume" && !group.volumes.includes(resourceId)) {
      group.volumes.push(resourceId);
    }
  };

  for (const item of parseNdjsonObjects(psStdout)) {
    const id = typeof item.ID === "string" ? item.ID.trim() : "";
    if (!id) {
      continue;
    }
    const labels = parseDockerLabelsField(item.Labels ?? item.labels);
    addGroupResource(labels, "container", id);
  }

  for (const item of parseNdjsonObjects(volStdout)) {
    const name = typeof item.Name === "string" ? item.Name.trim() : "";
    if (!name) {
      continue;
    }
    const labels = parseDockerLabelsField(item.Labels ?? item.labels);
    // Double-check volume is not external / belongs to managed wtlane_ project
    addGroupResource(labels, "volume", name);
  }

  // Active registry project names & workspace IDs
  const activeWorkspaceIds = new Set<string>(Object.keys(activeRegistryWorkspaces));
  const activeProjectNames = new Set<string>();
  for (const entry of Object.values(activeRegistryWorkspaces)) {
    for (const res of Object.values(entry.resources)) {
      if (res.project_name) {
        activeProjectNames.add(res.project_name);
      }
    }
  }

  const canonicalCurrentRepoCommonDir = currentWorktree
    ? await canonicalizePath(currentWorktree.gitCommonDir)
    : null;
  const labelRepoWorktreesCache = new Map<string, readonly GitWorktreeEntry[] | null>();

  async function resolveRepoWorktreesForGroup(
    repoCommonDir: string,
  ): Promise<readonly GitWorktreeEntry[] | null> {
    const canonicalRepoDir = await canonicalizePath(repoCommonDir);
    if (
      currentWorktree &&
      canonicalCurrentRepoCommonDir &&
      canonicalRepoDir === canonicalCurrentRepoCommonDir
    ) {
      return currentWorktree.worktrees;
    }
    if (labelRepoWorktreesCache.has(canonicalRepoDir)) {
      return labelRepoWorktreesCache.get(canonicalRepoDir) ?? null;
    }

    const probeDirs = [repoCommonDir, path.dirname(repoCommonDir)];
    for (const dir of probeDirs) {
      if (await pathExists(dir, pathChecker)) {
        try {
          const list = await listGitWorktrees(dir);
          labelRepoWorktreesCache.set(canonicalRepoDir, list);
          return list;
        } catch {
          // Try next probe directory.
        }
      }
    }

    labelRepoWorktreesCache.set(canonicalRepoDir, null);
    return null;
  }

  const dockerOrphans: GcDockerLabelOrphan[] = [];
  const cleanedDockerOrphans: GcDockerLabelOrphan[] = [];

  for (const group of Array.from(groups.values()).sort((a, b) =>
    a.projectName.localeCompare(b.projectName),
  )) {
    // Guardrail 3a: must NOT belong to an active registry workspace or active project
    if (group.workspaceId && activeWorkspaceIds.has(group.workspaceId)) {
      continue;
    }
    if (activeProjectNames.has(group.projectName)) {
      continue;
    }

    // Scope isolation (P1-1): in repo-scoped GC, only touch groups belonging to the current repo.
    if (scope === "repo") {
      if (!canonicalCurrentRepoCommonDir) {
        warnings.push(
          `Skipped Docker label orphan "${group.projectName}": unable to determine current repository common dir in repo-scoped GC.`,
        );
        continue;
      }
      if (!group.repoCommonDir) {
        warnings.push(
          `Skipped Docker label orphan "${group.projectName}": missing com.wtlane.repo_common_dir label (fail-closed in repo-scoped GC).`,
        );
        continue;
      }
      const canonicalGroupRepo = await canonicalizePath(group.repoCommonDir);
      if (canonicalGroupRepo !== canonicalCurrentRepoCommonDir) {
        continue;
      }
    }

    // Fail-closed (P1-1): never delete a group lacking com.wtlane.worktree_path.
    if (!group.worktreePath) {
      warnings.push(
        `Skipped Docker label orphan "${group.projectName}": missing com.wtlane.worktree_path label (fail-closed protection).`,
      );
      continue;
    }

    // Guardrail 3b: inspect worktree_path disk existence, git worktree list, and `git worktree lock`
    const canonicalWtPath = await canonicalizePath(group.worktreePath);
    const accessRes = await pathChecker(group.worktreePath);
    if (accessRes.state === "error") {
      warnings.push(
        `Skipped Docker label orphan "${group.projectName}" (${group.worktreePath}): unable to inspect worktree directory (${accessRes.message}).`,
      );
      continue;
    }

    // Verify git worktree lock / live status via the owning repository's git common dir (fail-closed if unverifiable).
    if (!group.repoCommonDir) {
      warnings.push(
        `Skipped Docker label orphan "${group.projectName}" (${group.worktreePath}): missing com.wtlane.repo_common_dir label; unable to verify git worktree lock status (fail-closed protection).`,
      );
      continue;
    }

    const repoWorktrees = await resolveRepoWorktreesForGroup(group.repoCommonDir);
    if (repoWorktrees === null) {
      warnings.push(
        `Skipped Docker label orphan "${group.projectName}" (${group.worktreePath}): unable to query git worktree list for "${group.repoCommonDir}" to verify lock status (fail-closed protection).`,
      );
      continue;
    }

    const repoMatch = repoWorktrees.find((wt) => wt.path === canonicalWtPath);
    if (repoMatch?.locked) {
      warnings.push(
        `Skipped Docker label orphan "${group.projectName}" (${group.worktreePath}): worktree is protected by "git worktree lock".`,
      );
      continue;
    }

    if (accessRes.state === "exists") {
      // Directory still exists: verify whether it is still a live git worktree (or locked)
      let isLiveOrLocked = false;
      if (repoMatch && !repoMatch.prunable) {
        isLiveOrLocked = true;
      } else {
        try {
          const liveWorktrees = await listGitWorktrees(group.worktreePath);
          const matched = liveWorktrees.find((wt) => wt.path === canonicalWtPath);
          if (matched?.locked) {
            warnings.push(
              `Skipped Docker label orphan "${group.projectName}" (${group.worktreePath}): worktree is protected by "git worktree lock".`,
            );
            isLiveOrLocked = true;
          } else if (matched && !matched.prunable) {
            isLiveOrLocked = true;
          }
        } catch {
          // Not inside a valid git worktree -> eligible for cleanup
        }
      }
      if (isLiveOrLocked) {
        continue;
      }
    }

    const orphanRecord: GcDockerLabelOrphan = {
      project_name: group.projectName,
      ...(group.workspaceId ? { workspace_id: group.workspaceId } : {}),
      ...(group.worktreePath ? { worktree_path: group.worktreePath } : {}),
      ...(group.repoCommonDir ? { repo_common_dir: group.repoCommonDir } : {}),
      containers: [...group.containers],
      volumes: [...group.volumes],
    };
    dockerOrphans.push(orphanRecord);

    if (dryRun) {
      continue;
    }

    // Guardrail 4: Strict removal order — FIRST remove containers, THEN remove volumes.
    let containerRemoveFailed = false;
    if (group.containers.length > 0) {
      try {
        await dockerRunner("docker", ["rm", "-f", ...group.containers], {
          env: sanitizedEnv,
          timeoutMs: 60_000,
        });
      } catch (error) {
        containerRemoveFailed = true;
        failures.push({
          workspace_id: group.workspaceId ?? group.projectName,
          slug: group.projectName,
          target: group.containers.join(","),
          kind: "docker-container",
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
        if (!force) {
          break;
        }
      }
    }

    if (!containerRemoveFailed && group.volumes.length > 0) {
      try {
        await dockerRunner("docker", ["volume", "rm", ...group.volumes], {
          env: sanitizedEnv,
          timeoutMs: 60_000,
        });
      } catch (error) {
        failures.push({
          workspace_id: group.workspaceId ?? group.projectName,
          slug: group.projectName,
          target: group.volumes.join(","),
          kind: "docker-volume",
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
        if (!force) {
          break;
        }
        continue;
      }
    }

    if (!containerRemoveFailed) {
      cleanedDockerOrphans.push(orphanRecord);
    }
  }

  return { dockerOrphans, cleanedDockerOrphans };
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Tri-state filesystem probe distinguishing existing paths, genuinely missing
 * paths (`ENOENT` / `ENOTDIR`), and access/I/O errors (`EACCES`, `EPERM`, `EIO`,
 * etc.) so transient permission or mount failures are never misclassified as
 * orphaned worktrees.
 */
export async function checkPathAccess(filePath: string): Promise<PathAccessResult> {
  try {
    await lstat(filePath);
    return { state: "exists" };
  } catch (error) {
    if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return { state: "missing" };
    }
    const code = isErrnoException(error) && typeof error.code === "string" ? error.code : undefined;
    const message = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
    return { state: "error", ...(code ? { code } : {}), message };
  }
}

async function pathExists(filePath: string, checker: PathAccessChecker): Promise<boolean> {
  return (await checker(filePath)).state === "exists";
}

function collectEntryAliases(entry: WorkspaceRegistryEntry): string[] {
  const aliases = new Set<string>();
  for (const alias of entry.aliases ?? []) {
    if (isValidSubdomain(alias)) {
      aliases.add(alias);
    }
  }
  for (const route of Object.values(entry.routes)) {
    if (route.proxy_mode !== "portless") {
      continue;
    }
    if (route.subdomain && isValidSubdomain(route.subdomain)) {
      aliases.add(route.subdomain);
      continue;
    }
    const lowerHost = route.host.toLowerCase();
    if (lowerHost.endsWith(".localhost")) {
      const sub = lowerHost.slice(0, -".localhost".length);
      if (isValidSubdomain(sub)) {
        aliases.add(sub);
      }
    }
  }
  return Array.from(aliases);
}

function inferProxyBackend(entry: WorkspaceRegistryEntry): ProxyBackendKind {
  if (entry.proxy_backend) {
    return entry.proxy_backend;
  }
  const firstRoute = Object.values(entry.routes)[0];
  return firstRoute?.proxy_mode ?? "off";
}

async function tryLoadPrimaryConfigAndBaseVars(
  primaryWorktreePath: string,
  repoCommonDir: string,
  hostEnv: NodeJS.ProcessEnv,
  checker: PathAccessChecker,
): Promise<{
  readonly config: WtlaneConfig | undefined;
  readonly baseVars: Record<string, string>;
  readonly artifactStorage: ArtifactStorage;
}> {
  let globalDefaults: Awaited<ReturnType<typeof loadGlobalConfig>>["config"] | undefined;
  try {
    globalDefaults = (await loadGlobalConfig(resolveGlobalConfigPath({ env: hostEnv }))).config;
  } catch {
    globalDefaults = undefined;
  }

  let config: WtlaneConfig | undefined;
  let artifactStorage: ArtifactStorage = "worktree";

  if (await pathExists(primaryWorktreePath, checker)) {
    const configPath = path.join(primaryWorktreePath, WTLANE_CONFIG_FILENAME);
    if (await pathExists(configPath, checker)) {
      try {
        config = await loadWtlaneConfig(configPath, globalDefaults);
        artifactStorage = "worktree";
      } catch {
        config = undefined;
      }
    }
  }

  if (!config) {
    try {
      const repoKey = buildRepoKey(repoCommonDir);
      const sidecarPath = resolveRepoSidecarConfigPath(repoKey, { env: hostEnv });
      if (await pathExists(sidecarPath, checker)) {
        config = await loadWtlaneConfig(sidecarPath, globalDefaults);
        artifactStorage = "state-dir";
      }
    } catch {
      config = undefined;
    }
  }

  let baseVars: Record<string, string> = {};
  if (config && (await pathExists(primaryWorktreePath, checker))) {
    try {
      baseVars = await loadBaseEnvFiles(primaryWorktreePath, config.env.base_files);
    } catch {
      baseVars = {};
    }
  }

  return { config, baseVars, artifactStorage };
}

async function sweepOrphanPgSnapshotsForGc(params: {
  readonly currentWorktree: WorktreeInfo | null;
  readonly scope: "repo" | "all";
  readonly activeRegistry: Registry;
  readonly extraEntries?: readonly {
    readonly repo_common_dir: string;
    readonly primaryWorktreePath?: string;
  }[];
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly pathChecker: PathAccessChecker;
  readonly pgClientFactory?: PostgresClientFactory;
  readonly warnings: string[];
}): Promise<void> {
  const {
    currentWorktree,
    scope,
    activeRegistry,
    extraEntries = [],
    hostEnv,
    configDir,
    homeDir,
    pathChecker,
    pgClientFactory,
    warnings,
  } = params;
  const activeWorkspaceIds = Object.keys(activeRegistry.workspaces);
  const scannedRepos = new Set<string>();

  if (currentWorktree) {
    scannedRepos.add(currentWorktree.gitCommonDir);
    try {
      const resolvedCfg = await resolveEffectiveConfig(currentWorktree, {
        env: hostEnv,
        configDir,
        homeDir,
      });
      const baseVars = await loadBaseEnvFiles(
        currentWorktree.primaryWorktreePath,
        resolvedCfg.config.env.base_files,
      ).catch(() => ({}));
      const snapSweep = await cleanupOrphanPgSnapshotDbs({
        activeWorkspaceIds,
        config: resolvedCfg.config,
        baseVars,
        hostEnv,
        pgClientFactory,
      });
      warnings.push(...snapSweep.warnings);
    } catch {
      // Ignore unresolvable config during best-effort PG snapshot GC.
    }
  }

  // When running `gc --all` (especially outside a git directory where `currentWorktree === null`),
  // scan all known repositories referenced by active or just-cleaned workspaces.
  if (scope === "all") {
    const repoCandidates: Array<{
      readonly repoCommonDir: string;
      readonly primaryWorktreePath?: string;
    }> = [
      ...Object.values(activeRegistry.workspaces).map((entry) => ({
        repoCommonDir: entry.repo_common_dir,
      })),
      ...extraEntries.map((item) => ({
        repoCommonDir: item.repo_common_dir,
        primaryWorktreePath: item.primaryWorktreePath,
      })),
    ];

    for (const candidate of repoCandidates) {
      if (!candidate.repoCommonDir || scannedRepos.has(candidate.repoCommonDir)) {
        continue;
      }
      scannedRepos.add(candidate.repoCommonDir);
      try {
        const primaryWorktreePath =
          candidate.primaryWorktreePath ??
          (await canonicalizePath(path.dirname(candidate.repoCommonDir)));
        const loaded = await tryLoadPrimaryConfigAndBaseVars(
          primaryWorktreePath,
          candidate.repoCommonDir,
          hostEnv,
          pathChecker,
        );
        if (!loaded.config) {
          continue;
        }
        const snapSweep = await cleanupOrphanPgSnapshotDbs({
          activeWorkspaceIds,
          config: loaded.config,
          baseVars: loaded.baseVars,
          hostEnv,
          pgClientFactory,
        });
        warnings.push(...snapSweep.warnings);
      } catch {
        // Best-effort sweep across registered repositories.
      }
    }
  }
}

async function cleanupOrphanRepoHiddenTemplates(params: {
  readonly currentWorktree: WorktreeInfo | null;
  readonly registry: Registry;
  readonly driverRegistry: DriverRegistry;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly warnings: string[];
}): Promise<void> {
  const { currentWorktree, registry, driverRegistry, hostEnv, configDir, homeDir, warnings } =
    params;
  if (!currentWorktree) {
    return;
  }
  const remainingNonPrimary = Object.values(registry.workspaces).filter(
    (w) =>
      w.repo_common_dir === currentWorktree.gitCommonDir &&
      w.worktree_path !== currentWorktree.primaryWorktreePath,
  );
  if (remainingNonPrimary.length > 0) {
    return;
  }
  try {
    const resolvedCfg = await resolveEffectiveConfig(currentWorktree, {
      env: hostEnv,
      configDir,
      homeDir,
    });
    const hiddenPgStates = Object.entries(resolvedCfg.config.state).filter(
      ([, stateCfg]) => stateCfg.driver === "postgres" && stateCfg.hidden_template,
    );
    if (hiddenPgStates.length === 0) {
      return;
    }
    const pgDriver = driverRegistry.get("postgres", "postgres");
    if (
      !("cleanupRepoHiddenTemplates" in pgDriver) ||
      typeof (pgDriver as { cleanupRepoHiddenTemplates?: unknown }).cleanupRepoHiddenTemplates !==
        "function"
    ) {
      return;
    }
    const baseVars = await loadBaseEnvFiles(
      currentWorktree.primaryWorktreePath,
      resolvedCfg.config.env.base_files,
    );
    for (const [stateName, stateCfg] of hiddenPgStates) {
      if (stateCfg.driver !== "postgres") {
        continue;
      }
      await (
        pgDriver as {
          cleanupRepoHiddenTemplates: (
            name: string,
            config: typeof stateCfg,
            ctx: DriverContext,
          ) => Promise<string[]>;
        }
      )
        .cleanupRepoHiddenTemplates(stateName, stateCfg, {
          projectName: resolvedCfg.config.project.name,
          workspaceId: currentWorktree.workspaceId,
          slug: currentWorktree.baseSlug,
          slot: 0,
          worktreePath: currentWorktree.path,
          primaryWorktreePath: currentWorktree.primaryWorktreePath,
          repoCommonDir: currentWorktree.gitCommonDir,
          isPrimary: false,
          baseVars,
          hostEnv,
          registry,
        })
        .catch((err) => {
          warnings.push(
            `Failed to clean up hidden PostgreSQL template cache for "${stateName}": ${sanitizeDiagnosticText(
              err instanceof Error ? err.message : String(err),
            )}`,
          );
        });
    }
  } catch {
    // Ignore missing/unresolvable repo config during best-effort PG template cache GC.
  }
}

export async function runGc(options: GcOptions = {}): Promise<GcResult> {
  const hostEnv = options.env ?? process.env;
  const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
  const pathChecker = options.pathChecker ?? checkPathAccess;
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const scope: "repo" | "all" = options.all ? "all" : "repo";

  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const proxyCtx: ProxyContext = {
    stateDir: registryOptions.stateDir,
    env: hostEnv,
    cwd: options.cwd ?? process.cwd(),
  };

  let currentWorktree: WorktreeInfo | null = null;
  try {
    currentWorktree = await detectWorktree(options.cwd);
  } catch (error) {
    if (!(options.all && error instanceof GitWorktreeError && error.code === "NOT_A_GIT_REPO")) {
      throw error;
    }
  }

  // Phase 1 (short lock): snapshot registry.json and immediately release registry.lock.
  const registrySnapshot = await readRegistryLocked(registryOptions);
  const allEntries = Object.values(registrySnapshot.workspaces);
  const scopedEntries = options.all
    ? allEntries
    : allEntries.filter((entry) => entry.repo_common_dir === currentWorktree?.gitCommonDir);

  const repoWorktreesCache = new Map<string, readonly GitWorktreeEntry[] | null>();

  async function getLiveGitWorktrees(
    entry: WorkspaceRegistryEntry,
  ): Promise<readonly GitWorktreeEntry[] | null> {
    if (repoWorktreesCache.has(entry.repo_common_dir)) {
      return repoWorktreesCache.get(entry.repo_common_dir) ?? null;
    }

    if (currentWorktree && entry.repo_common_dir === currentWorktree.gitCommonDir) {
      repoWorktreesCache.set(entry.repo_common_dir, currentWorktree.worktrees);
      return currentWorktree.worktrees;
    }

    const probeDirs = [
      path.dirname(entry.repo_common_dir),
      entry.repo_common_dir,
      entry.worktree_path,
    ];
    for (const dir of probeDirs) {
      if (await pathExists(dir, pathChecker)) {
        try {
          const list = await listGitWorktrees(dir);
          repoWorktreesCache.set(entry.repo_common_dir, list);
          return list;
        } catch {
          // Try next probe directory.
        }
      }
    }

    repoWorktreesCache.set(entry.repo_common_dir, null);
    return null;
  }

  const warnings: string[] = [];
  const detectedOrphans: Array<{
    readonly entry: WorkspaceRegistryEntry;
    readonly snapshotUpdatedAt: string;
    readonly reason: GcOrphanReason;
    readonly primaryWorktreePath: string;
    readonly canonicalWorktreePath: string;
    readonly aliases: readonly string[];
  }> = [];

  for (const entry of scopedEntries) {
    const canonicalEntryPath = await canonicalizePath(entry.worktree_path);
    const dirAccess = await pathChecker(entry.worktree_path);
    if (dirAccess.state === "error") {
      const codePrefix = dirAccess.code ? `${dirAccess.code}: ` : "";
      warnings.push(
        `Skipped workspace "${entry.slug}" (${entry.worktree_path}): unable to inspect worktree directory (${codePrefix}${dirAccess.message}); conservatively not treating as orphan.`,
      );
      continue;
    }

    const repoCommonAccess = await pathChecker(entry.repo_common_dir);
    if (repoCommonAccess.state === "error") {
      const codePrefix = repoCommonAccess.code ? `${repoCommonAccess.code}: ` : "";
      warnings.push(
        `Skipped workspace "${entry.slug}" (${entry.worktree_path}): unable to inspect repository common dir "${entry.repo_common_dir}" (${codePrefix}${repoCommonAccess.message}); conservatively not treating as orphan.`,
      );
      continue;
    }

    const gitWorktrees = await getLiveGitWorktrees(entry);
    const matched = gitWorktrees?.find((wt) => wt.path === canonicalEntryPath);

    // Strictly honor `git worktree lock` (e.g. offline/removable drives) even when
    // the worktree directory is currently missing on disk.
    if (matched?.locked) {
      warnings.push(
        `Skipped locked git worktree "${entry.slug}" (${entry.worktree_path}): worktree is protected by "git worktree lock".`,
      );
      continue;
    }

    let reason: GcOrphanReason | null = null;
    if (dirAccess.state === "missing") {
      reason = "worktree_directory_missing";
    } else if (repoCommonAccess.state === "missing") {
      reason = "repository_missing";
    } else if (gitWorktrees !== null) {
      if (!matched) {
        reason = "not_in_git_worktree_list";
      } else if (matched.prunable) {
        reason = "git_worktree_prunable";
      }
    }

    if (!reason) {
      continue;
    }

    const primaryEntry = gitWorktrees?.find((wt) => !wt.bare) ?? gitWorktrees?.[0];
    const primaryWorktreePath = primaryEntry
      ? primaryEntry.path
      : await canonicalizePath(path.dirname(entry.repo_common_dir));

    detectedOrphans.push({
      entry,
      snapshotUpdatedAt: entry.updated_at,
      reason,
      primaryWorktreePath,
      canonicalWorktreePath: canonicalEntryPath,
      aliases: collectEntryAliases(entry),
    });
  }

  detectedOrphans.sort(
    (a, b) =>
      a.entry.slug.localeCompare(b.entry.slug) ||
      a.entry.worktree_path.localeCompare(b.entry.worktree_path),
  );

  const orphanSummaries: GcOrphanSummary[] = detectedOrphans.map(({ entry, reason, aliases }) => ({
    workspace_id: entry.workspace_id,
    repo_common_dir: entry.repo_common_dir,
    slug: entry.slug,
    worktree_path: entry.worktree_path,
    state: entry.state === "stopped" ? "stopped" : "active",
    reason,
    slot: entry.slot,
    ports: { ...entry.ports },
    resources: { ...entry.resources },
    routes: { ...entry.routes },
    proxy_backend: inferProxyBackend(entry),
    aliases,
  }));

  const dockerRunner = options.dockerRunner ?? defaultGcDockerRunner;
  const shouldScanDockerLabels = options.scanDockerLabels !== false;

  // Dry-run: zero side effects (still scans Docker labels when enabled).
  if (dryRun) {
    const labelScan = shouldScanDockerLabels
      ? await scanAndCleanDockerLabelOrphans({
          dockerRunner,
          hostEnv,
          activeRegistryWorkspaces: registrySnapshot.workspaces,
          currentWorktree,
          scope,
          pathChecker,
          dryRun: true,
          force,
          warnings,
          failures: [],
        })
      : { dockerOrphans: [], cleanedDockerOrphans: [] };

    return {
      currentWorktree,
      scope,
      dryRun,
      force,
      orphans: orphanSummaries,
      cleanedWorkspaces: [],
      retainedWorkspaces: [],
      ...(labelScan.dockerOrphans.length > 0 ? { dockerOrphans: labelScan.dockerOrphans } : {}),
      failures: [],
      warnings,
      proxyReloaded: false,
    };
  }

  if (detectedOrphans.length === 0) {
    const labelFailures: GcFailureItem[] = [];
    const labelScan = shouldScanDockerLabels
      ? await scanAndCleanDockerLabelOrphans({
          dockerRunner,
          hostEnv,
          activeRegistryWorkspaces: registrySnapshot.workspaces,
          currentWorktree,
          scope,
          pathChecker,
          dryRun: false,
          force,
          warnings,
          failures: labelFailures,
        })
      : { dockerOrphans: [], cleanedDockerOrphans: [] };

    // P1-5: Even when registry has 0 orphans, clean up orphan hidden PG template
    // cache DBs (`wtlane_tpl_<repoHash8>_*`) and orphan PG snapshot DBs (`wtlane_snap_*`)
    // when zero non-primary lanes remain.
    await cleanupOrphanRepoHiddenTemplates({
      currentWorktree,
      registry: registrySnapshot,
      driverRegistry,
      hostEnv,
      configDir: options.configDir,
      homeDir: options.homeDir,
      warnings,
    });
    await sweepOrphanPgSnapshotsForGc({
      currentWorktree,
      scope,
      activeRegistry: registrySnapshot,
      hostEnv,
      configDir: options.configDir,
      homeDir: options.homeDir,
      pathChecker,
      pgClientFactory: options.pgClientFactory,
      warnings,
    });

    return {
      currentWorktree,
      scope,
      dryRun: false,
      force,
      orphans: orphanSummaries,
      cleanedWorkspaces: [],
      retainedWorkspaces: [],
      ...(labelScan.dockerOrphans.length > 0 ? { dockerOrphans: labelScan.dockerOrphans } : {}),
      ...(labelScan.cleanedDockerOrphans.length > 0
        ? { cleanedDockerOrphans: labelScan.cleanedDockerOrphans }
        : {}),
      failures: labelFailures,
      warnings,
      proxyReloaded: false,
    };
  }

  // Unlocked external teardown phase.
  const primaryConfigCache = new Map<
    string,
    {
      readonly config: WtlaneConfig | undefined;
      readonly baseVars: Record<string, string>;
      readonly artifactStorage: ArtifactStorage;
    }
  >();

  const cleanedWorkspaces: GcCleanedWorkspace[] = [];
  const retainedWorkspaces: GcRetainedWorkspace[] = [];
  const failures: GcFailureItem[] = [];

  const snapshotUpdatedAtById = new Map<string, string>();
  const fullyCleanedIds = new Set<string>();
  const partiallyCleanedUpdates = new Map<
    string,
    {
      readonly remainingResources: Record<string, ResourceMetadata>;
      readonly remainingAliases: readonly string[];
      readonly clearRoutes: boolean;
    }
  >();

  for (const orphan of detectedOrphans) {
    const { entry, snapshotUpdatedAt, primaryWorktreePath, canonicalWorktreePath, aliases } =
      orphan;
    snapshotUpdatedAtById.set(entry.workspace_id, snapshotUpdatedAt);

    const cacheKey = `${primaryWorktreePath}\0${entry.repo_common_dir}`;
    let cachedPrimary = primaryConfigCache.get(cacheKey);
    if (!cachedPrimary) {
      cachedPrimary = await tryLoadPrimaryConfigAndBaseVars(
        primaryWorktreePath,
        entry.repo_common_dir,
        hostEnv,
        pathChecker,
      );
      primaryConfigCache.set(cacheKey, cachedPrimary);
    }

    const { config, baseVars } = cachedPrimary;
    const effectiveArtifactStorage: ArtifactStorage =
      entry.artifact_storage ?? cachedPrimary.artifactStorage;
    const workspaceArtifactDir =
      effectiveArtifactStorage === "state-dir" && WORKSPACE_ID_PATTERN.test(entry.workspace_id)
        ? resolveWorkspaceArtifactDir(entry.workspace_id, registryOptions)
        : undefined;
    const isPrimary = canonicalWorktreePath === (await canonicalizePath(primaryWorktreePath));

    const entryCleanedResources: Record<string, ResourceMetadata> = {};
    const entryRemainingResources: Record<string, ResourceMetadata> = { ...entry.resources };
    const entryUnregisteredAliases: string[] = [];
    let entryStoppedProcs: StoppedProcessSummary[] = [];
    let entryRemainingAliases: readonly string[] = [...aliases];
    let entryHasFailure = false;

    // Gracefully stop any managed process groups registered under this orphaned workspace
    // BEFORE releasing databases, Docker Compose stacks, routes, or artifact dirs.
    if (WORKSPACE_ID_PATTERN.test(entry.workspace_id)) {
      try {
        entryStoppedProcs = await stopWorkspaceProcesses(entry.workspace_id, {
          ...registryOptions,
          ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
        });
      } catch (error) {
        warnings.push(
          `Failed to stop managed processes for orphan "${entry.slug}": ${sanitizeDiagnosticText(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
      }
    }

    // Clean up any database snapshots (`wtlane_snap_*` PG DBs + local `snapshots/` files)
    // owned by this orphaned workspace before tearing down state resources.
    if (!isPrimary && WORKSPACE_ID_PATTERN.test(entry.workspace_id)) {
      const snapCleanup = await cleanupWorkspaceSnapshots({
        workspaceId: entry.workspace_id,
        entry,
        config,
        baseVars,
        hostEnv,
        registryOptions,
      }).catch((err) => ({
        droppedPgDbs: [] as readonly string[],
        warnings: [
          `Failed to clean up snapshots for orphan "${entry.slug}": ${sanitizeDiagnosticText(
            err instanceof Error ? err.message : String(err),
          )}`,
        ],
      }));
      if (snapCleanup.warnings.length > 0) {
        warnings.push(...snapCleanup.warnings);
      }
    }

    for (const [resName, resMeta] of Object.entries(entry.resources)) {
      const kind = resMeta.kind ?? resMeta.driver;
      if (!kind) {
        delete entryRemainingResources[resName];
        continue;
      }

      try {
        const driver = driverRegistry.get(kind, resName);
        const stateConfig = config?.state[resName];
        const driverCtx: DriverContext = {
          projectName: config?.project.name ?? path.basename(primaryWorktreePath),
          workspaceId: entry.workspace_id,
          slug: entry.slug,
          slot: entry.slot,
          worktreePath: entry.worktree_path,
          primaryWorktreePath,
          repoCommonDir: entry.repo_common_dir,
          isPrimary,
          ports: entry.ports,
          baseVars,
          hostEnv,
          registry: registrySnapshot,
          existingMeta: resMeta,
          // `wtlane gc` always cleans project-scoped named volumes (-v) for orphaned Compose stacks
          // (external: true volumes are never touched by Docker Compose).
          downVolumes: kind === "docker-compose",
          artifactStorage: effectiveArtifactStorage,
          ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
        };
        const teardownRes = await driver.teardown(resName, stateConfig, resMeta, driverCtx);
        if (teardownRes?.warnings?.length) {
          warnings.push(...teardownRes.warnings);
        }
        entryCleanedResources[resName] = resMeta;
        delete entryRemainingResources[resName];
      } catch (error) {
        entryHasFailure = true;
        failures.push({
          workspace_id: entry.workspace_id,
          slug: entry.slug,
          target: resName,
          kind,
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
        if (!force) {
          break;
        }
      }
    }

    // Unregister portless aliases if present (skip if we already aborted early without --force).
    if (aliases.length > 0 && (force || !entryHasFailure)) {
      const aliasCwd = (await pathExists(primaryWorktreePath, pathChecker))
        ? primaryWorktreePath
        : (options.cwd ?? process.cwd());
      try {
        await proxyManager.portless.unregisterRoutes(
          { workspaceId: entry.workspace_id, aliases },
          { ...proxyCtx, cwd: aliasCwd },
        );
        entryUnregisteredAliases.push(...aliases);
        entryRemainingAliases = [];
      } catch (error) {
        entryHasFailure = true;
        failures.push({
          workspace_id: entry.workspace_id,
          slug: entry.slug,
          target: "proxy",
          kind: "portless",
          message: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        });
      }
    }

    if (!entryHasFailure) {
      fullyCleanedIds.add(entry.workspace_id);
      cleanedWorkspaces.push({
        workspace_id: entry.workspace_id,
        slug: entry.slug,
        worktree_path: entry.worktree_path,
        slot: entry.slot,
        released_ports: { ...entry.ports },
        stopped_procs: entryStoppedProcs,
        torn_down_resources: entryCleanedResources,
        removed_routes: Object.keys(entry.routes),
        unregistered_aliases: entryUnregisteredAliases,
      });
    } else {
      retainedWorkspaces.push({
        workspace_id: entry.workspace_id,
        slug: entry.slug,
        worktree_path: entry.worktree_path,
        cleaned_resources: Object.keys(entryCleanedResources),
        retained_resources: Object.keys(entryRemainingResources),
        retained_aliases: entryRemainingAliases,
      });
      partiallyCleanedUpdates.set(entry.workspace_id, {
        remainingResources: entryRemainingResources,
        remainingAliases: entryRemainingAliases,
        clearRoutes: entryRemainingAliases.length === 0,
      });

      if (!force) {
        break;
      }
    }
  }

  // Phase 2 (short lock): compare-and-swap (CAS) against Phase 1 `updated_at`
  // before deleting or updating each entry so a concurrently recreated worktree
  // is never clobbered.
  const hasCandidateMutation = fullyCleanedIds.size > 0 || partiallyCleanedUpdates.size > 0;
  let committedAnyMutation = false;
  const casSkippedIds = new Set<string>();

  if (hasCandidateMutation) {
    const now = new Date().toISOString();
    await updateRegistry((current) => {
      const nextWorkspaces: Record<string, WorkspaceRegistryEntry> = { ...current.workspaces };
      let mutated = false;

      for (const wsId of fullyCleanedIds) {
        const existing = nextWorkspaces[wsId];
        if (!existing) {
          continue;
        }
        const expectedUpdatedAt = snapshotUpdatedAtById.get(wsId);
        if (expectedUpdatedAt !== undefined && existing.updated_at !== expectedUpdatedAt) {
          casSkippedIds.add(wsId);
          warnings.push(
            `Skipped removing workspace "${existing.slug}" (${wsId}) from registry.json: entry was modified concurrently during gc (expected updated_at=${expectedUpdatedAt}, current=${existing.updated_at}).`,
          );
          continue;
        }
        delete nextWorkspaces[wsId];
        mutated = true;
      }

      for (const [wsId, partial] of partiallyCleanedUpdates.entries()) {
        const existing = nextWorkspaces[wsId];
        if (!existing) {
          continue;
        }
        const expectedUpdatedAt = snapshotUpdatedAtById.get(wsId);
        if (expectedUpdatedAt !== undefined && existing.updated_at !== expectedUpdatedAt) {
          casSkippedIds.add(wsId);
          warnings.push(
            `Skipped updating workspace "${existing.slug}" (${wsId}) in registry.json: entry was modified concurrently during gc (expected updated_at=${expectedUpdatedAt}, current=${existing.updated_at}).`,
          );
          continue;
        }
        const { aliases: _prevAliases, ...rest } = existing;
        nextWorkspaces[wsId] = {
          ...rest,
          resources: partial.remainingResources,
          ...(partial.clearRoutes ? { routes: {} } : {}),
          ...(partial.remainingAliases.length > 0
            ? { aliases: [...partial.remainingAliases] }
            : {}),
          updated_at: now,
        };
        mutated = true;
      }

      if (!mutated) {
        return current;
      }

      committedAnyMutation = true;
      return {
        ...current,
        workspaces: nextWorkspaces,
        updated_at: now,
      };
    }, registryOptions);
  }

  const finalCleanedWorkspaces =
    casSkippedIds.size > 0
      ? cleanedWorkspaces.filter((w) => !casSkippedIds.has(w.workspace_id))
      : cleanedWorkspaces;

  // Safely delete `<stateDir>/workspaces/<workspaceId>` for every orphan whose
  // registry removal committed (never deleting CAS-skipped or partially failed entries).
  for (const cleaned of finalCleanedWorkspaces) {
    if (WORKSPACE_ID_PATTERN.test(cleaned.workspace_id)) {
      try {
        await removeWorkspaceArtifactDir(cleaned.workspace_id, registryOptions);
      } catch (error) {
        warnings.push(
          `Failed to remove workspace artifact directory for "${cleaned.slug}" (${cleaned.workspace_id}): ${sanitizeDiagnosticText(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
      }
    }
  }

  // Docker Label fallback scan for orphaned containers & named volumes whose
  // registry entries were manually deleted or never cleaned up.
  const latestRegistryAfterGc = await readRegistryLocked(registryOptions);
  const labelScan = shouldScanDockerLabels
    ? await scanAndCleanDockerLabelOrphans({
        dockerRunner,
        hostEnv,
        activeRegistryWorkspaces: latestRegistryAfterGc.workspaces,
        currentWorktree,
        scope,
        pathChecker,
        dryRun: false,
        force,
        warnings,
        failures,
      })
    : { dockerOrphans: [], cleanedDockerOrphans: [] };

  // P1-5: Clean up orphan hidden PostgreSQL template cache DBs (`wtlane_tpl_<repoHash8>_*`)
  // and detached orphan PG snapshot DBs (`wtlane_snap_*`) after GC.
  await cleanupOrphanRepoHiddenTemplates({
    currentWorktree,
    registry: latestRegistryAfterGc,
    driverRegistry,
    hostEnv,
    configDir: options.configDir,
    homeDir: options.homeDir,
    warnings,
  });
  await sweepOrphanPgSnapshotsForGc({
    currentWorktree,
    scope,
    activeRegistry: latestRegistryAfterGc,
    extraEntries: detectedOrphans.map((o) => ({
      repo_common_dir: o.entry.repo_common_dir,
      primaryWorktreePath: o.primaryWorktreePath,
    })),
    hostEnv,
    configDir: options.configDir,
    homeDir: options.homeDir,
    pathChecker,
    pgClientFactory: options.pgClientFactory,
    warnings,
  });

  // Record local privacy-free GC reclamation stats.
  if (finalCleanedWorkspaces.length > 0) {
    const reclaimedPorts = finalCleanedWorkspaces.reduce(
      (sum, ws) => sum + Object.keys(ws.released_ports).length,
      0,
    );
    await recordWtlaneStatEvent(
      {
        gc_runs: 1,
        orphans_reclaimed: finalCleanedWorkspaces.length,
        ports_reclaimed: reclaimedPorts,
      },
      registryOptions,
    ).catch(() => {});
  }

  // Notify running built-in proxy so dropped orphan routes disappear immediately.
  let proxyReloaded = false;
  if (committedAnyMutation) {
    const reloadRes = await reloadBuiltinProxyIfRunning(proxyCtx);
    proxyReloaded = Boolean(reloadRes?.ok);
  }

  return {
    currentWorktree,
    scope,
    dryRun: false,
    force,
    orphans: orphanSummaries,
    cleanedWorkspaces: finalCleanedWorkspaces,
    retainedWorkspaces,
    ...(labelScan.dockerOrphans.length > 0 ? { dockerOrphans: labelScan.dockerOrphans } : {}),
    ...(labelScan.cleanedDockerOrphans.length > 0
      ? { cleanedDockerOrphans: labelScan.cleanedDockerOrphans }
      : {}),
    failures,
    warnings,
    proxyReloaded,
  };
}
