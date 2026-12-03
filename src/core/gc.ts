import { access } from "node:fs/promises";
import path from "node:path";
import { WTLANE_CONFIG_FILENAME } from "../config/constants.js";
import { loadBaseEnvFiles } from "../config/env-renderer.js";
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

export interface GcOptions {
  readonly cwd?: string;
  readonly all?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly registry?: RegistryOptions;
  readonly env?: NodeJS.ProcessEnv;
  readonly driverRegistry?: DriverRegistry;
  readonly proxyManager?: ProxyManager;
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

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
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

async function tryLoadPrimaryConfigAndBaseVars(primaryWorktreePath: string): Promise<{
  readonly config: WtlaneConfig | undefined;
  readonly baseVars: Record<string, string>;
}> {
  if (!(await pathExists(primaryWorktreePath))) {
    return { config: undefined, baseVars: {} };
  }
  const configPath = path.join(primaryWorktreePath, WTLANE_CONFIG_FILENAME);
  if (!(await pathExists(configPath))) {
    return { config: undefined, baseVars: {} };
  }
  try {
    const config = await loadWtlaneConfig(configPath);
    let baseVars: Record<string, string> = {};
    try {
      baseVars = await loadBaseEnvFiles(primaryWorktreePath, config.env.base_files);
    } catch {
      baseVars = {};
    }
    return { config, baseVars };
  } catch {
    return { config: undefined, baseVars: {} };
  }
}

export async function runGc(options: GcOptions = {}): Promise<GcResult> {
  const hostEnv = options.env ?? process.env;
  const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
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
      if (await pathExists(dir)) {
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

  const detectedOrphans: Array<{
    readonly entry: WorkspaceRegistryEntry;
    readonly reason: GcOrphanReason;
    readonly primaryWorktreePath: string;
    readonly canonicalWorktreePath: string;
    readonly aliases: readonly string[];
  }> = [];

  for (const entry of scopedEntries) {
    const canonicalEntryPath = await canonicalizePath(entry.worktree_path);
    const dirPresent = await pathExists(entry.worktree_path);
    const repoCommonPresent = await pathExists(entry.repo_common_dir);
    const gitWorktrees = await getLiveGitWorktrees(entry);

    let reason: GcOrphanReason | null = null;
    if (!dirPresent) {
      reason = "worktree_directory_missing";
    } else if (!repoCommonPresent) {
      reason = "repository_missing";
    } else if (gitWorktrees !== null) {
      const matched = gitWorktrees.find((wt) => wt.path === canonicalEntryPath);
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
      warnings: [],
      proxyReloaded: false,
    };
  }

  // Unlocked external teardown phase.
  const primaryConfigCache = new Map<
    string,
    { readonly config: WtlaneConfig | undefined; readonly baseVars: Record<string, string> }
  >();

  const cleanedWorkspaces: GcCleanedWorkspace[] = [];
  const retainedWorkspaces: GcRetainedWorkspace[] = [];
  const failures: GcFailureItem[] = [];
  const warnings: string[] = [];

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
    const { entry, primaryWorktreePath, canonicalWorktreePath, aliases } = orphan;
    let cachedPrimary = primaryConfigCache.get(primaryWorktreePath);
    if (!cachedPrimary) {
      cachedPrimary = await tryLoadPrimaryConfigAndBaseVars(primaryWorktreePath);
      primaryConfigCache.set(primaryWorktreePath, cachedPrimary);
    }

    const { config, baseVars } = cachedPrimary;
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
      const aliasCwd = (await pathExists(primaryWorktreePath))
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

  // Phase 2 (short lock): remove fully cleaned orphans and update partially cleaned ones.
  const hasRegistryMutation = fullyCleanedIds.size > 0 || partiallyCleanedUpdates.size > 0;
  if (hasRegistryMutation) {
    const now = new Date().toISOString();
    await updateRegistry((current) => {
      const nextWorkspaces: Record<string, WorkspaceRegistryEntry> = { ...current.workspaces };

      for (const wsId of fullyCleanedIds) {
        delete nextWorkspaces[wsId];
      }

      for (const [wsId, partial] of partiallyCleanedUpdates.entries()) {
        const existing = nextWorkspaces[wsId];
        if (!existing) {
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
      }

      return {
        ...current,
        workspaces: nextWorkspaces,
        updated_at: now,
      };
    }, registryOptions);
  }

  // Notify running built-in proxy so dropped orphan routes disappear immediately.
  let proxyReloaded = false;
  if (hasRegistryMutation) {
    const reloadRes = await reloadBuiltinProxyIfRunning(proxyCtx);
    proxyReloaded = Boolean(reloadRes?.ok);
  }

  return {
    currentWorktree,
    scope,
    dryRun: false,
    force,
    orphans: orphanSummaries,
    cleanedWorkspaces,
    retainedWorkspaces,
    failures,
    warnings,
    proxyReloaded,
  };
}
