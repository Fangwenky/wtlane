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

export interface RenderComposeOverrideInput {
  readonly serviceNames: readonly string[];
  readonly managedPortsByService: Readonly<Record<string, readonly ResolvedComposePortOverride[]>>;
  readonly projectName: string;
  readonly workspaceId: string;
}

export interface WriteComposeOverrideInput extends RenderComposeOverrideInput {
  readonly worktreePath: string;
  readonly overrideFile: string;
  readonly stateName: string;
  readonly artifactStorage?: ArtifactStorage;
  readonly workspaceArtifactDir?: string;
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

function formatBindHostForComposePort(bindHost: string): string {
  const trimmed = bindHost.trim();
  if (trimmed.includes(":") && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/**
 * Renders an isolated Docker Compose override YAML file using Compose Spec
 * v2.20+ `!override` port replacement and full-service `com.wtlane.*` tracking
 * labels. Never modifies original compose files.
 */
export function renderComposeOverrideYaml(input: RenderComposeOverrideInput): string {
  const { serviceNames, managedPortsByService, projectName, workspaceId } = input;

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

  const doc = new Document<YAMLMap<unknown, unknown>>(new YAMLMap());
  const servicesMap = new YAMLMap<string, YAMLMap<string, unknown>>();

  for (const serviceName of orderedServices) {
    const serviceMap = new YAMLMap<string, unknown>();
    const portOverrides = managedPortsByService[serviceName];

    if (portOverrides && portOverrides.length > 0) {
      const portsSeq = new YAMLSeq<Scalar<string>>();
      portsSeq.tag = "!override";
      for (const mapping of portOverrides) {
        const host = formatBindHostForComposePort(mapping.bindHost || DEFAULT_COMPOSE_BIND_HOST);
        const portSpec = `${host}:${mapping.allocatedPort}:${mapping.containerPort}`;
        portsSeq.add(createDoubleQuotedScalar(portSpec));
      }
      serviceMap.set("ports", portsSeq);
    }

    const labelsMap = new YAMLMap<string, Scalar<string>>();
    labelsMap.set("com.wtlane.managed", createDoubleQuotedScalar("true"));
    labelsMap.set("com.wtlane.project", createDoubleQuotedScalar(projectName));
    labelsMap.set("com.wtlane.workspace_id", createDoubleQuotedScalar(workspaceId));
    serviceMap.set("labels", labelsMap);

    servicesMap.set(serviceName, serviceMap);
  }

  doc.contents?.set("services", servicesMap);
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

  const content = renderComposeOverrideYaml(input);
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
