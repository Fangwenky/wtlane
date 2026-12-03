import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../cli/output.js";
import { DEFAULT_PROXY_PORT, WTLANE_CONFIG_FILENAME } from "../config/constants.js";
import {
  type CleanupEnvResult,
  cleanupEnvFile,
  type DeliverEnvResult,
  deliverEnvFile,
  loadBaseEnvFiles,
  parseDotenv,
  type RenderEnvResult,
  type RenderedRoute,
  type RouteProxyResolution,
  renderEnv,
  type WorktreeTemplateContext,
} from "../config/env-renderer.js";
import { loadWtlaneConfig, parseWtlaneConfig } from "../config/loader.js";
import type { StateDriverConfig, WtlaneConfig } from "../config/schema.js";
import {
  allocateRedisDbIndex,
  createDefaultDriverRegistry,
  type DriverContext,
  type DriverRegistry,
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
import { writeFileAtomic } from "../utils/atomic-file.js";
import { allocatePortSlot, type PortAllocationResult } from "./ports.js";
import { assertPrimaryFuse, sanitizeDiagnosticText } from "./primary-fuse.js";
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

async function tryFindAndLoadConfig(
  worktreePath: string,
  primaryWorktreePath?: string,
): Promise<LoadedWorktreeConfig | null> {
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
  return null;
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
  readonly forceTerminate?: boolean;
  readonly unsafeAllowPrimaryState?: boolean;
  readonly noProxy?: boolean;
}

export interface UpResult {
  readonly worktree: WorktreeInfo;
  readonly configPath: string;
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
  const { config, configPath } = await findAndLoadConfig(
    worktree.path,
    worktree.primaryWorktreePath,
  );
  const hostEnv = options.env ?? process.env;
  const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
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

    const now = new Date().toISOString();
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
  const newlyRegisteredAliases: string[] = [];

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

    // 1. Best-effort external teardown ONLY for truly brand-new resources not
    //    previously registered in `originalEntry.resources`.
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
        };
        await driver.teardown(item.name, item.config, item.meta, rollbackCtx);
      } catch {
        // Best-effort rollback so the original failure is preserved.
      }
    }

    // 2. Short-lock registry rollback: undo Phase 1 reservation without
    //    clobbering concurrent updates to other workspaces.
    try {
      await updateRegistry((current) => {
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

  try {
    // Step 2: Select ProxyBackend and ensure proxy is started on demand (before state drivers).
    const hasConfiguredRoutes = Object.keys(config.routes).length > 0;
    const effectiveProxyOff = Boolean(options.noProxy) || config.proxy.mode === "off";
    let proxyResolution: PreparedProxyResolution;
    if (effectiveProxyOff || !hasConfiguredRoutes) {
      proxyResolution = {
        mode: options.noProxy ? "off" : config.proxy.mode,
        backend: proxyManager.off,
        kind: "off",
        running: false,
        protocol: "http",
        port: config.proxy.port,
      };
    } else {
      proxyResolution = await proxyManager.prepare(config.proxy, proxyCtx, {
        noProxy: Boolean(options.noProxy),
      });
    }

    // Step 3: Unlocked State Drivers provisioning.
    for (const [stateName, stateConfig] of stateEntries) {
      const driver = driverRegistry.get(stateConfig.driver, stateName);
      const existingMeta = preExistingResources[stateName];
      const existingKind = existingMeta?.kind ?? existingMeta?.driver;
      const reservedMeta = reservedRedisMeta[stateName];

      const driverCtx: DriverContext = {
        projectName: config.project.name,
        workspaceId: worktree.workspaceId,
        slug,
        slot: allocation.slot,
        worktreePath: worktree.path,
        primaryWorktreePath: worktree.primaryWorktreePath,
        repoCommonDir: worktree.gitCommonDir,
        isPrimary: worktree.isPrimary,
        ports: allocation.ports,
        portEnvVars: buildPortEnvVars(config, allocation.ports),
        baseVars,
        hostEnv,
        registry: registryView,
        existingMeta,
        reservedMeta,
        forceTerminate: Boolean(options.forceTerminate),
      };

      const provisionResult =
        options.resetState && existingMeta && existingKind === stateConfig.driver
          ? await driver.reset(stateName, stateConfig, existingMeta, driverCtx)
          : await driver.provision(stateName, stateConfig, driverCtx);

      provisionedResources[stateName] = provisionResult.meta;
      stateTemplateVars[stateName] = provisionResult.templateVars;
      if (provisionResult.warnings?.length) {
        driverWarnings.push(...provisionResult.warnings);
      }
      if (provisionResult.created && !preExistingResourceKeys.has(stateName)) {
        newlyCreated.push({
          name: stateName,
          config: stateConfig,
          meta: provisionResult.meta,
        });
      }

      registryView = withWorkspaceResourcesInView(
        registryView,
        worktree,
        slug,
        allocation.slot,
        allocation.ports,
        {
          ...(registryView.workspaces[worktree.workspaceId]?.resources ?? {}),
          ...provisionedResources,
        },
      );
    }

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
    const fuse = await assertPrimaryFuse({
      config,
      isPrimary: worktree.isPrimary,
      primaryWorktreePath: worktree.primaryWorktreePath,
      worktreePath: worktree.path,
      primaryEnv: baseVars,
      candidateEnv: rendered.mergedVars,
      allowPrimaryState: options.unsafeAllowPrimaryState,
    });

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
      updated_at: now,
    };

    // Validate registry safety before delivering env files, registering routes, or committing Phase 2.
    assertRegistrySafe(nextEntry);

    // Step 6: Deliver env file and register portless routes (builtin reloads after Phase 2 commit).
    const delivery = await deliverEnvFile(worktree.path, config, rendered);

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
      ...(registeredAliases.length > 0 ? { aliases: [...registeredAliases] } : {}),
    };

    // Step 7: Phase 2 (short lock): commit final active workspace entry to registry.json.
    await updateRegistry(
      (current) => ({
        ...current,
        workspaces: {
          ...current.workspaces,
          [worktree.workspaceId]: committedEntry,
        },
        updated_at: now,
      }),
      registryOptions,
    );

    // Notify built-in proxy immediately after Phase 2 commit whenever using
    // builtin mode OR transitioning away from an entry that previously had routes
    // (e.g. switching from builtin to `--no-proxy`, `off`, or `portless`).
    if (
      proxyResolution.kind === "builtin" ||
      (originalEntry && Object.keys(originalEntry.routes).length > 0)
    ) {
      await reloadBuiltinProxyIfRunning(proxyCtx);
    }

    // Best-effort cleanup of any stale portless aliases that are no longer registered for this worktree.
    const currentAliasSet = new Set(registeredAliases);
    const staleAliases = Array.from(priorAliases).filter((alias) => !currentAliasSet.has(alias));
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

    const warnings = [...driverWarnings, ...fuse.warnings];

    return {
      worktree,
      configPath,
      slug,
      slot: allocation.slot,
      reusedSlot: allocation.reused,
      ports: allocation.ports,
      resources: provisionedResources,
      routes: rendered.routes,
      proxyBackend: proxyResolution.kind,
      proxyProtocol: proxyResolution.protocol,
      proxyPort: proxyResolution.port,
      ...(sanitizedFallbackReason ? { proxyFallbackReason: sanitizedFallbackReason } : {}),
      aliases: registeredAliases,
      env: rendered.mergedVars,
      delivery,
      warnings,
    };
  } catch (error) {
    await rollbackAfterFailure();
    throw error;
  }
}

export interface DownOptions extends CommonWorkflowOptions {
  readonly keepState?: boolean;
}

export interface DownResult {
  readonly worktree: WorktreeInfo;
  readonly removed: boolean;
  readonly keepState: boolean;
  readonly workspaceState: "removed" | "stopped" | "unregistered";
  readonly releasedSlot: number | null;
  readonly releasedPorts: Record<string, number>;
  readonly tornDownResources: Record<string, ResourceMetadata>;
  readonly keptResources: Record<string, ResourceMetadata>;
  readonly unregisteredAliases: readonly string[];
  readonly proxyReloaded: boolean;
  readonly cleanup: CleanupEnvResult;
  readonly warnings: readonly string[];
}

export async function runDown(options: DownOptions = {}): Promise<DownResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const loaded = await tryFindAndLoadConfig(worktree.path, worktree.primaryWorktreePath);
  const hostEnv = options.env ?? process.env;
  const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
  const proxyManager = options.proxyManager ?? createDefaultProxyManager();
  const keepState = Boolean(options.keepState);
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };
  const proxyCtx: ProxyContext = {
    stateDir: registryOptions.stateDir,
    env: hostEnv,
    cwd: worktree.path,
  };

  // Phase 1 (short lock): read current workspace entry and release lock before
  // performing any external teardown or filesystem cleanup.
  const registrySnapshot = await readRegistryLocked(registryOptions);
  const snapshotEntry = registrySnapshot.workspaces[worktree.workspaceId];

  const tornDownResources: Record<string, ResourceMetadata> = {};
  const keptResources: Record<string, ResourceMetadata> = {};
  const teardownWarnings: string[] = [];
  const unregisteredAliases: string[] = [];
  let cleanup: CleanupEnvResult = {
    outputMode: loaded?.config.env.output_mode ?? "none",
    cleaned: false,
    targetPath: null,
    warnings: [],
  };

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

  if (snapshotEntry && Object.keys(snapshotEntry.resources).length > 0) {
    if (keepState) {
      Object.assign(keptResources, snapshotEntry.resources);
    } else {
      const baseVars = loaded
        ? await loadBaseEnvFiles(worktree.primaryWorktreePath, loaded.config.env.base_files)
        : {};

      for (const [resName, resMeta] of Object.entries(snapshotEntry.resources)) {
        const kind = resMeta.kind ?? resMeta.driver;
        if (!kind) {
          continue;
        }
        const driver = driverRegistry.get(kind, resName);
        const stateConfig = loaded?.config.state[resName];
        const driverCtx: DriverContext = {
          projectName: loaded?.config.project.name ?? path.basename(worktree.primaryWorktreePath),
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
        };
        const teardownRes = await driver.teardown(resName, stateConfig, resMeta, driverCtx);
        if (teardownRes?.warnings?.length) {
          teardownWarnings.push(...teardownRes.warnings);
        }
        tornDownResources[resName] = resMeta;
      }
    }
  }

  if (loaded) {
    cleanup = await cleanupEnvFile(worktree.path, loaded.config);
  }

  // Phase 2 (short lock): commit final removal or `state: "stopped"` record.
  let removed = false;
  let workspaceState: "removed" | "stopped" | "unregistered" = "unregistered";
  let releasedSlot: number | null = null;
  let releasedPorts: Record<string, number> = {};

  await updateRegistry((current) => {
    const existing = current.workspaces[worktree.workspaceId];
    if (!existing) {
      return current;
    }

    const wasActive = existing.state !== "stopped";
    const hasResources = Object.keys(existing.resources).length > 0;
    const now = new Date().toISOString();

    if (keepState && hasResources) {
      removed = wasActive;
      workspaceState = "stopped";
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

      return {
        ...current,
        workspaces: {
          ...current.workspaces,
          [worktree.workspaceId]: stoppedEntry,
        },
        updated_at: now,
      };
    }

    removed = true;
    workspaceState = "removed";
    releasedSlot = wasActive ? existing.slot : null;
    releasedPorts = wasActive ? { ...existing.ports } : {};

    const nextWorkspaces = { ...current.workspaces };
    delete nextWorkspaces[worktree.workspaceId];

    return {
      ...current,
      workspaces: nextWorkspaces,
      updated_at: now,
    };
  }, registryOptions);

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
    tornDownResources,
    keptResources,
    unregisteredAliases,
    proxyReloaded,
    cleanup,
    warnings: [...teardownWarnings, ...cleanup.warnings],
  };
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
  readonly updated_at: string;
}

export interface StatusResult {
  readonly currentWorktree: WorktreeInfo | null;
  readonly scope: "repo" | "all";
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

    const proxyPort = pathPresent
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
      updated_at: entry.updated_at,
    });
  }

  items.sort((a, b) => a.slug.localeCompare(b.slug) || a.path.localeCompare(b.path));

  return {
    currentWorktree,
    scope: options.all ? "all" : "repo",
    workspaces: items,
  };
}

export interface EnvOptions extends CommonWorkflowOptions {
  readonly unsafeAllowPrimaryState?: boolean;
}

export interface EnvResult {
  readonly worktree: WorktreeInfo;
  readonly slug: string;
  readonly slot: number;
  readonly ports: Record<string, number>;
  readonly rendered: RenderEnvResult;
  readonly warnings: readonly string[];
  readonly registered: boolean;
}

export async function runEnv(options: EnvOptions = {}): Promise<EnvResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const { config } = await findAndLoadConfig(worktree.path, worktree.primaryWorktreePath);
  const hostEnv = options.env ?? process.env;
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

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
      portEnvVars: buildPortEnvVars(config, ports),
      baseVars,
      hostEnv,
      registry: registryView,
      existingMeta: matchedMeta,
    };

    const vars = await driver.resolveTemplateVars(stateName, stateConfig, matchedMeta, driverCtx);
    stateContext[stateName] = vars;

    // Track previewed Redis DB lease in memory so multiple Redis state entries
    // in the same config preview distinct DB indices without touching disk.
    if (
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
  });

  return {
    worktree,
    slug,
    slot,
    ports,
    rendered,
    warnings: fuse.warnings,
    registered: isActive,
  };
}

export interface PrepareExecOptions extends CommonWorkflowOptions {
  readonly autoUp?: boolean;
  readonly unsafeAllowPrimaryState?: boolean;
}

export interface PreparedExecContext {
  readonly worktree: WorktreeInfo;
  readonly slug: string;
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
  const { config } = await findAndLoadConfig(worktree.path, worktree.primaryWorktreePath);
  const hostEnv = options.env ?? process.env;
  const hostStringEnv = extractStringEntries(hostEnv);
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  const registry = await readRegistry(registryOptions);
  const existing = registry.workspaces[worktree.workspaceId];
  const isActive = Boolean(existing && existing.state !== "stopped");

  let slug: string;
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

    const upResult = await runUp({
      worktreePath: worktree.path,
      registry: registryOptions,
      env: hostEnv,
      driverRegistry: options.driverRegistry,
      proxyManager: options.proxyManager,
      unsafeAllowPrimaryState: options.unsafeAllowPrimaryState,
    });

    slug = upResult.slug;
    renderedEnv = upResult.env;
    priorWarnings = upResult.warnings;
    autoUpped = true;
  } else {
    const envResult = await runEnv({
      worktreePath: worktree.path,
      registry: registryOptions,
      env: hostEnv,
      driverRegistry: options.driverRegistry,
      proxyManager: options.proxyManager,
      unsafeAllowPrimaryState: options.unsafeAllowPrimaryState,
    });

    slug = envResult.slug;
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
  const childEnv: Record<string, string> = {
    ...hostStringEnv,
    ...renderedEnv,
  };

  const execFuse = await assertPrimaryFuse({
    config,
    isPrimary: worktree.isPrimary,
    primaryWorktreePath: worktree.primaryWorktreePath,
    worktreePath: worktree.path,
    primaryEnv: primaryBaseline,
    candidateEnv: childEnv,
    allowPrimaryState: options.unsafeAllowPrimaryState,
  });

  const warnings = Array.from(new Set([...priorWarnings, ...execFuse.warnings]));

  return {
    worktree,
    slug,
    env: renderedEnv,
    childEnv,
    warnings,
    autoUpped,
  };
}

export interface InitOptions {
  readonly cwd?: string;
  readonly force?: boolean;
  readonly withWt?: boolean;
}

export interface InitDetectionSummary {
  readonly projectName: string;
  readonly hasPackageJson: boolean;
  readonly hasEnvExample: boolean;
  readonly composeFile: string | null;
  readonly detectedServices: readonly string[];
}

export interface InitResult {
  readonly configPath: string;
  readonly overwritten: boolean;
  readonly detected: InitDetectionSummary;
  readonly gitignoreSuggestions: readonly string[];
  readonly wtHooksSnippet: string | null;
}

export const WORKTRUNK_HOOKS_SNIPPET = `[hooks]
post-create = "wtlane up"
pre-remove = "wtlane down"`;

function sanitizeProjectIdentifier(raw: string): string {
  const withoutScope = raw.trim().replace(/^@/, "").replace(/\//g, "-");
  const cleaned = withoutScope.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[^a-zA-Z0-9]+/, "");
  return cleaned.length > 0 ? cleaned : "my-app";
}

function sanitizePrefixSegment(projectName: string): string {
  const segment = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20);
  return segment.length > 0 ? `${segment}_` : "";
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const targetDir = path.resolve(options.cwd ?? process.cwd());
  const configPath = path.join(targetDir, WTLANE_CONFIG_FILENAME);

  const alreadyExists = await fileExists(configPath);
  if (alreadyExists && !options.force) {
    throw new CliError(
      "FILE_EXISTS",
      `${WTLANE_CONFIG_FILENAME} already exists at ${configPath}. Pass --force to overwrite.`,
    );
  }

  let projectName = sanitizeProjectIdentifier(path.basename(targetDir));
  let hasPackageJson = false;
  let hasApiHint = false;
  let hasEnvExample = false;
  let envExampleVars: Record<string, string> = {};

  const pkgPath = path.join(targetDir, "package.json");
  if (await fileExists(pkgPath)) {
    hasPackageJson = true;
    try {
      const parsedPkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
        name?: unknown;
        scripts?: Record<string, unknown>;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      if (typeof parsedPkg.name === "string" && parsedPkg.name.trim().length > 0) {
        projectName = sanitizeProjectIdentifier(parsedPkg.name);
      }
      const allDeps = {
        ...(parsedPkg.dependencies ?? {}),
        ...(parsedPkg.devDependencies ?? {}),
      };
      const depKeys = Object.keys(allDeps);
      const scriptKeys = Object.keys(parsedPkg.scripts ?? {});
      if (
        depKeys.some((d) => /^(express|fastify|hono|koa|@nestjs\/core)$/.test(d)) ||
        scriptKeys.some((s) => /api|server|backend/i.test(s))
      ) {
        hasApiHint = true;
      }
    } catch {
      // Ignore malformed package.json and keep directory basename fallback.
    }
  }

  const envExamplePath = path.join(targetDir, ".env.example");
  if (await fileExists(envExamplePath)) {
    hasEnvExample = true;
    try {
      envExampleVars = parseDotenv(await readFile(envExamplePath, "utf8"));
      if (Object.hasOwn(envExampleVars, "API_PORT")) {
        hasApiHint = true;
      }
    } catch {
      // Ignore unreadable .env.example.
    }
  }

  const composeCandidates = [
    "docker-compose.yml",
    "compose.yml",
    "docker-compose.yaml",
    "compose.yaml",
  ];
  let composeFile: string | null = null;
  for (const candidate of composeCandidates) {
    if (await fileExists(path.join(targetDir, candidate))) {
      composeFile = candidate;
      break;
    }
  }

  const detectedServices: string[] = ["web"];
  if (hasApiHint) {
    detectedServices.push("api");
  }

  const webPortEnvKey = Object.hasOwn(envExampleVars, "WEB_PORT") ? "WEB_PORT" : "PORT";
  const prefixSegment = sanitizePrefixSegment(projectName);

  const lines: string[] = [
    "# wtlane configuration (version 1)",
    "version = 1",
    "",
    "[project]",
    `name = ${tomlString(projectName)}`,
    "",
    "[ports]",
    "pool = [40000, 59999]",
    "slot_size = 10",
    "",
    "[ports.services]",
    "web = 0",
  ];

  if (hasApiHint) {
    lines.push("api = 1");
  }

  lines.push(
    "",
    "[env]",
    'base_files = [".env"]',
    'output_mode = "file"',
    'target = ".env.wtlane"',
    "protect_main_db = true",
    "",
    "[env.vars]",
    `${webPortEnvKey} = "{{ports.web}}"`,
  );

  if (hasApiHint) {
    lines.push('API_PORT = "{{ports.api}}"');
  }
  lines.push('APP_URL = "{{routes.web.url}}"');

  if (composeFile) {
    lines.push(`COMPOSE_PROJECT_NAME = "wtlane_${prefixSegment}{{worktree.slug}}"`);
  }

  if (composeFile) {
    lines.push(
      "",
      "# Optional Docker Compose isolation driver (uncomment to manage Compose via wtlane).",
      '# Note: when enabling [state.infra], remove the manual COMPOSE_PROJECT_NAME above (wtlane injects it automatically) or set it to "{{state.infra.project_name}}".',
      "# [state.infra]",
      '# driver = "docker-compose"',
      `# compose_files = [${tomlString(composeFile)}]`,
      `# project_name_prefix = ${tomlString(`wtlane_${prefixSegment}`)}`,
    );
  }

  lines.push(
    "",
    "[proxy]",
    'mode = "auto"',
    `port = ${DEFAULT_PROXY_PORT}`,
    "",
    "[routes.web]",
    'subdomain = "{{worktree.slug}}"',
    'port_ref = "web"',
  );

  if (hasApiHint) {
    lines.push("", "[routes.api]", 'subdomain = "api-{{worktree.slug}}"', 'port_ref = "api"');
  }

  const tomlContent = `${lines.join("\n")}\n`;

  // Guarantee the generated draft strictly passes wtlane.toml v1 schema validation.
  parseWtlaneConfig(tomlContent, configPath);

  await writeFileAtomic(configPath, tomlContent, { mode: 0o644 });

  return {
    configPath,
    overwritten: alreadyExists,
    detected: {
      projectName,
      hasPackageJson,
      hasEnvExample,
      composeFile,
      detectedServices,
    },
    gitignoreSuggestions: [".wtlane/", ".env.wtlane"],
    wtHooksSnippet: options.withWt ? WORKTRUNK_HOOKS_SNIPPET : null,
  };
}
