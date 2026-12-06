import { z } from "zod";
import { ARTIFACT_STORAGES, CONFIG_SOURCES, STATE_DRIVERS } from "../config/constants.js";
import { portSchema } from "../config/schema.js";

export const REGISTRY_VERSION = 1 as const;

const isoDateTimeSchema = z.iso.datetime({ offset: true });

const SENSITIVE_SINGLE_TOKENS = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "secrets",
  "token",
  "tokens",
  "auth",
  "authorization",
  "credential",
  "credentials",
  "dsn",
  "passphrase",
]);

const SENSITIVE_COMPOUND_PAIRS: readonly (readonly [string, string])[] = [
  ["api", "key"],
  ["access", "key"],
  ["private", "key"],
  ["signing", "key"],
  ["master", "key"],
  ["encryption", "key"],
  ["session", "key"],
  ["client", "key"],
  ["database", "url"],
  ["db", "url"],
  ["postgres", "url"],
  ["pg", "url"],
  ["redis", "url"],
  ["admin", "url"],
  ["connection", "string"],
  ["connection", "url"],
  ["conn", "str"],
  ["conn", "string"],
];

function tokenizeKey(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

/**
 * Matches standalone and compound sensitive key names across snake_case,
 * kebab-case, and camelCase boundaries (e.g. `db_password`, `admin_token`,
 * `clientSecret`, `database_url`, `api_key`, `auth_header`) while permitting
 * non-secret metadata fields such as `env_key`.
 */
export function isSensitiveRegistryKey(key: string): boolean {
  const tokens = tokenizeKey(key);
  if (tokens.length === 0) {
    return false;
  }

  for (const token of tokens) {
    if (SENSITIVE_SINGLE_TOKENS.has(token)) {
      return true;
    }
  }

  for (let i = 0; i < tokens.length - 1; i += 1) {
    const first = tokens[i];
    const second = tokens[i + 1];
    for (const [a, b] of SENSITIVE_COMPOUND_PAIRS) {
      if (first === a && second === b) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Matches any URI carrying userinfo credentials, including both colon-delimited
 * (`postgres://user:pass@host`) and colon-less (`redis://secret@127.0.0.1`,
 * `https://ghp_xxx@github.com`) forms.
 */
const CREDENTIAL_URI_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;

/**
 * Matches sensitive credentials passed via URI query parameters such as
 * `?token=xxx`, `&password=yyy`, or `&api_key=zzz`.
 */
const CREDENTIAL_QUERY_PARAM_PATTERN =
  /[?&](?:password|passwd|pwd|token|secret|auth|api[_-]?key|access[_-]?token)=[^&#\s]+/i;

const BEARER_TOKEN_PATTERN = /\bbearer\s+[a-z0-9._~+/=-]{8,}/i;
const AUTH_HEADER_BASIC_PATTERN = /\bauthorization\s*[:=]\s*basic\s+[a-z0-9+/=]{4,}/i;
const BASIC_TOKEN_CANDIDATE_PATTERN = /\bbasic\s+([A-Za-z0-9+/]+={0,2})(?=$|[\s"'`,;)\]}])/gi;
const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/i;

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
  // Verify canonical base64 encoding (no ignored trailing bits).
  if (decoded.toString("base64").replace(/=+$/, "") !== normalized) {
    return false;
  }
  const text = decoded.toString("utf8");
  // RFC 7617 HTTP Basic auth payloads decode to `userid:password` of printable text.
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

function containsBasicAuthCredential(value: string): boolean {
  if (AUTH_HEADER_BASIC_PATTERN.test(value)) {
    return true;
  }
  BASIC_TOKEN_CANDIDATE_PATTERN.lastIndex = 0;
  let match = BASIC_TOKEN_CANDIDATE_PATTERN.exec(value);
  while (match !== null) {
    const candidate = match[1];
    if (candidate && isCanonicalBase64BasicCredential(candidate)) {
      return true;
    }
    match = BASIC_TOKEN_CANDIDATE_PATTERN.exec(value);
  }
  return false;
}

export class RegistrySecurityError extends Error {
  readonly path: string;

  constructor(fieldPath: string, reason: string) {
    super(`Registry security violation at "${fieldPath}": ${reason}`);
    this.name = "RegistrySecurityError";
    this.path = fieldPath;
  }
}

/**
 * Defense-in-depth recursive scan ensuring `registry.json` never persists
 * plaintext passwords, secrets, tokens, PEM private keys, or credential-bearing
 * URIs and auth headers.
 */
export function assertRegistrySafe(value: unknown, currentPath = "<root>"): void {
  if (typeof value === "string") {
    if (value.includes("://") && CREDENTIAL_URI_PATTERN.test(value)) {
      throw new RegistrySecurityError(
        currentPath,
        "Credential-bearing URI is forbidden in registry.json",
      );
    }
    if (CREDENTIAL_QUERY_PARAM_PATTERN.test(value)) {
      throw new RegistrySecurityError(
        currentPath,
        "URI query parameter credential is forbidden in registry.json",
      );
    }
    if (BEARER_TOKEN_PATTERN.test(value)) {
      throw new RegistrySecurityError(currentPath, "Bearer token is forbidden in registry.json");
    }
    if (containsBasicAuthCredential(value)) {
      throw new RegistrySecurityError(
        currentPath,
        "Basic auth credential is forbidden in registry.json",
      );
    }
    if (PEM_PRIVATE_KEY_PATTERN.test(value)) {
      throw new RegistrySecurityError(currentPath, "PEM private key is forbidden in registry.json");
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertRegistrySafe(value[i], `${currentPath}[${i}]`);
    }
    return;
  }

  if (typeof value === "object" && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      const nextPath = currentPath === "<root>" ? key : `${currentPath}.${key}`;
      if (isSensitiveRegistryKey(key)) {
        throw new RegistrySecurityError(
          nextPath,
          `Sensitive credential field "${key}" is forbidden in registry.json`,
        );
      }
      assertRegistrySafe(nested, nextPath);
    }
  }
}

const safeHostSchema = z
  .string()
  .min(1)
  .refine((host) => !host.includes("://") && !/[\s?@]/.test(host), {
    error: 'Host must be a bare hostname or IP (must not contain "://", whitespace, "?", or "@")',
  });

function hasNoControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

const safeMetadataPathSchema = z.string().min(1).refine(hasNoControlChars, {
  error: "Path metadata must not contain ASCII control characters",
});

const safeComposeProjectNameSchema = z
  .string()
  .min(1)
  .max(63, { error: "Docker Compose project_name must be <= 63 characters" })
  .regex(/^[a-z0-9][a-z0-9_-]*$/, {
    error: "Docker Compose project_name must match /^[a-z0-9][a-z0-9_-]*$/",
  });

export const resourceMetadataSchema = z
  .object({
    driver: z.enum(STATE_DRIVERS).optional(),
    kind: z.enum(STATE_DRIVERS).optional(),
    name: z.string().min(1).optional(),
    mode: z.string().min(1).optional(),
    strategy: z.string().min(1).optional(),
    database: z.string().min(1).optional(),
    schema: z.string().min(1).optional(),
    host: safeHostSchema.optional(),
    port: portSchema.optional(),
    db: z.number().int().min(0).max(15).optional(),
    db_index: z.number().int().min(0).max(15).optional(),
    path: safeMetadataPathSchema.optional(),
    project_name: safeComposeProjectNameSchema.optional(),
    override_file: safeMetadataPathSchema.optional(),
    compose_files: z.array(safeMetadataPathSchema).min(1).optional(),
    down_volumes: z.boolean().optional(),
    /** SHA-256 fingerprint of Compose inputs + override YAML for hot idempotent short-circuit. */
    override_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    /** Target environment variable name (never the secret value). */
    env_key: z.string().min(1).optional(),
    created_at: isoDateTimeSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const resolvedKind = val.driver ?? val.kind;
    if (!resolvedKind) {
      ctx.addIssue({
        code: "custom",
        message: 'Resource metadata must specify either "kind" or "driver"',
      });
      return;
    }

    if (resolvedKind === "docker-compose") {
      if (!val.project_name) {
        ctx.addIssue({
          code: "custom",
          path: ["project_name"],
          message: 'docker-compose resource metadata must include "project_name"',
        });
      } else if (!val.project_name.startsWith("wtlane_")) {
        ctx.addIssue({
          code: "custom",
          path: ["project_name"],
          message: 'docker-compose resource metadata "project_name" must start with "wtlane_"',
        });
      }
    }
  });

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const safeDnsSubdomainSchema = z
  .string()
  .min(1)
  .max(253)
  .refine(
    (value) =>
      !value.startsWith("-") &&
      !value.startsWith(".") &&
      !value.endsWith(".") &&
      value.split(".").every((label) => DNS_LABEL_PATTERN.test(label)),
    {
      error: "Subdomain must consist of valid lowercase DNS labels (total length <= 253)",
    },
  );

export const routeRegistryEntrySchema = z
  .object({
    service: z.string().min(1),
    host: safeHostSchema,
    subdomain: safeDnsSubdomainSchema.optional(),
    path: z.string().startsWith("/"),
    port: portSchema,
    proxy_mode: z.enum(["portless", "builtin", "off"]),
    protocol: z.enum(["http", "https"]).optional(),
    proxy_port: portSchema.optional(),
  })
  .strict();

export const workspaceStateSchema = z.enum(["active", "stopped"]);
export type WorkspaceState = z.infer<typeof workspaceStateSchema>;

export const workspaceRegistryEntrySchema = z
  .object({
    workspace_id: z.string().min(1),
    repo_common_dir: z.string().min(1),
    worktree_path: z.string().min(1),
    slug: z.string().min(1),
    /** Lifecycle state; omitted entries default to `"active"` for backwards compatibility. */
    state: workspaceStateSchema.optional(),
    slot: z.number().int().min(0),
    ports: z.record(z.string().min(1), portSchema),
    resources: z.record(z.string().min(1), resourceMetadataSchema),
    routes: z.record(z.string().min(1), routeRegistryEntrySchema),
    proxy_backend: z.enum(["portless", "builtin", "off"]).optional(),
    proxy_fallback_reason: z.string().min(1).optional(),
    aliases: z.array(safeDnsSubdomainSchema).optional(),
    config_source: z.enum(CONFIG_SOURCES).optional(),
    artifact_storage: z.enum(ARTIFACT_STORAGES).optional(),
    bootstrapped_at: isoDateTimeSchema.optional(),
    updated_at: isoDateTimeSchema,
  })
  .strict();

export const registrySchema = z
  .object({
    version: z.literal(REGISTRY_VERSION),
    workspaces: z.record(z.string().min(1), workspaceRegistryEntrySchema),
    updated_at: isoDateTimeSchema,
  })
  .strict();

export type ResourceMetadata = z.infer<typeof resourceMetadataSchema>;
export type RouteRegistryEntry = z.infer<typeof routeRegistryEntrySchema>;
export type WorkspaceRegistryEntry = z.infer<typeof workspaceRegistryEntrySchema>;
export type Registry = z.infer<typeof registrySchema>;
