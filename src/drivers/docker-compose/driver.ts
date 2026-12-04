import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { WTLANE_DB_PREFIX } from "../../config/constants.js";
import type { DockerComposeStateConfig } from "../../config/schema.js";
import type { ResourceMetadata } from "../../core/registry-schema.js";
import { DriverError, formatSanitizedError } from "../errors.js";
import type {
  DockerComposeResourceMeta,
  DriverContext,
  DriverHealthStatus,
  DriverProvisionResult,
  DriverTeardownResult,
  StateDriver,
  StateTemplateValue,
} from "../types.js";
import {
  analyzeComposeFiles,
  assertSafeComposePathChars,
  buildStateDirComposeOverrideFilename,
  formatComposeFinding,
  resolveSafeComposePath,
  resolveSafeComposePathInAllowedRoots,
} from "./analyzer.js";
import {
  cleanupComposeOverrideFile,
  DEFAULT_COMPOSE_BIND_HOST,
  type ResolvedComposePortOverride,
  writeComposeOverrideFile,
} from "./override-generator.js";

const execFileAsync = promisify(execFile);

export const COMPOSE_MIN_VERSION = "2.20.0" as const;
export const COMPOSE_MAX_PROJECT_NAME_LENGTH = 63;
export const COMPOSE_HOST_CONTROL_ENV_VARS = [
  "COMPOSE_FILE",
  "COMPOSE_PATH_SEPARATOR",
  "COMPOSE_PROFILES",
  "COMPOSE_ENV_FILES",
] as const;

const COMPOSE_PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const COMPOSE_MANAGED_PREFIX_PATTERN = /^wtlane_[a-z0-9_-]*$/;
const COMPOSE_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const ALLOWED_PULL_POLICIES = new Set(["always", "missing", "never"]);

const ALLOWED_BOOLEAN_UP_ARGS = new Set([
  "-d",
  "--detach",
  "--wait",
  "--build",
  "--no-build",
  "--force-recreate",
  "--no-recreate",
  "--remove-orphans",
  "--quiet-pull",
  "--no-deps",
  "--timestamps",
  "--no-color",
  "--yes",
  "-y",
]);

const ALLOWED_VALUE_UP_ARGS: Readonly<
  Record<
    string,
    {
      readonly label: string;
      readonly allowEquals: boolean;
      readonly validate: (v: string) => boolean;
    }
  >
> = {
  "--wait-timeout": {
    label: "positive integer",
    allowEquals: true,
    validate: (v) => POSITIVE_INT_PATTERN.test(v),
  },
  "--pull": {
    label: 'one of "always", "missing", or "never"',
    allowEquals: true,
    validate: (v) => ALLOWED_PULL_POLICIES.has(v),
  },
  "--timeout": {
    label: "non-negative integer",
    allowEquals: true,
    validate: (v) => NON_NEGATIVE_INT_PATTERN.test(v),
  },
  "-t": {
    label: "non-negative integer",
    allowEquals: false,
    validate: (v) => NON_NEGATIVE_INT_PATTERN.test(v),
  },
};

export interface ComposeExecOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface ComposeExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type ComposeCommandRunner = (
  command: string,
  args: readonly string[],
  options?: ComposeExecOptions,
) => Promise<ComposeExecResult>;

export interface DockerComposeDriverOptions {
  readonly runner?: ComposeCommandRunner;
}

export interface ComposeSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly raw: string;
}

export interface ComposeContainerStatus {
  readonly name: string;
  readonly service: string;
  readonly state: string;
  readonly health: string;
  readonly oneOff: boolean;
}

async function defaultComposeRunner(
  command: string,
  args: readonly string[],
  options: ComposeExecOptions = {},
): Promise<ComposeExecResult> {
  const result = await execFileAsync(command, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    await access(dirPath);
    return true;
  } catch {
    return false;
  }
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Parses `docker compose version --short` output such as `v2.29.1`,
 * `2.24.5-desktop.1`, `2.20.0`, or `v5.0.0`.
 */
export function parseComposeVersion(raw: string): ComposeSemver | null {
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";

  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/i.exec(firstLine);
  if (!match) {
    return null;
  }

  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) {
    return null;
  }

  return { major, minor, patch, raw: firstLine };
}

export function isComposeVersionSupported(version: ComposeSemver): boolean {
  return version.major > 2 || (version.major === 2 && version.minor >= 20);
}

/**
 * Verifies that Docker Compose v2.20.0+ (required for `!override` support) is
 * installed and executable.
 */
export async function assertDockerComposeVersion(
  runner: ComposeCommandRunner,
  env: NodeJS.ProcessEnv,
  stateName?: string,
): Promise<ComposeSemver> {
  let output: ComposeExecResult;
  try {
    output = await runner("docker", ["compose", "version", "--short"], {
      env,
      timeoutMs: 15_000,
    });
  } catch (error) {
    throw new DriverError(
      "COMPOSE_VERSION_UNSUPPORTED",
      "docker-compose",
      `Docker Compose >= ${COMPOSE_MIN_VERSION} is required (for "!override" port replacement), but running "docker compose version --short" failed: ${formatSanitizedError(error)}. Install or upgrade Docker Compose v2 (>= ${COMPOSE_MIN_VERSION}).`,
      { stateName, cause: error },
    );
  }

  const parsed = parseComposeVersion(output.stdout);
  if (!parsed) {
    throw new DriverError(
      "COMPOSE_VERSION_UNSUPPORTED",
      "docker-compose",
      `Unable to parse Docker Compose version from "docker compose version --short" output: ${JSON.stringify(output.stdout.trim())}. Docker Compose >= ${COMPOSE_MIN_VERSION} is required.`,
      { stateName },
    );
  }

  if (!isComposeVersionSupported(parsed)) {
    throw new DriverError(
      "COMPOSE_VERSION_UNSUPPORTED",
      "docker-compose",
      `Detected Docker Compose ${parsed.raw}, which is older than the minimum required version ${COMPOSE_MIN_VERSION} (required for "!override" port replacement). Please upgrade Docker Compose to >= ${COMPOSE_MIN_VERSION}.`,
      { stateName },
    );
  }

  return parsed;
}

function sanitizeProjectSegment(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .replace(/_{2,}/g, "_");
}

function deriveHash4(workspaceId: string): string {
  const trimmed = workspaceId.trim().toLowerCase();
  if (/^[0-9a-f]{4}/.test(trimmed)) {
    return trimmed.slice(0, 4);
  }
  return createHash("sha256").update(workspaceId).digest("hex").slice(0, 4);
}

/**
 * Generates a normalized Docker Compose project name of the form
 * `wtlane_<proj>_<slug>_<hash4>` strictly matching `/^[a-z0-9][a-z0-9_-]*$/`,
 * starting with `wtlane_` and `project_name_prefix`, and `<= 63` characters.
 */
export function buildComposeProjectName(params: {
  readonly prefix: string;
  readonly projectName: string;
  readonly slug: string;
  readonly workspaceId: string;
  readonly stateName?: string;
}): string {
  const configuredPrefix = params.prefix.trim().toLowerCase();
  if (!COMPOSE_MANAGED_PREFIX_PATTERN.test(configuredPrefix)) {
    throw new DriverError(
      "COMPOSE_PROJECT_NAME_INVALID",
      "docker-compose",
      `Invalid Docker Compose project_name_prefix "${params.prefix}": must start with "${WTLANE_DB_PREFIX}" and contain only [a-z0-9_-]`,
      { stateName: params.stateName },
    );
  }

  const basePrefix =
    configuredPrefix.endsWith("_") || configuredPrefix.endsWith("-")
      ? configuredPrefix
      : `${configuredPrefix}_`;

  const hash4 = deriveHash4(params.workspaceId);
  const suffix = `_${hash4}`;

  const budget = COMPOSE_MAX_PROJECT_NAME_LENGTH - basePrefix.length - suffix.length;
  if (budget < 4) {
    throw new DriverError(
      "COMPOSE_PROJECT_NAME_INVALID",
      "docker-compose",
      `Docker Compose project_name_prefix "${params.prefix}" is too long (${params.prefix.length} chars); maximum prefix length is ${COMPOSE_MAX_PROJECT_NAME_LENGTH - 9}`,
      { stateName: params.stateName },
    );
  }

  const projPart = sanitizeProjectSegment(params.projectName) || "app";
  const slugPart = sanitizeProjectSegment(params.slug) || "wt";

  const includeProj =
    basePrefix === WTLANE_DB_PREFIX ||
    (!basePrefix.includes(`_${projPart}_`) && !basePrefix.includes(`_${projPart}-`));

  let middle: string;
  if (includeProj) {
    const maxProjLen = Math.max(1, Math.min(16, Math.floor(budget / 3)));
    const trimmedProj = projPart.slice(0, maxProjLen).replace(/[_-]+$/g, "") || "app";
    const remainingForSlug = budget - trimmedProj.length - 1;
    if (remainingForSlug >= 2) {
      const trimmedSlug = slugPart.slice(0, remainingForSlug).replace(/[_-]+$/g, "") || "wt";
      middle = `${trimmedProj}_${trimmedSlug}`;
    } else {
      middle = `${trimmedProj}${slugPart}`.slice(0, budget).replace(/[_-]+$/g, "");
    }
  } else {
    middle = slugPart.slice(0, budget).replace(/[_-]+$/g, "") || "wt";
  }

  const normalizedMiddle = middle.replace(/^[_-]+|[_-]+$/g, "") || "wt";
  const candidate = `${basePrefix}${normalizedMiddle}${suffix}`;

  if (
    !COMPOSE_PROJECT_NAME_PATTERN.test(candidate) ||
    !candidate.startsWith(WTLANE_DB_PREFIX) ||
    !candidate.startsWith(configuredPrefix) ||
    candidate.length > COMPOSE_MAX_PROJECT_NAME_LENGTH
  ) {
    throw new DriverError(
      "COMPOSE_PROJECT_NAME_INVALID",
      "docker-compose",
      `Generated Docker Compose project name "${candidate}" violates safety constraints`,
      { stateName: params.stateName },
    );
  }

  return candidate;
}

/**
 * Strictly validates `profiles` names to prevent CLI flag or control-character
 * injection.
 */
export function validateComposeProfiles(profiles: readonly string[], stateName?: string): void {
  for (const profile of profiles) {
    if (hasControlChars(profile) || !COMPOSE_PROFILE_PATTERN.test(profile)) {
      throw new DriverError(
        "COMPOSE_ARG_INVALID",
        "docker-compose",
        `Invalid Docker Compose profile ${JSON.stringify(profile)}: must match ${COMPOSE_PROFILE_PATTERN.toString()} without whitespace or control characters`,
        { stateName },
      );
    }
  }
}

/**
 * Enforces a strict allowlist on `up_args`, rejecting unknown flags, override
 * flags (`-p`, `-f`, `--env-file`, `--project-directory`, `--profile`, `--ansi`),
 * positional arguments, malformed values, and control characters.
 */
export function validateComposeUpArgs(upArgs: readonly string[], stateName?: string): void {
  for (let i = 0; i < upArgs.length; i += 1) {
    const arg = upArgs[i];
    if (arg === undefined || arg.length === 0) {
      throw new DriverError(
        "COMPOSE_ARG_INVALID",
        "docker-compose",
        "Docker Compose up_args must not contain empty arguments",
        { stateName },
      );
    }
    if (hasControlChars(arg)) {
      throw new DriverError(
        "COMPOSE_ARG_INVALID",
        "docker-compose",
        `Docker Compose up_args entry ${JSON.stringify(arg)} contains forbidden control characters`,
        { stateName },
      );
    }

    if (ALLOWED_BOOLEAN_UP_ARGS.has(arg)) {
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const flagName = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      const spec = ALLOWED_VALUE_UP_ARGS[flagName];
      if (!spec?.allowEquals) {
        throw new DriverError(
          "COMPOSE_ARG_INVALID",
          "docker-compose",
          `Disallowed Docker Compose up_args option ${JSON.stringify(arg)}`,
          { stateName },
        );
      }
      if (!spec.validate(value)) {
        throw new DriverError(
          "COMPOSE_ARG_INVALID",
          "docker-compose",
          `Invalid value for ${flagName} in up_args (${JSON.stringify(value)}): expected ${spec.label}`,
          { stateName },
        );
      }
      continue;
    }

    const valueSpec = ALLOWED_VALUE_UP_ARGS[arg];
    if (valueSpec) {
      const nextVal = upArgs[i + 1];
      if (nextVal === undefined) {
        throw new DriverError(
          "COMPOSE_ARG_INVALID",
          "docker-compose",
          `Docker Compose up_args option "${arg}" requires a value (${valueSpec.label})`,
          { stateName },
        );
      }
      if (hasControlChars(nextVal) || !valueSpec.validate(nextVal)) {
        throw new DriverError(
          "COMPOSE_ARG_INVALID",
          "docker-compose",
          `Invalid value for "${arg}" in up_args (${JSON.stringify(nextVal)}): expected ${valueSpec.label}`,
          { stateName },
        );
      }
      i += 1;
      continue;
    }

    throw new DriverError(
      "COMPOSE_ARG_INVALID",
      "docker-compose",
      `Disallowed Docker Compose up_args entry ${JSON.stringify(arg)}. Only safe operational flags (-d/--detach, --wait, --wait-timeout, --build, --no-build, --pull, --force-recreate, --no-recreate, --remove-orphans, --quiet-pull, --no-deps, --timeout/-t, --timestamps, --no-color, --yes/-y) are permitted.`,
      { stateName },
    );
  }
}

function validateBindHost(bindHost: string | undefined, stateName?: string): string {
  if (bindHost === undefined) {
    return DEFAULT_COMPOSE_BIND_HOST;
  }
  const trimmed = bindHost.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed) || /\s/.test(trimmed)) {
    throw new DriverError(
      "DRIVER_CONFIG_INVALID",
      "docker-compose",
      `Invalid bind_host ${JSON.stringify(bindHost)} in Docker Compose state "${stateName ?? "compose"}"`,
      { stateName },
    );
  }
  return trimmed;
}

function ensureDetachUpArgs(upArgs: readonly string[]): string[] {
  const hasDetach = upArgs.some((arg) => arg === "-d" || arg === "--detach");
  return hasDetach ? [...upArgs] : ["-d", ...upArgs];
}

/**
 * Strips host Docker Compose control environment variables (`COMPOSE_FILE`,
 * `COMPOSE_PATH_SEPARATOR`, `COMPOSE_PROFILES`, `COMPOSE_ENV_FILES`) so
 * Compose file lists and profiles are strictly controlled by wtlane's explicit
 * `-f` and `--profile` arguments.
 */
export function sanitizeComposeHostEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  for (const key of COMPOSE_HOST_CONTROL_ENV_VARS) {
    delete sanitized[key];
  }
  return sanitized;
}

function buildComposeChildEnv(projectName: string, ctx: DriverContext): NodeJS.ProcessEnv {
  const wtlanePortVars: Record<string, string> = {};
  if (ctx.ports) {
    for (const [portName, portNumber] of Object.entries(ctx.ports)) {
      const normalizedKey = portName.toUpperCase().replace(/[^A-Z0-9_]+/g, "_");
      if (normalizedKey.length > 0) {
        wtlanePortVars[`WTLANE_PORT_${normalizedKey}`] = String(portNumber);
      }
    }
  }

  return sanitizeComposeHostEnv({
    ...ctx.hostEnv,
    ...ctx.baseVars,
    ...(ctx.portEnvVars ?? {}),
    ...wtlanePortVars,
    COMPOSE_PROJECT_NAME: projectName,
  });
}

async function assertProjectContainersManaged(params: {
  readonly projectName: string;
  readonly runner: ComposeCommandRunner;
  readonly env: NodeJS.ProcessEnv;
  readonly stateName?: string;
}): Promise<void> {
  const { projectName, runner, env, stateName } = params;
  const sanitizedEnv = sanitizeComposeHostEnv(env);

  let psResult: ComposeExecResult;
  try {
    psResult = await runner(
      "docker",
      [
        "ps",
        "-a",
        "--filter",
        `label=com.docker.compose.project=${projectName}`,
        "--format",
        '{{.ID}}\t{{.Names}}\t{{.Label "com.wtlane.managed"}}\t{{.Label "com.wtlane.project"}}',
      ],
      { env: sanitizedEnv, timeoutMs: 30_000 },
    );
  } catch (error) {
    throw new DriverError(
      "COMPOSE_OPERATION_FAILED",
      "docker-compose",
      `Failed to inspect containers for Docker Compose project "${projectName}" before teardown: ${formatSanitizedError(error)}`,
      { stateName, cause: error },
    );
  }

  const lines = psResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  for (const line of lines) {
    const [id = "", containerName = "", managedLabel = "", projectLabel = ""] = line.split("\t");
    if (managedLabel.trim() !== "true" || projectLabel.trim() !== projectName) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "docker-compose",
        `Refusing to tear down Docker Compose project "${projectName}": container "${containerName || id}" is not managed by wtlane (com.wtlane.managed=${JSON.stringify(managedLabel.trim())}, com.wtlane.project=${JSON.stringify(projectLabel.trim())})`,
        { stateName },
      );
    }
  }
}

/**
 * Enforces the three teardown safety guardrails before executing `docker compose down`:
 * 1. `project_name` starts with `wtlane_`, matches configured `project_name_prefix`, and matches safe identifier regex (`<= 63` chars).
 * 2. `project_name === registryMeta.project_name`.
 * 3. Every container currently belonging to `com.docker.compose.project=<project_name>` carries both `com.wtlane.managed=true` and `com.wtlane.project=<project_name>`.
 */
export async function assertComposeTeardownAllowed(params: {
  readonly projectName: string;
  readonly config?: DockerComposeStateConfig;
  readonly registryMeta: ResourceMetadata | undefined;
  readonly runner: ComposeCommandRunner;
  readonly env: NodeJS.ProcessEnv;
  readonly stateName?: string;
}): Promise<void> {
  const { projectName, config, registryMeta, runner, env, stateName } = params;

  // Guardrail 1: prefix & safe identifier validation
  if (
    !projectName?.startsWith(WTLANE_DB_PREFIX) ||
    !COMPOSE_PROJECT_NAME_PATTERN.test(projectName) ||
    projectName.length > COMPOSE_MAX_PROJECT_NAME_LENGTH
  ) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "docker-compose",
      `Refusing to tear down Docker Compose project ${JSON.stringify(projectName)}: project name must start with "${WTLANE_DB_PREFIX}", match ${COMPOSE_PROJECT_NAME_PATTERN.toString()}, and be <= ${COMPOSE_MAX_PROJECT_NAME_LENGTH} characters`,
      { stateName },
    );
  }

  if (config?.project_name_prefix) {
    const requiredPrefix = config.project_name_prefix.trim().toLowerCase();
    if (!projectName.startsWith(requiredPrefix)) {
      throw new DriverError(
        "DRIVER_GUARDRAIL_BLOCKED",
        "docker-compose",
        `Refusing to tear down Docker Compose project "${projectName}": does not match configured project_name_prefix "${requiredPrefix}"`,
        { stateName },
      );
    }
  }

  // Guardrail 2: registry metadata match
  if (!registryMeta?.project_name || registryMeta.project_name !== projectName) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "docker-compose",
      `Refusing to tear down Docker Compose project "${projectName}": does not match registered project_name ${JSON.stringify(registryMeta?.project_name ?? null)} in registry.json`,
      { stateName },
    );
  }

  // Guardrail 3: inspect all containers belonging to this project
  await assertProjectContainersManaged({
    projectName,
    runner,
    env,
    stateName,
  });
}

function readStringField(obj: Record<string, unknown>, ...keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      return val;
    }
  }
  return "";
}

function isOneOffContainerRecord(obj: Record<string, unknown>): boolean {
  for (const key of ["OneOff", "oneOff", "one_off"] as const) {
    const val = obj[key];
    if (val === true) {
      return true;
    }
    if (typeof val === "string" && val.trim().toLowerCase() === "true") {
      return true;
    }
  }

  const rawLabels = obj.Labels ?? obj.labels;
  if (typeof rawLabels === "string") {
    for (const pair of rawLabels.split(",")) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) {
        continue;
      }
      const labelKey = pair.slice(0, eqIdx).trim().toLowerCase();
      const labelVal = pair
        .slice(eqIdx + 1)
        .trim()
        .toLowerCase();
      if (labelKey === "com.docker.compose.oneoff" && labelVal === "true") {
        return true;
      }
    }
  } else if (typeof rawLabels === "object" && rawLabels !== null && !Array.isArray(rawLabels)) {
    for (const [labelKey, labelVal] of Object.entries(rawLabels as Record<string, unknown>)) {
      if (labelKey.trim().toLowerCase() === "com.docker.compose.oneoff") {
        if (labelVal === true) {
          return true;
        }
        if (typeof labelVal === "string" && labelVal.trim().toLowerCase() === "true") {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Parses `docker compose ps --format json` output, supporting both single JSON
 * arrays/objects and NDJSON (one JSON object per line, Docker Compose v2.21+).
 */
export function parseComposePsOutput(stdout: string): ComposeContainerStatus[] {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const rawItems: Record<string, unknown>[] = [];

  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          rawItems.push(item as Record<string, unknown>);
        }
      }
    }
  } else {
    // Handle single JSON object or NDJSON lines.
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 1) {
      const parsed: unknown = JSON.parse(lines[0] ?? "");
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "object" && item !== null && !Array.isArray(item)) {
            rawItems.push(item as Record<string, unknown>);
          }
        }
      } else if (typeof parsed === "object" && parsed !== null) {
        rawItems.push(parsed as Record<string, unknown>);
      }
    } else {
      for (const line of lines) {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          rawItems.push(parsed as Record<string, unknown>);
        }
      }
    }
  }

  return rawItems.map((item) => ({
    name: readStringField(item, "Name", "name", "ID", "id"),
    service: readStringField(item, "Service", "service"),
    state: readStringField(item, "State", "state").toLowerCase(),
    health: readStringField(item, "Health", "health").toLowerCase(),
    oneOff: isOneOffContainerRecord(item),
  }));
}

function buildComposeTemplateVars(params: {
  readonly projectName: string;
  readonly overrideFile: string;
  readonly config: DockerComposeStateConfig;
  readonly ports: Readonly<Record<string, number>> | undefined;
}): Record<string, StateTemplateValue> {
  const portVars: Record<string, string> = {};

  for (const [svcName, svcDef] of Object.entries(params.config.services)) {
    for (const mapping of svcDef.ports) {
      const allocated = params.ports?.[mapping.port_ref];
      if (allocated !== undefined) {
        portVars[`${svcName}_${mapping.container}`] = String(allocated);
      }
    }
    if (svcDef.ports.length === 1) {
      const single = svcDef.ports[0];
      const allocated = single ? params.ports?.[single.port_ref] : undefined;
      if (allocated !== undefined) {
        portVars[svcName] = String(allocated);
      }
    }
  }

  return {
    project_name: params.projectName,
    override_file: params.overrideFile,
    ports: portVars,
  };
}

function resolvePrimaryComposeProjectName(ctx: DriverContext): string {
  const fromBase = ctx.baseVars.COMPOSE_PROJECT_NAME?.trim();
  if (fromBase && fromBase.length > 0) {
    return fromBase;
  }
  return sanitizeProjectSegment(path.basename(ctx.primaryWorktreePath)) || "app";
}

function buildPrimaryComposeResult(
  config: DockerComposeStateConfig,
  ctx: DriverContext,
): DriverProvisionResult<DockerComposeResourceMeta> {
  const projectName = resolvePrimaryComposeProjectName(ctx);
  return {
    meta: {
      kind: "docker-compose",
      project_name: projectName,
      compose_files: [...config.compose_files],
      down_volumes: false,
    },
    templateVars: buildComposeTemplateVars({
      projectName,
      overrideFile: "",
      config,
      ports: ctx.ports,
    }),
    created: false,
  };
}

export class DockerComposeDriver
  implements StateDriver<DockerComposeStateConfig, DockerComposeResourceMeta>
{
  readonly kind = "docker-compose" as const;
  private readonly runner: ComposeCommandRunner;

  constructor(options: DockerComposeDriverOptions = {}) {
    this.runner = options.runner ?? defaultComposeRunner;
  }

  validateConfig(name: string, config: DockerComposeStateConfig): void {
    const prefix = config.project_name_prefix.trim().toLowerCase();
    if (!COMPOSE_MANAGED_PREFIX_PATTERN.test(prefix)) {
      throw new DriverError(
        "COMPOSE_PROJECT_NAME_INVALID",
        "docker-compose",
        `Docker Compose state "${name}" has invalid project_name_prefix "${config.project_name_prefix}": must start with "${WTLANE_DB_PREFIX}" and contain only [a-z0-9_-]`,
        { stateName: name },
      );
    }

    if (config.compose_files.length === 0) {
      throw new DriverError(
        "DRIVER_CONFIG_INVALID",
        "docker-compose",
        `Docker Compose state "${name}" requires at least one entry in compose_files`,
        { stateName: name },
      );
    }

    for (const relFile of config.compose_files) {
      assertSafeComposePathChars(relFile, "compose_files entry", name);
    }
    assertSafeComposePathChars(config.override_file, "override_file", name);

    validateComposeProfiles(config.profiles, name);
    validateComposeUpArgs(config.up_args, name);

    for (const [svcName, svcDef] of Object.entries(config.services)) {
      for (const mapping of svcDef.ports) {
        validateBindHost(mapping.bind_host, `${name}.${svcName}`);
      }
    }
  }

  private resolveProjectName(
    name: string,
    config: DockerComposeStateConfig,
    meta: DockerComposeResourceMeta | undefined,
    ctx: DriverContext,
  ): string {
    const requiredPrefix = config.project_name_prefix.trim().toLowerCase();
    if (
      meta?.project_name?.startsWith(WTLANE_DB_PREFIX) &&
      meta.project_name.startsWith(requiredPrefix) &&
      COMPOSE_PROJECT_NAME_PATTERN.test(meta.project_name) &&
      meta.project_name.length <= COMPOSE_MAX_PROJECT_NAME_LENGTH
    ) {
      return meta.project_name;
    }

    return buildComposeProjectName({
      prefix: config.project_name_prefix,
      projectName: ctx.projectName,
      slug: ctx.slug,
      workspaceId: ctx.workspaceId,
      stateName: name,
    });
  }

  async provision(
    name: string,
    config: DockerComposeStateConfig,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<DockerComposeResourceMeta>> {
    this.validateConfig(name, config);

    if (ctx.isPrimary) {
      return buildPrimaryComposeResult(config, ctx);
    }

    const sanitizedHostEnv = sanitizeComposeHostEnv(ctx.hostEnv);
    await assertDockerComposeVersion(this.runner, sanitizedHostEnv, name);

    const analysis = await analyzeComposeFiles({
      worktreePath: ctx.worktreePath,
      stateName: name,
      config,
      artifactStorage: ctx.artifactStorage,
      workspaceArtifactDir: ctx.workspaceArtifactDir,
    });

    if (analysis.errors.length > 0) {
      const formattedErrors = analysis.errors.map(formatComposeFinding).join("\n\n");
      throw new DriverError(
        "COMPOSE_STATIC_ANALYSIS_BLOCKED",
        "docker-compose",
        `Docker Compose static safety scan blocked state "${name}":\n${formattedErrors}`,
        { stateName: name, details: { findings: analysis.findings } },
      );
    }

    const definedServices = new Set(analysis.serviceNames);
    for (const svcName of Object.keys(config.services)) {
      if (!definedServices.has(svcName)) {
        const available =
          analysis.serviceNames.length > 0 ? analysis.serviceNames.join(", ") : "(none)";
        throw new DriverError(
          "DRIVER_CONFIG_INVALID",
          "docker-compose",
          `Docker Compose state "${name}" configures unknown service "${svcName}" not found in compose_files [${config.compose_files.join(", ")}] (available services: ${available})`,
          { stateName: name },
        );
      }
    }

    const managedPortsByService: Record<string, ResolvedComposePortOverride[]> = {};
    for (const [svcName, svcDef] of Object.entries(config.services)) {
      if (svcDef.ports.length === 0) {
        continue;
      }
      const resolvedPorts: ResolvedComposePortOverride[] = [];
      for (const mapping of svcDef.ports) {
        const allocatedPort = ctx.ports?.[mapping.port_ref];
        if (allocatedPort === undefined) {
          throw new DriverError(
            "DRIVER_CONFIG_INVALID",
            "docker-compose",
            `Docker Compose state "${name}" service "${svcName}" references port_ref "${mapping.port_ref}", which has no allocated host port`,
            { stateName: name },
          );
        }
        resolvedPorts.push({
          bindHost: validateBindHost(mapping.bind_host, `${name}.${svcName}`),
          allocatedPort,
          containerPort: mapping.container,
        });
      }
      managedPortsByService[svcName] = resolvedPorts;
    }

    const existingComposeMeta =
      ctx.existingMeta && (ctx.existingMeta.kind ?? ctx.existingMeta.driver) === "docker-compose"
        ? (ctx.existingMeta as DockerComposeResourceMeta)
        : undefined;

    const projectName = this.resolveProjectName(name, config, existingComposeMeta, ctx);

    const writtenOverride = await writeComposeOverrideFile({
      worktreePath: ctx.worktreePath,
      overrideFile: config.override_file,
      stateName: name,
      serviceNames: analysis.serviceNames,
      managedPortsByService,
      projectName,
      workspaceId: ctx.workspaceId,
      artifactStorage: ctx.artifactStorage,
      workspaceArtifactDir: ctx.workspaceArtifactDir,
    });

    const useStateDir = ctx.artifactStorage === "state-dir" && Boolean(ctx.workspaceArtifactDir);
    const args: string[] = useStateDir
      ? ["compose", "--project-directory", ctx.worktreePath, "-p", projectName]
      : ["compose", "-p", projectName];
    for (const composeFile of analysis.resolvedComposeFiles) {
      args.push("-f", composeFile);
    }
    args.push("-f", writtenOverride.path);
    for (const profile of config.profiles) {
      args.push("--profile", profile);
    }
    args.push("up", ...ensureDetachUpArgs(config.up_args));

    const childEnv = buildComposeChildEnv(projectName, ctx);

    try {
      await this.runner("docker", args, {
        cwd: ctx.worktreePath,
        env: childEnv,
        timeoutMs: 180_000,
      });
    } catch (error) {
      const originalError = new DriverError(
        "COMPOSE_OPERATION_FAILED",
        "docker-compose",
        `Failed to start Docker Compose project "${projectName}" for state "${name}": ${formatSanitizedError(error)}`,
        { stateName: name, cause: error },
      );

      // Best-effort rollback ONLY for brand-new stacks; never tear down a pre-existing stack.
      if (!existingComposeMeta) {
        try {
          const requiredPrefix = config.project_name_prefix.trim().toLowerCase();
          if (
            projectName.startsWith(WTLANE_DB_PREFIX) &&
            projectName.startsWith(requiredPrefix) &&
            COMPOSE_PROJECT_NAME_PATTERN.test(projectName) &&
            projectName.length <= COMPOSE_MAX_PROJECT_NAME_LENGTH
          ) {
            await assertProjectContainersManaged({
              projectName,
              runner: this.runner,
              env: sanitizedHostEnv,
              stateName: name,
            });
            await this.runner(
              "docker",
              ["compose", "-p", projectName, "down", "-v", "--remove-orphans"],
              {
                cwd: ctx.worktreePath,
                env: {
                  ...sanitizedHostEnv,
                  COMPOSE_PROJECT_NAME: projectName,
                },
                timeoutMs: 60_000,
              },
            );
          }
        } catch {
          // Swallow secondary rollback errors so the original failure is preserved.
        }
        try {
          await cleanupComposeOverrideFile({
            worktreePath: ctx.worktreePath,
            overrideFile: writtenOverride.path,
            stateName: name,
            artifactStorage: ctx.artifactStorage,
            workspaceArtifactDir: ctx.workspaceArtifactDir,
          });
        } catch {
          // Swallow secondary cleanup errors so the original failure is preserved.
        }
      }

      throw originalError;
    }

    const meta: DockerComposeResourceMeta = {
      kind: "docker-compose",
      project_name: projectName,
      override_file: writtenOverride.path,
      compose_files: [...config.compose_files],
      down_volumes: config.volumes.down_volumes,
    };

    const warnings = analysis.warnings.map(formatComposeFinding);

    return {
      meta,
      templateVars: buildComposeTemplateVars({
        projectName,
        overrideFile: writtenOverride.path,
        config,
        ports: ctx.ports,
      }),
      created: !existingComposeMeta,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  private async runTeardownInternal(
    name: string,
    config: DockerComposeStateConfig | undefined,
    meta: DockerComposeResourceMeta,
    ctx: DriverContext,
    forceDownVolumes: boolean,
  ): Promise<DriverTeardownResult> {
    const registryMeta =
      ctx.existingMeta ?? ctx.registry.workspaces[ctx.workspaceId]?.resources[name];
    const sanitizedHostEnv = sanitizeComposeHostEnv(ctx.hostEnv);

    await assertComposeTeardownAllowed({
      projectName: meta.project_name,
      config,
      registryMeta,
      runner: this.runner,
      env: sanitizedHostEnv,
      stateName: name,
    });

    const removeVolumes = Boolean(
      forceDownVolumes || (config ? config.volumes.down_volumes : meta.down_volumes),
    );
    const downArgs = [
      "compose",
      "-p",
      meta.project_name,
      "down",
      ...(removeVolumes ? ["-v"] : []),
      "--remove-orphans",
    ];

    const worktreeExists = await dirExists(ctx.worktreePath);

    try {
      await this.runner("docker", downArgs, {
        ...(worktreeExists ? { cwd: ctx.worktreePath } : {}),
        env: {
          ...sanitizedHostEnv,
          COMPOSE_PROJECT_NAME: meta.project_name,
        },
        timeoutMs: 120_000,
      });
    } catch (error) {
      throw new DriverError(
        "COMPOSE_OPERATION_FAILED",
        "docker-compose",
        `Failed to tear down Docker Compose project "${meta.project_name}" for state "${name}": ${formatSanitizedError(error)}`,
        { stateName: name, cause: error },
      );
    }

    // Verify zero residual containers remain under this project.
    let residualCheck: ComposeExecResult;
    try {
      residualCheck = await this.runner(
        "docker",
        ["ps", "-aq", "--filter", `label=com.docker.compose.project=${meta.project_name}`],
        { env: sanitizedHostEnv, timeoutMs: 30_000 },
      );
    } catch (error) {
      throw new DriverError(
        "COMPOSE_OPERATION_FAILED",
        "docker-compose",
        `Failed to verify container cleanup for Docker Compose project "${meta.project_name}": ${formatSanitizedError(error)}`,
        { stateName: name, cause: error },
      );
    }

    const residualIds = residualCheck.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (residualIds.length > 0) {
      throw new DriverError(
        "COMPOSE_OPERATION_FAILED",
        "docker-compose",
        `Docker Compose project "${meta.project_name}" still has ${residualIds.length} residual container(s) after teardown: ${residualIds.join(", ")}`,
        { stateName: name },
      );
    }

    const warnings: string[] = [];
    const overrideTarget = meta.override_file ?? config?.override_file;
    const canCleanOverride =
      Boolean(overrideTarget) &&
      (worktreeExists ||
        (ctx.artifactStorage === "state-dir" && Boolean(ctx.workspaceArtifactDir)));
    if (canCleanOverride && overrideTarget) {
      const cleanupResult = await cleanupComposeOverrideFile({
        worktreePath: ctx.worktreePath,
        overrideFile: overrideTarget,
        stateName: name,
        artifactStorage: ctx.artifactStorage,
        workspaceArtifactDir: ctx.workspaceArtifactDir,
      });
      if (cleanupResult.warnings.length > 0) {
        warnings.push(...cleanupResult.warnings);
      }
    }

    return warnings.length > 0 ? { warnings } : {};
  }

  async teardown(
    name: string,
    config: DockerComposeStateConfig | undefined,
    meta: DockerComposeResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverTeardownResult> {
    if (ctx.isPrimary) {
      return {};
    }
    return this.runTeardownInternal(name, config, meta, ctx, false);
  }

  async reset(
    name: string,
    config: DockerComposeStateConfig,
    meta: DockerComposeResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<DockerComposeResourceMeta>> {
    if (ctx.isPrimary) {
      return buildPrimaryComposeResult(config, ctx);
    }
    const teardownResult = await this.runTeardownInternal(name, config, meta, ctx, true);
    const provisioned = await this.provision(name, config, ctx);
    const mergedWarnings = [...(teardownResult.warnings ?? []), ...(provisioned.warnings ?? [])];
    return mergedWarnings.length > 0 ? { ...provisioned, warnings: mergedWarnings } : provisioned;
  }

  async healthcheck(
    name: string,
    _config: DockerComposeStateConfig | undefined,
    meta: DockerComposeResourceMeta,
    ctx: DriverContext,
  ): Promise<DriverHealthStatus> {
    const sanitizedHostEnv = sanitizeComposeHostEnv(ctx.hostEnv);
    let result: ComposeExecResult;
    try {
      result = await this.runner(
        "docker",
        ["compose", "-p", meta.project_name, "ps", "-a", "--format", "json"],
        { env: sanitizedHostEnv, timeoutMs: 30_000 },
      );
    } catch (error) {
      return {
        healthy: false,
        message: `Failed to query Docker Compose project "${meta.project_name}" for state "${name}": ${formatSanitizedError(error)}`,
      };
    }

    let containers: ComposeContainerStatus[];
    try {
      containers = parseComposePsOutput(result.stdout).filter((c) => !c.oneOff);
    } catch (error) {
      return {
        healthy: false,
        message: `Failed to parse "docker compose ps -a --format json" output for "${meta.project_name}": ${formatSanitizedError(error)}`,
      };
    }

    if (containers.length === 0) {
      return {
        healthy: false,
        message: `No containers found for Docker Compose project "${meta.project_name}"`,
      };
    }

    const unhealthy = containers.filter((c) => c.state !== "running" || c.health === "unhealthy");
    const summary = containers
      .map((c) => {
        const label = c.service || c.name || "container";
        const healthSuffix = c.health ? `/${c.health}` : "";
        return `${label}=${c.state || "unknown"}${healthSuffix}`;
      })
      .join(", ");

    if (unhealthy.length > 0) {
      return {
        healthy: false,
        message: `${containers.length - unhealthy.length}/${containers.length} containers healthy (${summary})`,
      };
    }

    return {
      healthy: true,
      message: `${containers.length}/${containers.length} containers running (${summary})`,
    };
  }

  async resolveTemplateVars(
    name: string,
    config: DockerComposeStateConfig,
    meta: DockerComposeResourceMeta | undefined,
    ctx: DriverContext,
  ): Promise<Record<string, StateTemplateValue>> {
    this.validateConfig(name, config);

    if (ctx.isPrimary) {
      return buildPrimaryComposeResult(config, ctx).templateVars;
    }

    const projectName = this.resolveProjectName(name, config, meta, ctx);
    let overrideFile: string;
    if (meta?.override_file) {
      overrideFile = meta.override_file;
    } else if (ctx.artifactStorage === "state-dir" && ctx.workspaceArtifactDir) {
      overrideFile = await resolveSafeComposePathInAllowedRoots(
        [ctx.workspaceArtifactDir, ctx.worktreePath],
        buildStateDirComposeOverrideFilename(name),
        "override_file",
        name,
      );
    } else {
      overrideFile = await resolveSafeComposePath(
        ctx.worktreePath,
        config.override_file,
        "override_file",
        name,
      );
    }

    return buildComposeTemplateVars({
      projectName,
      overrideFile,
      config,
      ports: ctx.ports,
    });
  }
}
