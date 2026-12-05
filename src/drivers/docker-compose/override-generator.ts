import { access, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { Document, Scalar, YAMLMap, YAMLSeq } from "yaml";
import type { ArtifactStorage } from "../../config/constants.js";
import { writeFileAtomic } from "../../utils/atomic-file.js";
import {
  ensureSecureArtifactRoot,
  ensureSecureSubdirsInsideRoot,
  XdgPathSecurityError,
} from "../../utils/xdg.js";
import { DriverError } from "../errors.js";
import {
  assertSafeComposePathChars,
  buildStateDirComposeOverrideFilename,
  resolveSafeComposePath,
  resolveSafeComposePathInAllowedRoots,
} from "./analyzer.js";

export const COMPOSE_OVERRIDE_HEADER = "# Managed by wtlane — DO NOT EDIT" as const;
export const COMPOSE_OVERRIDE_HEADER_PREFIX = "# Managed by wtlane" as const;
export const DEFAULT_COMPOSE_BIND_HOST = "127.0.0.1" as const;

export interface ResolvedComposePortOverride {
  readonly bindHost: string;
  readonly allocatedPort: number;
  readonly containerPort: number;
}

export type RenderedComposePortItem =
  | {
      readonly syntax: "short";
      readonly spec: string;
    }
  | {
      readonly syntax: "long";
      readonly target: number | string;
      readonly published?: number | string;
      readonly host_ip?: string;
      readonly protocol?: string;
      readonly mode?: string;
      readonly app_protocol?: string;
      readonly extra?: Readonly<Record<string, unknown>>;
    };

export interface ContainerNameOverrideSpec {
  readonly strategy: "reset" | "rename";
  readonly originalName: string;
  readonly renamedValue?: string;
  /** Internal (non-external) networks on which to attach `aliases: [originalName]` when `originalName !== serviceName`. */
  readonly aliasNetworks?: readonly string[];
}

export interface RenderComposeOverrideInput {
  readonly serviceNames: readonly string[];
  readonly managedPortsByService: Readonly<Record<string, readonly ResolvedComposePortOverride[]>>;
  readonly projectName: string;
  readonly workspaceId: string;
  /** Optional worktree path added as `com.wtlane.worktree_path` label on services and managed volumes. */
  readonly worktreePath?: string;
  /** Optional git common dir added as `com.wtlane.repo_common_dir` label for repo-scoped and cross-repo GC lock checks. */
  readonly repoCommonDir?: string;
  /** Full-fidelity short/long port override lists per service (takes precedence over `managedPortsByService`). */
  readonly portOverridesByService?: Readonly<Record<string, readonly RenderedComposePortItem[]>>;
  /** Original Compose port counts per service, enforced via invariant `output.length >= original`. */
  readonly originalPortCounts?: Readonly<Record<string, number>>;
  /** Per-service `container_name` reset/rename overrides and internal network aliases. */
  readonly containerNameOverrides?: Readonly<Record<string, ContainerNameOverrideSpec>>;
  /** Top-level non-external named volumes to label with `com.wtlane.*`. */
  readonly managedNamedVolumes?: readonly string[];
}

export interface WriteComposeOverrideInput extends RenderComposeOverrideInput {
  readonly worktreePath: string;
  readonly overrideFile: string;
  readonly stateName: string;
  readonly artifactStorage?: ArtifactStorage;
  readonly workspaceArtifactDir?: string;
  /** When false, omits `com.wtlane.worktree_path` label (used only by legacy callers). */
  readonly includeWorktreePathLabel?: boolean;
}

export interface WriteComposeOverrideResult {
  readonly path: string;
  readonly content: string;
}

export interface CleanupComposeOverrideInput {
  readonly worktreePath: string;
  readonly overrideFile: string;
  readonly stateName?: string;
  readonly artifactStorage?: ArtifactStorage;
  readonly workspaceArtifactDir?: string;
}

export interface CleanupComposeOverrideResult {
  readonly cleaned: boolean;
  readonly skipped: boolean;
  readonly path: string | null;
  readonly warnings: readonly string[];
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether the first non-BOM line of a Compose override file starts with
 * the wtlane managed file header (`# Managed by wtlane`).
 */
export function hasComposeManagedHeader(content: string): boolean {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const firstLine = normalized.split(/\r?\n/, 1)[0] ?? "";
  return firstLine.trim().startsWith(COMPOSE_OVERRIDE_HEADER_PREFIX);
}

function createDoubleQuotedScalar(value: string): Scalar<string> {
  const scalar = new Scalar(value);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function createResetNullScalar(): Scalar<null> {
  const scalar = new Scalar<null>(null);
  scalar.tag = "!reset";
  return scalar;
}

function formatBindHostForComposePort(bindHost: string): string {
  const trimmed = bindHost.trim();
  if (trimmed.includes(":") && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function buildLongPortYamlMap(
  item: Extract<RenderedComposePortItem, { syntax: "long" }>,
): YAMLMap<string, unknown> {
  const map = new YAMLMap<string, unknown>();
  map.set("target", item.target);
  if (item.published !== undefined) {
    map.set("published", item.published);
  }
  if (item.host_ip !== undefined) {
    map.set("host_ip", createDoubleQuotedScalar(item.host_ip));
  }
  if (item.protocol !== undefined) {
    map.set("protocol", createDoubleQuotedScalar(item.protocol));
  }
  if (item.mode !== undefined) {
    map.set("mode", createDoubleQuotedScalar(item.mode));
  }
  if (item.app_protocol !== undefined) {
    map.set("app_protocol", createDoubleQuotedScalar(item.app_protocol));
  }
  if (item.extra) {
    for (const [key, val] of Object.entries(item.extra)) {
      if (val !== undefined) {
        map.set(key, val);
      }
    }
  }
  return map;
}

/**
 * Renders an isolated Docker Compose override YAML file using Compose Spec
 * v2.20+ `!override` port replacement, v2.24.4+ `!reset null` (or scalar
 * rename fallback) for `container_name`, internal network `aliases`, and
 * `com.wtlane.*` tracking labels on all services and project-scoped named volumes.
 * Never modifies original compose files.
 */
export function renderComposeOverrideYaml(input: RenderComposeOverrideInput): string {
  const {
    serviceNames,
    managedPortsByService,
    projectName,
    workspaceId,
    worktreePath,
    repoCommonDir,
    portOverridesByService,
    originalPortCounts,
    containerNameOverrides,
    managedNamedVolumes,
  } = input;

  const orderedServices: string[] = [];
  const seen = new Set<string>();
  for (const svc of serviceNames) {
    if (!seen.has(svc)) {
      seen.add(svc);
      orderedServices.push(svc);
    }
  }
  for (const svc of Object.keys(managedPortsByService)) {
    if (!seen.has(svc)) {
      seen.add(svc);
      orderedServices.push(svc);
    }
  }
  if (portOverridesByService) {
    for (const svc of Object.keys(portOverridesByService)) {
      if (!seen.has(svc)) {
        seen.add(svc);
        orderedServices.push(svc);
      }
    }
  }

  const doc = new Document<YAMLMap<unknown, unknown>>(new YAMLMap());
  const servicesMap = new YAMLMap<string, YAMLMap<string, unknown>>();

  for (const serviceName of orderedServices) {
    const serviceMap = new YAMLMap<string, unknown>();

    // 1. Optional `container_name` reset/rename
    const cnOverride = containerNameOverrides?.[serviceName];
    if (cnOverride) {
      if (cnOverride.strategy === "reset") {
        serviceMap.set("container_name", createResetNullScalar());
      } else if (cnOverride.renamedValue) {
        serviceMap.set("container_name", createDoubleQuotedScalar(cnOverride.renamedValue));
      }
    }

    // 2. Port overrides (`!override`)
    const richPorts = portOverridesByService?.[serviceName];
    const legacyPorts = managedPortsByService[serviceName];

    if (richPorts && richPorts.length > 0) {
      const originalCount = originalPortCounts?.[serviceName] ?? 0;
      if (richPorts.length < originalCount) {
        throw new DriverError(
          "COMPOSE_OPERATION_FAILED",
          "docker-compose",
          `Port override invariant violated for service "${serviceName}": output ports (${richPorts.length}) < original ports (${originalCount})`,
        );
      }
      const portsSeq = new YAMLSeq<unknown>();
      portsSeq.tag = "!override";
      for (const item of richPorts) {
        if (item.syntax === "short") {
          portsSeq.add(createDoubleQuotedScalar(item.spec));
        } else {
          portsSeq.add(buildLongPortYamlMap(item));
        }
      }
      serviceMap.set("ports", portsSeq);
    } else if (legacyPorts && legacyPorts.length > 0) {
      const originalCount = originalPortCounts?.[serviceName] ?? 0;
      if (legacyPorts.length < originalCount) {
        throw new DriverError(
          "COMPOSE_OPERATION_FAILED",
          "docker-compose",
          `Port override invariant violated for service "${serviceName}": output ports (${legacyPorts.length}) < original ports (${originalCount})`,
        );
      }
      const portsSeq = new YAMLSeq<Scalar<string>>();
      portsSeq.tag = "!override";
      for (const mapping of legacyPorts) {
        const host = formatBindHostForComposePort(mapping.bindHost || DEFAULT_COMPOSE_BIND_HOST);
        const portSpec = `${host}:${mapping.allocatedPort}:${mapping.containerPort}`;
        portsSeq.add(createDoubleQuotedScalar(portSpec));
      }
      serviceMap.set("ports", portsSeq);
    }

    // 3. Cross-container hostname preservation via internal network aliases
    if (
      cnOverride &&
      cnOverride.originalName !== serviceName &&
      cnOverride.aliasNetworks &&
      cnOverride.aliasNetworks.length > 0
    ) {
      const networksMap = new YAMLMap<string, YAMLMap<string, unknown>>();
      for (const netName of cnOverride.aliasNetworks) {
        const netEntry = new YAMLMap<string, unknown>();
        const aliasesSeq = new YAMLSeq<Scalar<string>>();
        aliasesSeq.add(createDoubleQuotedScalar(cnOverride.originalName));
        netEntry.set("aliases", aliasesSeq);
        networksMap.set(netName, netEntry);
      }
      serviceMap.set("networks", networksMap);
    }

    // 4. Tracking labels on service
    const labelsMap = new YAMLMap<string, Scalar<string>>();
    labelsMap.set("com.wtlane.managed", createDoubleQuotedScalar("true"));
    labelsMap.set("com.wtlane.project", createDoubleQuotedScalar(projectName));
    labelsMap.set("com.wtlane.workspace_id", createDoubleQuotedScalar(workspaceId));
    if (worktreePath) {
      labelsMap.set("com.wtlane.worktree_path", createDoubleQuotedScalar(worktreePath));
    }
    if (repoCommonDir) {
      labelsMap.set("com.wtlane.repo_common_dir", createDoubleQuotedScalar(repoCommonDir));
    }
    serviceMap.set("labels", labelsMap);

    servicesMap.set(serviceName, serviceMap);
  }

  doc.contents?.set("services", servicesMap);

  // 5. Tracking labels on all top-level non-external named volumes
  if (managedNamedVolumes && managedNamedVolumes.length > 0) {
    const volumesMap = new YAMLMap<string, YAMLMap<string, unknown>>();
    for (const volName of managedNamedVolumes) {
      const volEntry = new YAMLMap<string, unknown>();
      const volLabels = new YAMLMap<string, Scalar<string>>();
      volLabels.set("com.wtlane.managed", createDoubleQuotedScalar("true"));
      volLabels.set("com.wtlane.project", createDoubleQuotedScalar(projectName));
      volLabels.set("com.wtlane.workspace_id", createDoubleQuotedScalar(workspaceId));
      if (worktreePath) {
        volLabels.set("com.wtlane.worktree_path", createDoubleQuotedScalar(worktreePath));
      }
      if (repoCommonDir) {
        volLabels.set("com.wtlane.repo_common_dir", createDoubleQuotedScalar(repoCommonDir));
      }
      volEntry.set("labels", volLabels);
      volumesMap.set(volName, volEntry);
    }
    doc.contents?.set("volumes", volumesMap);
  }

  const body = doc.toString({ lineWidth: 0 });
  return `${COMPOSE_OVERRIDE_HEADER}\n${body}`;
}

/**
 * Safely generates and atomically writes the wtlane-managed Docker Compose
 * override file inside `worktreePath` (worktree mode) or `<workspaceArtifactDir>`
 * (state-dir zero-pollution mode, `0o700` directory permissions).
 * Refuses to overwrite an existing file lacking the `# Managed by wtlane` header.
 */
export async function writeComposeOverrideFile(
  input: WriteComposeOverrideInput,
): Promise<WriteComposeOverrideResult> {
  const useStateDir = input.artifactStorage === "state-dir" && Boolean(input.workspaceArtifactDir);

  let resolvedPath: string;
  let verifiedStateDirRoot: string | undefined;
  if (useStateDir && input.workspaceArtifactDir) {
    assertSafeComposePathChars(input.overrideFile, "override_file", input.stateName);
    try {
      verifiedStateDirRoot = await ensureSecureArtifactRoot(input.workspaceArtifactDir);
    } catch (error) {
      if (error instanceof XdgPathSecurityError) {
        throw new DriverError(
          "COMPOSE_PATH_SECURITY",
          "docker-compose",
          `Docker Compose workspace artifact directory "${input.workspaceArtifactDir}" for state "${input.stateName}" failed security check: ${error.message}`,
          { stateName: input.stateName, cause: error },
        );
      }
      throw error;
    }
    const filename = buildStateDirComposeOverrideFilename(input.stateName);
    resolvedPath = await resolveSafeComposePathInAllowedRoots(
      [verifiedStateDirRoot, input.worktreePath],
      filename,
      "override_file",
      input.stateName,
    );
  } else {
    resolvedPath = await resolveSafeComposePath(
      input.worktreePath,
      input.overrideFile,
      "override_file",
      input.stateName,
    );
  }

  let existingContent: string | null = null;
  try {
    existingContent = await readFile(resolvedPath, "utf8");
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  if (existingContent !== null && !hasComposeManagedHeader(existingContent)) {
    throw new DriverError(
      "COMPOSE_OVERRIDE_UNMANAGED",
      "docker-compose",
      `Refusing to overwrite unmanaged Docker Compose override file "${resolvedPath}" (missing "${COMPOSE_OVERRIDE_HEADER_PREFIX}" header). Point state.${input.stateName}.override_file to a wtlane-managed file such as ".wtlane/docker-compose.override.yml".`,
      { stateName: input.stateName },
    );
  }

  if (useStateDir && verifiedStateDirRoot) {
    const parentDir = path.dirname(resolvedPath);
    try {
      await ensureSecureSubdirsInsideRoot(verifiedStateDirRoot, parentDir, 0o700);
    } catch (error) {
      if (error instanceof XdgPathSecurityError) {
        throw new DriverError(
          "COMPOSE_PATH_SECURITY",
          "docker-compose",
          `Docker Compose override parent directory "${parentDir}" for state "${input.stateName}" failed security check: ${error.message}`,
          { stateName: input.stateName, cause: error },
        );
      }
      throw error;
    }
  } else {
    await mkdir(path.dirname(resolvedPath), { recursive: true });
  }

  // Re-verify target containment after parent directory creation.
  const verifiedPath =
    useStateDir && verifiedStateDirRoot
      ? await resolveSafeComposePathInAllowedRoots(
          [verifiedStateDirRoot, input.worktreePath],
          buildStateDirComposeOverrideFilename(input.stateName),
          "override_file",
          input.stateName,
        )
      : await resolveSafeComposePath(
          input.worktreePath,
          input.overrideFile,
          "override_file",
          input.stateName,
        );

  const renderInput: RenderComposeOverrideInput = {
    serviceNames: input.serviceNames,
    managedPortsByService: input.managedPortsByService,
    projectName: input.projectName,
    workspaceId: input.workspaceId,
    ...(input.includeWorktreePathLabel === false ? {} : { worktreePath: input.worktreePath }),
    ...(input.repoCommonDir ? { repoCommonDir: input.repoCommonDir } : {}),
    ...(input.portOverridesByService
      ? { portOverridesByService: input.portOverridesByService }
      : {}),
    ...(input.originalPortCounts ? { originalPortCounts: input.originalPortCounts } : {}),
    ...(input.containerNameOverrides
      ? { containerNameOverrides: input.containerNameOverrides }
      : {}),
    ...(input.managedNamedVolumes ? { managedNamedVolumes: input.managedNamedVolumes } : {}),
  };

  const content = renderComposeOverrideYaml(renderInput);
  await writeFileAtomic(verifiedPath, content, { mode: useStateDir ? 0o600 : 0o644 });

  return {
    path: verifiedPath,
    content,
  };
}

/**
 * Safely deletes a wtlane-managed Docker Compose override file during teardown.
 * - Enforces multi-root containment whitelist (`[worktreePath]` in worktree mode,
 *   `[worktreePath, workspaceArtifactDir]` in state-dir mode).
 * - If no allowed root or override file exists, succeeds silently.
 * - If the file exists without `# Managed by wtlane`, skips deletion with a warning.
 */
export async function cleanupComposeOverrideFile(
  input: CleanupComposeOverrideInput,
): Promise<CleanupComposeOverrideResult> {
  const { worktreePath, overrideFile, stateName, artifactStorage, workspaceArtifactDir } = input;

  assertSafeComposePathChars(overrideFile, "override_file", stateName);

  const allowedRoots =
    artifactStorage === "state-dir" && workspaceArtifactDir
      ? [worktreePath, workspaceArtifactDir]
      : [worktreePath];

  if (!path.isAbsolute(overrideFile)) {
    if (!(await pathExists(worktreePath))) {
      return { cleaned: false, skipped: false, path: null, warnings: [] };
    }
  } else {
    const anyRootExists = (await Promise.all(allowedRoots.map((root) => pathExists(root)))).some(
      Boolean,
    );
    if (!anyRootExists) {
      return { cleaned: false, skipped: false, path: null, warnings: [] };
    }
  }

  const verifiedPath = await resolveSafeComposePathInAllowedRoots(
    allowedRoots,
    overrideFile,
    "override_file",
    stateName,
  );

  let existing: string;
  try {
    existing = await readFile(verifiedPath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { cleaned: false, skipped: false, path: verifiedPath, warnings: [] };
    }
    throw error;
  }

  if (!hasComposeManagedHeader(existing)) {
    return {
      cleaned: false,
      skipped: true,
      path: verifiedPath,
      warnings: [
        `Skipped deleting unmanaged Docker Compose override file "${verifiedPath}" (missing "${COMPOSE_OVERRIDE_HEADER_PREFIX}" header).`,
      ],
    };
  }

  await rm(verifiedPath, { force: true });
  return { cleaned: true, skipped: false, path: verifiedPath, warnings: [] };
}
