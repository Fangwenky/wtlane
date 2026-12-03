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
  renderEnv,
  type WorktreeTemplateContext,
} from "../config/env-renderer.js";
import { loadWtlaneConfig, parseWtlaneConfig } from "../config/loader.js";
import type { StateDriverConfig, WtlaneConfig } from "../config/schema.js";
import {
  createDefaultDriverRegistry,
  type DriverContext,
  type DriverRegistry,
} from "../drivers/index.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { allocatePortSlot } from "./ports.js";
import { assertPrimaryFuse } from "./primary-fuse.js";
import { type RegistryOptions, readRegistry, updateRegistry } from "./registry.js";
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
  readonly env: Record<string, string>;
  readonly delivery: DeliverEnvResult;
  readonly warnings: readonly string[];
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
        slot,
        ports,
        resources: { ...resources },
        routes: existing?.routes ?? {},
        updated_at: existing?.updated_at ?? new Date().toISOString(),
      },
    },
  };
}

export async function runUp(options: UpOptions = {}): Promise<UpResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const { config, configPath } = await findAndLoadConfig(
    worktree.path,
    worktree.primaryWorktreePath,
  );
  const hostEnv = options.env ?? process.env;
  const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  let result: UpResult | undefined;

  await updateRegistry(async (current) => {
    const existing = current.workspaces[worktree.workspaceId];
    const slug =
      existing && !isSlugOccupiedByOther(existing.slug, worktree.workspaceId, current)
        ? existing.slug
        : resolveUniqueSlug(worktree.baseSlug, worktree.workspaceId, current);
    const allocation = await allocatePortSlot({
      workspaceId: worktree.workspaceId,
      portsConfig: config.ports,
      registry: current,
    });

    const baseVars = await loadBaseEnvFiles(worktree.primaryWorktreePath, config.env.base_files);
    const stateEntries = Object.entries(config.state);
    driverRegistry.validateAll(config.state);

    const provisionedResources: Record<string, ResourceMetadata> =
      stateEntries.length === 0 ? { ...(existing?.resources ?? {}) } : {};
    const stateTemplateVars: Record<string, Record<string, string>> = {};
    const driverWarnings: string[] = [];
    const newlyCreated: Array<{
      readonly name: string;
      readonly config: StateDriverConfig;
      readonly meta: ResourceMetadata;
    }> = [];

    let registryView: Registry = withWorkspaceResourcesInView(
      current,
      worktree,
      slug,
      allocation.slot,
      allocation.ports,
      provisionedResources,
    );

    const rollbackNewlyCreated = async (): Promise<void> => {
      for (const item of [...newlyCreated].reverse()) {
        try {
          const driver = driverRegistry.get(item.config.driver, item.name);
          const rollbackCtx: DriverContext = {
            projectName: config.project.name,
            workspaceId: worktree.workspaceId,
            slug,
            slot: allocation.slot,
            worktreePath: worktree.path,
            primaryWorktreePath: worktree.primaryWorktreePath,
            repoCommonDir: worktree.gitCommonDir,
            isPrimary: worktree.isPrimary,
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
    };

    try {
      for (const [stateName, stateConfig] of stateEntries) {
        const driver = driverRegistry.get(stateConfig.driver, stateName);
        const existingMeta = existing?.resources[stateName];
        const existingKind = existingMeta?.kind ?? existingMeta?.driver;

        const driverCtx: DriverContext = {
          projectName: config.project.name,
          workspaceId: worktree.workspaceId,
          slug,
          slot: allocation.slot,
          worktreePath: worktree.path,
          primaryWorktreePath: worktree.primaryWorktreePath,
          repoCommonDir: worktree.gitCommonDir,
          isPrimary: worktree.isPrimary,
          baseVars,
          hostEnv,
          registry: registryView,
          existingMeta,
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
        if (provisionResult.created) {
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
          provisionedResources,
        );
      }

      const wtContext = buildWorktreeTemplateContext(worktree, slug, allocation.slot);
      const rendered = renderEnv({
        config,
        worktree: wtContext,
        ports: allocation.ports,
        baseVars,
        hostEnv,
        stateContext: stateTemplateVars,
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

      const now = new Date().toISOString();
      const nextEntry: WorkspaceRegistryEntry = {
        workspace_id: worktree.workspaceId,
        repo_common_dir: worktree.gitCommonDir,
        worktree_path: worktree.path,
        slug,
        slot: allocation.slot,
        ports: allocation.ports,
        resources: provisionedResources,
        routes: rendered.routeRegistryEntries,
        updated_at: now,
      };

      // Validate registry safety before delivering env files or writing registry.json.
      assertRegistrySafe(nextEntry);

      const delivery = await deliverEnvFile(worktree.path, config, rendered);
      const warnings = [...driverWarnings, ...fuse.warnings];

      result = {
        worktree,
        configPath,
        slug,
        slot: allocation.slot,
        reusedSlot: allocation.reused,
        ports: allocation.ports,
        resources: provisionedResources,
        routes: rendered.routes,
        env: rendered.mergedVars,
        delivery,
        warnings,
      };

      return {
        ...current,
        workspaces: {
          ...current.workspaces,
          [worktree.workspaceId]: nextEntry,
        },
        updated_at: now,
      };
    } catch (error) {
      await rollbackNewlyCreated();
      throw error;
    }
  }, registryOptions);

  if (!result) {
    throw new CliError("INTERNAL_ERROR", "wtlane up failed to produce a workspace result");
  }

  return result;
}

export interface DownOptions extends CommonWorkflowOptions {
  readonly keepState?: boolean;
}

export interface DownResult {
  readonly worktree: WorktreeInfo;
  readonly removed: boolean;
  readonly keepState: boolean;
  readonly releasedSlot: number | null;
  readonly releasedPorts: Record<string, number>;
  readonly tornDownResources: Record<string, ResourceMetadata>;
  readonly keptResources: Record<string, ResourceMetadata>;
  readonly cleanup: CleanupEnvResult;
  readonly warnings: readonly string[];
}

export async function runDown(options: DownOptions = {}): Promise<DownResult> {
  const worktree = await detectWorktree(options.worktreePath);
  const loaded = await tryFindAndLoadConfig(worktree.path, worktree.primaryWorktreePath);
  const hostEnv = options.env ?? process.env;
  const driverRegistry = options.driverRegistry ?? createDefaultDriverRegistry();
  const keepState = Boolean(options.keepState);
  const registryOptions: RegistryOptions = {
    env: hostEnv,
    ...options.registry,
  };

  let removed = false;
  let releasedSlot: number | null = null;
  let releasedPorts: Record<string, number> = {};
  const tornDownResources: Record<string, ResourceMetadata> = {};
  const keptResources: Record<string, ResourceMetadata> = {};
  let cleanup: CleanupEnvResult = {
    outputMode: loaded?.config.env.output_mode ?? "none",
    cleaned: false,
    targetPath: null,
    warnings: [],
  };

  await updateRegistry(async (current) => {
    const existing = current.workspaces[worktree.workspaceId];

    if (existing && Object.keys(existing.resources).length > 0) {
      if (keepState) {
        Object.assign(keptResources, existing.resources);
      } else {
        const baseVars = loaded
          ? await loadBaseEnvFiles(worktree.primaryWorktreePath, loaded.config.env.base_files)
          : {};

        for (const [resName, resMeta] of Object.entries(existing.resources)) {
          const kind = resMeta.kind ?? resMeta.driver;
          if (!kind) {
            continue;
          }
          const driver = driverRegistry.get(kind, resName);
          const stateConfig = loaded?.config.state[resName];
          const driverCtx: DriverContext = {
            projectName: loaded?.config.project.name ?? path.basename(worktree.primaryWorktreePath),
            workspaceId: worktree.workspaceId,
            slug: existing.slug,
            slot: existing.slot,
            worktreePath: worktree.path,
            primaryWorktreePath: worktree.primaryWorktreePath,
            repoCommonDir: worktree.gitCommonDir,
            isPrimary: worktree.isPrimary,
            baseVars,
            hostEnv,
            registry: current,
            existingMeta: resMeta,
          };
          await driver.teardown(resName, stateConfig, resMeta, driverCtx);
          tornDownResources[resName] = resMeta;
        }
      }
    }

    if (loaded) {
      cleanup = await cleanupEnvFile(worktree.path, loaded.config);
    }

    if (!existing) {
      return current;
    }

    removed = true;
    releasedSlot = existing.slot;
    releasedPorts = { ...existing.ports };

    const nextWorkspaces = { ...current.workspaces };
    delete nextWorkspaces[worktree.workspaceId];

    return {
      ...current,
      workspaces: nextWorkspaces,
      updated_at: new Date().toISOString(),
    };
  }, registryOptions);

  return {
    worktree,
    removed,
    keepState,
    releasedSlot,
    releasedPorts,
    tornDownResources,
    keptResources,
    cleanup,
    warnings: cleanup.warnings,
  };
}

export interface StatusOptions extends CommonWorkflowOptions {
  readonly all?: boolean;
}

export interface StatusRoutePreview {
  readonly name: string;
  readonly service: string;
  readonly host: string;
  readonly path: string;
  readonly port: number;
  readonly proxy_mode: WorkspaceRegistryEntry["routes"][string]["proxy_mode"];
  readonly url: string;
}

export interface StatusWorkspaceItem {
  readonly workspace_id: string;
  readonly repo_common_dir: string;
  readonly slug: string;
  readonly path: string;
  readonly health: "active" | "orphaned";
  readonly is_current: boolean;
  readonly slot: number;
  readonly ports: Record<string, number>;
  readonly resources: Record<string, ResourceMetadata>;
  readonly routes: Record<string, StatusRoutePreview>;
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
    let health: "active" | "orphaned" = pathPresent ? "active" : "orphaned";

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
      const pathSuffix = route.path === "/" ? "" : route.path;
      const url =
        route.proxy_mode === "off"
          ? `http://127.0.0.1:${route.port}${pathSuffix}`
          : `http://${route.host}:${proxyPort}${pathSuffix}`;

      routes[routeName] = {
        name: routeName,
        service: route.service,
        host: route.host,
        path: route.path,
        port: route.port,
        proxy_mode: route.proxy_mode,
        url,
      };
    }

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

  let slug: string;
  let slot: number;
  let ports: Record<string, number>;

  if (existing) {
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
    slug = resolveUniqueSlug(worktree.baseSlug, worktree.workspaceId, registry);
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
  const stateContext: Record<string, Record<string, string>> = {};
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
      baseVars,
      hostEnv,
      registry: registryView,
      existingMeta: matchedMeta,
    };

    const vars = await driver.resolveTemplateVars(stateName, stateConfig, matchedMeta, driverCtx);
    stateContext[stateName] = vars;

    // Track previewed Redis DB lease in memory so multiple Redis state entries
    // in the same config preview distinct DB indices without touching disk.
    if (stateConfig.driver === "redis" && !matchedMeta && vars.db && vars.host && vars.port) {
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
  const rendered = renderEnv({
    config,
    worktree: wtContext,
    ports,
    baseVars,
    hostEnv,
    stateContext,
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
    registered: Boolean(existing),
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

  let slug: string;
  let renderedEnv: Record<string, string>;
  let priorWarnings: readonly string[];
  let autoUpped: boolean;

  if (!existing) {
    if (options.autoUp === false) {
      throw new CliError(
        "WORKTREE_NOT_INITIALIZED",
        `Worktree "${worktree.path}" is not initialized in wtlane registry. Run "wtlane up" first or omit --no-auto-up.`,
      );
    }

    const upResult = await runUp({
      worktreePath: worktree.path,
      registry: registryOptions,
      env: hostEnv,
      driverRegistry: options.driverRegistry,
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
      "# Docker Compose state driver lands in M3; uncomment once available:",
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
