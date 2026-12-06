import { access } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../cli/output.js";
import {
  type AutoIsolatedStateSummary,
  describeAutoIsolatedStates,
  detectProject,
  renderInitConfigToml,
} from "../config/auto-detect.js";
import {
  type ArtifactStorage,
  type ConfigSource,
  DEFAULT_PROXY_PORT,
  WTLANE_CONFIG_FILENAME,
} from "../config/constants.js";
import {
  type CleanupEnvResult,
  cleanupEnvFile,
  type DeliverEnvResult,
  deliverEnvFile,
  loadBaseEnvFiles,
  type RenderEnvResult,
  type RenderedRoute,
  type RouteProxyResolution,
  renderEnv,
  type WorktreeTemplateContext,
} from "../config/env-renderer.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { loadWtlaneConfig, parseWtlaneConfig } from "../config/loader.js";
import { type EffectiveConfigResolution, resolveEffectiveConfig } from "../config/resolver.js";
import type { StateDriverConfig, WtlaneConfig } from "../config/schema.js";
import {
  allocateRedisDbIndex,
  createDefaultDriverRegistry,
  type DriverContext,
  DriverError,
  type DriverRegistry,
  type LifecycleCommandExecution,
  type RedisResourceMeta,
  resolveRedisTargetEndpoint,
  type StateTemplateValue,
} from "../drivers/index.js";
import {
  createDefaultProxyManager,
  formatRouteHost,
  formatRouteUrl,
  isValidSubdomain,
  type PreparedProxyResolution,
  type ProxyBackendKind,
  type ProxyContext,
  ProxyError,
  type ProxyManager,
  type ProxyProtocol,
  type ProxyRouteTarget,
  reloadBuiltinProxyIfRunning,
} from "../proxy/index.js";
import {
  type CursorWorktreesMergeResult,
  mergeCursorWorktreesConfig,
} from "../setup/cursor-worktrees.js";
import {
  type ClaudeLocalWorktreeHooksResult,
  mergeClaudeLocalWorktreeHooks,
} from "../setup/hooks-config.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { stripDirectiveEnv } from "../utils/terminal.js";
import {
  buildRepoKey,
  ensureRepoConfigsDir,
  removeWorkspaceArtifactDir,
  resolveGlobalConfigPath,
  resolveRepoSidecarConfigPath,
  resolveWorkspaceArtifactDir,
  WORKSPACE_ID_PATTERN,
} from "../utils/xdg.js";
import {
  type BootstrapHookExecution,
  type BootstrapResult,
  executeTrustedBootstrapHook,
  runBootstrap,
} from "./bootstrap.js";
import { withWorkspaceOpsLock } from "./ops-lock.js";
import { allocatePortSlot, type PortAllocationResult } from "./ports.js";
import { assertPrimaryFuse, PrimaryFuseError, sanitizeDiagnosticText } from "./primary-fuse.js";
import { type StoppedProcessSummary, stopWorkspaceProcesses } from "./process-manager.js";
import {
  type RegistryOptions,
  readRegistry,
  readRegistryLocked,
  updateRegistry,
} from "./registry.js";
import {
  assertRegistrySafe,
  type Registry,
  type ResourceMetadata,
  type WorkspaceRegistryEntry,
} from "./registry-schema.js";
import {
  cleanupWorkspaceSnapshots,
  deleteLaneSnapshot,
  resolveSnapshotSettings,
  saveLaneSnapshot,
} from "./snapshot.js";
import { recordWtlaneStatEvent } from "./stats.js";
import { evaluateRepoTrust, TRUST_APPROVAL_HINT } from "./trust.js";
import {
  detectWorktree,
  type GitWorktreeEntry,
  GitWorktreeError,
  isSlugOccupiedByOther,
  listGitWorktrees,
  resolveUniqueSlug,
  type WorktreeInfo,
} from "./worktree.js";

export interface CommonWorkflowOptions {
  readonly worktreePath?: string;
  readonly configPath?: string;
  readonly configDir?: string;
  readonly homeDir?: string;
  readonly registry?: RegistryOptions;
  readonly env?: NodeJS.ProcessEnv;
  readonly driverRegistry?: DriverRegistry;
  readonly proxyManager?: ProxyManager;
}

export interface LoadedWorktreeConfig {
  readonly config: WtlaneConfig;
  readonly configPath: string;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function findAndLoadConfig(
  worktreePath: string,
  primaryWorktreePath?: string,
): Promise<LoadedWorktreeConfig> {
  const candidates = [path.join(worktreePath, WTLANE_CONFIG_FILENAME)];
  if (primaryWorktreePath && primaryWorktreePath !== worktreePath) {
    candidates.push(path.join(primaryWorktreePath, WTLANE_CONFIG_FILENAME));
  }

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      const config = await loadWtlaneConfig(candidate);
      return { config, configPath: candidate };
    }
  }

  throw new CliError(
    "CONFIG_NOT_FOUND",
    `No ${WTLANE_CONFIG_FILENAME} found in ${candidates.join(" or ")}. Run "wtlane init" to create one.`,
  );
}

async function tryResolveEffectiveConfig(
  worktree: WorktreeInfo,
  options: CommonWorkflowOptions,
  hostEnv: NodeJS.ProcessEnv,
): Promise<EffectiveConfigResolution | null> {
  if (options.configPath?.trim()) {
    return resolveEffectiveConfig(worktree, {
      configPath: options.configPath,
      configDir: options.configDir,
      homeDir: options.homeDir,
      env: hostEnv,
    });
  }
  try {
    return await resolveEffectiveConfig(worktree, {
      configDir: options.configDir,
      homeDir: options.homeDir,
      env: hostEnv,
    });
  } catch {
    return null;
  }
}

function buildWorktreeTemplateContext(
  worktree: WorktreeInfo,
  slug: string,
  slot: number,
): WorktreeTemplateContext {
  return {
    slug,
    workspace_id: worktree.workspaceId,
    path: worktree.path,
    primary_path: worktree.primaryWorktreePath,
    branch: worktree.branch ?? worktree.shortHead ?? "HEAD",
    is_primary: String(worktree.isPrimary),
    slot: String(slot),
  };
}

export interface UpOptions extends CommonWorkflowOptions {
  readonly resetState?: boolean;
  /** Skip automatic pre-reset safety snapshot when caller already captured one. */
  readonly skipPreResetSnapshot?: boolean;
  readonly forceTerminate?: boolean;
  readonly unsafeAllowPrimaryState?: boolean;
  readonly noProxy?: boolean;
  readonly skipBootstrap?: boolean;
  readonly nonInteractive?: boolean;
}

export interface UpResult {
  readonly worktree: WorktreeInfo;
  readonly configPath: string | null;
  readonly configSource: ConfigSource;
  readonly artifactStorage: ArtifactStorage;
  readonly repoKey: string;
  readonly slug: string;
  readonly slot: number;
  readonly reusedSlot: boolean;
  readonly ports: Record<string, number>;
  readonly resources: Record<string, ResourceMetadata>;
  readonly routes: Record<string, RenderedRoute>;
  readonly proxyBackend: ProxyBackendKind;
  readonly proxyProtocol: ProxyProtocol;
  readonly proxyPort: number;
  readonly proxyFallbackReason?: string;
  readonly aliases: readonly string[];
  readonly env: Record<string, string>;
  readonly delivery: DeliverEnvResult;
  readonly lifecycleCommands?: readonly LifecycleCommandExecution[];
  readonly bootstrap?: BootstrapResult;
  readonly postUpHook?: BootstrapHookExecution;
  readonly warnings: readonly string[];
}

function cloneWorkspaceEntry(entry: WorkspaceRegistryEntry): WorkspaceRegistryEntry {
  return structuredClone(entry);
}

function buildPortEnvVars(
  config: WtlaneConfig,
  ports: Readonly<Record<string, number>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [serviceName, serviceDef] of Object.entries(config.ports.services)) {
    if (typeof serviceDef === "object" && serviceDef.env) {
      const port = ports[serviceName];
      if (port !== undefined) {
        result[serviceDef.env] = String(port);
      }
    }
  }
  return result;
}

function withWorkspaceResourcesInView(
  registry: Registry,
  worktree: WorktreeInfo,
  slug: string,
  slot: number,
  ports: Record<string, number>,
  resources: Record<string, ResourceMetadata>,
): Registry {
  const existing = registry.workspaces[worktree.workspaceId];
  return {
    ...registry,
    workspaces: {
      ...registry.workspaces,
      [worktree.workspaceId]: {
        workspace_id: worktree.workspaceId,
        repo_common_dir: worktree.gitCommonDir,
        worktree_path: worktree.path,
        slug,
        state: existing?.state ?? "active",
        slot,
        ports,
        resources: { ...resources },
        routes: existing?.routes ?? {},
        updated_at: existing?.updated_at ?? new Date().toISOString(),
      },
    },
  };
}

function collectPortlessAliasesFromEntry(entry: WorkspaceRegistryEntry): string[] {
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

function buildProxyRouteTargets(
  routes: Readonly<Record<string, RenderedRoute>>,
): ProxyRouteTarget[] {
  return Object.values(routes).map((route) => ({
    name: route.name,
    service: route.service,
    subdomain: route.subdomain,
    hostname: route.hostname,
    path: route.path,
    port: route.port,
  }));
}

export async function runUp(options: UpOptions = {}): Promise<UpResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const rawHostEnv = options.env ?? process.env;
  const hostEnv: NodeJS.ProcessEnv = options.nonInteractive
    ? { ...rawHostEnv, WTLANE_NON_INTERACTIVE: "1" }
    : rawHostEnv;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  let shouldRemoveArtifactDirAfterUnlock = false;
  const execute = async (): Promise<UpResult> => {
    const resolved = await resolveEffectiveConfig(worktree, {
      configPath: options.configPath,
      configDir: options.configDir,
      homeDir: options.homeDir,
      env: hostEnv,
    });
    const { config, configPath, configSource, artifactStorage, repoKey } = resolved;
    const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
    const proxyManager = options.proxyManager ?? createDefaultProxyManager();
    const workspaceArtifactDir =
      artifactStorage === "state-dir" && WORKSPACE_ID_PATTERN.test(worktree.workspaceId)
        ? resolveWorkspaceArtifactDir(worktree.workspaceId, registryOptions)
        : undefined;
    const proxyCtx: ProxyContext = {
      stateDir: registryOptions.stateDir,
      env: hostEnv,
      cwd: worktree.path,
    };

    const baseVars = await loadBaseEnvFiles(worktree.primaryWorktreePath, config.env.base_files);
    const stateEntries = Object.entries(config.state);
    driverRegistry.validateAll(config.state);

    // Phase 1 (short lock): allocate/reuse port slot and reserve exclusive Redis
    // db_index leases in registry.json, then immediately release registry.lock
    // before any external DB/SQLite/Redis/Proxy I/O begins.
    let originalEntry: WorkspaceRegistryEntry | undefined;
    let slug = "";
    let allocation: PortAllocationResult | undefined;
    const reservedRedisMeta: Record<string, RedisResourceMeta> = {};
    let phase1RegistrySnapshot: Registry | undefined;
    let phase1ReservationTimestamp = "";

    await updateRegistry(async (current) => {
      const existing = current.workspaces[worktree.workspaceId];
      originalEntry = existing ? cloneWorkspaceEntry(existing) : undefined;

      slug =
        existing && !isSlugOccupiedByOther(existing.slug, worktree.workspaceId, current)
          ? existing.slug
          : resolveUniqueSlug(worktree.baseSlug, worktree.workspaceId, current);

      allocation = await allocatePortSlot({
        workspaceId: worktree.workspaceId,
        portsConfig: config.ports,
        registry: current,
      });

      const reservedResources: Record<string, ResourceMetadata> = {
        ...(existing?.resources ?? {}),
      };
      let reservationView = withWorkspaceResourcesInView(
        current,
        worktree,
        slug,
        allocation.slot,
        allocation.ports,
        reservedResources,
      );

      if (!worktree.isPrimary) {
        for (const [stateName, stateConfig] of stateEntries) {
          if (stateConfig.driver !== "redis") {
            continue;
          }
          const existingMeta = existing?.resources[stateName];
          const existingKind = existingMeta?.kind ?? existingMeta?.driver;
          const matchedExisting = existingKind === "redis" ? existingMeta : undefined;
          const endpoint = resolveRedisTargetEndpoint(stateName, stateConfig, matchedExisting, {
            baseVars,
            hostEnv,
          });
          const lease = allocateRedisDbIndex({
            stateName,
            workspaceId: worktree.workspaceId,
            host: endpoint.host,
            port: endpoint.port,
            range: endpoint.range,
            registry: reservationView,
            existingMeta: matchedExisting,
          });

          const meta: RedisResourceMeta = {
            kind: "redis",
            strategy: "db_index",
            host: endpoint.host,
            port: endpoint.port,
            db: lease.db,
          };
          reservedRedisMeta[stateName] = meta;
          reservedResources[stateName] = meta;
          reservationView = withWorkspaceResourcesInView(
            reservationView,
            worktree,
            slug,
            allocation.slot,
            allocation.ports,
            reservedResources,
          );
        }
      }

      const now = new Date().toISOString();
      phase1ReservationTimestamp = now;
      const reservedEntry: WorkspaceRegistryEntry = {
        workspace_id: worktree.workspaceId,
        repo_common_dir: worktree.gitCommonDir,
        worktree_path: worktree.path,
        slug,
        state: "active",
        slot: allocation.slot,
        ports: allocation.ports,
        resources: reservedResources,
        routes: existing?.routes ?? {},
        ...(existing?.bootstrapped_at ? { bootstrapped_at: existing.bootstrapped_at } : {}),
        config_source: configSource,
        artifact_storage: artifactStorage,
        updated_at: now,
      };

      const nextRegistry: Registry = {
        ...current,
        workspaces: {
          ...current.workspaces,
          [worktree.workspaceId]: reservedEntry,
        },
        updated_at: now,
      };
      phase1RegistrySnapshot = nextRegistry;
      return nextRegistry;
    }, registryOptions);

    if (!allocation || !phase1RegistrySnapshot) {
      throw new CliError("INTERNAL_ERROR", "wtlane up failed to reserve workspace slot");
    }
    const reservedAllocation = allocation;

    // Unlocked external I/O phase: provision/reset state drivers, render env,
    // check primary-db fuse, and write env output without holding registry.lock.
    const preExistingResources = originalEntry?.resources ?? {};
    const preExistingResourceKeys = new Set(Object.keys(preExistingResources));
    const configuredStateKeys = new Set(stateEntries.map(([name]) => name));

    const provisionedResources: Record<string, ResourceMetadata> = {};
    const stateTemplateVars: Record<string, Record<string, StateTemplateValue>> = {};
    const driverWarnings: string[] = [];
    const executedLifecycleCommands: LifecycleCommandExecution[] = [];

    // Preserve any previously registered resources whose config blocks were
    // removed from wtlane.toml so they are never silently orphaned.
    for (const [staleName, staleMeta] of Object.entries(preExistingResources)) {
      if (!configuredStateKeys.has(staleName)) {
        provisionedResources[staleName] = staleMeta;
        const staleKind = staleMeta.kind ?? staleMeta.driver ?? "unknown";
        driverWarnings.push(
          `State resource "${staleName}" (${staleKind}) is still registered from a previous configuration but removed from wtlane.toml; preserving its metadata in registry.json. Run "wtlane down" to destroy it or restore [state.${staleName}] in wtlane.toml.`,
        );
      }
    }

    const newlyCreated: Array<{
      readonly name: string;
      readonly config: StateDriverConfig;
      readonly meta: ResourceMetadata;
    }> = [];
    const deferredLifecycleTargets: Array<{
      readonly name: string;
      readonly config: StateDriverConfig;
      readonly meta: ResourceMetadata;
      readonly templateVars: Record<string, StateTemplateValue>;
    }> = [];
    const newlyRegisteredAliases: string[] = [];
    let envExistedBefore = false;
    let deliveredNewEnvFile = false;
    let skipLifecycleCommands = false;
    let createdPreMigrateSnapshotId: string | null = null;
    let preMigrateEntryForRollback: WorkspaceRegistryEntry | undefined;

    let registryView: Registry = phase1RegistrySnapshot;

    const rollbackAfterFailure = async (): Promise<void> => {
      // 0. Best-effort unregister ONLY aliases newly registered during this `up`.
      if (newlyRegisteredAliases.length > 0) {
        try {
          await proxyManager.portless.unregisterRoutes(
            { workspaceId: worktree.workspaceId, aliases: newlyRegisteredAliases },
            proxyCtx,
          );
        } catch {
          // Best-effort rollback so the original failure is preserved.
        }
      }

      // 0b. Clean up newly created env file if `deliverEnvFile` wrote one before failure.
      if (deliveredNewEnvFile && !envExistedBefore) {
        await cleanupEnvFile(worktree.path, config).catch(() => {});
      }

      // 0c. Clean up any pre_migrate snapshot created during this `up` if lifecycle commands failed
      //     (prevents leaked PG `wtlane_snap_*` databases when first-time `runUp` rolls back).
      if (createdPreMigrateSnapshotId) {
        if (!originalEntry) {
          await cleanupWorkspaceSnapshots({
            workspaceId: worktree.workspaceId,
            entry: preMigrateEntryForRollback,
            config,
            baseVars,
            hostEnv,
            registryOptions,
          }).catch(() => {});
        } else {
          await deleteLaneSnapshot({
            worktreePath: worktree.path,
            target: createdPreMigrateSnapshotId,
            configPath: options.configPath,
            configDir: options.configDir,
            homeDir: options.homeDir,
            registry: registryOptions,
            env: hostEnv,
          }).catch(() => {});
        }
      }

      // 1. Best-effort external teardown ONLY for truly brand-new resources not
      //    previously registered in `originalEntry.resources`.
      //    For newly created Docker Compose projects, pass `downVolumes: true`
      //    so failed provisions do not leak orphan project-scoped named volumes.
      for (const item of [...newlyCreated].reverse()) {
        try {
          const driver = driverRegistry.get(item.config.driver, item.name);
          const rollbackCtx: DriverContext = {
            projectName: config.project.name,
            workspaceId: worktree.workspaceId,
            slug,
            slot: reservedAllocation.slot,
            worktreePath: worktree.path,
            primaryWorktreePath: worktree.primaryWorktreePath,
            repoCommonDir: worktree.gitCommonDir,
            isPrimary: worktree.isPrimary,
            ports: reservedAllocation.ports,
            portEnvVars: buildPortEnvVars(config, reservedAllocation.ports),
            baseVars,
            hostEnv,
            registry: registryView,
            existingMeta: item.meta,
            forceTerminate: Boolean(options.forceTerminate),
            downVolumes: item.config.driver === "docker-compose",
            artifactStorage,
            ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
          };
          await driver.teardown(item.name, item.config, item.meta, rollbackCtx);
        } catch {
          // Best-effort rollback so the original failure is preserved.
        }
      }

      // 1b. Defer workspace artifact dir removal until after `ops.lock` is released.
      if (
        !originalEntry &&
        workspaceArtifactDir &&
        WORKSPACE_ID_PATTERN.test(worktree.workspaceId)
      ) {
        shouldRemoveArtifactDirAfterUnlock = true;
      }

      // 2. Short-lock optimistic registry rollback: undo Phase 1 reservation ONLY
      //    if our Phase 1 timestamp is still the active entry (never clobber concurrent writes).
      try {
        await updateRegistry((current) => {
          const currentWs = current.workspaces[worktree.workspaceId];
          if (currentWs && currentWs.updated_at !== phase1ReservationTimestamp) {
            return current;
          }
          const nextWorkspaces = { ...current.workspaces };
          if (originalEntry) {
            nextWorkspaces[worktree.workspaceId] = originalEntry;
          } else {
            delete nextWorkspaces[worktree.workspaceId];
          }
          return {
            ...current,
            workspaces: nextWorkspaces,
            updated_at: new Date().toISOString(),
          };
        }, registryOptions);
      } catch {
        // Best-effort registry rollback; preserve original failure.
      }

      // 3. Best-effort reload of built-in proxy if running so route table stays in sync.
      await reloadBuiltinProxyIfRunning(proxyCtx).catch(() => {});
    };

    let committedProxyResolution!: PreparedProxyResolution;
    let committedRendered!: RenderEnvResult;
    let committedFuseWarnings: readonly string[] = [];
    let committedDelivery!: DeliverEnvResult;
    let committedBootstrapResult: BootstrapResult | undefined;
    let committedAliases: readonly string[] = [];
    let committedPriorAliases!: Set<string>;
    let committedSanitizedFallbackReason: string | undefined;

    try {
      // 3-Way Concurrent DAG (unlocked external I/O):
      //   Branch 1: proxyManager.prepare()
      //   Branch 2: State Drivers (independent PG/SQLite/Redis/Compose via Promise.allSettled;
      //             lifecycle migrate_cmd/seed_cmd deferred until after deliverEnvFile())
      //   Branch 3: Bootstrap Phase A (non-.env files + CoW node_modules; post_create runs after deliverEnvFile)
      const hasConfiguredRoutes = Object.keys(config.routes).length > 0;
      const effectiveProxyOff = Boolean(options.noProxy) || config.proxy.mode === "off";

      const branchProxyPromise: Promise<PreparedProxyResolution> =
        effectiveProxyOff || !hasConfiguredRoutes
          ? Promise.resolve<PreparedProxyResolution>({
              mode: options.noProxy ? "off" : config.proxy.mode,
              backend: proxyManager.off,
              kind: "off",
              running: false,
              protocol: "http",
              port: config.proxy.port,
            })
          : proxyManager.prepare(config.proxy, proxyCtx, {
              noProxy: Boolean(options.noProxy),
            });

      const branchDriversPromise: Promise<void> = (async () => {
        // Primary worktree keeps its original databases, SQLite files, Redis DB 0,
        // and primary Compose stack untouched — skip isolation provisioning/cloning.
        if (worktree.isPrimary) {
          if (options.resetState && stateEntries.length > 0) {
            driverWarnings.push(
              "Skipped --reset-state on primary worktree: primary databases, SQLite files, Redis DB 0, and primary Docker Compose state are preserved untouched.",
            );
          }
          const primarySettled = await Promise.allSettled(
            stateEntries.map(async ([stateName, stateConfig]) => {
              const driver = driverRegistry.get(stateConfig.driver, stateName);
              const driverCtx: DriverContext = {
                projectName: config.project.name,
                workspaceId: worktree.workspaceId,
                slug,
                slot: reservedAllocation.slot,
                worktreePath: worktree.path,
                primaryWorktreePath: worktree.primaryWorktreePath,
                repoCommonDir: worktree.gitCommonDir,
                isPrimary: true,
                ports: reservedAllocation.ports,
                portsPool: config.ports.pool,
                slotSize: config.ports.slot_size,
                portEnvVars: buildPortEnvVars(config, reservedAllocation.ports),
                baseVars,
                hostEnv,
                registry: registryView,
                artifactStorage,
                ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
              };
              try {
                const vars = await driver.resolveTemplateVars(
                  stateName,
                  stateConfig,
                  undefined,
                  driverCtx,
                );
                return { stateName, vars };
              } catch (error) {
                if (error instanceof DriverError && error.code === "PG_URL_MISSING") {
                  return { stateName, vars: undefined };
                }
                throw error;
              }
            }),
          );

          let firstPrimaryError: unknown;
          for (const outcome of primarySettled) {
            if (outcome.status === "fulfilled") {
              if (outcome.value.vars !== undefined) {
                stateTemplateVars[outcome.value.stateName] = outcome.value.vars;
              }
            } else if (firstPrimaryError === undefined) {
              firstPrimaryError = outcome.reason;
            }
          }
          if (firstPrimaryError !== undefined) {
            throw firstPrimaryError;
          }
          return;
        }

        // Evaluate repository trust gate before running repository-declared migrate_cmd / seed_cmd.
        const repoTrust = await evaluateRepoTrust({
          config,
          configSource,
          configPath,
          repoKey,
          worktree,
          stateOptions: registryOptions,
          configPathOptions: {
            env: hostEnv,
            homeDir: options.homeDir,
            configDir: options.configDir,
          },
        });
        const hasStateLifecycleCmds =
          Object.keys(repoTrust.scripts.migrate_cmds).length > 0 ||
          Object.keys(repoTrust.scripts.seed_cmds).length > 0;
        skipLifecycleCommands = !repoTrust.allowed && hasStateLifecycleCmds;
        if (skipLifecycleCommands) {
          driverWarnings.push(
            `Skipped untrusted repository lifecycle commands (migrate_cmd/seed_cmd). ${TRUST_APPROVAL_HINT}.`,
          );
        }

        // Before tearing down and re-provisioning isolated DBs under `--reset-state`,
        // save an automatic pre-reset safety snapshot (SQLite & <500 MB PG) so the
        // user can undo accidental resets.
        if (
          options.resetState &&
          !options.skipPreResetSnapshot &&
          originalEntry &&
          Object.values(preExistingResources).some(
            (r) => (r.kind ?? r.driver) === "sqlite" || (r.kind ?? r.driver) === "postgres",
          )
        ) {
          try {
            const safetySnap = await saveLaneSnapshot({
              worktreePath: worktree.path,
              configPath: options.configPath,
              configDir: options.configDir,
              homeDir: options.homeDir,
              registry: registryOptions,
              env: hostEnv,
              kind: "auto",
              trigger: "pre_reset",
              force: false,
              entryOverride: originalEntry,
            });
            if (safetySnap.warnings.length > 0) {
              driverWarnings.push(...safetySnap.warnings);
            }
          } catch (snapErr) {
            driverWarnings.push(
              `Pre-reset safety snapshot skipped: ${sanitizeDiagnosticText(
                snapErr instanceof Error ? snapErr.message : String(snapErr),
              )}`,
            );
          }
        }

        const driverSettled = await Promise.allSettled(
          stateEntries.map(async ([stateName, stateConfig]) => {
            const driver = driverRegistry.get(stateConfig.driver, stateName);
            const existingMeta = preExistingResources[stateName];
            const existingKind = existingMeta?.kind ?? existingMeta?.driver;
            const reservedMeta = reservedRedisMeta[stateName];

            // Defer driver migrate_cmd / seed_cmd until after Sync Join + deliverEnvFile()
            // whenever the driver supports post-env `runLifecycleCommands`, preventing races
            // with `.env` delivery while preserving full rollback on migration failure.
            const deferLifecycleToPostEnv =
              !skipLifecycleCommands && typeof driver.runLifecycleCommands === "function";

            const driverCtx: DriverContext = {
              projectName: config.project.name,
              workspaceId: worktree.workspaceId,
              slug,
              slot: reservedAllocation.slot,
              worktreePath: worktree.path,
              primaryWorktreePath: worktree.primaryWorktreePath,
              repoCommonDir: worktree.gitCommonDir,
              isPrimary: worktree.isPrimary,
              ports: reservedAllocation.ports,
              portsPool: config.ports.pool,
              slotSize: config.ports.slot_size,
              portEnvVars: buildPortEnvVars(config, reservedAllocation.ports),
              baseVars,
              hostEnv: stripDirectiveEnv(hostEnv),
              registry: registryView,
              existingMeta,
              reservedMeta,
              forceTerminate: Boolean(options.forceTerminate),
              resetState: Boolean(options.resetState),
              ...(skipLifecycleCommands || deferLifecycleToPostEnv
                ? { skipLifecycleCommands: true }
                : {}),
              artifactStorage,
              ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
            };

            const provisionResult =
              options.resetState && existingMeta && existingKind === stateConfig.driver
                ? await driver.reset(stateName, stateConfig, existingMeta, driverCtx)
                : await driver.provision(stateName, stateConfig, driverCtx);

            return { stateName, stateConfig, provisionResult, deferLifecycleToPostEnv };
          }),
        );

        // Record ALL fulfilled resources (including newlyCreated for rollback) BEFORE throwing any sibling error.
        let firstDriverError: unknown;
        for (const outcome of driverSettled) {
          if (outcome.status === "fulfilled") {
            const { stateName, stateConfig, provisionResult, deferLifecycleToPostEnv } =
              outcome.value;
            provisionedResources[stateName] = provisionResult.meta;
            stateTemplateVars[stateName] = provisionResult.templateVars;
            if (provisionResult.warnings?.length) {
              driverWarnings.push(...provisionResult.warnings);
            }
            if (provisionResult.lifecycleCommands?.length) {
              executedLifecycleCommands.push(...provisionResult.lifecycleCommands);
            }
            if (provisionResult.created && !preExistingResourceKeys.has(stateName)) {
              newlyCreated.push({
                name: stateName,
                config: stateConfig,
                meta: provisionResult.meta,
              });
            }
            if (deferLifecycleToPostEnv && (provisionResult.created || options.resetState)) {
              deferredLifecycleTargets.push({
                name: stateName,
                config: stateConfig,
                meta: provisionResult.meta,
                templateVars: provisionResult.templateVars,
              });
            }
          } else if (firstDriverError === undefined) {
            firstDriverError = outcome.reason;
          }
        }

        registryView = withWorkspaceResourcesInView(
          registryView,
          worktree,
          slug,
          reservedAllocation.slot,
          reservedAllocation.ports,
          {
            ...(registryView.workspaces[worktree.workspaceId]?.resources ?? {}),
            ...provisionedResources,
          },
        );

        if (firstDriverError !== undefined) {
          throw firstDriverError;
        }
      })();

      const shouldBootstrap =
        !worktree.isPrimary && !options.skipBootstrap && !originalEntry?.bootstrapped_at;
      const branchBootstrapPhaseAPromise: Promise<BootstrapResult | undefined> = shouldBootstrap
        ? runBootstrap({
            worktree,
            config,
            configSource,
            resolvedConfigPath: configPath,
            configDir: options.configDir,
            homeDir: options.homeDir,
            repoKey,
            existingBootstrappedAt: originalEntry?.bootstrapped_at,
            hookEnv: stripDirectiveEnv(hostEnv),
            registry: registryOptions,
            env: stripDirectiveEnv(hostEnv),
            skipRegistryWrite: true,
            phaseAOnly: true,
          })
        : Promise.resolve(undefined);

      const [proxySettled, driversSettled, bootstrapPhaseASettled] = await Promise.allSettled([
        branchProxyPromise,
        branchDriversPromise,
        branchBootstrapPhaseAPromise,
      ]);

      if (proxySettled.status === "rejected") {
        throw proxySettled.reason;
      }
      if (driversSettled.status === "rejected") {
        throw driversSettled.reason;
      }
      if (bootstrapPhaseASettled.status === "rejected") {
        throw bootstrapPhaseASettled.reason;
      }

      const proxyResolution = proxySettled.value;
      const bootstrapPhaseAResult = bootstrapPhaseASettled.value;

      // Step 4: Compute unified routes (`{{routes.<name>.{url,host,hostname,protocol}}}`) & render env.
      const wtContext = buildWorktreeTemplateContext(worktree, slug, allocation.slot);
      const rendered = renderEnv({
        config,
        worktree: wtContext,
        ports: allocation.ports,
        baseVars,
        hostEnv,
        stateContext: stateTemplateVars,
        proxy: {
          kind: proxyResolution.kind,
          protocol: proxyResolution.protocol,
          port: proxyResolution.port,
          backend: proxyResolution.backend,
        },
      });

      // Step 5: Primary database & Compose safety fuse.
      let fuse: Awaited<ReturnType<typeof assertPrimaryFuse>>;
      try {
        fuse = await assertPrimaryFuse({
          config,
          isPrimary: worktree.isPrimary,
          primaryWorktreePath: worktree.primaryWorktreePath,
          worktreePath: worktree.path,
          primaryEnv: baseVars,
          candidateEnv: rendered.mergedVars,
          allowPrimaryState: options.unsafeAllowPrimaryState,
          configSource,
        });
      } catch (fuseErr) {
        if (fuseErr instanceof PrimaryFuseError) {
          await recordWtlaneStatEvent({ fuse_blocks: 1 }, registryOptions).catch(() => {});
        }
        throw fuseErr;
      }

      const routeTargets = buildProxyRouteTargets(rendered.routes);
      const priorAliases = new Set(
        originalEntry ? collectPortlessAliasesFromEntry(originalEntry) : [],
      );
      const plannedAliases =
        proxyResolution.kind === "portless"
          ? Array.from(new Set(routeTargets.map((r) => r.subdomain)))
          : [];
      const sanitizedFallbackReason = proxyResolution.fallbackReason
        ? sanitizeDiagnosticText(proxyResolution.fallbackReason)
        : undefined;

      const now = new Date().toISOString();
      const nextEntry: WorkspaceRegistryEntry = {
        workspace_id: worktree.workspaceId,
        repo_common_dir: worktree.gitCommonDir,
        worktree_path: worktree.path,
        slug,
        state: "active",
        slot: allocation.slot,
        ports: allocation.ports,
        resources: provisionedResources,
        routes: rendered.routeRegistryEntries,
        proxy_backend: proxyResolution.kind,
        ...(sanitizedFallbackReason ? { proxy_fallback_reason: sanitizedFallbackReason } : {}),
        ...(plannedAliases.length > 0 ? { aliases: plannedAliases } : {}),
        ...(originalEntry?.bootstrapped_at
          ? { bootstrapped_at: originalEntry.bootstrapped_at }
          : {}),
        config_source: configSource,
        artifact_storage: artifactStorage,
        updated_at: now,
      };

      // Validate registry safety before delivering env files, registering routes, or committing Phase 2.
      assertRegistrySafe(nextEntry);

      // Step 6: Deliver env file (record prior existence so pre-commit failure cleanly rolls it back).
      if (config.env.output_mode === "file" && config.env.target) {
        envExistedBefore = await fileExists(path.resolve(worktree.path, config.env.target));
      }
      const delivery = await deliverEnvFile(worktree.path, config, rendered);
      deliveredNewEnvFile = Boolean(delivery.written);

      // Step 6a: Execute deferred driver lifecycle commands (`migrate_cmd` / `seed_cmd`) now that
      // `.env` / `.env.local` has been atomically delivered and Primary-State Fuse passed.
      if (!worktree.isPrimary && !skipLifecycleCommands && deferredLifecycleTargets.length > 0) {
        const snapSettings = resolveSnapshotSettings(config);
        const shouldAutoSnapBeforeMigrate =
          snapSettings.autoSnapshotBeforeMigrate &&
          deferredLifecycleTargets.some((t) => {
            if (t.config.driver !== "sqlite" && t.config.driver !== "postgres") {
              return false;
            }
            if (t.config.auto_snapshot_before_migrate === false) {
              return false;
            }
            return Boolean(
              t.config.migrate_cmd || (t.config.driver === "postgres" && t.config.seed_cmd),
            );
          });
        if (shouldAutoSnapBeforeMigrate) {
          try {
            const autoSnap = await saveLaneSnapshot({
              worktreePath: worktree.path,
              configPath: options.configPath,
              configDir: options.configDir,
              homeDir: options.homeDir,
              registry: registryOptions,
              env: hostEnv,
              kind: "auto",
              trigger: "pre_migrate",
              force: false,
              entryOverride: nextEntry,
            });
            if (autoSnap.snapshot) {
              createdPreMigrateSnapshotId = autoSnap.snapshot.id;
              preMigrateEntryForRollback = nextEntry;
            }
            if (autoSnap.warnings.length > 0) {
              driverWarnings.push(...autoSnap.warnings);
            }
          } catch (snapErr) {
            driverWarnings.push(
              `Auto-snapshot before migrate skipped: ${sanitizeDiagnosticText(
                snapErr instanceof Error ? snapErr.message : String(snapErr),
              )}`,
            );
          }
        }

        for (const target of deferredLifecycleTargets) {
          const driver = driverRegistry.get(target.config.driver, target.name);
          if (typeof driver.runLifecycleCommands !== "function") {
            continue;
          }
          const lifecycleCtx: DriverContext = {
            projectName: config.project.name,
            workspaceId: worktree.workspaceId,
            slug,
            slot: reservedAllocation.slot,
            worktreePath: worktree.path,
            primaryWorktreePath: worktree.primaryWorktreePath,
            repoCommonDir: worktree.gitCommonDir,
            isPrimary: worktree.isPrimary,
            ports: reservedAllocation.ports,
            portsPool: config.ports.pool,
            slotSize: config.ports.slot_size,
            portEnvVars: buildPortEnvVars(config, reservedAllocation.ports),
            mergedEnv: stripDirectiveEnv(rendered.mergedVars),
            baseVars,
            hostEnv: stripDirectiveEnv(hostEnv),
            registry: registryView,
            existingMeta: target.meta,
            artifactStorage,
            ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
          };
          const cmds = await driver.runLifecycleCommands(
            target.name,
            target.config,
            target.meta,
            target.templateVars,
            lifecycleCtx,
          );
          if (cmds.length > 0) {
            executedLifecycleCommands.push(...cmds);
          }
        }
      }

      // Step 6b: Finalize first-time worktree bootstrap (Phase A already ran concurrently in DAG;
      // execute optional trusted `post_create` hook now that isolated `.env` is delivered).
      let bootstrapResult: BootstrapResult | undefined = bootstrapPhaseAResult;
      let effectiveBootstrappedAt = originalEntry?.bootstrapped_at;
      if (bootstrapPhaseAResult) {
        const bootstrapWarnings = [...bootstrapPhaseAResult.warnings];
        let postCreate: BootstrapHookExecution | undefined;
        if (config.bootstrap?.post_create) {
          const hookRes = await executeTrustedBootstrapHook({
            step: "post_create",
            command: config.bootstrap.post_create,
            worktree,
            config,
            configSource,
            configPath,
            repoKey,
            env: stripDirectiveEnv({ ...hostEnv, ...rendered.mergedVars }),
            registryOptions,
            configDir: options.configDir,
            homeDir: options.homeDir,
          });
          postCreate = hookRes.execution;
          bootstrapWarnings.push(...hookRes.warnings);
        }
        const postCreateBlockedByTrust = Boolean(
          postCreate &&
            !postCreate.executed &&
            (postCreate.skippedReason === "untrusted" || postCreate.skippedReason === "changed"),
        );
        const finalBootstrappedAt = postCreateBlockedByTrust
          ? null
          : (bootstrapPhaseAResult.bootstrappedAt ?? new Date().toISOString());

        bootstrapResult = {
          ...bootstrapPhaseAResult,
          ...(postCreate ? { postCreate } : {}),
          bootstrappedAt: finalBootstrappedAt,
          warnings: bootstrapWarnings,
        };
        if (bootstrapWarnings.length > 0) {
          driverWarnings.push(...bootstrapWarnings);
        }
        if (finalBootstrappedAt) {
          effectiveBootstrappedAt = finalBootstrappedAt;
        }
      }

      let registeredAliases: readonly string[] = [];
      if (proxyResolution.kind === "portless" && routeTargets.length > 0) {
        try {
          const regRes = await proxyResolution.backend.registerRoutes(
            { workspaceId: worktree.workspaceId, routes: routeTargets },
            proxyCtx,
          );
          registeredAliases = regRes.aliases;
          for (const alias of registeredAliases) {
            if (!priorAliases.has(alias)) {
              newlyRegisteredAliases.push(alias);
            }
          }
        } catch (regErr) {
          if (
            regErr instanceof ProxyError &&
            typeof regErr.details === "object" &&
            regErr.details !== null &&
            "registeredAliases" in regErr.details &&
            Array.isArray((regErr.details as { registeredAliases?: unknown }).registeredAliases)
          ) {
            for (const item of (regErr.details as { registeredAliases: unknown[] })
              .registeredAliases) {
              if (typeof item === "string" && !priorAliases.has(item)) {
                newlyRegisteredAliases.push(item);
              }
            }
          }
          throw regErr;
        }
      }

      const committedEntry: WorkspaceRegistryEntry = {
        ...nextEntry,
        ...(effectiveBootstrappedAt ? { bootstrapped_at: effectiveBootstrappedAt } : {}),
        ...(registeredAliases.length > 0 ? { aliases: [...registeredAliases] } : {}),
      };

      // Step 7: Phase 2 (short lock + optimistic concurrency guard): commit final active workspace entry.
      await updateRegistry((current) => {
        const currentWs = current.workspaces[worktree.workspaceId];
        if (!currentWs || currentWs.updated_at !== phase1ReservationTimestamp) {
          throw new CliError(
            "REGISTRY_CONFLICT",
            `Workspace "${slug}" was modified or removed concurrently during wtlane up; retry the operation.`,
          );
        }
        return {
          ...current,
          workspaces: {
            ...current.workspaces,
            [worktree.workspaceId]: committedEntry,
          },
          updated_at: now,
        };
      }, registryOptions);

      committedProxyResolution = proxyResolution;
      committedRendered = rendered;
      committedFuseWarnings = fuse.warnings;
      committedDelivery = delivery;
      committedBootstrapResult = bootstrapResult;
      committedAliases = registeredAliases;
      committedPriorAliases = priorAliases;
      committedSanitizedFallbackReason = sanitizedFallbackReason;
    } catch (error) {
      await rollbackAfterFailure();
      throw error;
    }

    // Post-commit actions run OUTSIDE the rollback try/catch so a failing `post_up`
    // hook or transient proxy reload never destroys already-committed isolated resources.
    if (
      committedProxyResolution.kind === "builtin" ||
      committedProxyResolution.chainRelayPort !== undefined ||
      (originalEntry && Object.keys(originalEntry.routes).length > 0)
    ) {
      await reloadBuiltinProxyIfRunning(proxyCtx);
    }

    // Best-effort cleanup of any stale portless aliases that are no longer registered for this worktree.
    const currentAliasSet = new Set(committedAliases);
    const staleAliases = Array.from(committedPriorAliases).filter(
      (alias) => !currentAliasSet.has(alias),
    );
    if (staleAliases.length > 0) {
      await proxyManager.portless
        .unregisterRoutes({ workspaceId: worktree.workspaceId, aliases: staleAliases }, proxyCtx)
        .catch((error) => {
          driverWarnings.push(
            `Failed to remove stale portless alias(es) [${staleAliases.join(", ")}]: ${sanitizeDiagnosticText(
              error instanceof Error ? error.message : String(error),
            )}`,
          );
        });
    }

    // Step 8: Optional trusted `bootstrap.post_up` hook (skipped on primary worktree or if --skip-bootstrap).
    let postUpHook: BootstrapHookExecution | undefined;
    if (!worktree.isPrimary && !options.skipBootstrap && config.bootstrap?.post_up) {
      const hookRes = await executeTrustedBootstrapHook({
        step: "post_up",
        command: config.bootstrap.post_up,
        worktree,
        config,
        configSource,
        configPath,
        repoKey,
        env: stripDirectiveEnv({ ...hostEnv, ...committedRendered.mergedVars }),
        registryOptions,
        configDir: options.configDir,
        homeDir: options.homeDir,
      });
      postUpHook = hookRes.execution;
      if (hookRes.warnings.length > 0) {
        driverWarnings.push(...hookRes.warnings);
      }
    }

    const warnings = [...driverWarnings, ...committedRendered.warnings, ...committedFuseWarnings];

    return {
      worktree,
      configPath,
      configSource,
      artifactStorage,
      repoKey,
      slug,
      slot: allocation.slot,
      reusedSlot: allocation.reused,
      ports: allocation.ports,
      resources: provisionedResources,
      routes: committedRendered.routes,
      proxyBackend: committedProxyResolution.kind,
      proxyProtocol: committedProxyResolution.protocol,
      proxyPort: committedProxyResolution.port,
      ...(committedSanitizedFallbackReason
        ? { proxyFallbackReason: committedSanitizedFallbackReason }
        : {}),
      aliases: committedAliases,
      env: committedRendered.mergedVars,
      delivery: committedDelivery,
      ...(executedLifecycleCommands.length > 0
        ? { lifecycleCommands: executedLifecycleCommands }
        : {}),
      ...(committedBootstrapResult ? { bootstrap: committedBootstrapResult } : {}),
      ...(postUpHook ? { postUpHook } : {}),
      warnings,
    };
  };

  try {
    if (WORKSPACE_ID_PATTERN.test(worktree.workspaceId)) {
      return await withWorkspaceOpsLock(worktree.workspaceId, execute, registryOptions);
    }
    return await execute();
  } finally {
    if (shouldRemoveArtifactDirAfterUnlock && WORKSPACE_ID_PATTERN.test(worktree.workspaceId)) {
      await removeWorkspaceArtifactDir(worktree.workspaceId, registryOptions).catch(() => {});
    }
  }
}

export interface DownOptions extends CommonWorkflowOptions {
  readonly keepState?: boolean;
  readonly volumes?: boolean;
  readonly stopTimeoutMs?: number;
}

export interface DownResult {
  readonly worktree: WorktreeInfo;
  readonly removed: boolean;
  readonly keepState: boolean;
  readonly workspaceState: "removed" | "stopped" | "unregistered";
  readonly releasedSlot: number | null;
  readonly releasedPorts: Record<string, number>;
  readonly stoppedProcs: readonly StoppedProcessSummary[];
  readonly tornDownResources: Record<string, ResourceMetadata>;
  readonly keptResources: Record<string, ResourceMetadata>;
  readonly unregisteredAliases: readonly string[];
  readonly proxyReloaded: boolean;
  readonly cleanup: CleanupEnvResult;
  readonly preDownHook?: BootstrapHookExecution;
  readonly warnings: readonly string[];
}

export async function runDown(options: DownOptions = {}): Promise<DownResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const hostEnv = options.env ?? process.env;
  const keepState = Boolean(options.keepState);
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  let shouldRemoveArtifactDirAfterUnlock = false;

  const executeDown = async (): Promise<DownResult> => {
    const resolved = await tryResolveEffectiveConfig(worktree, options, hostEnv);
    const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
    const proxyManager = options.proxyManager ?? createDefaultProxyManager();
    const proxyCtx: ProxyContext = {
      stateDir: registryOptions.stateDir,
      env: hostEnv,
      cwd: worktree.path,
    };

    // Phase 1 (short lock): read current workspace entry and release lock before
    // performing any external teardown or filesystem cleanup.
    const registrySnapshot = await readRegistryLocked(registryOptions);
    const snapshotEntry = registrySnapshot.workspaces[worktree.workspaceId];
    const effectiveArtifactStorage: ArtifactStorage =
      snapshotEntry?.artifact_storage ?? resolved?.artifactStorage ?? "worktree";
    const workspaceArtifactDir =
      effectiveArtifactStorage === "state-dir" && WORKSPACE_ID_PATTERN.test(worktree.workspaceId)
        ? resolveWorkspaceArtifactDir(worktree.workspaceId, registryOptions)
        : undefined;

    const tornDownResources: Record<string, ResourceMetadata> = {};
    const keptResources: Record<string, ResourceMetadata> = {};
    const teardownWarnings: string[] = [];
    const unregisteredAliases: string[] = [];
    let preDownHook: BootstrapHookExecution | undefined;
    let cleanup: CleanupEnvResult = {
      outputMode: resolved?.config.env.output_mode ?? "none",
      cleaned: false,
      targetPath: null,
      warnings: [],
    };

    // Stop all managed process groups for this workspace BEFORE tearing down
    // databases, Compose stacks, proxy routes, or artifact directories (zero zombies).
    let stoppedProcs: StoppedProcessSummary[] = [];
    if (WORKSPACE_ID_PATTERN.test(worktree.workspaceId)) {
      try {
        stoppedProcs = await stopWorkspaceProcesses(worktree.workspaceId, {
          ...registryOptions,
          ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
        });
      } catch (error) {
        teardownWarnings.push(
          `Failed to stop managed processes for "${worktree.baseSlug}": ${sanitizeDiagnosticText(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
      }
    }

    // Run trusted `bootstrap.pre_down` hook before tearing down state resources (never on primary worktree).
    if (!worktree.isPrimary && resolved?.config.bootstrap?.pre_down) {
      const hookRes = await executeTrustedBootstrapHook({
        step: "pre_down",
        command: resolved.config.bootstrap.pre_down,
        worktree,
        config: resolved.config,
        configSource: resolved.configSource,
        configPath: resolved.configPath,
        repoKey: resolved.repoKey,
        env: stripDirectiveEnv(hostEnv),
        registryOptions,
        configDir: options.configDir,
        homeDir: options.homeDir,
      });
      preDownHook = hookRes.execution;
      if (hookRes.warnings.length > 0) {
        teardownWarnings.push(...hookRes.warnings);
      }
    }

    // Unlocked external I/O phase: unregister proxy aliases, teardown external
    // state drivers (unless --keep-state), and clean managed env files without
    // holding registry.lock.
    if (snapshotEntry) {
      const portlessAliases = collectPortlessAliasesFromEntry(snapshotEntry);
      if (portlessAliases.length > 0) {
        try {
          await proxyManager.portless.unregisterRoutes(
            { workspaceId: worktree.workspaceId, aliases: portlessAliases },
            proxyCtx,
          );
          unregisteredAliases.push(...portlessAliases);
        } catch (error) {
          if (error instanceof ProxyError && error.code === "PORTLESS_NOT_AVAILABLE") {
            teardownWarnings.push(
              `Skipped removing portless alias(es) [${portlessAliases.join(", ")}]: portless binary not found.`,
            );
          } else {
            throw error;
          }
        }
      }
    }

    const baseVars = resolved
      ? await loadBaseEnvFiles(worktree.primaryWorktreePath, resolved.config.env.base_files)
      : {};

    if (snapshotEntry && Object.keys(snapshotEntry.resources).length > 0) {
      if (worktree.isPrimary) {
        // Primary worktree guard: never drop, flush, or delete primary DBs,
        // primary SQLite files, Redis DB 0, or primary Compose stacks/volumes.
        teardownWarnings.push(
          "Skipped state resource teardown on primary worktree to protect primary databases, SQLite files, Redis DB 0, and primary Docker Compose state.",
        );
      } else if (keepState) {
        Object.assign(keptResources, snapshotEntry.resources);
      } else {
        // Clean up any database snapshots (PG `wtlane_snap_*` DBs + local `snapshots/` files)
        // before tearing down isolated state resources so zero orphan snapshot DBs remain.
        if (WORKSPACE_ID_PATTERN.test(worktree.workspaceId)) {
          const snapCleanup = await cleanupWorkspaceSnapshots({
            workspaceId: worktree.workspaceId,
            entry: snapshotEntry,
            config: resolved?.config,
            baseVars,
            hostEnv,
            registryOptions,
          }).catch((err) => ({
            droppedPgDbs: [] as readonly string[],
            warnings: [
              `Failed to clean up snapshots for "${snapshotEntry.slug}": ${sanitizeDiagnosticText(
                err instanceof Error ? err.message : String(err),
              )}`,
            ],
          }));
          if (snapCleanup.warnings.length > 0) {
            teardownWarnings.push(...snapCleanup.warnings);
          }
        }

        for (const [resName, resMeta] of Object.entries(snapshotEntry.resources)) {
          const kind = resMeta.kind ?? resMeta.driver;
          if (!kind) {
            continue;
          }
          const driver = driverRegistry.get(kind, resName);
          const stateConfig = resolved?.config.state[resName];
          const driverCtx: DriverContext = {
            projectName:
              resolved?.config.project.name ?? path.basename(worktree.primaryWorktreePath),
            workspaceId: worktree.workspaceId,
            slug: snapshotEntry.slug,
            slot: snapshotEntry.slot,
            worktreePath: worktree.path,
            primaryWorktreePath: worktree.primaryWorktreePath,
            repoCommonDir: worktree.gitCommonDir,
            isPrimary: worktree.isPrimary,
            ports: snapshotEntry.ports,
            baseVars,
            hostEnv,
            registry: registrySnapshot,
            existingMeta: resMeta,
            downVolumes: Boolean(options.volumes),
            artifactStorage: effectiveArtifactStorage,
            ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
          };
          const teardownRes = await driver.teardown(resName, stateConfig, resMeta, driverCtx);
          if (teardownRes?.warnings?.length) {
            teardownWarnings.push(...teardownRes.warnings);
          }
          tornDownResources[resName] = resMeta;
        }
      }
    }

    if (resolved) {
      cleanup = await cleanupEnvFile(worktree.path, resolved.config);
    }

    // Phase 2 (short lock): commit final removal or `state: "stopped"` record.
    let removed = false;
    const downOutcome: {
      workspaceState: "removed" | "stopped" | "unregistered";
      remainingNonPrimaryRepoLanes: number | null;
    } = {
      workspaceState: "unregistered",
      remainingNonPrimaryRepoLanes: null,
    };
    let releasedSlot: number | null = null;
    let releasedPorts: Record<string, number> = {};

    await updateRegistry((current) => {
      const existing = current.workspaces[worktree.workspaceId];
      if (!existing) {
        downOutcome.remainingNonPrimaryRepoLanes = Object.values(current.workspaces).filter(
          (w) =>
            w.repo_common_dir === worktree.gitCommonDir &&
            w.worktree_path !== worktree.primaryWorktreePath,
        ).length;
        return current;
      }

      const wasActive = existing.state !== "stopped";
      const hasResources = Object.keys(existing.resources).length > 0;
      const now = new Date().toISOString();

      if (keepState && hasResources) {
        removed = wasActive;
        downOutcome.workspaceState = "stopped";
        releasedSlot = wasActive ? existing.slot : null;
        releasedPorts = wasActive ? { ...existing.ports } : {};

        const { aliases: _droppedAliases, ...restExisting } = existing;
        const stoppedEntry: WorkspaceRegistryEntry = {
          ...restExisting,
          state: "stopped",
          ports: {},
          routes: {},
          updated_at: now,
        };

        const nextWorkspaces = {
          ...current.workspaces,
          [worktree.workspaceId]: stoppedEntry,
        };
        downOutcome.remainingNonPrimaryRepoLanes = Object.values(nextWorkspaces).filter(
          (w) =>
            w.repo_common_dir === worktree.gitCommonDir &&
            w.worktree_path !== worktree.primaryWorktreePath,
        ).length;

        return {
          ...current,
          workspaces: nextWorkspaces,
          updated_at: now,
        };
      }

      removed = true;
      downOutcome.workspaceState = "removed";
      releasedSlot = wasActive ? existing.slot : null;
      releasedPorts = wasActive ? { ...existing.ports } : {};

      const nextWorkspaces = { ...current.workspaces };
      delete nextWorkspaces[worktree.workspaceId];
      downOutcome.remainingNonPrimaryRepoLanes = Object.values(nextWorkspaces).filter(
        (w) =>
          w.repo_common_dir === worktree.gitCommonDir &&
          w.worktree_path !== worktree.primaryWorktreePath,
      ).length;

      return {
        ...current,
        workspaces: nextWorkspaces,
        updated_at: now,
      };
    }, registryOptions);

    const workspaceState = downOutcome.workspaceState;

    // P1-5: When the last registered non-primary lane of a repository is removed
    // (without --keep-state), clean up any hidden PG template cache DBs (`wtlane_tpl_<repoHash8>_*`)
    // for this repo. Never trigger on unregistered worktrees or when active lanes remain.
    if (
      !worktree.isPrimary &&
      !keepState &&
      downOutcome.workspaceState === "removed" &&
      downOutcome.remainingNonPrimaryRepoLanes === 0 &&
      resolved
    ) {
      const hiddenPgStates = Object.entries(resolved.config.state).filter(
        ([, stateCfg]) => stateCfg.driver === "postgres" && stateCfg.hidden_template,
      );
      if (hiddenPgStates.length > 0) {
        const pgDriver = driverRegistry.get("postgres", "postgres");
        if (
          "cleanupRepoHiddenTemplates" in pgDriver &&
          typeof (pgDriver as { cleanupRepoHiddenTemplates?: unknown })
            .cleanupRepoHiddenTemplates === "function"
        ) {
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
                ) => Promise<void>;
              }
            )
              .cleanupRepoHiddenTemplates(stateName, stateCfg, {
                projectName: resolved.config.project.name,
                workspaceId: worktree.workspaceId,
                slug: snapshotEntry?.slug ?? worktree.baseSlug,
                slot: snapshotEntry?.slot ?? 0,
                worktreePath: worktree.path,
                primaryWorktreePath: worktree.primaryWorktreePath,
                repoCommonDir: worktree.gitCommonDir,
                isPrimary: false,
                baseVars,
                hostEnv,
                registry: registrySnapshot,
              })
              .catch((err) => {
                teardownWarnings.push(
                  `Failed to clean up hidden PostgreSQL template cache for "${stateName}": ${sanitizeDiagnosticText(
                    err instanceof Error ? err.message : String(err),
                  )}`,
                );
              });
          }
        }
      }
    }

    // Defer workspace artifact directory removal until after `ops.lock` is released.
    if (!keepState && WORKSPACE_ID_PATTERN.test(worktree.workspaceId)) {
      shouldRemoveArtifactDirAfterUnlock = true;
    }

    // Immediately reload built-in proxy after Phase 2 commit so removed/stopped routes drop out.
    let proxyReloaded = false;
    if (snapshotEntry) {
      const reloadRes = await reloadBuiltinProxyIfRunning(proxyCtx);
      proxyReloaded = Boolean(reloadRes?.ok);
    }

    return {
      worktree,
      removed,
      keepState,
      workspaceState,
      releasedSlot,
      releasedPorts,
      stoppedProcs,
      tornDownResources,
      keptResources,
      unregisteredAliases,
      proxyReloaded,
      cleanup,
      ...(preDownHook ? { preDownHook } : {}),
      warnings: [...teardownWarnings, ...cleanup.warnings],
    };
  };

  try {
    if (WORKSPACE_ID_PATTERN.test(worktree.workspaceId)) {
      return await withWorkspaceOpsLock(worktree.workspaceId, executeDown, registryOptions);
    }
    return await executeDown();
  } finally {
    if (shouldRemoveArtifactDirAfterUnlock && WORKSPACE_ID_PATTERN.test(worktree.workspaceId)) {
      await removeWorkspaceArtifactDir(worktree.workspaceId, registryOptions).catch(() => {});
    }
  }
}

export interface StatusOptions extends CommonWorkflowOptions {
  readonly all?: boolean;
}

export interface StatusRoutePreview {
  readonly name: string;
  readonly service: string;
  readonly host: string;
  readonly hostname: string;
  readonly protocol: ProxyProtocol;
  readonly path: string;
  readonly port: number;
  readonly proxy_port: number;
  readonly proxy_mode: WorkspaceRegistryEntry["routes"][string]["proxy_mode"];
  readonly url: string;
}

export interface StatusWorkspaceItem {
  readonly workspace_id: string;
  readonly repo_common_dir: string;
  readonly slug: string;
  readonly path: string;
  readonly health: "active" | "stopped" | "orphaned";
  readonly is_current: boolean;
  readonly slot: number;
  readonly ports: Record<string, number>;
  readonly resources: Record<string, ResourceMetadata>;
  readonly routes: Record<string, StatusRoutePreview>;
  readonly proxy_backend: ProxyBackendKind;
  readonly proxy_fallback_reason?: string;
  readonly aliases?: readonly string[];
  readonly config_source?: ConfigSource;
  readonly artifact_storage?: ArtifactStorage;
  readonly updated_at: string;
}

export interface StatusResult {
  readonly currentWorktree: WorktreeInfo | null;
  readonly scope: "repo" | "all";
  readonly configSource: ConfigSource | null;
  readonly artifactStorage: ArtifactStorage | null;
  readonly workspaces: readonly StatusWorkspaceItem[];
}

async function resolveProxyPortForWorkspace(worktreePath: string): Promise<number> {
  try {
    const configPath = path.join(worktreePath, WTLANE_CONFIG_FILENAME);
    if (await fileExists(configPath)) {
      const cfg = await loadWtlaneConfig(configPath);
      return cfg.proxy.port;
    }
  } catch {
    // Fall back to default proxy port if config cannot be read.
  }
  return DEFAULT_PROXY_PORT;
}

export async function runStatus(options: StatusOptions = {}): Promise<StatusResult> {
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  let currentWorktree: WorktreeInfo | null = null;
  try {
    currentWorktree = await detectWorktree(options.worktreePath);
  } catch (error) {
    if (!(options.all && error instanceof GitWorktreeError && error.code === "NOT_A_GIT_REPO")) {
      throw error;
    }
  }

  const currentResolved = currentWorktree
    ? await tryResolveEffectiveConfig(currentWorktree, options, hostEnv)
    : null;

  const registry = await readRegistry(registryOptions);
  const allEntries = Object.values(registry.workspaces);
  const filteredEntries = options.all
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

    const probeDirs = [entry.worktree_path, path.dirname(entry.repo_common_dir)];
    for (const dir of probeDirs) {
      if (await fileExists(dir)) {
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

  const items: StatusWorkspaceItem[] = [];

  for (const entry of filteredEntries) {
    const pathPresent = await fileExists(entry.worktree_path);
    let health: "active" | "stopped" | "orphaned" = pathPresent
      ? entry.state === "stopped"
        ? "stopped"
        : "active"
      : "orphaned";

    if (pathPresent) {
      const gitWorktrees = await getLiveGitWorktrees(entry);
      if (gitWorktrees !== null) {
        const matched = gitWorktrees.find((wt) => wt.path === entry.worktree_path);
        if (!matched || matched.prunable) {
          health = "orphaned";
        }
      }
    }

    const sameRepoAsCurrent =
      currentWorktree !== null && entry.repo_common_dir === currentWorktree.gitCommonDir;
    const proxyPort =
      sameRepoAsCurrent && currentResolved
        ? currentResolved.config.proxy.port
        : pathPresent
          ? await resolveProxyPortForWorkspace(entry.worktree_path)
          : DEFAULT_PROXY_PORT;

    const routes: Record<string, StatusRoutePreview> = {};
    for (const [routeName, route] of Object.entries(entry.routes)) {
      const protocol: ProxyProtocol =
        route.proxy_mode === "off" ? "http" : (route.protocol ?? "http");
      const effectivePort =
        route.proxy_mode === "off" ? route.port : (route.proxy_port ?? proxyPort);
      const hostname = route.proxy_mode === "off" ? "127.0.0.1" : route.host;
      const hostWithPort = formatRouteHost(protocol, hostname, effectivePort);
      const url = formatRouteUrl(protocol, hostname, effectivePort, route.path);

      routes[routeName] = {
        name: routeName,
        service: route.service,
        host: hostWithPort,
        hostname,
        protocol,
        path: route.path,
        port: route.port,
        proxy_port: effectivePort,
        proxy_mode: route.proxy_mode,
        url,
      };
    }

    const firstRouteMode = Object.values(entry.routes)[0]?.proxy_mode;
    const proxyBackend: ProxyBackendKind = entry.proxy_backend ?? firstRouteMode ?? "off";

    const itemConfigSource =
      entry.config_source ?? (sameRepoAsCurrent ? currentResolved?.configSource : undefined);
    const itemArtifactStorage =
      entry.artifact_storage ?? (sameRepoAsCurrent ? currentResolved?.artifactStorage : undefined);

    items.push({
      workspace_id: entry.workspace_id,
      repo_common_dir: entry.repo_common_dir,
      slug: entry.slug,
      path: entry.worktree_path,
      health,
      is_current: currentWorktree?.workspaceId === entry.workspace_id,
      slot: entry.slot,
      ports: entry.ports,
      resources: entry.resources,
      routes,
      proxy_backend: proxyBackend,
      ...(entry.proxy_fallback_reason
        ? { proxy_fallback_reason: entry.proxy_fallback_reason }
        : {}),
      ...(entry.aliases?.length ? { aliases: entry.aliases } : {}),
      ...(itemConfigSource ? { config_source: itemConfigSource } : {}),
      ...(itemArtifactStorage ? { artifact_storage: itemArtifactStorage } : {}),
      updated_at: entry.updated_at,
    });
  }

  items.sort((a, b) => a.slug.localeCompare(b.slug) || a.path.localeCompare(b.path));

  return {
    currentWorktree,
    scope: options.all ? "all" : "repo",
    configSource: currentResolved?.configSource ?? null,
    artifactStorage: currentResolved?.artifactStorage ?? null,
    workspaces: items,
  };
}

export interface EnvOptions extends CommonWorkflowOptions {
  readonly unsafeAllowPrimaryState?: boolean;
}

export interface EnvResult {
  readonly worktree: WorktreeInfo;
  readonly configPath: string | null;
  readonly configSource: ConfigSource;
  readonly artifactStorage: ArtifactStorage;
  readonly slug: string;
  readonly slot: number;
  readonly ports: Record<string, number>;
  readonly rendered: RenderEnvResult;
  readonly warnings: readonly string[];
  readonly registered: boolean;
}

export async function runEnv(options: EnvOptions = {}): Promise<EnvResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const hostEnv = options.env ?? process.env;
  const resolved = await resolveEffectiveConfig(worktree, {
    configPath: options.configPath,
    configDir: options.configDir,
    homeDir: options.homeDir,
    env: hostEnv,
  });
  const { config, configPath, configSource, artifactStorage } = resolved;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const workspaceArtifactDir =
    artifactStorage === "state-dir" && WORKSPACE_ID_PATTERN.test(worktree.workspaceId)
      ? resolveWorkspaceArtifactDir(worktree.workspaceId, registryOptions)
      : undefined;

  const registry = await readRegistry(registryOptions);
  const existing = registry.workspaces[worktree.workspaceId];
  const isActive = Boolean(existing && existing.state !== "stopped");

  let slug: string;
  let slot: number;
  let ports: Record<string, number>;

  if (existing && isActive) {
    slug = existing.slug;
    const allConfiguredPresent = Object.keys(config.ports.services).every((svc) =>
      Object.hasOwn(existing.ports, svc),
    );
    if (allConfiguredPresent) {
      slot = existing.slot;
      ports = { ...existing.ports };
    } else {
      const allocation = await allocatePortSlot({
        workspaceId: worktree.workspaceId,
        portsConfig: config.ports,
        registry,
      });
      slot = allocation.slot;
      ports = allocation.ports;
    }
  } else {
    slug =
      existing && !isSlugOccupiedByOther(existing.slug, worktree.workspaceId, registry)
        ? existing.slug
        : resolveUniqueSlug(worktree.baseSlug, worktree.workspaceId, registry);
    const allocation = await allocatePortSlot({
      workspaceId: worktree.workspaceId,
      portsConfig: config.ports,
      registry,
    });
    slot = allocation.slot;
    ports = allocation.ports;
  }

  const baseVars = await loadBaseEnvFiles(worktree.primaryWorktreePath, config.env.base_files);
  const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
  const stateContext: Record<string, Record<string, StateTemplateValue>> = {};
  const previewResources: Record<string, ResourceMetadata> = { ...(existing?.resources ?? {}) };
  let registryView: Registry = withWorkspaceResourcesInView(
    registry,
    worktree,
    slug,
    slot,
    ports,
    previewResources,
  );

  for (const [stateName, stateConfig] of Object.entries(config.state)) {
    const driver = driverRegistry.get(stateConfig.driver, stateName);
    const existingMeta = existing?.resources[stateName];
    const existingKind = existingMeta?.kind ?? existingMeta?.driver;
    const matchedMeta = existingKind === stateConfig.driver ? existingMeta : undefined;

    const driverCtx: DriverContext = {
      projectName: config.project.name,
      workspaceId: worktree.workspaceId,
      slug,
      slot,
      worktreePath: worktree.path,
      primaryWorktreePath: worktree.primaryWorktreePath,
      repoCommonDir: worktree.gitCommonDir,
      isPrimary: worktree.isPrimary,
      ports,
      portsPool: config.ports.pool,
      slotSize: config.ports.slot_size,
      portEnvVars: buildPortEnvVars(config, ports),
      baseVars,
      hostEnv,
      registry: registryView,
      existingMeta: matchedMeta,
      artifactStorage,
      ...(workspaceArtifactDir ? { workspaceArtifactDir } : {}),
    };

    let vars: Record<string, StateTemplateValue>;
    try {
      vars = await driver.resolveTemplateVars(stateName, stateConfig, matchedMeta, driverCtx);
    } catch (error) {
      if (worktree.isPrimary && error instanceof DriverError && error.code === "PG_URL_MISSING") {
        continue;
      }
      throw error;
    }
    stateContext[stateName] = vars;

    // Track previewed Redis DB lease in memory so multiple Redis state entries
    // in the same config preview distinct DB indices without touching disk.
    if (
      !worktree.isPrimary &&
      stateConfig.driver === "redis" &&
      !matchedMeta &&
      typeof vars.db === "string" &&
      typeof vars.host === "string" &&
      typeof vars.port === "string"
    ) {
      previewResources[stateName] = {
        kind: "redis",
        strategy: "db_index",
        host: vars.host,
        port: Number.parseInt(vars.port, 10),
        db: Number.parseInt(vars.db, 10),
      };
      registryView = withWorkspaceResourcesInView(
        registryView,
        worktree,
        slug,
        slot,
        ports,
        previewResources,
      );
    }
  }

  const wtContext = buildWorktreeTemplateContext(worktree, slug, slot);
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
  const proxyCtx: ProxyContext = {
    stateDir: registryOptions.stateDir,
    env: hostEnv,
    cwd: worktree.path,
  };

  let routeProxyResolution: RouteProxyResolution;
  const existingFirstRoute = isActive ? Object.values(existing?.routes ?? {})[0] : undefined;
  if (isActive && (existing?.proxy_backend || existingFirstRoute)) {
    const existingKind: ProxyBackendKind =
      existing?.proxy_backend ?? existingFirstRoute?.proxy_mode ?? "off";
    const existingProto: ProxyProtocol =
      existingKind === "off" ? "http" : (existingFirstRoute?.protocol ?? "http");
    const existingPort =
      existingKind === "off"
        ? config.proxy.port
        : (existingFirstRoute?.proxy_port ?? config.proxy.port);
    routeProxyResolution = {
      kind: existingKind,
      protocol: existingProto,
      port: existingPort,
      backend: proxyManager.getBackend(existingKind),
    };
  } else {
    const passive = await proxyManager.resolvePassive(config.proxy, proxyCtx);
    routeProxyResolution = {
      kind: passive.kind,
      protocol: passive.protocol,
      port: passive.port,
      backend: proxyManager.getBackend(passive.kind),
    };
  }

  const rendered = renderEnv({
    config,
    worktree: wtContext,
    ports,
    baseVars,
    hostEnv,
    stateContext,
    proxy: routeProxyResolution,
  });

  const fuse = await assertPrimaryFuse({
    config,
    isPrimary: worktree.isPrimary,
    primaryWorktreePath: worktree.primaryWorktreePath,
    worktreePath: worktree.path,
    primaryEnv: baseVars,
    candidateEnv: rendered.mergedVars,
    allowPrimaryState: options.unsafeAllowPrimaryState,
    configSource,
  });

  return {
    worktree,
    configPath,
    configSource,
    artifactStorage,
    slug,
    slot,
    ports,
    rendered,
    warnings: [...rendered.warnings, ...fuse.warnings],
    registered: isActive,
  };
}

export interface PrepareExecOptions extends CommonWorkflowOptions {
  readonly autoUp?: boolean;
  readonly unsafeAllowPrimaryState?: boolean;
  readonly upRunner?: (options: UpOptions) => Promise<UpResult>;
}

export interface PreparedExecContext {
  readonly worktree: WorktreeInfo;
  readonly config?: WtlaneConfig;
  readonly slug: string;
  readonly ports: Record<string, number>;
  readonly env: Record<string, string>;
  readonly childEnv: Record<string, string>;
  readonly warnings: readonly string[];
  readonly autoUpped: boolean;
}

function extractStringEntries(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

export async function prepareExecContext(
  options: PrepareExecOptions = {},
): Promise<PreparedExecContext> {
  const worktree = await detectWorktree(options.worktreePath);
  const hostEnv = options.env ?? process.env;
  const resolved = await resolveEffectiveConfig(worktree, {
    configPath: options.configPath,
    configDir: options.configDir,
    homeDir: options.homeDir,
    env: hostEnv,
  });
  let { config, configSource } = resolved;
  const hostStringEnv = extractStringEntries(hostEnv);
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  const registry = await readRegistry(registryOptions);
  const existing = registry.workspaces[worktree.workspaceId];
  const isActive = Boolean(existing && existing.state !== "stopped");

  let slug: string;
  let ports: Record<string, number>;
  let renderedEnv: Record<string, string>;
  let priorWarnings: readonly string[];
  let autoUpped: boolean;

  if (!isActive) {
    if (options.autoUp === false) {
      const reason =
        existing?.state === "stopped"
          ? `Worktree "${worktree.path}" is stopped (state kept via --keep-state). Run "wtlane up" first or omit --no-auto-up.`
          : `Worktree "${worktree.path}" is not initialized in wtlane registry. Run "wtlane up" first or omit --no-auto-up.`;
      throw new CliError("WORKTREE_NOT_INITIALIZED", reason);
    }

    const upFn = options.upRunner ?? runUp;
    const upResult = await upFn({
      worktreePath: worktree.path,
      configPath: options.configPath,
      configDir: options.configDir,
      homeDir: options.homeDir,
      registry: registryOptions,
      env: hostEnv,
      driverRegistry: options.driverRegistry,
      proxyManager: options.proxyManager,
      unsafeAllowPrimaryState: options.unsafeAllowPrimaryState,
    });

    slug = upResult.slug;
    ports = upResult.ports;
    renderedEnv = upResult.env;
    priorWarnings = upResult.warnings;
    autoUpped = true;

    // Refresh effective config after auto-up because interactive TTY self-healing
    // may have written a sidecar or repo wtlane.toml during upFn().
    const refreshed = await resolveEffectiveConfig(worktree, {
      configPath: options.configPath,
      configDir: options.configDir,
      homeDir: options.homeDir,
      env: hostEnv,
    });
    config = refreshed.config;
    configSource = refreshed.configSource;
  } else {
    const envResult = await runEnv({
      worktreePath: worktree.path,
      configPath: options.configPath,
      configDir: options.configDir,
      homeDir: options.homeDir,
      registry: registryOptions,
      env: hostEnv,
      driverRegistry: options.driverRegistry,
      proxyManager: options.proxyManager,
      unsafeAllowPrimaryState: options.unsafeAllowPrimaryState,
    });

    slug = envResult.slug;
    ports = envResult.ports;
    renderedEnv = envResult.rendered.mergedVars;
    priorWarnings = envResult.warnings;
    autoUpped = false;
  }

  // Run primary-db fuse against the final merged child environment so inherited
  // host shell variables (PGHOST/PGDATABASE, REDIS_HOST/REDIS_DB, DATABASE_URL,
  // REDIS_URL, COMPOSE_PROJECT_NAME) cannot leak primary state into the child.
  const baseVars = await loadBaseEnvFiles(worktree.primaryWorktreePath, config.env.base_files);
  const primaryBaseline: Record<string, string> = {
    ...hostStringEnv,
    ...baseVars,
  };
  const childEnv: Record<string, string> = stripDirectiveEnv({
    ...hostStringEnv,
    ...renderedEnv,
  });

  const execFuse = await assertPrimaryFuse({
    config,
    isPrimary: worktree.isPrimary,
    primaryWorktreePath: worktree.primaryWorktreePath,
    worktreePath: worktree.path,
    primaryEnv: primaryBaseline,
    candidateEnv: childEnv,
    allowPrimaryState: options.unsafeAllowPrimaryState,
    configSource,
  });

  const warnings = Array.from(new Set([...priorWarnings, ...execFuse.warnings]));

  return {
    worktree,
    config,
    slug,
    ports,
    env: renderedEnv,
    childEnv,
    warnings,
    autoUpped,
  };
}

export interface ConfigShowResult {
  readonly worktree: WorktreeInfo;
  readonly resolution: EffectiveConfigResolution;
}

export async function runConfigShow(
  options: CommonWorkflowOptions = {},
): Promise<ConfigShowResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const hostEnv = options.env ?? process.env;
  const resolution = await resolveEffectiveConfig(worktree, {
    configPath: options.configPath,
    configDir: options.configDir,
    homeDir: options.homeDir,
    env: hostEnv,
  });
  return { worktree, resolution };
}

export interface InitOptions {
  readonly cwd?: string;
  readonly force?: boolean;
  readonly withWt?: boolean;
  readonly withClaude?: boolean;
  readonly withCursor?: boolean;
  readonly global?: boolean;
  readonly autoIsolate?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly configDir?: string;
}

export interface InitDetectionSummary {
  readonly projectName: string;
  readonly hasPackageJson: boolean;
  readonly hasEnvExample: boolean;
  readonly composeFile: string | null;
  readonly detectedServices: readonly string[];
  readonly warnings?: readonly string[];
}

export interface InitResult {
  readonly configPath: string;
  readonly configSource: "repo" | "sidecar";
  readonly artifactStorage: ArtifactStorage;
  readonly repoKey: string | null;
  readonly configAction: "created" | "overwritten" | "unchanged";
  readonly overwritten: boolean;
  readonly autoIsolated: boolean;
  readonly isolatedStates: readonly AutoIsolatedStateSummary[];
  readonly detected: InitDetectionSummary;
  readonly gitignoreSuggestions: readonly string[];
  readonly wtHooksSnippet: string | null;
  readonly claudeWorktreeHooks?: ClaudeLocalWorktreeHooksResult;
  readonly cursorWorktrees?: CursorWorktreesMergeResult;
}

export const WORKTRUNK_HOOKS_SNIPPET = `[hooks]
post-create = "wtlane up"
pre-remove = "wtlane down"`;

export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const targetDir = path.resolve(options.cwd ?? process.cwd());
  const isGlobal = Boolean(options.global);
  const autoIsolate = Boolean(options.autoIsolate);
  const hostEnv = options.env ?? process.env;
  const hasBridgeFlags = Boolean(options.withClaude || options.withCursor);

  if (isGlobal) {
    const worktree = await detectWorktree(targetDir);
    const repoKey = buildRepoKey(worktree.gitCommonDir);
    const configPathOpts = {
      env: hostEnv,
      homeDir: options.homeDir,
      configDir: options.configDir,
    };
    const configPath = resolveRepoSidecarConfigPath(repoKey, configPathOpts);
    const alreadyExists = await fileExists(configPath);
    if (alreadyExists && !options.force && !hasBridgeFlags) {
      throw new CliError(
        "FILE_EXISTS",
        `Sidecar config already exists at ${configPath}. Pass --force to overwrite.`,
      );
    }

    const loadedGlobal = await loadGlobalConfig(resolveGlobalConfigPath(configPathOpts));
    const detection = await detectProject(worktree.primaryWorktreePath);
    const shouldWriteConfig = !alreadyExists || Boolean(options.force);

    if (shouldWriteConfig) {
      const tomlContent = renderInitConfigToml(detection, {
        global: true,
        globalConfig: loadedGlobal.config,
        autoIsolate,
      });

      // Guarantee the generated sidecar draft strictly passes wtlane.toml v1 schema validation.
      parseWtlaneConfig(tomlContent, configPath);

      await ensureRepoConfigsDir(configPathOpts);
      await writeFileAtomic(configPath, tomlContent, { mode: 0o600 });
    }

    const claudeWorktreeHooks = options.withClaude
      ? await mergeClaudeLocalWorktreeHooks({ projectRoot: worktree.primaryWorktreePath })
      : undefined;
    const cursorWorktrees = options.withCursor
      ? await mergeCursorWorktreesConfig({ projectRoot: worktree.primaryWorktreePath })
      : undefined;

    const effectiveServices =
      loadedGlobal.config.ports.slot_size < 2 ? ["web"] : detection.detectedServices;
    const isolatedStates = autoIsolate ? describeAutoIsolatedStates(detection) : [];

    return {
      configPath,
      configSource: "sidecar",
      artifactStorage: "state-dir",
      repoKey,
      configAction: !shouldWriteConfig ? "unchanged" : alreadyExists ? "overwritten" : "created",
      overwritten: alreadyExists && shouldWriteConfig,
      autoIsolated: autoIsolate,
      isolatedStates,
      detected: {
        projectName: detection.projectName,
        hasPackageJson: detection.hasPackageJson,
        hasEnvExample: detection.hasEnvExample,
        composeFile: detection.composeFile,
        detectedServices: effectiveServices,
        ...(detection.warnings?.length ? { warnings: detection.warnings } : {}),
      },
      gitignoreSuggestions: [],
      wtHooksSnippet: options.withWt ? WORKTRUNK_HOOKS_SNIPPET : null,
      ...(claudeWorktreeHooks ? { claudeWorktreeHooks } : {}),
      ...(cursorWorktrees ? { cursorWorktrees } : {}),
    };
  }

  const configPath = path.join(targetDir, WTLANE_CONFIG_FILENAME);

  const alreadyExists = await fileExists(configPath);
  if (alreadyExists && !options.force && !hasBridgeFlags) {
    throw new CliError(
      "FILE_EXISTS",
      `${WTLANE_CONFIG_FILENAME} already exists at ${configPath}. Pass --force to overwrite.`,
    );
  }

  let detectionRoot = targetDir;
  let bridgeProjectRoot = targetDir;
  try {
    const wt = await detectWorktree(targetDir);
    bridgeProjectRoot = wt.primaryWorktreePath;
    if (autoIsolate && !wt.isPrimary) {
      detectionRoot = wt.primaryWorktreePath;
    }
  } catch {
    // Non-git directory: inspect targetDir directly.
  }

  const detection = await detectProject(detectionRoot);
  const shouldWriteConfig = !alreadyExists || Boolean(options.force);

  if (shouldWriteConfig) {
    const tomlContent = renderInitConfigToml(detection, {
      global: false,
      autoIsolate,
    });

    // Guarantee the generated draft strictly passes wtlane.toml v1 schema validation.
    parseWtlaneConfig(tomlContent, configPath);

    await writeFileAtomic(configPath, tomlContent, { mode: 0o644 });
  }

  const claudeWorktreeHooks = options.withClaude
    ? await mergeClaudeLocalWorktreeHooks({ projectRoot: bridgeProjectRoot })
    : undefined;
  const cursorWorktrees = options.withCursor
    ? await mergeCursorWorktreesConfig({ projectRoot: bridgeProjectRoot })
    : undefined;

  const isolatedStates = autoIsolate ? describeAutoIsolatedStates(detection) : [];

  return {
    configPath,
    configSource: "repo",
    artifactStorage: "worktree",
    repoKey: null,
    configAction: !shouldWriteConfig ? "unchanged" : alreadyExists ? "overwritten" : "created",
    overwritten: alreadyExists && shouldWriteConfig,
    autoIsolated: autoIsolate,
    isolatedStates,
    detected: {
      projectName: detection.projectName,
      hasPackageJson: detection.hasPackageJson,
      hasEnvExample: detection.hasEnvExample,
      composeFile: detection.composeFile,
      detectedServices: detection.detectedServices,
      ...(detection.warnings?.length ? { warnings: detection.warnings } : {}),
    },
    gitignoreSuggestions: [".wtlane/", ".env.wtlane"],
    wtHooksSnippet: options.withWt ? WORKTRUNK_HOOKS_SNIPPET : null,
    ...(claudeWorktreeHooks ? { claudeWorktreeHooks } : {}),
    ...(cursorWorktrees ? { cursorWorktrees } : {}),
  };
}
