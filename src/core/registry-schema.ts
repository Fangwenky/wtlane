import { z } from "zod";
import { STATE_DRIVERS } from "../config/constants.js";
import { portSchema } from "../config/schema.js";

export const REGISTRY_VERSION = 1 as const;

const isoDateTimeSchema = z.string().datetime({ offset: true });

const SENSITIVE_KEY_PATTERN =
  /^(password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|auth|credential|credentials|dsn|connection[_-]?string)$/i;

/**
 * Matches URIs containing inline credentials such as `postgres://user:pass@host`
 * or `redis://:secret@127.0.0.1:6379`.
 */
const CREDENTIAL_URI_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@/i;

const BEARER_TOKEN_PATTERN = /\bbearer\s+[a-z0-9._~+/=-]{8,}/i;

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
 * plaintext passwords, secrets, tokens, or credential-bearing connection URIs.
 */
export function assertRegistrySafe(value: unknown, currentPath = "<root>"): void {
  if (typeof value === "string") {
    if (CREDENTIAL_URI_PATTERN.test(value)) {
      throw new RegistrySecurityError(
        currentPath,
        "Credential-bearing URI is forbidden in registry.json",
      );
    }
    if (BEARER_TOKEN_PATTERN.test(value)) {
      throw new RegistrySecurityError(currentPath, "Bearer token is forbidden in registry.json");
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
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        throw new RegistrySecurityError(
          nextPath,
          `Sensitive credential field "${key}" is forbidden in registry.json`,
        );
      }
      assertRegistrySafe(nested, nextPath);
    }
  }
}

export const resourceMetadataSchema = z
  .object({
    driver: z.enum(STATE_DRIVERS),
    name: z.string().min(1),
    mode: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    port: portSchema.optional(),
    db_index: z.number().int().min(0).max(15).optional(),
    path: z.string().min(1).optional(),
    project_name: z.string().min(1).optional(),
    /** Target environment variable name (never the secret value). */
    env_key: z.string().min(1).optional(),
    created_at: isoDateTimeSchema,
  })
  .strict();

export const routeRegistryEntrySchema = z
  .object({
    service: z.string().min(1),
    host: z.string().min(1),
    path: z.string().startsWith("/"),
    port: portSchema,
    proxy_mode: z.enum(["portless", "builtin", "off"]),
  })
  .strict();

export const workspaceRegistryEntrySchema = z
  .object({
    workspace_id: z.string().min(1),
    repo_common_dir: z.string().min(1),
    worktree_path: z.string().min(1),
    slug: z.string().min(1),
    slot: z.number().int().min(0),
    ports: z.record(z.string().min(1), portSchema),
    resources: z.record(z.string().min(1), resourceMetadataSchema),
    routes: z.record(z.string().min(1), routeRegistryEntrySchema),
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
