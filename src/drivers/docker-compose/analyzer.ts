import { readFile } from "node:fs/promises";
import { isMap, isNode, parseDocument } from "yaml";
import type { ArtifactStorage } from "../../config/constants.js";
import {
  EnvPathSecurityError,
  resolvePathInsideAllowedRoots,
  resolvePathInsideRoot,
} from "../../config/env-renderer.js";
import type { DockerComposeStateConfig } from "../../config/schema.js";
import { DriverError, formatSanitizedError } from "../errors.js";

export type ComposeFindingSeverity = "error" | "warning";

export type ComposeFindingId =
  | "HARDCODED_CONTAINER_NAME"
  | "UNMANAGED_HOST_PORT"
  | "EXTERNAL_OR_FIXED_VOLUME";

export interface ComposeStaticFinding {
  readonly id: ComposeFindingId;
  readonly severity: ComposeFindingSeverity;
  readonly file: string;
  readonly service?: string;
  readonly message: string;
  readonly fixHint?: string;
}

export interface ParsedComposePort {
  readonly raw: string;
  readonly hasHostPort: boolean;
  readonly hostPort?: string;
  readonly containerPort?: number;
  readonly containerSpec?: string;
}

export interface ComposeAnalysisResult {
  readonly findings: readonly ComposeStaticFinding[];
  readonly errors: readonly ComposeStaticFinding[];
  readonly warnings: readonly ComposeStaticFinding[];
  readonly serviceNames: readonly string[];
  readonly resolvedComposeFiles: readonly string[];
  readonly resolvedOverrideFile: string;
}

export interface AnalyzeComposeFilesInput {
  readonly worktreePath: string;
  readonly stateName: string;
  readonly config: DockerComposeStateConfig;
  readonly artifactStorage?: ArtifactStorage;
  readonly workspaceArtifactDir?: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Rejects any string containing ASCII control characters (0x00–0x1F, 0x7F),
 * including NUL bytes, newlines, and tabs.
 */
export function assertSafeComposePathChars(
  value: string,
  label = "path",
  stateName?: string,
): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new DriverError(
        "COMPOSE_PATH_SECURITY",
        "docker-compose",
        `Docker Compose ${label} contains forbidden control character (0x${code.toString(16).padStart(2, "0")})`,
        { stateName },
      );
    }
  }
}

const SAFE_STATE_FILENAME_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function buildStateDirComposeOverrideFilename(stateName: string): string {
  if (
    !stateName ||
    stateName.includes("/") ||
    stateName.includes("\\") ||
    stateName.includes("..") ||
    !SAFE_STATE_FILENAME_SEGMENT.test(stateName)
  ) {
    throw new DriverError(
      "COMPOSE_PATH_SECURITY",
      "docker-compose",
      `Invalid Docker Compose state name ${JSON.stringify(stateName)} for state-dir override filename`,
      { stateName },
    );
  }
  return `docker-compose.${stateName}.override.yml`;
}

/**
 * Resolves a Compose path strictly inside one of the whitelisted `allowedRoots`
 * (e.g. `[worktreePath]` or `[worktreePath, workspaceArtifactDir]`), rejecting
 * control characters, `..` traversal, and symlink escapes outside the whitelist.
 */
export async function resolveSafeComposePathInAllowedRoots(
  allowedRoots: readonly string[],
  targetPath: string,
  label: string,
  stateName?: string,
): Promise<string> {
  assertSafeComposePathChars(targetPath, label, stateName);
  try {
    const resolved = await resolvePathInsideAllowedRoots(allowedRoots, targetPath);
    assertSafeComposePathChars(resolved, label, stateName);
    return resolved;
  } catch (error) {
    if (error instanceof EnvPathSecurityError) {
      throw new DriverError(
        "COMPOSE_PATH_SECURITY",
        "docker-compose",
        `Docker Compose ${label} "${targetPath}"${stateName ? ` for state "${stateName}"` : ""} failed security check: ${error.message}`,
        { stateName, cause: error },
      );
    }
    throw error;
  }
}

/**
 * Resolves a relative Compose path strictly inside `worktreePath`, rejecting
 * control characters, absolute paths, `..` traversal, and file/directory
 * symlink escapes.
 */
export async function resolveSafeComposePath(
  worktreePath: string,
  relPath: string,
  label: string,
  stateName?: string,
): Promise<string> {
  assertSafeComposePathChars(relPath, label, stateName);
  try {
    const resolved = await resolvePathInsideRoot(worktreePath, relPath);
    assertSafeComposePathChars(resolved, label, stateName);
    return resolved;
  } catch (error) {
    if (error instanceof EnvPathSecurityError) {
      throw new DriverError(
        "COMPOSE_PATH_SECURITY",
        "docker-compose",
        `Docker Compose ${label} "${relPath}"${stateName ? ` for state "${stateName}"` : ""} failed security check: ${error.message}`,
        { stateName, cause: error },
      );
    }
    throw error;
  }
}

function isDynamicHostPort(rawHostPort: string): boolean {
  return rawHostPort.length === 0 || rawHostPort === "0";
}

function parsePositivePortNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const num = Number.parseInt(trimmed, 10);
  return num >= 1 && num <= 65535 ? num : undefined;
}

/**
 * Splits a Compose short port spec on `:` while ignoring colons inside `${...}`
 * variable substitutions.
 */
function splitPortSpecOutsideEnvBraces(spec: string): string[] {
  const parts: string[] = [];
  let current = "";
  let braceDepth = 0;

  for (let i = 0; i < spec.length; i += 1) {
    const ch = spec[i];
    if (ch === "$" && spec[i + 1] === "{") {
      braceDepth += 1;
      current += "${";
      i += 1;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === ":" && braceDepth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Parses a single Docker Compose `ports` entry (short string, number, or long
 * object syntax) and determines whether it binds a hardcoded host port.
 */
export function parseComposePortEntry(entry: unknown): ParsedComposePort | null {
  if (typeof entry === "number" && Number.isInteger(entry) && entry >= 1 && entry <= 65535) {
    return {
      raw: String(entry),
      hasHostPort: false,
      containerPort: entry,
      containerSpec: String(entry),
    };
  }

  if (typeof entry === "string") {
    const raw = entry.trim();
    if (raw.length === 0) {
      return null;
    }

    // Strip optional `/tcp`, `/udp`, `/sctp` protocol suffix.
    const withoutProto = raw.replace(/\/[a-z0-9]+$/i, "");

    // Handle bracketed IPv6 host IP prefix such as `[::1]:5432:5432`.
    let remainder = withoutProto;
    let hasBracketedHost = false;
    if (remainder.startsWith("[")) {
      const closeBracket = remainder.indexOf("]");
      if (closeBracket !== -1 && remainder[closeBracket + 1] === ":") {
        hasBracketedHost = true;
        remainder = remainder.slice(closeBracket + 2);
      }
    }

    const segments = splitPortSpecOutsideEnvBraces(remainder);

    if (segments.length === 1 && !hasBracketedHost) {
      // Container port only (e.g. "5432", "5432/tcp", "5432-5435") — no host binding.
      const containerSpec = segments[0]?.trim() ?? "";
      return {
        raw,
        hasHostPort: false,
        containerPort: parsePositivePortNumber(containerSpec),
        containerSpec,
      };
    }

    let hostPortSegment = "";
    let containerSpec = "";
    if (segments.length === 2) {
      hostPortSegment = segments[0]?.trim() ?? "";
      containerSpec = segments[1]?.trim() ?? "";
    } else if (segments.length >= 3) {
      // `<host_ip>:<host_port>:<container_port>`
      hostPortSegment = segments[segments.length - 2]?.trim() ?? "";
      containerSpec = segments[segments.length - 1]?.trim() ?? "";
    } else {
      return null;
    }

    // Empty hostPortSegment (e.g. `127.0.0.1::5432`, `:5432`) or dynamic port `0`
    // (e.g. `0:5432`, `127.0.0.1:0:5432`) requests an ephemeral host port.
    const hasHostPort = !isDynamicHostPort(hostPortSegment);
    return {
      raw,
      hasHostPort,
      ...(hasHostPort ? { hostPort: hostPortSegment } : {}),
      containerPort: parsePositivePortNumber(containerSpec),
      containerSpec,
    };
  }

  if (isPlainRecord(entry)) {
    const rawPublished = entry.published;
    const publishedStr =
      rawPublished === undefined || rawPublished === null ? "" : String(rawPublished).trim();
    const rawTarget = entry.target;
    const targetStr = rawTarget === undefined || rawTarget === null ? "" : String(rawTarget).trim();
    const containerPort =
      typeof rawTarget === "number" && Number.isInteger(rawTarget)
        ? rawTarget >= 1 && rawTarget <= 65535
          ? rawTarget
          : undefined
        : parsePositivePortNumber(targetStr);

    const hasHostPort = !isDynamicHostPort(publishedStr);
    const rawLabel = hasHostPort
      ? `${publishedStr}:${targetStr || "?"}`
      : targetStr || JSON.stringify(entry);

    return {
      raw: rawLabel,
      hasHostPort,
      ...(hasHostPort ? { hostPort: publishedStr } : {}),
      containerPort,
      containerSpec: targetStr || undefined,
    };
  }

  return null;
}

function sanitizePortRefSuggestion(serviceName: string, containerPort?: number): string {
  const base = serviceName
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefix = base.length > 0 ? base : "svc";
  return containerPort !== undefined ? `${prefix}_${containerPort}` : prefix;
}

function buildUnmanagedPortFixHint(
  stateName: string,
  serviceName: string,
  parsed: ParsedComposePort,
): string {
  const portRef = sanitizePortRefSuggestion(serviceName, parsed.containerPort);
  const containerLine =
    parsed.containerPort !== undefined
      ? `container = ${parsed.containerPort}`
      : `container = <container_port>`;

  return [
    "Add the following to wtlane.toml so wtlane overrides the host port automatically:",
    "[ports.services]",
    `${portRef} = 0`,
    "",
    `[[state.${stateName}.services.${serviceName}.ports]]`,
    containerLine,
    `port_ref = "${portRef}"`,
  ].join("\n");
}

function getAstNodeTag(
  doc: ReturnType<typeof parseDocument>,
  pathSegments: string[],
): string | null {
  const node = doc.getIn(pathSegments, true);
  if (isNode(node) && typeof node.tag === "string") {
    return node.tag;
  }
  return null;
}

interface MergedContainerName {
  readonly value: string;
  readonly file: string;
}

interface MergedPortEntry {
  readonly file: string;
  readonly parsed: ParsedComposePort;
}

interface MergedVolumeState {
  external: boolean;
  externalName?: string;
  fixedName?: string;
  file: string;
}

/**
 * Statically analyzes one or more Docker Compose YAML files (supporting
 * multi-file merged semantics) for isolation hazards:
 * 1. Hardcoded `container_name` (error)
 * 2. Unmanaged hardcoded host port bindings (warning + wtlane.toml snippet)
 * 3. External or fixed-name top-level volumes (governed by `volumes.external_policy`)
 *
 * Reusable by M3 `docker-compose` driver provisioning and M5 `wtlane doctor`.
 */
export async function analyzeComposeFiles(
  input: AnalyzeComposeFilesInput,
): Promise<ComposeAnalysisResult> {
  const { worktreePath, stateName, config, artifactStorage, workspaceArtifactDir } = input;

  // Always validate configured override_file path security up front alongside compose_files.
  const worktreeOverridePath = await resolveSafeComposePath(
    worktreePath,
    config.override_file,
    "override_file",
    stateName,
  );
  const resolvedOverrideFile =
    artifactStorage === "state-dir" && workspaceArtifactDir
      ? await resolveSafeComposePathInAllowedRoots(
          [workspaceArtifactDir, worktreePath],
          buildStateDirComposeOverrideFilename(stateName),
          "override_file",
          stateName,
        )
      : worktreeOverridePath;

  const resolvedComposeFiles: string[] = [];
  for (const relFile of config.compose_files) {
    const resolved = await resolveSafeComposePath(
      worktreePath,
      relFile,
      "compose_files entry",
      stateName,
    );
    resolvedComposeFiles.push(resolved);
  }

  const serviceOrder: string[] = [];
  const seenServices = new Set<string>();
  const containerNames = new Map<string, MergedContainerName>();
  const servicePorts = new Map<string, MergedPortEntry[]>();
  const volumes = new Map<string, MergedVolumeState>();

  for (let i = 0; i < config.compose_files.length; i += 1) {
    const relFile = config.compose_files[i];
    const absFile = resolvedComposeFiles[i];
    if (!relFile || !absFile) {
      continue;
    }

    let rawYaml: string;
    try {
      rawYaml = await readFile(absFile, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        throw new DriverError(
          "COMPOSE_FILE_MISSING",
          "docker-compose",
          `Docker Compose file "${relFile}" does not exist in worktree "${worktreePath}"`,
          { stateName, cause: error },
        );
      }
      throw new DriverError(
        "COMPOSE_OPERATION_FAILED",
        "docker-compose",
        `Failed to read Docker Compose file "${relFile}": ${formatSanitizedError(error)}`,
        { stateName, cause: error },
      );
    }

    const doc = parseDocument(rawYaml, { merge: true });
    if (doc.errors.length > 0) {
      const firstErr = doc.errors[0]?.message ?? "invalid YAML syntax";
      throw new DriverError(
        "COMPOSE_YAML_INVALID",
        "docker-compose",
        `Failed to parse Docker Compose file "${relFile}": ${firstErr}`,
        { stateName },
      );
    }

    const parsedDoc: unknown = doc.toJS();
    if (parsedDoc === null || parsedDoc === undefined) {
      continue;
    }
    if (!isPlainRecord(parsedDoc)) {
      throw new DriverError(
        "COMPOSE_YAML_INVALID",
        "docker-compose",
        `Docker Compose file "${relFile}" must have a YAML mapping at its root`,
        { stateName },
      );
    }

    // 1. Inspect services
    const rawServices = parsedDoc.services;
    if (rawServices !== undefined && rawServices !== null) {
      if (!isPlainRecord(rawServices)) {
        throw new DriverError(
          "COMPOSE_YAML_INVALID",
          "docker-compose",
          `Top-level "services" in "${relFile}" must be a YAML mapping`,
          { stateName },
        );
      }

      for (const [serviceName, rawServiceDef] of Object.entries(rawServices)) {
        if (!seenServices.has(serviceName)) {
          seenServices.add(serviceName);
          serviceOrder.push(serviceName);
        }

        if (!isPlainRecord(rawServiceDef)) {
          continue;
        }

        // Check `container_name`
        if (Object.hasOwn(rawServiceDef, "container_name")) {
          const containerNameTag = getAstNodeTag(doc, ["services", serviceName, "container_name"]);
          const rawContainerName = rawServiceDef.container_name;
          if (
            containerNameTag === "!reset" ||
            rawContainerName === null ||
            rawContainerName === undefined ||
            (typeof rawContainerName === "string" && rawContainerName.trim().length === 0)
          ) {
            containerNames.delete(serviceName);
          } else {
            containerNames.set(serviceName, {
              value: String(rawContainerName).trim(),
              file: relFile,
            });
          }
        }

        // Check `ports` (Compose merges lists across files unless `!override` or `!reset` is set)
        if (Object.hasOwn(rawServiceDef, "ports")) {
          const portsTag = getAstNodeTag(doc, ["services", serviceName, "ports"]);
          if (portsTag === "!reset") {
            servicePorts.delete(serviceName);
          } else {
            const rawPorts = rawServiceDef.ports;
            const existingList =
              portsTag === "!override" ? [] : (servicePorts.get(serviceName) ?? []);
            if (Array.isArray(rawPorts)) {
              for (const entry of rawPorts) {
                const parsedPort = parseComposePortEntry(entry);
                if (parsedPort) {
                  existingList.push({ file: relFile, parsed: parsedPort });
                }
              }
            }
            servicePorts.set(serviceName, existingList);
          }
        }
      }
    }

    // 2. Inspect top-level volumes
    const rawVolumes = parsedDoc.volumes;
    if (rawVolumes !== undefined && rawVolumes !== null) {
      if (!isPlainRecord(rawVolumes)) {
        throw new DriverError(
          "COMPOSE_YAML_INVALID",
          "docker-compose",
          `Top-level "volumes" in "${relFile}" must be a YAML mapping`,
          { stateName },
        );
      }

      const volumesAst = doc.get("volumes", true);
      for (const [volName, rawVolDef] of Object.entries(rawVolumes)) {
        const current: MergedVolumeState = volumes.get(volName) ?? {
          external: false,
          file: relFile,
        };

        if (isPlainRecord(rawVolDef)) {
          if (Object.hasOwn(rawVolDef, "external")) {
            const ext = rawVolDef.external;
            if (ext === true) {
              current.external = true;
              current.file = relFile;
            } else if (isPlainRecord(ext)) {
              current.external = true;
              if (typeof ext.name === "string" && ext.name.trim().length > 0) {
                current.externalName = ext.name.trim();
              }
              current.file = relFile;
            } else if (ext === false || ext === null) {
              current.external = false;
              current.externalName = undefined;
            }
          }

          if (Object.hasOwn(rawVolDef, "name")) {
            const volNameTag = isMap(volumesAst)
              ? getAstNodeTag(doc, ["volumes", volName, "name"])
              : null;
            const rawName = rawVolDef.name;
            if (
              volNameTag === "!reset" ||
              rawName === null ||
              rawName === undefined ||
              (typeof rawName === "string" && rawName.trim().length === 0)
            ) {
              current.fixedName = undefined;
            } else {
              current.fixedName = String(rawName).trim();
              current.file = relFile;
            }
          }
        }

        volumes.set(volName, current);
      }
    }
  }

  const findings: ComposeStaticFinding[] = [];

  // Finding 1: Hardcoded `container_name` -> always error
  for (const serviceName of serviceOrder) {
    const cn = containerNames.get(serviceName);
    if (!cn) {
      continue;
    }
    findings.push({
      id: "HARDCODED_CONTAINER_NAME",
      severity: "error",
      file: cn.file,
      service: serviceName,
      message: `Service "${serviceName}" in "${cn.file}" defines hardcoded container_name "${cn.value}", which collides across parallel worktrees.`,
      fixHint: `Remove "container_name" from service "${serviceName}" in "${cn.file}" so Docker Compose namespaces containers by project name.`,
    });
  }

  // Finding 2: Unmanaged hardcoded host ports -> warning
  for (const serviceName of serviceOrder) {
    const entries = servicePorts.get(serviceName);
    if (!entries || entries.length === 0) {
      continue;
    }

    const managedMappings = config.services[serviceName]?.ports ?? [];
    const managedContainerPorts = new Set(managedMappings.map((m) => m.container));
    const seenUnmanagedKeys = new Set<string>();

    for (const entry of entries) {
      if (!entry.parsed.hasHostPort) {
        continue;
      }
      if (
        entry.parsed.containerPort !== undefined &&
        managedContainerPorts.has(entry.parsed.containerPort)
      ) {
        continue;
      }

      const dedupeKey = `${entry.file}\0${entry.parsed.raw}`;
      if (seenUnmanagedKeys.has(dedupeKey)) {
        continue;
      }
      seenUnmanagedKeys.add(dedupeKey);

      findings.push({
        id: "UNMANAGED_HOST_PORT",
        severity: "warning",
        file: entry.file,
        service: serviceName,
        message: `Service "${serviceName}" in "${entry.file}" publishes unmanaged host port "${entry.parsed.raw}", which may collide across parallel worktrees.`,
        fixHint: buildUnmanagedPortFixHint(stateName, serviceName, entry.parsed),
      });
    }
  }

  // Finding 3: External or fixed-name volumes -> governed by `volumes.external_policy`
  if (config.volumes.external_policy !== "allow") {
    const volumeSeverity: ComposeFindingSeverity =
      config.volumes.external_policy === "error" ? "error" : "warning";

    for (const [volName, volInfo] of volumes.entries()) {
      if (!volInfo.external && !volInfo.fixedName) {
        continue;
      }

      const reasons: string[] = [];
      if (volInfo.external) {
        reasons.push(
          volInfo.externalName ? `external (name: "${volInfo.externalName}")` : "external: true",
        );
      }
      if (volInfo.fixedName) {
        reasons.push(`fixed name "${volInfo.fixedName}"`);
      }

      findings.push({
        id: "EXTERNAL_OR_FIXED_VOLUME",
        severity: volumeSeverity,
        file: volInfo.file,
        message: `Top-level volume "${volName}" in "${volInfo.file}" uses ${reasons.join(" and ")}, which shares state across parallel worktrees.`,
        fixHint: `Remove "external" and fixed "name" from volume "${volName}" in "${volInfo.file}" to keep volumes project-scoped, or set state.${stateName}.volumes.external_policy = "allow" if sharing is intentional.`,
      });
    }
  }

  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warning");

  return {
    findings,
    errors,
    warnings,
    serviceNames: serviceOrder,
    resolvedComposeFiles,
    resolvedOverrideFile,
  };
}

/**
 * Formats a static finding as a concise human-readable diagnostic string.
 */
export function formatComposeFinding(finding: ComposeStaticFinding): string {
  const scope = finding.service ? `${finding.file} (service: ${finding.service})` : finding.file;
  const header = `[${finding.severity.toUpperCase()}][${finding.id}] ${scope}: ${finding.message}`;
  return finding.fixHint ? `${header}\n${finding.fixHint}` : header;
}
