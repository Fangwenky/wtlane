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
  | "EXTERNAL_OR_FIXED_VOLUME"
  | "EXTERNAL_NETWORK_SHARED"
  | "HARDCODED_SUBNET";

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

export interface NormalizedComposePort extends ParsedComposePort {
  readonly syntax: "short" | "long";
  readonly hostIp?: string;
  readonly hostPortStart?: number;
  readonly hostPortEnd?: number;
  readonly containerPortStart?: number;
  readonly containerPortEnd?: number;
  readonly protocol?: string;
  readonly mode?: string;
  readonly appProtocol?: string;
  readonly extraLongFields?: Readonly<Record<string, unknown>>;
}

export interface ComposeVersionLike {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly raw: string;
}

export type ComposeConfigFlattenRunner = (
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface ComposeAnalysisResult {
  readonly findings: readonly ComposeStaticFinding[];
  readonly errors: readonly ComposeStaticFinding[];
  readonly warnings: readonly ComposeStaticFinding[];
  readonly serviceNames: readonly string[];
  readonly resolvedComposeFiles: readonly string[];
  readonly resolvedOverrideFile: string;
  readonly containerNames: Readonly<Record<string, string>>;
  readonly serviceReplicas: Readonly<Record<string, number>>;
  readonly serviceProfiles?: Readonly<Record<string, readonly string[]>>;
  readonly serviceNetworks: Readonly<Record<string, readonly string[]>>;
  readonly externalNetworks: readonly string[];
  readonly managedNamedVolumes: readonly string[];
  readonly servicePorts: Readonly<Record<string, readonly NormalizedComposePort[]>>;
  readonly hasExtendsOrInclude: boolean;
  readonly usedFlattenedConfig: boolean;
  readonly flattenedConfigJson?: string;
}

export interface AnalyzeComposeFilesInput {
  readonly worktreePath: string;
  readonly stateName: string;
  readonly config: DockerComposeStateConfig;
  readonly artifactStorage?: ArtifactStorage;
  readonly workspaceArtifactDir?: string;
  /** Detected Docker Compose version; when provided, auto-resettable `container_name` is downgraded to warning. */
  readonly composeVersion?: ComposeVersionLike;
  /** Explicitly indicates auto-reset of `container_name` is supported (downgrades to warning). */
  readonly allowAutoResetContainerName?: boolean;
  /** Optional runner used to execute `docker compose -f ... config --format json` when `extends` or `include` is detected. */
  readonly configRunner?: ComposeConfigFlattenRunner;
  /** Sanitized host env for `docker compose config --format json`. */
  readonly env?: NodeJS.ProcessEnv;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function supportsResetTag(version: ComposeVersionLike): boolean {
  if (version.major > 2) {
    return true;
  }
  if (version.major < 2) {
    return false;
  }
  if (version.minor > 24) {
    return true;
  }
  if (version.minor < 24) {
    return false;
  }
  return version.patch >= 4;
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

function parsePortRangeSpec(
  spec: string,
): { readonly start: number; readonly end: number } | undefined {
  const trimmed = spec.trim();
  const single = parsePositivePortNumber(trimmed);
  if (single !== undefined) {
    return { start: single, end: single };
  }
  const rangeMatch = /^(\d+)-(\d+)$/.exec(trimmed);
  if (!rangeMatch) {
    return undefined;
  }
  const start = parsePositivePortNumber(rangeMatch[1] ?? "");
  const end = parsePositivePortNumber(rangeMatch[2] ?? "");
  if (start === undefined || end === undefined || start > end) {
    return undefined;
  }
  return { start, end };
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

const KNOWN_LONG_PORT_KEYS = new Set([
  "target",
  "published",
  "host_ip",
  "protocol",
  "mode",
  "app_protocol",
]);

/**
 * Parses a single Docker Compose `ports` entry (short string, number, or long
 * object syntax) with full fidelity, preserving IP, ranges, protocol, mode,
 * app_protocol, and interpolation expressions.
 */
export function normalizeComposePortEntry(entry: unknown): NormalizedComposePort | null {
  if (typeof entry === "number" && Number.isInteger(entry) && entry >= 1 && entry <= 65535) {
    return {
      syntax: "short",
      raw: String(entry),
      hasHostPort: false,
      containerPort: entry,
      containerPortStart: entry,
      containerPortEnd: entry,
      containerSpec: String(entry),
    };
  }

  if (typeof entry === "string") {
    const raw = entry.trim();
    if (raw.length === 0) {
      return null;
    }

    // Extract optional `/tcp`, `/udp`, `/sctp` protocol suffix.
    let withoutProto = raw;
    let protocol: string | undefined;
    const protoMatch = /\/([a-z0-9]+)$/i.exec(raw);
    if (protoMatch?.[1]) {
      protocol = protoMatch[1].toLowerCase();
      withoutProto = raw.slice(0, protoMatch.index);
    }

    // Handle bracketed IPv6 host IP prefix such as `[::1]:5432:5432`.
    let remainder = withoutProto;
    let hostIp: string | undefined;
    let hasBracketedHost = false;
    if (remainder.startsWith("[")) {
      const closeBracket = remainder.indexOf("]");
      if (closeBracket !== -1 && remainder[closeBracket + 1] === ":") {
        hasBracketedHost = true;
        hostIp = remainder.slice(1, closeBracket).trim();
        remainder = remainder.slice(closeBracket + 2);
      }
    }

    const segments = splitPortSpecOutsideEnvBraces(remainder);

    if (segments.length === 1 && !hasBracketedHost) {
      // Container port only (e.g. "5432", "5432/tcp", "5432-5435") — no host binding.
      const containerSpec = segments[0]?.trim() ?? "";
      const cRange = parsePortRangeSpec(containerSpec);
      return {
        syntax: "short",
        raw,
        hasHostPort: false,
        containerPort: cRange && cRange.start === cRange.end ? cRange.start : undefined,
        ...(cRange ? { containerPortStart: cRange.start, containerPortEnd: cRange.end } : {}),
        containerSpec,
        ...(protocol ? { protocol } : {}),
      };
    }

    let hostPortSegment = "";
    let containerSpec = "";
    if (segments.length === 2) {
      hostPortSegment = segments[0]?.trim() ?? "";
      containerSpec = segments[1]?.trim() ?? "";
    } else if (segments.length >= 3) {
      // `<host_ip>:<host_port>:<container_port>`
      if (!hasBracketedHost) {
        const ipPart = segments
          .slice(0, segments.length - 2)
          .join(":")
          .trim();
        if (ipPart.length > 0) {
          hostIp = ipPart;
        }
      }
      hostPortSegment = segments[segments.length - 2]?.trim() ?? "";
      containerSpec = segments[segments.length - 1]?.trim() ?? "";
    } else {
      return null;
    }

    const hasHostPort = !isDynamicHostPort(hostPortSegment);
    const hRange = hasHostPort ? parsePortRangeSpec(hostPortSegment) : undefined;
    const cRange = parsePortRangeSpec(containerSpec);

    return {
      syntax: "short",
      raw,
      hasHostPort,
      ...(hostIp ? { hostIp } : {}),
      ...(hasHostPort ? { hostPort: hostPortSegment } : {}),
      ...(hRange ? { hostPortStart: hRange.start, hostPortEnd: hRange.end } : {}),
      containerPort: cRange && cRange.start === cRange.end ? cRange.start : undefined,
      ...(cRange ? { containerPortStart: cRange.start, containerPortEnd: cRange.end } : {}),
      containerSpec,
      ...(protocol ? { protocol } : {}),
    };
  }

  if (isPlainRecord(entry)) {
    const rawPublished = entry.published;
    const publishedStr =
      rawPublished === undefined || rawPublished === null ? "" : String(rawPublished).trim();
    const rawTarget = entry.target;
    const targetStr = rawTarget === undefined || rawTarget === null ? "" : String(rawTarget).trim();
    const cRange =
      typeof rawTarget === "number" &&
      Number.isInteger(rawTarget) &&
      rawTarget >= 1 &&
      rawTarget <= 65535
        ? { start: rawTarget, end: rawTarget }
        : parsePortRangeSpec(targetStr);

    const hasHostPort = !isDynamicHostPort(publishedStr);
    const hRange = hasHostPort ? parsePortRangeSpec(publishedStr) : undefined;
    const hostIp =
      typeof entry.host_ip === "string" && entry.host_ip.trim().length > 0
        ? entry.host_ip.trim()
        : undefined;
    const protocol =
      typeof entry.protocol === "string" && entry.protocol.trim().length > 0
        ? entry.protocol.trim().toLowerCase()
        : undefined;
    const mode =
      typeof entry.mode === "string" && entry.mode.trim().length > 0
        ? entry.mode.trim()
        : undefined;
    const appProtocol =
      typeof entry.app_protocol === "string" && entry.app_protocol.trim().length > 0
        ? entry.app_protocol.trim()
        : undefined;

    const extraLongFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) {
      if (!KNOWN_LONG_PORT_KEYS.has(k) && v !== undefined) {
        extraLongFields[k] = v;
      }
    }

    const rawLabel = hasHostPort
      ? `${publishedStr}:${targetStr || "?"}`
      : targetStr || JSON.stringify(entry);

    return {
      syntax: "long",
      raw: rawLabel,
      hasHostPort,
      ...(hostIp ? { hostIp } : {}),
      ...(hasHostPort ? { hostPort: publishedStr } : {}),
      ...(hRange ? { hostPortStart: hRange.start, hostPortEnd: hRange.end } : {}),
      containerPort: cRange && cRange.start === cRange.end ? cRange.start : undefined,
      ...(cRange ? { containerPortStart: cRange.start, containerPortEnd: cRange.end } : {}),
      containerSpec: targetStr || undefined,
      ...(protocol ? { protocol } : {}),
      ...(mode ? { mode } : {}),
      ...(appProtocol ? { appProtocol } : {}),
      ...(Object.keys(extraLongFields).length > 0 ? { extraLongFields } : {}),
    };
  }

  return null;
}

/**
 * Backward-compatible wrapper returning `ParsedComposePort` (now returning full
 * `NormalizedComposePort` fields as a superset).
 */
export function parseComposePortEntry(entry: unknown): ParsedComposePort | null {
  return normalizeComposePortEntry(entry);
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
  readonly parsed: NormalizedComposePort;
}

interface MergedVolumeState {
  external: boolean;
  externalName?: string;
  fixedName?: string;
  file: string;
}

interface MergedNetworkState {
  external: boolean;
  externalName?: string;
  subnets: string[];
  file: string;
}

interface HardcodedIpFinding {
  readonly service: string;
  readonly network: string;
  readonly address: string;
  readonly file: string;
}

function extractServiceNetworkNames(rawNetworks: unknown): string[] {
  if (Array.isArray(rawNetworks)) {
    return rawNetworks
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  }
  if (isPlainRecord(rawNetworks)) {
    return Object.keys(rawNetworks);
  }
  return [];
}

function extractServiceReplicas(rawServiceDef: Record<string, unknown>): number | undefined {
  const deploy = rawServiceDef.deploy;
  if (isPlainRecord(deploy)) {
    const raw = deploy.replicas;
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
      return raw;
    }
    if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
      return Number.parseInt(raw.trim(), 10);
    }
  }
  const scale = rawServiceDef.scale;
  if (typeof scale === "number" && Number.isInteger(scale) && scale >= 0) {
    return scale;
  }
  return undefined;
}

interface ParsedComposeModel {
  readonly serviceOrder: string[];
  readonly containerNames: Map<string, MergedContainerName>;
  readonly serviceReplicas: Map<string, number>;
  readonly serviceProfiles: Map<string, readonly string[]>;
  readonly serviceNetworks: Map<string, string[]>;
  readonly servicePorts: Map<string, MergedPortEntry[]>;
  readonly volumes: Map<string, MergedVolumeState>;
  readonly networks: Map<string, MergedNetworkState>;
  readonly hardcodedIps: HardcodedIpFinding[];
  hasExtendsOrInclude: boolean;
}

function createEmptyComposeModel(): ParsedComposeModel {
  return {
    serviceOrder: [],
    containerNames: new Map(),
    serviceReplicas: new Map(),
    serviceProfiles: new Map(),
    serviceNetworks: new Map(),
    servicePorts: new Map(),
    volumes: new Map(),
    networks: new Map(),
    hardcodedIps: [],
    hasExtendsOrInclude: false,
  };
}

function ingestComposeRecord(params: {
  readonly parsedDoc: Record<string, unknown>;
  readonly relFile: string;
  readonly doc?: ReturnType<typeof parseDocument>;
  readonly stateName: string;
  readonly model: ParsedComposeModel;
  readonly isFlattenedConfig?: boolean;
  readonly staticFixedVolumeNames?: ReadonlySet<string>;
}): void {
  const { parsedDoc, relFile, doc, stateName, model, isFlattenedConfig, staticFixedVolumeNames } =
    params;
  const flatProjectName =
    isFlattenedConfig && typeof parsedDoc.name === "string" && parsedDoc.name.trim().length > 0
      ? parsedDoc.name.trim()
      : undefined;
  const seenServices = new Set(model.serviceOrder);

  if (
    Object.hasOwn(parsedDoc, "include") &&
    parsedDoc.include !== undefined &&
    parsedDoc.include !== null
  ) {
    model.hasExtendsOrInclude = true;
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
        model.serviceOrder.push(serviceName);
      }

      if (!isPlainRecord(rawServiceDef)) {
        continue;
      }

      if (
        Object.hasOwn(rawServiceDef, "extends") &&
        rawServiceDef.extends !== undefined &&
        rawServiceDef.extends !== null
      ) {
        model.hasExtendsOrInclude = true;
      }

      const replicas = extractServiceReplicas(rawServiceDef);
      if (replicas !== undefined) {
        model.serviceReplicas.set(serviceName, replicas);
      }

      if (Array.isArray(rawServiceDef.profiles)) {
        const profiles = rawServiceDef.profiles
          .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          .map((p) => p.trim());
        model.serviceProfiles.set(serviceName, profiles);
      }

      // Check `container_name`
      if (Object.hasOwn(rawServiceDef, "container_name")) {
        const containerNameTag = doc
          ? getAstNodeTag(doc, ["services", serviceName, "container_name"])
          : null;
        const rawContainerName = rawServiceDef.container_name;
        if (
          containerNameTag === "!reset" ||
          rawContainerName === null ||
          rawContainerName === undefined ||
          (typeof rawContainerName === "string" && rawContainerName.trim().length === 0)
        ) {
          model.containerNames.delete(serviceName);
        } else {
          model.containerNames.set(serviceName, {
            value: String(rawContainerName).trim(),
            file: relFile,
          });
        }
      }

      // Check `networks` on service (and hardcoded ipv4_address / ipv6_address)
      if (
        Object.hasOwn(rawServiceDef, "networks") &&
        rawServiceDef.networks !== undefined &&
        rawServiceDef.networks !== null
      ) {
        const svcNets = extractServiceNetworkNames(rawServiceDef.networks);
        if (svcNets.length > 0) {
          const existingNets = new Set(model.serviceNetworks.get(serviceName) ?? []);
          for (const net of svcNets) {
            existingNets.add(net);
          }
          model.serviceNetworks.set(serviceName, Array.from(existingNets));
        }

        if (isPlainRecord(rawServiceDef.networks)) {
          for (const [netName, netConfig] of Object.entries(rawServiceDef.networks)) {
            if (!isPlainRecord(netConfig)) {
              continue;
            }
            if (
              typeof netConfig.ipv4_address === "string" &&
              netConfig.ipv4_address.trim().length > 0
            ) {
              model.hardcodedIps.push({
                service: serviceName,
                network: netName,
                address: netConfig.ipv4_address.trim(),
                file: relFile,
              });
            }
            if (
              typeof netConfig.ipv6_address === "string" &&
              netConfig.ipv6_address.trim().length > 0
            ) {
              model.hardcodedIps.push({
                service: serviceName,
                network: netName,
                address: netConfig.ipv6_address.trim(),
                file: relFile,
              });
            }
          }
        }
      }

      // Check `ports` (Compose merges lists across files unless `!override` or `!reset` is set)
      if (Object.hasOwn(rawServiceDef, "ports")) {
        const portsTag = doc ? getAstNodeTag(doc, ["services", serviceName, "ports"]) : null;
        if (portsTag === "!reset") {
          model.servicePorts.delete(serviceName);
        } else {
          const rawPorts = rawServiceDef.ports;
          const existingList =
            portsTag === "!override" ? [] : (model.servicePorts.get(serviceName) ?? []);
          if (Array.isArray(rawPorts)) {
            for (const entry of rawPorts) {
              const parsedPort = normalizeComposePortEntry(entry);
              if (parsedPort) {
                existingList.push({ file: relFile, parsed: parsedPort });
              }
            }
          }
          model.servicePorts.set(serviceName, existingList);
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

    const volumesAst = doc ? doc.get("volumes", true) : undefined;
    for (const [volName, rawVolDef] of Object.entries(rawVolumes)) {
      const current: MergedVolumeState = model.volumes.get(volName) ?? {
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
          const volNameTag =
            doc && isMap(volumesAst) ? getAstNodeTag(doc, ["volumes", volName, "name"]) : null;
          const rawName = rawVolDef.name;
          const trimmedName =
            rawName === null || rawName === undefined ? "" : String(rawName).trim();
          const isComposeSynthesizedProjectVolumeName =
            Boolean(isFlattenedConfig && flatProjectName) &&
            trimmedName === `${flatProjectName}_${volName}` &&
            !staticFixedVolumeNames?.has(volName);

          if (
            volNameTag === "!reset" ||
            trimmedName.length === 0 ||
            isComposeSynthesizedProjectVolumeName
          ) {
            current.fixedName = undefined;
          } else {
            current.fixedName = trimmedName;
            current.file = relFile;
          }
        }
      }

      model.volumes.set(volName, current);
    }
  }

  // 3. Inspect top-level networks (external networks & hardcoded ipam subnets)
  const rawNetworks = parsedDoc.networks;
  if (rawNetworks !== undefined && rawNetworks !== null) {
    if (!isPlainRecord(rawNetworks)) {
      throw new DriverError(
        "COMPOSE_YAML_INVALID",
        "docker-compose",
        `Top-level "networks" in "${relFile}" must be a YAML mapping`,
        { stateName },
      );
    }

    for (const [netName, rawNetDef] of Object.entries(rawNetworks)) {
      const current: MergedNetworkState = model.networks.get(netName) ?? {
        external: false,
        subnets: [],
        file: relFile,
      };

      if (isPlainRecord(rawNetDef)) {
        if (Object.hasOwn(rawNetDef, "external")) {
          const ext = rawNetDef.external;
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

        const ipam = rawNetDef.ipam;
        if (isPlainRecord(ipam) && Array.isArray(ipam.config)) {
          for (const cfgEntry of ipam.config) {
            if (isPlainRecord(cfgEntry) && typeof cfgEntry.subnet === "string") {
              const subnet = cfgEntry.subnet.trim();
              if (subnet.length > 0 && !current.subnets.includes(subnet)) {
                current.subnets.push(subnet);
                current.file = relFile;
              }
            }
          }
        }
      }

      model.networks.set(netName, current);
    }
  }
}

/**
 * Statically analyzes one or more Docker Compose YAML files (supporting
 * multi-file merged semantics, and optional `docker compose config --format json`
 * flattening when `extends` or `include` is used) for isolation hazards:
 * 1. Hardcoded `container_name` (downgraded to informational warning when auto-resettable)
 * 2. Unmanaged hardcoded host port bindings (warning + wtlane.toml snippet)
 * 3. External or fixed-name top-level volumes (governed by `volumes.external_policy`)
 * 4. External shared networks (`EXTERNAL_NETWORK_SHARED`)
 * 5. Hardcoded IPAM subnets or static container IPs (`HARDCODED_SUBNET`)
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

  let model = createEmptyComposeModel();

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

    ingestComposeRecord({ parsedDoc, relFile, doc, stateName, model });
  }

  // When `extends` or `include` is detected and a runner is available, prefer
  // `docker compose -f ... config --format json` for the authoritative flattened model.
  let usedFlattenedConfig = false;
  let flattenedConfigJson: string | undefined;
  if (model.hasExtendsOrInclude && input.configRunner) {
    const configArgs: string[] = ["compose"];
    for (const absFile of resolvedComposeFiles) {
      configArgs.push("-f", absFile);
    }
    for (const profile of config.profiles) {
      configArgs.push("--profile", profile);
    }
    configArgs.push("config", "--format", "json");

    try {
      const flattenedRes = await input.configRunner("docker", configArgs, {
        cwd: worktreePath,
        ...(input.env ? { env: input.env } : {}),
        timeoutMs: 30_000,
      });
      const parsedFlat: unknown = JSON.parse(flattenedRes.stdout);
      if (isPlainRecord(parsedFlat)) {
        const staticFixedVolumeNames = new Set<string>();
        for (const [volName, volInfo] of model.volumes.entries()) {
          if (volInfo.fixedName) {
            staticFixedVolumeNames.add(volName);
          }
        }
        const flatModel = createEmptyComposeModel();
        flatModel.hasExtendsOrInclude = true;
        ingestComposeRecord({
          parsedDoc: parsedFlat,
          relFile: config.compose_files[0] ?? "docker-compose.yml",
          stateName,
          model: flatModel,
          isFlattenedConfig: true,
          staticFixedVolumeNames,
        });
        model = flatModel;
        usedFlattenedConfig = true;
        flattenedConfigJson = JSON.stringify(parsedFlat);
      }
    } catch {
      // Gracefully fall back to static YAML model if `docker compose config` fails.
    }
  }

  const findings: ComposeStaticFinding[] = [];
  const autoResetEnabled = Boolean(input.composeVersion || input.allowAutoResetContainerName);
  const canUseResetTag = input.composeVersion ? supportsResetTag(input.composeVersion) : true;

  // Finding 1: Hardcoded `container_name`
  for (const serviceName of model.serviceOrder) {
    const cn = model.containerNames.get(serviceName);
    if (!cn) {
      continue;
    }
    const replicas = model.serviceReplicas.get(serviceName) ?? 1;
    const canAutoResolve = autoResetEnabled && (canUseResetTag || replicas <= 1);

    if (canAutoResolve) {
      const strategyDesc = canUseResetTag
        ? 'auto-resetting via "container_name: !reset null"'
        : `falling back to scalar override "<project>-${serviceName}" (upgrade Docker Compose to >= 2.24.4 for "!reset null")`;
      findings.push({
        id: "HARDCODED_CONTAINER_NAME",
        severity: "warning",
        file: cn.file,
        service: serviceName,
        message: `Service "${serviceName}" in "${cn.file}" defines hardcoded container_name "${cn.value}"; wtlane is ${strategyDesc}.`,
        fixHint: canUseResetTag
          ? `Optional: remove "container_name" from "${cn.file}" so Docker Compose natively namespaces containers.`
          : "Upgrade Docker Compose to >= 2.24.4 to enable native `container_name: !reset null`.",
      });
    } else {
      findings.push({
        id: "HARDCODED_CONTAINER_NAME",
        severity: "error",
        file: cn.file,
        service: serviceName,
        message:
          autoResetEnabled && replicas > 1
            ? `Service "${serviceName}" in "${cn.file}" defines hardcoded container_name "${cn.value}" with deploy.replicas=${replicas} on Docker Compose < 2.24.4, which cannot be safely scalar-overridden.`
            : `Service "${serviceName}" in "${cn.file}" defines hardcoded container_name "${cn.value}", which collides across parallel worktrees.`,
        fixHint: `Remove "container_name" from service "${serviceName}" in "${cn.file}" so Docker Compose namespaces containers by project name.`,
      });
    }
  }

  // Finding 2: Unmanaged hardcoded host ports -> warning
  for (const serviceName of model.serviceOrder) {
    const entries = model.servicePorts.get(serviceName);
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

    for (const [volName, volInfo] of model.volumes.entries()) {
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

  // Finding 4: External shared networks -> warning
  const externalNetworks: string[] = [];
  for (const [netName, netInfo] of model.networks.entries()) {
    if (netInfo.external) {
      externalNetworks.push(netName);
      const label = netInfo.externalName ? `${netName} (name: "${netInfo.externalName}")` : netName;
      findings.push({
        id: "EXTERNAL_NETWORK_SHARED",
        severity: "warning",
        file: netInfo.file,
        message: `Top-level network "${label}" in "${netInfo.file}" is marked external: true and will be shared across parallel worktrees.`,
        fixHint: `Use a project-scoped (non-external) network in "${netInfo.file}" for full network isolation between worktrees.`,
      });
    }

    // Finding 5a: Hardcoded IPAM subnet -> warning
    for (const subnet of netInfo.subnets) {
      findings.push({
        id: "HARDCODED_SUBNET",
        severity: "warning",
        file: netInfo.file,
        message: `Top-level network "${netName}" in "${netInfo.file}" declares hardcoded IPAM subnet "${subnet}", which can collide across parallel worktrees.`,
        fixHint: `Remove static ipam.config.subnet from network "${netName}" so Docker allocates a non-overlapping subnet per worktree.`,
      });
    }
  }

  // Finding 5b: Hardcoded static container IP (`ipv4_address` / `ipv6_address`) -> warning
  for (const ipFinding of model.hardcodedIps) {
    findings.push({
      id: "HARDCODED_SUBNET",
      severity: "warning",
      file: ipFinding.file,
      service: ipFinding.service,
      message: `Service "${ipFinding.service}" on network "${ipFinding.network}" in "${ipFinding.file}" assigns static IP "${ipFinding.address}", which may collide across parallel worktrees.`,
      fixHint: `Remove hardcoded ipv4_address/ipv6_address from service "${ipFinding.service}" and rely on Compose DNS service names.`,
    });
  }

  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warning");

  const containerNamesObj: Record<string, string> = {};
  for (const [svc, cn] of model.containerNames.entries()) {
    containerNamesObj[svc] = cn.value;
  }

  const serviceReplicasObj: Record<string, number> = {};
  for (const [svc, rep] of model.serviceReplicas.entries()) {
    serviceReplicasObj[svc] = rep;
  }

  const serviceProfilesObj: Record<string, readonly string[]> = {};
  for (const [svc, profs] of model.serviceProfiles.entries()) {
    serviceProfilesObj[svc] = profs;
  }

  const serviceNetworksObj: Record<string, readonly string[]> = {};
  for (const [svc, nets] of model.serviceNetworks.entries()) {
    serviceNetworksObj[svc] = nets;
  }

  const servicePortsObj: Record<string, readonly NormalizedComposePort[]> = {};
  for (const [svc, entries] of model.servicePorts.entries()) {
    servicePortsObj[svc] = entries.map((e) => e.parsed);
  }

  const managedNamedVolumes: string[] = [];
  for (const [volName, volInfo] of model.volumes.entries()) {
    if (!volInfo.external && !volInfo.fixedName) {
      managedNamedVolumes.push(volName);
    }
  }

  return {
    findings,
    errors,
    warnings,
    serviceNames: model.serviceOrder,
    resolvedComposeFiles,
    resolvedOverrideFile,
    containerNames: containerNamesObj,
    serviceReplicas: serviceReplicasObj,
    serviceProfiles: serviceProfilesObj,
    serviceNetworks: serviceNetworksObj,
    externalNetworks,
    managedNamedVolumes,
    servicePorts: servicePortsObj,
    hasExtendsOrInclude: model.hasExtendsOrInclude,
    usedFlattenedConfig,
    ...(flattenedConfigJson !== undefined ? { flattenedConfigJson } : {}),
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
