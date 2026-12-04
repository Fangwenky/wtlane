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
import { runDoctor } from "../core/doctor.js";
import { runEnv, runStatus, runUp } from "../core/orchestrator.js";
import { PrimaryFuseError, sanitizeDiagnosticText } from "../core/primary-fuse.js";
import type { RegistryOptions } from "../core/registry.js";
import type { ResourceMetadata } from "../core/registry-schema.js";
import { detectWorktree } from "../core/worktree.js";
import { createDefaultProxyManager, type ProxyContext, type ProxyManager } from "../proxy/index.js";
import { resolveGlobalConfigPath } from "../utils/xdg.js";

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

/** Maximum allowed size (in UTF-8 bytes) for a single newline-delimited JSON-RPC frame. */
export const MAX_MCP_MESSAGE_BYTES = 1024 * 1024;

export const REDACTED_PLACEHOLDER = "[REDACTED]" as const;

/**
 * Matches sensitive environment variable key names across UPPER_SNAKE_CASE,
 * concatenated prefixes (`PGPASSWORD`, `DBPASSWORD`, `CLIENTSECRET`, `APPTOKEN`,
 * `PGPASS`), and camelCase boundaries while avoiding false positives on benign
 * identifiers such as `COMPASS`, `BYPASS`, `PASSPORT`, `AUTHOR`, `TOKENIZER`,
 * `DATABASE_URL`, `PORT`, and `APP_URL`.
 */
export const SENSITIVE_KEY_PATTERN =
  /(?:(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|SECRETS|TOKEN|TOKENS|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGNING_?KEY|MASTER_?KEY|ENCRYPTION_?KEY|SESSION_?KEY|CLIENT_?KEY|CREDENTIAL|CREDENTIALS|HMAC_?KEY|CERT(?:IFICATE)?_?KEY)(?:$|_)|(?:^|_)(?:(?:PG|DB|REDIS|MYSQL|MONGO|SMTP|MAIL|FTP|SSH|ADMIN|USER|APP|ROOT|CLIENT)PASS|PASS)(?:$|_)|(?:^|_)AUTH(?:ORIZATION)?(?:$|_))/i;

const SENSITIVE_QUERY_KEYS = new Set([
  "password",
  "passwd",
  "pwd",
  "token",
  "secret",
  "auth",
  "api_key",
  "apikey",
  "access_token",
  "x-amz-signature",
  "signature",
  "sig",
]);

const URI_WITH_SCHEME_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/gi;
const CREDENTIAL_URI_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const SENSITIVE_QUERY_PARAM_PATTERN =
  /[?&](?:password|passwd|pwd|token|secret|auth|api[_-]?key|access[_-]?token|x-amz-signature|signature|sig)=[^&#\s]+/i;
const SENSITIVE_QUERY_PARAM_REPLACE_PATTERN =
  /([?&](?:password|passwd|pwd|token|secret|auth|api[_-]?key|access[_-]?token|x-amz-signature|signature|sig)=)[^&#\s"'`]+/gi;
const KV_PASSWORD_PATTERN = /(^|[\s;])(password|passwd|pwd)(\s*=\s*)(?:'[^']*'|"[^"]*"|[^\s;]+)/gi;
const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/i;
const BEARER_TOKEN_PATTERN = /\bbearer\s+[a-z0-9._~+/=-]{8,}/i;
const AUTH_HEADER_BASIC_PATTERN = /\bauthorization\s*[:=]\s*basic\s+[a-z0-9+/=]{4,}/i;
const BASIC_TOKEN_CANDIDATE_PATTERN = /\bbasic\s+([A-Za-z0-9+/]+={0,2})(?=$|[\s"'`,;)\]}])/gi;
const KNOWN_SECRET_TOKEN_PREFIX_PATTERN =
  /(?:^|[\s"'`=:,;([{])(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})(?=$|[\s"'`,;)\]}])/i;

function normalizeKeyForSensitivityCheck(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function isSensitiveEnvKey(key: string): boolean {
  const normalized = normalizeKeyForSensitivityCheck(key);
  if (normalized.length === 0) {
    return false;
  }
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

function isCanonicalBase64BasicCredential(token: string): boolean {
  if (token.length < 4 || token.length % 4 === 1) {
    return false;
  }
  const normalized = token.replace(/=+$/, "");
  const padded =
    token.length % 4 === 0 ? token : token.padEnd(token.length + (4 - (token.length % 4)), "=");
  const decoded = Buffer.from(padded, "base64");
  if (decoded.length === 0) {
    return false;
  }
  if (decoded.toString("base64").replace(/=+$/, "") !== normalized) {
    return false;
  }
  const text = decoded.toString("utf8");
  if (!text.includes(":") || text.includes("\uFFFD")) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function containsBasicAuthSecret(value: string): boolean {
  if (AUTH_HEADER_BASIC_PATTERN.test(value)) {
    return true;
  }
  BASIC_TOKEN_CANDIDATE_PATTERN.lastIndex = 0;
  let match = BASIC_TOKEN_CANDIDATE_PATTERN.exec(value);
  while (match !== null) {
    const candidate = match[1];
    if (candidate && (isCanonicalBase64BasicCredential(candidate) || candidate.length >= 12)) {
      return true;
    }
    match = BASIC_TOKEN_CANDIDATE_PATTERN.exec(value);
  }
  return false;
}

/**
 * Redacts userinfo credentials in a URI to `scheme://***:***@host/...` and
 * masks sensitive query parameters (`password`, `token`, `secret`, `api_key`, etc.).
 */
export function redactUriCredentials(rawUri: string): string {
  try {
    const parsed = new URL(rawUri);
    let mutated = false;
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
      mutated = true;
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "***");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUri;
  } catch {
    return rawUri
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***:***@")
      .replace(SENSITIVE_QUERY_PARAM_REPLACE_PATTERN, "$1***");
  }
}

/**
 * Strictly redacts a single environment variable value for MCP responses:
 * - Any non-empty value under a sensitive key name -> `"[REDACTED]"` (no URI exemption)
 * - PEM private keys, HTTP Basic/Bearer credentials, and known API token prefixes -> `"[REDACTED]"`
 * - Credential-bearing URIs & sensitive query params (`password`, `token`, `x-amz-signature`, `signature`, `sig`, etc.) -> `scheme://***:***@host/...` / `param=***`
 * - libpq / ODBC key-value connection string passwords (`password=...`, `passwd=...`, `pwd=...`) -> `password=***`
 */
export function redactEnvValue(
  key: string,
  value: string,
): { readonly value: string; readonly redacted: boolean } {
  if (isSensitiveEnvKey(key)) {
    if (value.length === 0) {
      return { value: "", redacted: false };
    }
    return { value: REDACTED_PLACEHOLDER, redacted: true };
  }

  if (
    PEM_PRIVATE_KEY_PATTERN.test(value) ||
    BEARER_TOKEN_PATTERN.test(value) ||
    containsBasicAuthSecret(value) ||
    KNOWN_SECRET_TOKEN_PREFIX_PATTERN.test(value)
  ) {
    return { value: REDACTED_PLACEHOLDER, redacted: true };
  }

  let scrubbed = value;

  if (CREDENTIAL_URI_PATTERN.test(scrubbed) || SENSITIVE_QUERY_PARAM_PATTERN.test(scrubbed)) {
    scrubbed = scrubbed.replace(URI_WITH_SCHEME_PATTERN, (match) => redactUriCredentials(match));
    scrubbed = scrubbed.replace(SENSITIVE_QUERY_PARAM_REPLACE_PATTERN, "$1***");
  }

  KV_PASSWORD_PATTERN.lastIndex = 0;
  if (KV_PASSWORD_PATTERN.test(scrubbed)) {
    KV_PASSWORD_PATTERN.lastIndex = 0;
    scrubbed = scrubbed.replace(KV_PASSWORD_PATTERN, "$1$2$3***");
  }

  return { value: scrubbed, redacted: scrubbed !== value };
}

export function redactEnvMap(vars: Readonly<Record<string, string>>): {
  readonly env: Record<string, string>;
  readonly redactedKeys: readonly string[];
} {
  const env: Record<string, string> = {};
  const redactedKeys: string[] = [];

  for (const key of Object.keys(vars).sort((a, b) => a.localeCompare(b))) {
    const raw = vars[key] ?? "";
    const res = redactEnvValue(key, raw);
    env[key] = res.value;
    if (res.redacted) {
      redactedKeys.push(key);
    }
  }

  return { env, redactedKeys };
}

export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: false;
  readonly idempotentHint: true;
}

export type McpReadOnlyToolName =
  | "wtlane_status"
  | "wtlane_env"
  | "wtlane_routes"
  | "wtlane_doctor";

export type McpToolName = McpReadOnlyToolName | "wtlane_ensure";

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

export function getMcpToolDefinitions(allowUp = false): readonly McpToolDefinition[] {
  return allowUp ? [...MCP_TOOL_DEFINITIONS, MCP_ENSURE_TOOL_DEFINITION] : MCP_TOOL_DEFINITIONS;
}

export interface McpServerOptions {
  readonly cwd?: string;
  readonly allowUp?: boolean;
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
  private readonly env: NodeJS.ProcessEnv;
  private readonly stateDir?: string;
  private readonly registryOptions: RegistryOptions;
  private readonly proxyManager: ProxyManager;

  constructor(options: McpServerOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.allowUp = Boolean(options.allowUp);
    this.env = options.env ?? process.env;
    this.stateDir = options.stateDir;
    this.registryOptions = {
      env: this.env,
      ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    };
    this.proxyManager = options.proxyManager ?? createDefaultProxyManager();
  }

  private createProxyContext(targetCwd: string): ProxyContext {
    return {
      cwd: targetCwd,
      env: this.env,
      ...(this.stateDir ? { stateDir: this.stateDir } : {}),
    };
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
          tools: getMcpToolDefinitions(this.allowUp),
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
      case "wtlane_ensure":
        if (!this.allowUp) {
          return makeErrorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
        }
        return this.executeEnsureTool(id, args);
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
