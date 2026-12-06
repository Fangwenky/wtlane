import { stat } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import pkg from "../../package.json" with { type: "json" };
import { classifyCliError } from "../cli/output.js";
import {
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
} from "../config/constants.js";
import type { RenderedRoute } from "../config/env-renderer.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { resolveEffectiveConfig } from "../config/resolver.js";
import type { ProxyConfig } from "../config/schema.js";
import {
  type AppendWorkspaceAuditInput,
  appendWorkspaceAuditEvent,
  assertSafeWorkspaceAuditTarget,
} from "../core/audit.js";
import { runDoctor } from "../core/doctor.js";
import {
  collectAndCorrelateLaneErrors,
  DEFAULT_ERROR_LOOKBACK_SEC,
  DEFAULT_RECENT_ERRORS_LIMIT,
  type ErrorLogSource,
  extractTimestampMsFromLogLine,
  filterErrorLogLines,
  MAX_RECENT_ERRORS_LIMIT,
} from "../core/error-correlator.js";
import { readTailLines } from "../core/log-rotator.js";
import { withWorkspaceOpsLock } from "../core/ops-lock.js";
import { prepareExecContext, runEnv, runStatus, runUp } from "../core/orchestrator.js";
import {
  DEFAULT_STOP_TIMEOUT_MS,
  measurePgidRssBytes,
  stopProcessGroup,
} from "../core/pid-guard.js";
import { PrimaryFuseError } from "../core/primary-fuse.js";
import {
  deleteProcessLedgerEntry,
  listWorkspaceProcessEntries,
  type ProcessLedgerEntry,
  readProcessLedgerEntry,
} from "../core/process-ledger.js";
import {
  listManagedProcessesWithStatus,
  listWorkspaceLogCandidates,
  startManagedDaemonProcess,
} from "../core/process-manager.js";
import { type RegistryOptions, readRegistry } from "../core/registry.js";
import type { ResourceMetadata } from "../core/registry-schema.js";
import { restoreLaneSnapshot, saveLaneSnapshot } from "../core/snapshot.js";
import { detectWorktree } from "../core/worktree.js";
import {
  createDefaultProxyManager,
  getBuiltinProxyTelemetry,
  type ProxyContext,
  type ProxyManager,
  queryProxyRpcLogs,
  queryProxyRpcPs,
  queryProxyRpcRecentErrors,
} from "../proxy/index.js";
import { probePorts } from "../ui/probe.js";
import {
  hasInlineSecretInCommandArgs,
  REDACTED_PLACEHOLDER,
  redactEnvMap,
  redactEnvValue,
  redactText,
  redactTextLine,
  redactUriCredentials,
  SENSITIVE_KEY_PATTERN,
  sanitizeDiagnosticText,
} from "../utils/redact.js";
import {
  assertValidSnapshotName,
  PROC_ID_PATTERN,
  resolveGlobalConfigPath,
  resolveStateDir,
  SNAPSHOT_ID_PATTERN,
  XdgPathSecurityError,
} from "../utils/xdg.js";

export {
  REDACTED_PLACEHOLDER,
  redactEnvMap,
  redactEnvValue,
  redactUriCredentials,
  SENSITIVE_KEY_PATTERN,
};

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

/** Maximum allowed size (in UTF-8 bytes) for a single newline-delimited JSON-RPC frame. */
export const MAX_MCP_MESSAGE_BYTES = 1024 * 1024;

export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
}

export type McpReadOnlyToolName =
  | "wtlane_status"
  | "wtlane_env"
  | "wtlane_routes"
  | "wtlane_doctor"
  | "wtlane_ps"
  | "wtlane_logs"
  | "wtlane_traffic"
  | "wtlane_recent_errors";

export type McpOpsToolName =
  | "wtlane_ensure"
  | "wtlane_restart"
  | "wtlane_snapshot"
  | "wtlane_restore";

export type McpToolName = McpReadOnlyToolName | McpOpsToolName;

export const MCP_M3_RESERVED_OPS_TOOLS = ["wtlane_snapshot", "wtlane_restore"] as const;

export interface McpToolDefinition {
  readonly name: McpToolName;
  readonly description: string;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Record<string, unknown>;
    readonly additionalProperties: boolean;
  };
  readonly annotations: McpToolAnnotations;
}

const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
};

const ENSURE_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
};

const RESTART_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
};

const RESTORE_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
};

const CWD_PROPERTY_SCHEMA = {
  type: "string",
  description:
    "Optional target Git repository or worktree directory path. Defaults to the directory where the MCP server was started.",
} as const;

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "wtlane_status",
    description:
      "Read-only summary of registered git worktree workspaces, allocated ports, sanitized state resources, routes, config source, artifact storage, and health status.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
        all: {
          type: "boolean",
          description:
            "When true, list workspaces across all repositories on this machine; otherwise scope to the target repository.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "wtlane_env",
    description:
      "Read-only preview of isolated environment variables, deterministic ports, and routes for the target git worktree, with all sensitive keys, tokens, and credential-bearing URIs strictly redacted.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "wtlane_routes",
    description:
      "Read-only listing of active .localhost routes and local reverse proxy backend status (never starts a proxy daemon).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
        all: {
          type: "boolean",
          description:
            "When true, include routes from all repositories on this machine; otherwise scope to the target repository.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "wtlane_doctor",
    description:
      "Read-only environment diagnostics across git ignore protection, Docker Compose static analysis, hardcoded script ports, state drivers, proxy readiness, and loopback networking (never modifies files).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "wtlane_ps",
    description:
      "Read-only listing of managed dev processes (pid, pgid, mode, uptime, RSS memory, redacted command display), listening ports, and external unmanaged ports for the current lane or all lanes.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
        all: {
          type: "boolean",
          description:
            "When true, list managed processes across all repositories on this machine; otherwise scope to the target repository.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "wtlane_logs",
    description:
      "Read-only tail of redacted rotating stdout/stderr logs for a managed process in the target worktree, with optional error-block filtering, case-insensitive substring grep, and lookback window.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
        proc_id: {
          type: "string",
          description:
            "Optional managed process ID to read logs for. Defaults to the latest active process.",
        },
        service: {
          type: "string",
          description:
            "Optional service/command substring hint to select a process log when proc_id is omitted.",
        },
        tail: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description:
            "Number of log lines to return from the end of the log (default 80, max 500).",
        },
        errors_only: {
          type: "boolean",
          description: "When true, filter log output to error/exception/stack-trace blocks.",
        },
        grep: {
          type: "string",
          description: "Optional case-insensitive substring filter applied to log lines.",
        },
        since_sec: {
          type: "integer",
          minimum: 1,
          maximum: 86400,
          description: "Optional lookback window in seconds for timestamped log lines.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "wtlane_traffic",
    description:
      "Read-only recent HTTP/WebSocket traffic telemetry from the built-in local reverse proxy ring buffer for the target lane (status codes, latency, redacted pathnames only; never exposes query strings, headers, or cookies).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
        status_gte: {
          type: "integer",
          minimum: 100,
          maximum: 599,
          description: "Optional minimum HTTP status code filter (e.g. 400 or 500).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of recent traffic records to return (default 30, max 200).",
        },
        service: {
          type: "string",
          description: "Optional service name filter.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "wtlane_recent_errors",
    description:
      "Read-only ±2000ms error correlator combining recent proxy HTTP 5xx responses with managed process stderr stack traces and crash excerpts for the target lane, fully redacted.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROPERTY_SCHEMA,
        window_sec: {
          type: "integer",
          minimum: 1,
          maximum: 86400,
          description: "Lookback window in seconds (default 300).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Maximum number of correlated errors to return (default 10, max 30).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
] as const;

export const MCP_ENSURE_TOOL_DEFINITION: McpToolDefinition = {
  name: "wtlane_ensure",
  description:
    "Idempotently ensure isolated ports, state resources, and routes for the target git worktree (equivalent to wtlane up with Primary-State Fuse strictly enforced; never allows bypassing primary database protection).",
  inputSchema: {
    type: "object",
    properties: {
      cwd: CWD_PROPERTY_SCHEMA,
      no_proxy: {
        type: "boolean",
        description:
          "When true, skip starting/registering reverse proxy routes and fall back to http://127.0.0.1:<port> URLs.",
      },
    },
    additionalProperties: false,
  },
  annotations: ENSURE_ANNOTATIONS,
} as const;

export const MCP_RESTART_TOOL_DEFINITION: McpToolDefinition = {
  name: "wtlane_restart",
  description:
    "Safely stop and restart an existing managed process in a linked git worktree strictly using its persisted restart_spec (requires --allow-ops; forbids primary worktrees, arbitrary commands/args, and processes launched with inline secrets).",
  inputSchema: {
    type: "object",
    properties: {
      cwd: CWD_PROPERTY_SCHEMA,
      proc_id: {
        type: "string",
        description:
          "Optional managed process ID to restart. Required if more than one managed process is registered in the lane.",
      },
    },
    additionalProperties: false,
  },
  annotations: RESTART_ANNOTATIONS,
} as const;

export const MCP_SNAPSHOT_TOOL_DEFINITION: McpToolDefinition = {
  name: "wtlane_snapshot",
  description:
    "Create a point-in-time snapshot of isolated SQLite/PostgreSQL state in a linked git worktree (requires --allow-ops; strictly forbids primary worktrees and arbitrary commands; enforces 500 MB PostgreSQL guard and ops.lock).",
  inputSchema: {
    type: "object",
    properties: {
      cwd: CWD_PROPERTY_SCHEMA,
      name: {
        type: "string",
        description:
          "Optional snapshot name (alphanumeric, '.', '_', '-'; cannot be 'latest' or contain path traversal).",
      },
      force: {
        type: "boolean",
        description:
          "Optional override to allow a manual snapshot even when a PostgreSQL database exceeds 500 MB.",
      },
    },
    additionalProperties: false,
  },
  annotations: RESTART_ANNOTATIONS,
} as const;

export const MCP_RESTORE_TOOL_DEFINITION: McpToolDefinition = {
  name: "wtlane_restore",
  description:
    "Restore isolated SQLite/PostgreSQL state in a linked git worktree to a registered snapshot (defaults to 'latest'; automatically saves a pre-restore safety snapshot first; requires --allow-ops; strictly forbids primary worktrees).",
  inputSchema: {
    type: "object",
    properties: {
      cwd: CWD_PROPERTY_SCHEMA,
      name: {
        type: "string",
        description: 'Optional snapshot name, ID, or "latest" (default: "latest").',
      },
      snapshot: {
        type: "string",
        description: 'Alias for "name": snapshot name, ID, or "latest".',
      },
    },
    additionalProperties: false,
  },
  annotations: RESTORE_ANNOTATIONS,
} as const;

export interface McpToolSetOptions {
  readonly allowUp?: boolean;
  readonly allowOps?: boolean;
}

export function getMcpToolDefinitions(
  options: boolean | McpToolSetOptions = false,
): readonly McpToolDefinition[] {
  const allowOps = typeof options === "boolean" ? false : Boolean(options.allowOps);
  const allowUp = typeof options === "boolean" ? options : Boolean(options.allowUp || allowOps);

  const tools: McpToolDefinition[] = [...MCP_TOOL_DEFINITIONS];
  if (allowUp) {
    tools.push(MCP_ENSURE_TOOL_DEFINITION);
  }
  if (allowOps) {
    tools.push(
      MCP_RESTART_TOOL_DEFINITION,
      MCP_SNAPSHOT_TOOL_DEFINITION,
      MCP_RESTORE_TOOL_DEFINITION,
    );
  }
  return tools;
}

export interface McpServerOptions {
  readonly cwd?: string;
  readonly allowUp?: boolean;
  readonly allowOps?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly stderr?: (message: string) => void;
  readonly proxyManager?: ProxyManager;
}

type JsonRpcId = string | number | null;

interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
}

interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function makeErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message: sanitizeDiagnosticText(message),
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function makeSuccessResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function makeToolResult(
  payload: unknown,
  isError = false,
): {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly isError: boolean;
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError,
  };
}

type CwdValidationResult =
  | { readonly ok: true; readonly cwd: string }
  | { readonly ok: false; readonly message: string };

const ALLOWED_ENSURE_ARG_KEYS = new Set(["cwd", "no_proxy"]);
const ALLOWED_PS_ARG_KEYS = new Set(["cwd", "all"]);
const ALLOWED_LOGS_ARG_KEYS = new Set([
  "cwd",
  "proc_id",
  "service",
  "tail",
  "errors_only",
  "grep",
  "since_sec",
]);
const ALLOWED_TRAFFIC_ARG_KEYS = new Set(["cwd", "status_gte", "limit", "service"]);
const ALLOWED_RECENT_ERRORS_ARG_KEYS = new Set(["cwd", "window_sec", "limit"]);
const ALLOWED_RESTART_ARG_KEYS = new Set(["cwd", "proc_id"]);
const ALLOWED_SNAPSHOT_ARG_KEYS = new Set(["cwd", "name", "force"]);
const ALLOWED_RESTORE_ARG_KEYS = new Set(["cwd", "name", "snapshot"]);

const DEFAULT_LOGS_TAIL = 80;
const MAX_LOGS_TAIL = 500;
const DEFAULT_TRAFFIC_LIMIT = 30;
const MAX_TRAFFIC_LIMIT = 200;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

async function resolveValidatedCwd(
  baseCwd: string,
  args: Record<string, unknown>,
  toolName: string,
): Promise<CwdValidationResult> {
  if (!Object.hasOwn(args, "cwd") || args.cwd === undefined) {
    return { ok: true, cwd: baseCwd };
  }

  const rawCwd = args.cwd;
  if (typeof rawCwd !== "string") {
    return {
      ok: false,
      message: `Invalid params for ${toolName}: "cwd" must be a non-empty string`,
    };
  }

  if (hasAsciiControlChar(rawCwd)) {
    return {
      ok: false,
      message: `Invalid params for ${toolName}: "cwd" must not contain NUL or ASCII control characters`,
    };
  }

  if (rawCwd.trim().length === 0) {
    return {
      ok: false,
      message: `Invalid params for ${toolName}: "cwd" must not be empty or whitespace-only`,
    };
  }

  const resolved = path.resolve(baseCwd, rawCwd);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(resolved);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : undefined;
    const reason =
      code === "ENOENT"
        ? "directory does not exist"
        : code === "EACCES" || code === "EPERM"
          ? "directory is not accessible"
          : code === "ENOTDIR"
            ? "path is not a directory"
            : "directory does not exist or is inaccessible";
    return {
      ok: false,
      message: `Invalid params for ${toolName}: "cwd" ${reason}: ${resolved}`,
    };
  }

  if (!info.isDirectory()) {
    return {
      ok: false,
      message: `Invalid params for ${toolName}: "cwd" must point to an existing directory, not a file: ${resolved}`,
    };
  }

  return { ok: true, cwd: resolved };
}

function sanitizeResourceValue(value: unknown, keyHint?: string): unknown {
  if (typeof value === "string") {
    return redactEnvValue(keyHint ?? "VALUE", value).value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeResourceValue(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = sanitizeResourceValue(entry, key);
    }
    return out;
  }
  return value;
}

function sanitizeResourcesMap(
  resources: Readonly<Record<string, ResourceMetadata>>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, meta] of Object.entries(resources)) {
    out[name] = sanitizeResourceValue(meta) as Record<string, unknown>;
  }
  return out;
}

function formatRenderedRoutesForMcp(routes: Readonly<Record<string, RenderedRoute>>): Record<
  string,
  {
    readonly name: string;
    readonly service: string;
    readonly host: string;
    readonly hostname: string;
    readonly protocol: string;
    readonly path: string;
    readonly upstream_port: number;
    readonly proxy_port: number;
    readonly proxy_mode: string;
    readonly url: string;
  }
> {
  const formatted: Record<
    string,
    {
      readonly name: string;
      readonly service: string;
      readonly host: string;
      readonly hostname: string;
      readonly protocol: string;
      readonly path: string;
      readonly upstream_port: number;
      readonly proxy_port: number;
      readonly proxy_mode: string;
      readonly url: string;
    }
  > = {};
  for (const [routeName, route] of Object.entries(routes)) {
    formatted[routeName] = {
      name: route.name,
      service: route.service,
      host: route.host,
      hostname: route.hostname,
      protocol: route.protocol,
      path: route.path,
      upstream_port: route.port,
      proxy_port: route.proxyPort,
      proxy_mode: route.proxyMode,
      url: route.url,
    };
  }
  return formatted;
}

function buildToolErrorPayload(error: unknown): {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly remediation?: string;
    readonly details?: unknown;
  };
} {
  const classified = classifyCliError(error);
  if (error instanceof PrimaryFuseError) {
    return {
      ok: false,
      error: {
        code: classified.code,
        message: sanitizeDiagnosticText(classified.message),
        remediation:
          'Run "wtlane init --global --auto-isolate" to automatically generate a zero-pollution sidecar isolation config (leaving your repository untouched), or configure isolated [state.*] drivers in wtlane.toml.',
        details: {
          violations: error.violations.map((violation) => ({
            kind: violation.kind,
            candidateKey: violation.candidateKey,
            primaryKey: violation.primaryKey,
            target: sanitizeDiagnosticText(violation.target),
            message: sanitizeDiagnosticText(violation.message),
          })),
          ...(error.nextSteps.length > 0 ? { next_steps: error.nextSteps } : {}),
        },
      },
    };
  }
  return {
    ok: false,
    error: {
      code: classified.code,
      message: sanitizeDiagnosticText(classified.message),
    },
  };
}

async function resolveProxyConfigReadOnly(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ProxyConfig> {
  const defaultProxy: ProxyConfig = {
    mode: DEFAULT_PROXY_MODE,
    port: DEFAULT_PROXY_PORT,
    domain: DEFAULT_PROXY_DOMAIN,
  };
  try {
    const wt = await detectWorktree(cwd);
    const resolved = await resolveEffectiveConfig(wt, { env });
    return resolved.config.proxy;
  } catch {
    try {
      const global = await loadGlobalConfig(resolveGlobalConfigPath({ env }));
      return global.config.proxy;
    } catch {
      return defaultProxy;
    }
  }
}

export class WtlaneMcpServer {
  private readonly cwd: string;
  private readonly allowUp: boolean;
  private readonly allowOps: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly stateDir?: string;
  private readonly registryOptions: RegistryOptions;
  private readonly proxyManager: ProxyManager;

  constructor(options: McpServerOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.allowOps = Boolean(options.allowOps);
    this.allowUp = Boolean(options.allowUp || options.allowOps);
    this.env = options.env ?? process.env;
    this.stateDir = options.stateDir;
    this.registryOptions = {
      env: this.env,
      ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    };
    this.proxyManager = options.proxyManager ?? createDefaultProxyManager();
  }

  private resolveEffectiveStateDir(): string {
    return resolveStateDir(this.registryOptions);
  }

  private createProxyContext(targetCwd: string): ProxyContext {
    return {
      cwd: targetCwd,
      env: this.env,
      ...(this.stateDir ? { stateDir: this.stateDir } : {}),
    };
  }

  /**
   * Appends a workspace audit event while enforcing fail-closed behavior on
   * security violations (`XdgPathSecurityError`, e.g., symlinked `audit.jsonl`).
   */
  private async appendAuditFailClosed(
    workspaceId: string,
    input: AppendWorkspaceAuditInput,
  ): Promise<void> {
    try {
      await appendWorkspaceAuditEvent(workspaceId, input, this.registryOptions);
    } catch (error) {
      if (error instanceof XdgPathSecurityError) {
        throw error;
      }
      // Best-effort tolerance only for non-security I/O errors (e.g. ENOSPC).
    }
  }

  /**
   * Handles a single raw JSON-RPC 2.0 line. Returns `null` for notifications
   * (no response should be written) or a JSON-RPC response object.
   */
  async handleRawLine(line: string): Promise<JsonRpcResponse | null> {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return makeErrorResponse(null, JSONRPC_PARSE_ERROR, "Parse error: invalid JSON");
    }

    return this.handleMessage(parsed);
  }

  async handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(message)) {
      return makeErrorResponse(
        null,
        JSONRPC_INVALID_REQUEST,
        "Invalid Request: expected JSON object",
      );
    }

    const hasId = Object.hasOwn(message, "id");
    const rawId = message.id;
    if (hasId && !isValidJsonRpcId(rawId)) {
      return makeErrorResponse(
        null,
        JSONRPC_INVALID_REQUEST,
        "Invalid Request: id must be a string, finite number, or null",
      );
    }
    const id: JsonRpcId | undefined = hasId ? (rawId as JsonRpcId) : undefined;

    if (
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      message.method.length === 0
    ) {
      return makeErrorResponse(
        id ?? null,
        JSONRPC_INVALID_REQUEST,
        'Invalid Request: expected jsonrpc="2.0" and non-empty string method',
      );
    }

    const method = message.method;
    const params = message.params;

    // Notifications carry no `id` and MUST NOT receive a response.
    if (!hasId) {
      return null;
    }

    const responseId: JsonRpcId = id ?? null;

    switch (method) {
      case "initialize": {
        let protocolVersion: string = DEFAULT_MCP_PROTOCOL_VERSION;
        if (isPlainObject(params) && typeof params.protocolVersion === "string") {
          const requested = params.protocolVersion.trim();
          if ((SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
            protocolVersion = requested;
          }
        }
        return makeSuccessResponse(responseId, {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "wtlane",
            version: pkg.version,
          },
        });
      }

      case "notifications/initialized":
        // Even if a client unexpectedly sends an id, respond minimally with empty result.
        return makeSuccessResponse(responseId, {});

      case "ping":
        return makeSuccessResponse(responseId, {});

      case "tools/list":
        return makeSuccessResponse(responseId, {
          tools: getMcpToolDefinitions({ allowUp: this.allowUp, allowOps: this.allowOps }),
        });

      case "tools/call":
        return this.handleToolCall(responseId, params);

      default:
        return makeErrorResponse(
          responseId,
          JSONRPC_METHOD_NOT_FOUND,
          `Method not found: ${method}`,
        );
    }
  }

  private async handleToolCall(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (
      !isPlainObject(params) ||
      typeof params.name !== "string" ||
      params.name.trim().length === 0
    ) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params: expected object with non-empty string "name"',
      );
    }

    const toolName = params.name;
    const rawArgs = params.arguments;
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params: "arguments" must be a JSON object when provided',
      );
    }
    const args: Record<string, unknown> = rawArgs ?? {};

    switch (toolName) {
      case "wtlane_status":
        return this.executeStatusTool(id, args);
      case "wtlane_env":
        return this.executeEnvTool(id, args);
      case "wtlane_routes":
        return this.executeRoutesTool(id, args);
      case "wtlane_doctor":
        return this.executeDoctorTool(id, args);
      case "wtlane_ps":
        return this.executePsTool(id, args);
      case "wtlane_logs":
        return this.executeLogsTool(id, args);
      case "wtlane_traffic":
        return this.executeTrafficTool(id, args);
      case "wtlane_recent_errors":
        return this.executeRecentErrorsTool(id, args);
      case "wtlane_ensure":
        if (!this.allowUp) {
          return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
        }
        return this.executeEnsureTool(id, args);
      case "wtlane_restart":
        if (!this.allowOps) {
          return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
        }
        return this.executeRestartTool(id, args);
      case "wtlane_snapshot":
        if (!this.allowOps) {
          return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
        }
        return this.executeSnapshotTool(id, args);
      case "wtlane_restore":
        if (!this.allowOps) {
          return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
        }
        return this.executeRestoreTool(id, args);
      default:
        return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
    }
  }

  private async executeStatusTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    if (args.all !== undefined && typeof args.all !== "boolean") {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_status: "all" must be a boolean',
      );
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_status");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const result = await runStatus({
        all: Boolean(args.all),
        worktreePath: cwdCheck.cwd,
        registry: this.registryOptions,
        env: this.env,
        proxyManager: this.proxyManager,
      });

      const currentEntry = result.workspaces.find((w) => w.is_current);
      const workspaces = result.workspaces.map((ws) => ({
        ...ws,
        resources: sanitizeResourcesMap(ws.resources),
        ...(ws.proxy_fallback_reason
          ? { proxy_fallback_reason: sanitizeDiagnosticText(ws.proxy_fallback_reason) }
          : {}),
      }));

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          scope: result.scope,
          config_source: result.configSource,
          artifact_storage: result.artifactStorage,
          current_workspace: result.currentWorktree
            ? {
                workspace_id: result.currentWorktree.workspaceId,
                slug: currentEntry?.slug ?? result.currentWorktree.baseSlug,
                path: result.currentWorktree.path,
                is_primary: result.currentWorktree.isPrimary,
                branch:
                  result.currentWorktree.branch ?? result.currentWorktree.shortHead ?? undefined,
              }
            : null,
          workspaces,
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeEnvTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_env");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const result = await runEnv({
        worktreePath: cwdCheck.cwd,
        registry: this.registryOptions,
        env: this.env,
        proxyManager: this.proxyManager,
        unsafeAllowPrimaryState: false,
      });

      const { env: redactedEnv, redactedKeys } = redactEnvMap(result.rendered.mergedVars);

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          config_source: result.configSource,
          artifact_storage: result.artifactStorage,
          workspace: {
            workspace_id: result.worktree.workspaceId,
            slug: result.slug,
            path: result.worktree.path,
            is_primary: result.worktree.isPrimary,
            branch: result.worktree.branch ?? result.worktree.shortHead ?? undefined,
          },
          registered: result.registered,
          slot: result.slot,
          ports: result.ports,
          routes: formatRenderedRoutesForMcp(result.rendered.routes),
          redacted_keys: redactedKeys,
          env: redactedEnv,
          warnings: result.warnings.map(sanitizeDiagnosticText),
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeRoutesTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    if (args.all !== undefined && typeof args.all !== "boolean") {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_routes: "all" must be a boolean',
      );
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_routes");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const targetCwd = cwdCheck.cwd;
      const proxyConfig = await resolveProxyConfigReadOnly(targetCwd, this.env);
      const proxyCtx = this.createProxyContext(targetCwd);
      const [statusResult, proxyStatus] = await Promise.all([
        runStatus({
          all: Boolean(args.all),
          worktreePath: targetCwd,
          registry: this.registryOptions,
          env: this.env,
          proxyManager: this.proxyManager,
        }),
        this.proxyManager.status(proxyConfig, proxyCtx),
      ]);

      const routes: Array<{
        readonly workspace_id: string;
        readonly slug: string;
        readonly worktree_path: string;
        readonly health: string;
        readonly name: string;
        readonly service: string;
        readonly url: string;
        readonly host: string;
        readonly hostname: string;
        readonly protocol: string;
        readonly path: string;
        readonly upstream_port: number;
        readonly proxy_port: number;
        readonly proxy_mode: string;
      }> = [];

      for (const ws of statusResult.workspaces) {
        for (const route of Object.values(ws.routes)) {
          routes.push({
            workspace_id: ws.workspace_id,
            slug: ws.slug,
            worktree_path: ws.path,
            health: ws.health,
            name: route.name,
            service: route.service,
            url: route.url,
            host: route.host,
            hostname: route.hostname,
            protocol: route.protocol,
            path: route.path,
            upstream_port: route.port,
            proxy_port: route.proxy_port,
            proxy_mode: route.proxy_mode,
          });
        }
      }

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          scope: statusResult.scope,
          config_source: statusResult.configSource,
          artifact_storage: statusResult.artifactStorage,
          proxy: {
            mode: proxyStatus.mode,
            backend: proxyStatus.backend,
            running: proxyStatus.running,
            protocol: proxyStatus.protocol,
            port: proxyStatus.port,
            ...(proxyStatus.pid !== undefined ? { pid: proxyStatus.pid } : {}),
            active_routes: proxyStatus.activeRoutes,
            ...(proxyStatus.fallbackReason
              ? { fallback_reason: sanitizeDiagnosticText(proxyStatus.fallbackReason) }
              : {}),
          },
          routes,
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeDoctorTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_doctor");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      // Strictly read-only: always hardcode `fix: false` regardless of any caller input.
      const result = await runDoctor({
        worktreePath: cwdCheck.cwd,
        fix: false,
        registry: this.registryOptions,
        env: this.env,
        proxyManager: this.proxyManager,
      });

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: !result.hasErrors,
          worktree: result.worktree
            ? {
                workspace_id: result.worktree.workspaceId,
                slug: result.worktree.baseSlug,
                path: result.worktree.path,
                is_primary: result.worktree.isPrimary,
                branch: result.worktree.branch ?? result.worktree.shortHead ?? undefined,
              }
            : null,
          config_path: result.configPath,
          config_source: result.configSource,
          artifact_storage: result.artifactStorage,
          summary: result.summary,
          checks: result.checks,
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeEnsureTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_ENSURE_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_ensure: unsupported argument(s): ${unknownKeys.join(", ")}`,
      );
    }

    if (args.no_proxy !== undefined && typeof args.no_proxy !== "boolean") {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_ensure: "no_proxy" must be a boolean',
      );
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_ensure");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      // Hardcode safety invariants: never allow primary-state bypass, destructive reset, or force terminate.
      const result = await runUp({
        worktreePath: cwdCheck.cwd,
        registry: this.registryOptions,
        env: this.env,
        proxyManager: this.proxyManager,
        noProxy: Boolean(args.no_proxy),
        resetState: false,
        forceTerminate: false,
        unsafeAllowPrimaryState: false,
      });

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          config_source: result.configSource,
          artifact_storage: result.artifactStorage,
          workspace: {
            workspace_id: result.worktree.workspaceId,
            slug: result.slug,
            path: result.worktree.path,
            is_primary: result.worktree.isPrimary,
            branch: result.worktree.branch ?? result.worktree.shortHead ?? undefined,
          },
          state: "active",
          slot: result.slot,
          reused_slot: result.reusedSlot,
          ports: result.ports,
          resources: sanitizeResourcesMap(result.resources),
          routes: formatRenderedRoutesForMcp(result.routes),
          proxy_backend: result.proxyBackend,
          proxy_protocol: result.proxyProtocol,
          proxy_port: result.proxyPort,
          ...(result.proxyFallbackReason
            ? { proxy_fallback_reason: sanitizeDiagnosticText(result.proxyFallbackReason) }
            : {}),
          warnings: result.warnings.map(sanitizeDiagnosticText),
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executePsTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_PS_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_ps: unsupported argument(s): ${unknownKeys.join(", ")}`,
      );
    }

    if (args.all !== undefined && typeof args.all !== "boolean") {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_ps: "all" must be a boolean',
      );
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_ps");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const targetCwd = cwdCheck.cwd;
      const all = Boolean(args.all);
      const effectiveStateDir = this.resolveEffectiveStateDir();
      const detectedWt = !all ? await detectWorktree(targetCwd).catch(() => null) : null;

      // Fast path: query slim proxy daemon via secure UDS RPC (300ms timeout, transparent fallback).
      const rpc = await queryProxyRpcPs(effectiveStateDir, {
        cwd: targetCwd,
        ...(detectedWt ? { repoCommonDir: detectedWt.gitCommonDir } : {}),
        all,
      });
      if (rpc?.ok) {
        // If current worktree is unregistered in registry.json but has local managed processes,
        // fall back to local scan so unregistered lanes remain visible.
        const missingUnregisteredLocalProcs =
          detectedWt !== null &&
          !rpc.processes.some((p) => p.workspace_id === detectedWt.workspaceId) &&
          (
            await listWorkspaceProcessEntries(detectedWt.workspaceId, this.registryOptions).catch(
              () => [],
            )
          ).length > 0;

        if (!missingUnregisteredLocalProcs) {
          return makeSuccessResponse(
            id,
            makeToolResult({
              ok: true,
              source: "uds_rpc",
              scope: all ? "all" : "repo",
              processes: rpc.processes.map((proc) => ({
                proc_id: proc.proc_id,
                workspace_id: proc.workspace_id,
                slug: proc.slug,
                pid: proc.pid,
                pgid: proc.pgid,
                mode: proc.mode,
                alive: proc.alive,
                started_at: proc.started_at,
                uptime_sec: proc.uptime_sec,
                rss_bytes: proc.rss_bytes,
                command_display: redactTextLine(proc.command_display),
                restartable: proc.restartable,
                listening_ports: proc.listening_ports,
              })),
              unmanaged_ports: rpc.unmanaged_ports,
            }),
          );
        }
      }

      // Local fallback when proxy daemon is not running or UDS RPC timed out.
      const statusResult = await runStatus({
        all,
        worktreePath: targetCwd,
        registry: this.registryOptions,
        env: this.env,
        proxyManager: this.proxyManager,
      });

      const allPorts: number[] = [];
      for (const ws of statusResult.workspaces) {
        for (const port of Object.values(ws.ports)) {
          allPorts.push(port);
        }
      }
      const probeResults = allPorts.length > 0 ? await probePorts(allPorts) : [];
      const listeningSet = new Set(probeResults.filter((r) => r.listening).map((r) => r.port));

      const processes: Array<{
        readonly proc_id: string;
        readonly workspace_id: string;
        readonly slug: string;
        readonly pid: number;
        readonly pgid: number;
        readonly mode: string;
        readonly alive: boolean;
        readonly started_at: string;
        readonly uptime_sec: number | null;
        readonly rss_bytes: number | null;
        readonly command_display: string;
        readonly restartable: boolean;
        readonly listening_ports: readonly { readonly service: string; readonly port: number }[];
      }> = [];
      const unmanagedPorts: Array<{
        readonly workspace_id: string;
        readonly slug: string;
        readonly service: string;
        readonly port: number;
        readonly label: "External (unmanaged)";
      }> = [];

      const inspectedWorkspaceIds = new Set<string>();

      await Promise.all(
        statusResult.workspaces.map(async (ws) => {
          inspectedWorkspaceIds.add(ws.workspace_id);
          const tracked = await listManagedProcessesWithStatus(
            ws.workspace_id,
            this.registryOptions,
          );
          const wsListeningPorts = Object.entries(ws.ports)
            .filter(([, port]) => listeningSet.has(port))
            .map(([service, port]) => ({ service, port }));
          let hasLiveManaged = false;

          await Promise.all(
            tracked.map(async (item) => {
              if (item.alive) {
                hasLiveManaged = true;
              }
              const rssBytes = item.alive ? await measurePgidRssBytes(item.entry.pgid) : null;
              const startedMs = Date.parse(item.entry.started_at);
              const uptimeSec =
                item.alive && Number.isFinite(startedMs)
                  ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
                  : null;
              processes.push({
                proc_id: item.entry.proc_id,
                workspace_id: ws.workspace_id,
                slug: ws.slug,
                pid: item.entry.pid,
                pgid: item.entry.pgid,
                mode: item.entry.mode,
                alive: item.alive,
                started_at: item.entry.started_at,
                uptime_sec: uptimeSec,
                rss_bytes: rssBytes,
                command_display: redactTextLine(item.entry.command_display),
                restartable: Boolean(
                  item.entry.restartable !== false && item.entry.restart_spec !== undefined,
                ),
                listening_ports: item.alive ? wsListeningPorts : [],
              });
            }),
          );

          if (!hasLiveManaged) {
            for (const { service, port } of wsListeningPorts) {
              unmanagedPorts.push({
                workspace_id: ws.workspace_id,
                slug: ws.slug,
                service,
                port,
                label: "External (unmanaged)",
              });
            }
          }
        }),
      );

      // Include managed processes for the detected current worktree even if unregistered.
      const currentWt = statusResult.currentWorktree;
      if (currentWt && !inspectedWorkspaceIds.has(currentWt.workspaceId)) {
        const tracked = await listManagedProcessesWithStatus(
          currentWt.workspaceId,
          this.registryOptions,
        );
        await Promise.all(
          tracked.map(async (item) => {
            const rssBytes = item.alive ? await measurePgidRssBytes(item.entry.pgid) : null;
            const startedMs = Date.parse(item.entry.started_at);
            const uptimeSec =
              item.alive && Number.isFinite(startedMs)
                ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
                : null;
            processes.push({
              proc_id: item.entry.proc_id,
              workspace_id: currentWt.workspaceId,
              slug: currentWt.baseSlug,
              pid: item.entry.pid,
              pgid: item.entry.pgid,
              mode: item.entry.mode,
              alive: item.alive,
              started_at: item.entry.started_at,
              uptime_sec: uptimeSec,
              rss_bytes: rssBytes,
              command_display: redactTextLine(item.entry.command_display),
              restartable: Boolean(
                item.entry.restartable !== false && item.entry.restart_spec !== undefined,
              ),
              listening_ports: [],
            });
          }),
        );
      }

      processes.sort(
        (a, b) =>
          a.slug.localeCompare(b.slug) ||
          b.started_at.localeCompare(a.started_at) ||
          a.proc_id.localeCompare(b.proc_id),
      );

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          source: "local_fallback",
          scope: statusResult.scope,
          processes,
          unmanaged_ports: unmanagedPorts,
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeLogsTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_LOGS_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_logs: unsupported argument(s): ${unknownKeys.join(", ")}`,
      );
    }

    if (args.proc_id !== undefined) {
      if (typeof args.proc_id !== "string" || !PROC_ID_PATTERN.test(args.proc_id)) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_logs: "proc_id" must be a valid process ID',
        );
      }
    }
    if (args.service !== undefined) {
      if (typeof args.service !== "string" || args.service.trim().length === 0) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_logs: "service" must be a non-empty string',
        );
      }
    }
    let tail = DEFAULT_LOGS_TAIL;
    if (args.tail !== undefined) {
      if (
        typeof args.tail !== "number" ||
        !Number.isInteger(args.tail) ||
        args.tail < 1 ||
        args.tail > MAX_LOGS_TAIL
      ) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          `Invalid params for wtlane_logs: "tail" must be an integer between 1 and ${MAX_LOGS_TAIL}`,
        );
      }
      tail = args.tail;
    }
    if (args.errors_only !== undefined && typeof args.errors_only !== "boolean") {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_logs: "errors_only" must be a boolean',
      );
    }
    if (args.grep !== undefined && typeof args.grep !== "string") {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_logs: "grep" must be a string',
      );
    }
    let sinceSec: number | undefined;
    if (args.since_sec !== undefined) {
      if (
        typeof args.since_sec !== "number" ||
        !Number.isInteger(args.since_sec) ||
        args.since_sec < 1 ||
        args.since_sec > 86_400
      ) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_logs: "since_sec" must be an integer between 1 and 86400',
        );
      }
      sinceSec = args.since_sec;
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_logs");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const worktree = await detectWorktree(cwdCheck.cwd);
      const workspaceId = worktree.workspaceId;
      const procIdArg = typeof args.proc_id === "string" ? args.proc_id : undefined;
      const serviceArg = typeof args.service === "string" ? args.service.trim() : undefined;
      const errorsOnly = Boolean(args.errors_only);
      const grep = typeof args.grep === "string" && args.grep.length > 0 ? args.grep : undefined;
      const effectiveStateDir = this.resolveEffectiveStateDir();

      // Use UDS RPC fast-path when no local-only filters (`since_sec` / `service`) are requested.
      if (sinceSec === undefined && serviceArg === undefined) {
        const rpc = await queryProxyRpcLogs(effectiveStateDir, {
          workspaceId,
          procId: procIdArg,
          tail,
          errorsOnly,
          grep,
        });
        if (rpc?.ok) {
          const safeLines =
            rpc.lines.length > 0 ? redactText(rpc.lines.join("\n")).split("\n") : [];
          return makeSuccessResponse(
            id,
            makeToolResult({
              ok: true,
              source: "uds_rpc",
              workspace_id: workspaceId,
              proc_id: rpc.proc_id,
              exists: rpc.exists,
              total_bytes: rpc.total_bytes,
              total_lines_returned: safeLines.length,
              lines: safeLines,
            }),
          );
        }
      }

      // Local fallback reading strictly canonical paths inside verified `logs/`.
      const candidates = await listWorkspaceLogCandidates(workspaceId, this.registryOptions);
      const selected = procIdArg
        ? candidates.find((c) => c.procId === procIdArg)
        : serviceArg
          ? (candidates.find((c) =>
              (c.commandDisplay ?? "").toLowerCase().includes(serviceArg.toLowerCase()),
            ) ?? candidates[0])
          : candidates[0];

      if (!selected && procIdArg) {
        return makeSuccessResponse(
          id,
          makeToolResult({
            ok: true,
            source: "local_fallback",
            workspace_id: workspaceId,
            proc_id: procIdArg,
            exists: false,
            total_bytes: 0,
            total_lines_returned: 0,
            lines: [],
          }),
        );
      }

      if (!selected) {
        return makeSuccessResponse(
          id,
          makeToolResult({
            ok: true,
            source: "local_fallback",
            workspace_id: workspaceId,
            proc_id: null,
            exists: false,
            total_bytes: 0,
            total_lines_returned: 0,
            lines: [],
          }),
        );
      }

      const readWindow =
        errorsOnly || grep !== undefined || sinceSec !== undefined
          ? Math.min(2_000, Math.max(tail * 4, 400))
          : tail;
      const tailRes = await readTailLines(selected.logPath, readWindow);

      let lines =
        tailRes.exists && tailRes.lines.length > 0
          ? redactText(tailRes.lines.join("\n")).split("\n")
          : [];

      if (sinceSec !== undefined && lines.length > 0) {
        const cutoffMs = Date.now() - sinceSec * 1_000;
        const filteredByTime: string[] = [];
        let lastSeenTsMs: number | null = null;
        for (const line of lines) {
          const tsMs = extractTimestampMsFromLogLine(line);
          if (tsMs !== null) {
            lastSeenTsMs = tsMs;
            if (tsMs >= cutoffMs) {
              filteredByTime.push(line);
            }
          } else if (lastSeenTsMs === null || lastSeenTsMs >= cutoffMs) {
            filteredByTime.push(line);
          }
        }
        lines = filteredByTime;
      }

      if (errorsOnly) {
        lines = filterErrorLogLines(lines);
      }
      if (grep !== undefined) {
        const needle = grep.toLowerCase();
        lines = lines.filter((line) => line.toLowerCase().includes(needle));
      }

      const finalLines = lines.slice(-tail).map(redactTextLine);

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          source: "local_fallback",
          workspace_id: workspaceId,
          proc_id: selected.procId,
          ...(selected.commandDisplay
            ? { command_display: redactTextLine(selected.commandDisplay) }
            : {}),
          alive: selected.alive,
          exists: tailRes.exists,
          total_bytes: tailRes.totalBytes,
          total_lines_returned: finalLines.length,
          lines: finalLines,
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeTrafficTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_TRAFFIC_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_traffic: unsupported argument(s): ${unknownKeys.join(", ")}`,
      );
    }

    let statusGte: number | undefined;
    if (args.status_gte !== undefined) {
      if (
        typeof args.status_gte !== "number" ||
        !Number.isInteger(args.status_gte) ||
        args.status_gte < 100 ||
        args.status_gte > 599
      ) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_traffic: "status_gte" must be an integer between 100 and 599',
        );
      }
      statusGte = args.status_gte;
    }

    let limit = DEFAULT_TRAFFIC_LIMIT;
    if (args.limit !== undefined) {
      if (
        typeof args.limit !== "number" ||
        !Number.isInteger(args.limit) ||
        args.limit < 1 ||
        args.limit > MAX_TRAFFIC_LIMIT
      ) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          `Invalid params for wtlane_traffic: "limit" must be an integer between 1 and ${MAX_TRAFFIC_LIMIT}`,
        );
      }
      limit = args.limit;
    }

    let serviceFilter: string | undefined;
    if (args.service !== undefined) {
      if (typeof args.service !== "string" || args.service.trim().length === 0) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_traffic: "service" must be a non-empty string',
        );
      }
      serviceFilter = args.service.trim().toLowerCase();
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_traffic");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const worktree = await detectWorktree(cwdCheck.cwd);
      const workspaceId = worktree.workspaceId;
      const effectiveStateDir = this.resolveEffectiveStateDir();

      let registeredSlug: string | undefined;
      try {
        const reg = await readRegistry(this.registryOptions);
        registeredSlug = reg.workspaces[workspaceId]?.slug;
      } catch {
        // Ignore missing/unreadable registry for read-only traffic query.
      }

      const snapshot = await getBuiltinProxyTelemetry({
        stateDir: effectiveStateDir,
        env: this.env,
      });

      if (!snapshot) {
        return makeSuccessResponse(
          id,
          makeToolResult({
            ok: true,
            workspace_id: workspaceId,
            telemetry_available: false,
            reason: "Built-in proxy daemon is not running or telemetry is unavailable.",
            total_matched: 0,
            traffic: [],
          }),
        );
      }

      const matched = snapshot.recent
        .filter((rec) => {
          const sameLane =
            rec.workspace_id === workspaceId ||
            (registeredSlug !== undefined && rec.slug === registeredSlug);
          if (!sameLane) {
            return false;
          }
          if (statusGte !== undefined && rec.status < statusGte) {
            return false;
          }
          if (serviceFilter !== undefined && rec.service.toLowerCase() !== serviceFilter) {
            return false;
          }
          return true;
        })
        .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));

      const limited = matched.slice(0, limit).map((rec) => ({
        ts: rec.ts,
        protocol: rec.protocol,
        method: rec.method,
        pathname: redactTextLine(rec.pathname),
        status: rec.status,
        duration_ms: rec.duration_ms,
        service: rec.service,
        slug: rec.slug,
      }));

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          workspace_id: workspaceId,
          telemetry_available: true,
          total_matched: matched.length,
          traffic: limited,
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeRecentErrorsTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_RECENT_ERRORS_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_recent_errors: unsupported argument(s): ${unknownKeys.join(", ")}`,
      );
    }

    let windowSec = DEFAULT_ERROR_LOOKBACK_SEC;
    if (args.window_sec !== undefined) {
      if (
        typeof args.window_sec !== "number" ||
        !Number.isInteger(args.window_sec) ||
        args.window_sec < 1 ||
        args.window_sec > 86_400
      ) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_recent_errors: "window_sec" must be an integer between 1 and 86400',
        );
      }
      windowSec = args.window_sec;
    }

    let limit = DEFAULT_RECENT_ERRORS_LIMIT;
    if (args.limit !== undefined) {
      if (
        typeof args.limit !== "number" ||
        !Number.isInteger(args.limit) ||
        args.limit < 1 ||
        args.limit > MAX_RECENT_ERRORS_LIMIT
      ) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          `Invalid params for wtlane_recent_errors: "limit" must be an integer between 1 and ${MAX_RECENT_ERRORS_LIMIT}`,
        );
      }
      limit = args.limit;
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_recent_errors");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const worktree = await detectWorktree(cwdCheck.cwd);
      const workspaceId = worktree.workspaceId;
      const effectiveStateDir = this.resolveEffectiveStateDir();

      // Fast path via UDS RPC when proxy daemon is running.
      const rpc = await queryProxyRpcRecentErrors(effectiveStateDir, {
        workspaceId,
        windowSec,
        limit,
      });
      if (rpc?.ok) {
        return makeSuccessResponse(
          id,
          makeToolResult({
            ok: true,
            source: "uds_rpc",
            workspace_id: workspaceId,
            window_sec: rpc.window_sec,
            correlated_errors: rpc.correlated_errors.map((item) => ({
              ...item,
              ...(item.http
                ? {
                    http: {
                      ...item.http,
                      pathname: redactTextLine(item.http.pathname),
                    },
                  }
                : {}),
              ...(item.process
                ? {
                    process: {
                      ...item.process,
                      command_display: redactTextLine(item.process.command_display),
                    },
                  }
                : {}),
              stack_excerpt:
                item.stack_excerpt.length > 0
                  ? redactText(item.stack_excerpt.join("\n")).split("\n")
                  : [],
            })),
            next_tool_hints: rpc.next_tool_hints,
          }),
        );
      }

      // Local fallback combining optional proxy telemetry + verified canonical workspace logs.
      const [telemetrySnapshot, candidates] = await Promise.all([
        getBuiltinProxyTelemetry({ stateDir: effectiveStateDir, env: this.env }),
        listWorkspaceLogCandidates(workspaceId, this.registryOptions),
      ]);

      const laneTelemetry = (telemetrySnapshot?.recent ?? []).filter(
        (rec) => rec.workspace_id === workspaceId,
      );

      const logSources: ErrorLogSource[] = candidates.map((c) => ({
        proc_id: c.procId,
        command_display: redactTextLine(c.commandDisplay ?? "(exited process)"),
        alive: c.alive,
        log_path: c.logPath,
        ...(c.startedAt ? { started_at: c.startedAt } : {}),
        mtime_ms: c.mtimeMs,
      }));

      const correlated = await collectAndCorrelateLaneErrors({
        telemetryRecords: laneTelemetry,
        logSources,
        windowSec,
        limit,
      });

      return makeSuccessResponse(
        id,
        makeToolResult({
          ok: true,
          source: "local_fallback",
          workspace_id: workspaceId,
          window_sec: windowSec,
          correlated_errors: correlated.correlated_errors,
          next_tool_hints: correlated.next_tool_hints,
        }),
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeRestartTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_RESTART_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_restart: unsupported argument(s): ${unknownKeys.join(", ")} (arbitrary commands/args are forbidden)`,
      );
    }

    if (args.proc_id !== undefined) {
      if (typeof args.proc_id !== "string" || !PROC_ID_PATTERN.test(args.proc_id)) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_restart: "proc_id" must be a valid process ID',
        );
      }
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_restart");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const targetCwd = cwdCheck.cwd;
      const worktree = await detectWorktree(targetCwd);
      const workspaceId = worktree.workspaceId;
      const requestedProcId = typeof args.proc_id === "string" ? args.proc_id : undefined;

      // Hard security invariant: NEVER allow ops mutations on the primary git worktree.
      if (worktree.isPrimary) {
        await this.appendAuditFailClosed(workspaceId, {
          action: "wtlane_restart",
          outcome: "denied",
          actor: "mcp",
          reason: "PRIMARY_LANE_FORBIDDEN",
          details: {
            ...(requestedProcId ? { proc_id: requestedProcId } : {}),
            worktree_path: worktree.path,
          },
        });

        return makeSuccessResponse(
          id,
          makeToolResult(
            {
              ok: false,
              error: {
                code: "PRIMARY_LANE_FORBIDDEN",
                status: 403,
                message:
                  "Refusing to restart processes in the primary git worktree. Switch to an isolated linked worktree.",
              },
            },
            true,
          ),
        );
      }

      // Serialize all workspace mutations under `$WTLANE_STATE_DIR/workspaces/<id>/ops.lock`.
      return await withWorkspaceOpsLock(
        workspaceId,
        async () => {
          // Pre-flight audit target verification BEFORE any mutation/stop so a
          // compromised (e.g. symlinked) audit.jsonl fails closed without killing
          // any running managed process.
          await assertSafeWorkspaceAuditTarget(workspaceId, this.registryOptions);

          let target: ProcessLedgerEntry | null = null;
          if (requestedProcId) {
            target = await readProcessLedgerEntry(
              workspaceId,
              requestedProcId,
              this.registryOptions,
            );
            if (!target) {
              await this.appendAuditFailClosed(workspaceId, {
                action: "wtlane_restart",
                outcome: "denied",
                actor: "mcp",
                reason: "PROCESS_NOT_FOUND",
                details: { proc_id: requestedProcId },
              });

              return makeSuccessResponse(
                id,
                makeToolResult(
                  {
                    ok: false,
                    error: {
                      code: "PROCESS_NOT_FOUND",
                      message: `Managed process "${requestedProcId}" was not found in this lane.`,
                    },
                  },
                  true,
                ),
              );
            }
          } else {
            const entries = await listWorkspaceProcessEntries(workspaceId, this.registryOptions);
            if (entries.length === 0) {
              await this.appendAuditFailClosed(workspaceId, {
                action: "wtlane_restart",
                outcome: "denied",
                actor: "mcp",
                reason: "NO_MANAGED_PROCESS",
              });

              return makeSuccessResponse(
                id,
                makeToolResult(
                  {
                    ok: false,
                    error: {
                      code: "NO_MANAGED_PROCESS",
                      message:
                        "No managed process is registered in this lane. Start one with `wtlane exec --daemon -- <cmd>` first.",
                    },
                  },
                  true,
                ),
              );
            }
            if (entries.length === 1) {
              target = entries[0] ?? null;
            } else {
              const tracked = await listManagedProcessesWithStatus(
                workspaceId,
                this.registryOptions,
              );
              const aliveItems = tracked.filter((item) => item.alive);
              if (aliveItems.length === 1 && aliveItems[0]) {
                target = aliveItems[0].entry;
              } else {
                await this.appendAuditFailClosed(workspaceId, {
                  action: "wtlane_restart",
                  outcome: "denied",
                  actor: "mcp",
                  reason: "AMBIGUOUS_PROCESS",
                  details: { count: entries.length },
                });

                return makeSuccessResponse(
                  id,
                  makeToolResult(
                    {
                      ok: false,
                      error: {
                        code: "AMBIGUOUS_PROCESS",
                        message:
                          "Multiple managed processes exist in this lane; specify an explicit proc_id.",
                        details: {
                          candidates: entries.map((e) => ({
                            proc_id: e.proc_id,
                            command_display: redactTextLine(e.command_display),
                          })),
                        },
                      },
                    },
                    true,
                  ),
                );
              }
            }
          }

          if (
            !target ||
            target.restartable === false ||
            !target.restart_spec ||
            hasInlineSecretInCommandArgs(target.restart_spec.executable, target.restart_spec.args)
          ) {
            await this.appendAuditFailClosed(workspaceId, {
              action: "wtlane_restart",
              outcome: "denied",
              actor: "mcp",
              reason: "NON_RESTARTABLE_SECRET_ARGS",
              details: {
                proc_id: target?.proc_id ?? requestedProcId,
                ...(target ? { command_display: target.command_display } : {}),
              },
            });

            return makeSuccessResponse(
              id,
              makeToolResult(
                {
                  ok: false,
                  error: {
                    code: "NON_RESTARTABLE_SECRET_ARGS",
                    message:
                      "Refusing to restart process: it was launched with inline secret arguments or has no persisted restart_spec. Restart it manually via `wtlane exec`.",
                  },
                },
                true,
              ),
            );
          }

          // Re-check Primary-State Fuse and re-render lane environment before restarting.
          let prepared: Awaited<ReturnType<typeof prepareExecContext>>;
          try {
            prepared = await prepareExecContext({
              worktreePath: targetCwd,
              registry: this.registryOptions,
              env: this.env,
              proxyManager: this.proxyManager,
              unsafeAllowPrimaryState: false,
            });
          } catch (fuseOrEnvError) {
            await this.appendAuditFailClosed(workspaceId, {
              action: "wtlane_restart",
              outcome: "denied",
              actor: "mcp",
              reason:
                fuseOrEnvError instanceof PrimaryFuseError
                  ? "PRIMARY_FUSE_BLOCKED"
                  : "PREPARE_ENV_FAILED",
              details: {
                proc_id: target.proc_id,
                message:
                  fuseOrEnvError instanceof Error ? fuseOrEnvError.message : String(fuseOrEnvError),
              },
            });

            return makeSuccessResponse(
              id,
              makeToolResult(buildToolErrorPayload(fuseOrEnvError), true),
            );
          }

          // Stop previous PGID via 4-tuple anti-PID-reuse guard.
          const stopRes = await stopProcessGroup(target, {
            stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS,
          });
          await deleteProcessLedgerEntry(workspaceId, target.proc_id, this.registryOptions).catch(
            () => {},
          );

          // Spawn replacement daemon strictly using persisted `restart_spec` (never caller args).
          let started: Awaited<ReturnType<typeof startManagedDaemonProcess>>;
          try {
            started = await startManagedDaemonProcess({
              workspaceId,
              command: target.restart_spec.executable,
              args: target.restart_spec.args,
              cwd: target.cwd,
              env: prepared.childEnv,
              hostEnv: this.env,
              stateOptions: this.registryOptions,
            });
          } catch (startError) {
            await this.appendAuditFailClosed(workspaceId, {
              action: "wtlane_restart",
              outcome: "error",
              actor: "mcp",
              reason: "RESTART_SPAWN_FAILED",
              details: {
                previous_proc_id: target.proc_id,
                previous_pid: target.pid,
                stop_status: stopRes.status,
                command_display: target.command_display,
                message: startError instanceof Error ? startError.message : String(startError),
              },
            });
            return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(startError), true));
          }

          await this.appendAuditFailClosed(workspaceId, {
            action: "wtlane_restart",
            outcome: "allowed",
            actor: "mcp",
            details: {
              previous_proc_id: target.proc_id,
              previous_pid: target.pid,
              stop_status: stopRes.status,
              new_proc_id: started.procId,
              new_pid: started.pid,
              new_pgid: started.pgid,
              command_display: started.commandDisplay,
            },
          });

          return makeSuccessResponse(
            id,
            makeToolResult({
              ok: true,
              workspace_id: workspaceId,
              previous: {
                proc_id: target.proc_id,
                pid: target.pid,
                pgid: target.pgid,
                stop_status: stopRes.status,
              },
              restarted: {
                proc_id: started.procId,
                pid: started.pid,
                pgid: started.pgid,
                mode: started.mode,
                started_at: started.startedAt,
                command_display: redactTextLine(started.commandDisplay),
              },
            }),
          );
        },
        this.registryOptions,
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeSnapshotTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_SNAPSHOT_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_snapshot: unsupported argument(s): ${unknownKeys.join(", ")} (arbitrary commands/args are forbidden)`,
      );
    }

    let snapshotName: string | undefined;
    if (args.name !== undefined) {
      if (typeof args.name !== "string" || args.name.trim().length === 0) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          'Invalid params for wtlane_snapshot: "name" must be a non-empty string',
        );
      }
      try {
        snapshotName = assertValidSnapshotName(args.name.trim());
      } catch (err) {
        return makeErrorResponse(
          id,
          JSONRPC_INVALID_PARAMS,
          `Invalid params for wtlane_snapshot: ${err instanceof Error ? err.message : "invalid snapshot name"}`,
        );
      }
    }

    if (args.force !== undefined && typeof args.force !== "boolean") {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_snapshot: "force" must be a boolean',
      );
    }

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_snapshot");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const targetCwd = cwdCheck.cwd;
      const worktree = await detectWorktree(targetCwd);
      const workspaceId = worktree.workspaceId;

      if (worktree.isPrimary) {
        await this.appendAuditFailClosed(workspaceId, {
          action: "wtlane_snapshot",
          outcome: "denied",
          actor: "mcp",
          reason: "PRIMARY_LANE_FORBIDDEN",
          details: {
            ...(snapshotName ? { name: snapshotName } : {}),
            worktree_path: worktree.path,
          },
        });
        return makeSuccessResponse(
          id,
          makeToolResult(
            {
              ok: false,
              error: {
                code: "PRIMARY_LANE_FORBIDDEN",
                status: 403,
                message:
                  "Refusing to create database snapshots in the primary git worktree. Switch to an isolated linked worktree.",
              },
            },
            true,
          ),
        );
      }

      return await withWorkspaceOpsLock(
        workspaceId,
        async () => {
          // Pre-flight audit target verification BEFORE creating any snapshot so a
          // compromised (e.g. symlinked) audit.jsonl fails closed cleanly.
          await assertSafeWorkspaceAuditTarget(workspaceId, this.registryOptions);

          try {
            const res = await saveLaneSnapshot({
              worktreePath: targetCwd,
              registry: this.registryOptions,
              env: this.env,
              name: snapshotName,
              kind: "manual",
              trigger: "manual",
              force: Boolean(args.force),
            });

            await this.appendAuditFailClosed(workspaceId, {
              action: "wtlane_snapshot",
              outcome: "allowed",
              actor: "mcp",
              details: {
                snapshot_id: res.snapshot?.id ?? null,
                snapshot_name: res.snapshot?.name ?? null,
                skipped: res.skipped,
                pg_over_500mb_skip: res.pgOver500MbSkip,
                duration_ms: res.durationMs,
              },
            });

            return makeSuccessResponse(
              id,
              makeToolResult({
                ok: true,
                workspace_id: workspaceId,
                slug: res.slug,
                snapshot: res.snapshot,
                skipped: res.skipped,
                pg_over_500mb_skip: res.pgOver500MbSkip,
                duration_ms: res.durationMs,
                warnings: res.warnings.map(sanitizeDiagnosticText),
                next_tool_hints: ["wtlane_restore", "wtlane_status"],
              }),
            );
          } catch (snapError) {
            await this.appendAuditFailClosed(workspaceId, {
              action: "wtlane_snapshot",
              outcome: "error",
              actor: "mcp",
              reason: classifyCliError(snapError).code,
              details: {
                ...(snapshotName ? { name: snapshotName } : {}),
                message: snapError instanceof Error ? snapError.message : String(snapError),
              },
            });
            return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(snapError), true));
          }
        },
        this.registryOptions,
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }

  private async executeRestoreTool(
    id: JsonRpcId,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_RESTORE_ARG_KEYS.has(key));
    if (unknownKeys.length > 0) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        `Invalid params for wtlane_restore: unsupported argument(s): ${unknownKeys.join(", ")} (arbitrary commands/args are forbidden)`,
      );
    }

    const validateRestoreSelector = (
      rawVal: unknown,
      fieldName: "name" | "snapshot",
    ):
      | { readonly ok: true; readonly value: string }
      | { readonly ok: false; readonly error: JsonRpcResponse } => {
      if (typeof rawVal !== "string" || rawVal.trim().length === 0) {
        return {
          ok: false,
          error: makeErrorResponse(
            id,
            JSONRPC_INVALID_PARAMS,
            `Invalid params for wtlane_restore: "${fieldName}" must be a non-empty string`,
          ),
        };
      }
      const trimmed = rawVal.trim();
      if (trimmed.toLowerCase() !== "latest") {
        const validAsId = SNAPSHOT_ID_PATTERN.test(trimmed);
        let validAsName = false;
        try {
          assertValidSnapshotName(trimmed);
          validAsName = true;
        } catch {
          validAsName = false;
        }
        if (
          trimmed.includes("..") ||
          trimmed.includes("/") ||
          trimmed.includes("\\") ||
          hasAsciiControlChar(trimmed) ||
          (!validAsId && !validAsName)
        ) {
          return {
            ok: false,
            error: makeErrorResponse(
              id,
              JSONRPC_INVALID_PARAMS,
              `Invalid params for wtlane_restore: invalid snapshot selector "${trimmed}"`,
            ),
          };
        }
      }
      return { ok: true, value: trimmed };
    };

    let validatedName: string | undefined;
    if (args.name !== undefined) {
      const check = validateRestoreSelector(args.name, "name");
      if (!check.ok) {
        return check.error;
      }
      validatedName = check.value;
    }

    let validatedSnapshot: string | undefined;
    if (args.snapshot !== undefined) {
      const check = validateRestoreSelector(args.snapshot, "snapshot");
      if (!check.ok) {
        return check.error;
      }
      validatedSnapshot = check.value;
    }

    if (
      validatedName !== undefined &&
      validatedSnapshot !== undefined &&
      validatedName !== validatedSnapshot
    ) {
      return makeErrorResponse(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params for wtlane_restore: conflicting "name" and "snapshot" arguments',
      );
    }

    const targetSelector = validatedName ?? validatedSnapshot ?? "latest";

    const cwdCheck = await resolveValidatedCwd(this.cwd, args, "wtlane_restore");
    if (!cwdCheck.ok) {
      return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, cwdCheck.message);
    }

    try {
      const targetCwd = cwdCheck.cwd;
      const worktree = await detectWorktree(targetCwd);
      const workspaceId = worktree.workspaceId;

      if (worktree.isPrimary) {
        await this.appendAuditFailClosed(workspaceId, {
          action: "wtlane_restore",
          outcome: "denied",
          actor: "mcp",
          reason: "PRIMARY_LANE_FORBIDDEN",
          details: {
            target: targetSelector,
            worktree_path: worktree.path,
          },
        });
        return makeSuccessResponse(
          id,
          makeToolResult(
            {
              ok: false,
              error: {
                code: "PRIMARY_LANE_FORBIDDEN",
                status: 403,
                message:
                  "Refusing to restore database snapshots in the primary git worktree. Switch to an isolated linked worktree.",
              },
            },
            true,
          ),
        );
      }

      return await withWorkspaceOpsLock(
        workspaceId,
        async () => {
          // Pre-flight audit target verification BEFORE mutating the lane database.
          await assertSafeWorkspaceAuditTarget(workspaceId, this.registryOptions);

          try {
            const res = await restoreLaneSnapshot({
              worktreePath: targetCwd,
              registry: this.registryOptions,
              env: this.env,
              target: targetSelector,
            });

            await this.appendAuditFailClosed(workspaceId, {
              action: "wtlane_restore",
              outcome: "allowed",
              actor: "mcp",
              details: {
                restored_id: res.restored.id,
                restored_name: res.restored.name,
                safety_snapshot_id: res.safetySnapshot?.id ?? null,
                duration_ms: res.durationMs,
              },
            });

            return makeSuccessResponse(
              id,
              makeToolResult({
                ok: true,
                workspace_id: workspaceId,
                slug: res.slug,
                restored: res.restored,
                safety_snapshot: res.safetySnapshot,
                safety_skipped_over_500mb: res.safetySkippedOver500Mb,
                duration_ms: res.durationMs,
                warnings: res.warnings.map(sanitizeDiagnosticText),
                next_tool_hints: ["wtlane_recent_errors", "wtlane_status"],
              }),
            );
          } catch (restoreError) {
            await this.appendAuditFailClosed(workspaceId, {
              action: "wtlane_restore",
              outcome: "error",
              actor: "mcp",
              reason: classifyCliError(restoreError).code,
              details: {
                target: targetSelector,
                message:
                  restoreError instanceof Error ? restoreError.message : String(restoreError),
              },
            });
            return makeSuccessResponse(
              id,
              makeToolResult(buildToolErrorPayload(restoreError), true),
            );
          }
        },
        this.registryOptions,
      );
    } catch (error) {
      return makeSuccessResponse(id, makeToolResult(buildToolErrorPayload(error), true));
    }
  }
}

export function createMcpServer(options: McpServerOptions = {}): WtlaneMcpServer {
  return new WtlaneMcpServer(options);
}

function decodeLineBuffer(chunks: readonly Buffer[], totalBytes: number): string {
  const combined =
    chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks, totalBytes);
  const withoutCr =
    combined.length > 0 && combined[combined.length - 1] === 0x0d
      ? combined.subarray(0, combined.length - 1)
      : combined;
  return withoutCr.toString("utf8");
}

/**
 * Starts the read-only wtlane MCP stdio server over newline-delimited JSON-RPC 2.0
 * with a strict `MAX_MCP_MESSAGE_BYTES` (1 MiB) per-line byte limit.
 * Strictly writes ONLY JSON-RPC frames to `output` (default `process.stdout`);
 * any diagnostics go exclusively to `stderr` (default `process.stderr`).
 */
export async function runMcpStdioServer(options: McpServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const writeStderr = options.stderr ?? ((msg: string) => process.stderr.write(msg));
  const server = createMcpServer(options);

  // Serialize message handling so responses are emitted in strict request order
  // and uncaught errors can never terminate the stdio loop.
  let queue: Promise<void> = Promise.resolve();

  const enqueueLine = (line: string): void => {
    queue = queue
      .then(async () => {
        try {
          const response = await server.handleRawLine(line);
          if (response !== null) {
            output.write(`${JSON.stringify(response)}\n`);
          }
        } catch (error) {
          const msg = sanitizeDiagnosticText(
            error instanceof Error ? error.message : String(error),
          );
          writeStderr(`wtlane mcp: internal error handling message: ${msg}\n`);
          const fallback = makeErrorResponse(null, JSONRPC_INTERNAL_ERROR, "Internal server error");
          output.write(`${JSON.stringify(fallback)}\n`);
        }
      })
      .catch((error) => {
        const msg = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
        writeStderr(`wtlane mcp: stream write error: ${msg}\n`);
      });
  };

  const enqueueOversizedError = (): void => {
    queue = queue
      .then(async () => {
        const response = makeErrorResponse(
          null,
          JSONRPC_INVALID_REQUEST,
          "Invalid Request: message exceeds maximum size",
        );
        output.write(`${JSON.stringify(response)}\n`);
      })
      .catch((error) => {
        const msg = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
        writeStderr(`wtlane mcp: stream write error: ${msg}\n`);
      });
  };

  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let discardingOversizedLine = false;

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      void queue.finally(() => resolve());
    };

    const onData = (rawChunk: Buffer | string): void => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
      let offset = 0;

      while (offset < chunk.length) {
        const newlineIdx = chunk.indexOf(0x0a, offset);

        if (discardingOversizedLine) {
          if (newlineIdx === -1) {
            offset = chunk.length;
          } else {
            discardingOversizedLine = false;
            enqueueOversizedError();
            offset = newlineIdx + 1;
          }
          continue;
        }

        if (newlineIdx === -1) {
          const slice = chunk.subarray(offset);
          if (lineBytes + slice.length > MAX_MCP_MESSAGE_BYTES) {
            // Immediately drop buffered bytes to keep memory strictly bounded.
            lineChunks = [];
            lineBytes = 0;
            discardingOversizedLine = true;
          } else if (slice.length > 0) {
            lineChunks.push(slice);
            lineBytes += slice.length;
          }
          offset = chunk.length;
        } else {
          let segEnd = newlineIdx;
          if (segEnd > offset && chunk[segEnd - 1] === 0x0d) {
            segEnd -= 1;
          }
          const seg = chunk.subarray(offset, segEnd);
          const totalBytes = lineBytes + seg.length;

          if (totalBytes > MAX_MCP_MESSAGE_BYTES) {
            lineChunks = [];
            lineBytes = 0;
            enqueueOversizedError();
          } else {
            if (seg.length > 0) {
              lineChunks.push(seg);
            }
            const decoded = decodeLineBuffer(lineChunks, totalBytes);
            lineChunks = [];
            lineBytes = 0;
            enqueueLine(decoded);
          }
          offset = newlineIdx + 1;
        }
      }
    };

    const onEnd = (): void => {
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        enqueueOversizedError();
      } else if (lineBytes > 0) {
        const decoded = decodeLineBuffer(lineChunks, lineBytes);
        lineChunks = [];
        lineBytes = 0;
        enqueueLine(decoded);
      }
      finish();
    };

    const onError = (error: Error): void => {
      writeStderr(`wtlane mcp: input stream error: ${sanitizeDiagnosticText(error.message)}\n`);
      finish();
    };

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("close", finish);
    input.once("error", onError);
  });
}
