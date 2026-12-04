import { lstat } from "node:fs/promises";
import path from "node:path";
import { type ArtifactStorage, WTLANE_CONFIG_FILENAME } from "../config/constants.js";
import { loadBaseEnvFiles } from "../config/env-renderer.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { loadWtlaneConfig } from "../config/loader.js";
import type { WtlaneConfig } from "../config/schema.js";
import {
  createDefaultDriverRegistry,
  type DriverContext,
  type DriverRegistry,
} from "../drivers/index.js";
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
import { type RegistryOptions, readRegistryLocked, updateRegistry } from "./registry.js";
import type {
  ResourceMetadata,
  RouteRegistryEntry,
  WorkspaceRegistryEntry,
} from "./registry-schema.js";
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
  readonly driverRegistry?: DriverRegistry;
  readonly proxyManager?: ProxyManager;
  /** Optional filesystem check override (primarily for deterministic EACCES/EPERM testing). */
  readonly pathChecker?: PathAccessChecker;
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
  readonly failures: readonly GcFailureItem[];
  readonly warnings: readonly string[];
  readonly proxyReloaded: boolean;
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

  // Dry-run: zero side effects.
  if (dryRun || detectedOrphans.length === 0) {
    return {
      currentWorktree,
      scope,
      dryRun,
      force,
      orphans: orphanSummaries,
      cleanedWorkspaces: [],
      retainedWorkspaces: [],
      failures: [],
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
    let entryRemainingAliases: readonly string[] = [...aliases];
    let entryHasFailure = false;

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
    failures,
    warnings,
    proxyReloaded,
  };
}
