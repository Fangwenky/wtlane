import path from "node:path";
import { z } from "zod";
import {
  BOOTSTRAP_DEPS_MODES,
  COMPOSE_PORTS_MODES,
  DEFAULT_PORT_POOL,
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  DEFAULT_SLOT_SIZE,
  ENV_OUTPUT_MODES,
  ENV_VAR_NAME_PATTERN,
  PG_ON_TEMPLATE_BUSY_MODES,
  PG_URL_SCHEMA_STYLES,
  PORTLESS_TELEMETRY_MODES,
  PROXY_MODES,
  PROXY_TLS_MODES,
  WTLANE_CONFIG_VERSION,
  WTLANE_DB_PREFIX,
} from "./constants.js";

const PORT_MIN = 1;
const PORT_MAX = 65535;

export const portSchema = z
  .number()
  .int()
  .min(PORT_MIN, { error: `Port must be between ${PORT_MIN} and ${PORT_MAX}` })
  .max(PORT_MAX, { error: `Port must be between ${PORT_MIN} and ${PORT_MAX}` });

const identifierSchema = z
  .string()
  .trim()
  .min(1, { error: "Identifier must not be empty" })
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, {
    error:
      "Identifier must start with an alphanumeric character and contain only letters, digits, '.', '_' or '-'",
  });

const dbPrefixSchema = z
  .string()
  .min(WTLANE_DB_PREFIX.length)
  .regex(/^wtlane_[a-z0-9_]*$/, {
    error: `Database prefix must start with "${WTLANE_DB_PREFIX}" and contain only lowercase letters, digits, and '_'`,
  });

const composeProjectPrefixSchema = z
  .string()
  .trim()
  .min(WTLANE_DB_PREFIX.length)
  .regex(/^wtlane_[a-z0-9_-]*$/, {
    error: `Docker Compose project_name_prefix must start with "${WTLANE_DB_PREFIX}" and contain only lowercase letters, digits, '_' or '-'`,
  });

/**
 * Validates DNS subdomain labels or template expressions such as "web",
 * "api.v1", "{slug}", "api-{slug}", "{{worktree.slug}}", or "{{slug}}.app".
 */
const subdomainTemplateSchema = z
  .string()
  .trim()
  .min(1, { error: "Subdomain must not be empty" })
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?|\{\{?[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*\}?\})(?:[.-](?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?|\{\{?[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*\}?\}))*$/i,
    {
      error:
        "Subdomain must be a valid DNS label/subdomain or template (e.g. 'web', 'api-{slug}', '{{worktree.slug}}')",
    },
  );

export const projectConfigSchema = z
  .object({
    name: identifierSchema,
    description: z.string().trim().min(1).optional(),
  })
  .strict();

const envVarNameSchema = z.string().regex(ENV_VAR_NAME_PATTERN, {
  error: "Environment variable name must match /^[A-Za-z_][A-Za-z0-9_]*$/",
});

export const servicePortObjectSchema = z
  .object({
    offset: z.number().int().min(0, { error: "Service port offset must be >= 0" }),
    env: envVarNameSchema.optional(),
    protocol: z.enum(["http", "https", "tcp"]).default("http"),
  })
  .strict();

export const servicePortSchema = z.union([
  z.number().int().min(0, { error: "Service port offset must be >= 0" }),
  servicePortObjectSchema,
]);

export const portsConfigSchema = z
  .object({
    pool: z
      .tuple([portSchema, portSchema])
      .refine(([start, end]) => start < end, {
        error: "Port pool start must be strictly less than end",
      })
      .default([DEFAULT_PORT_POOL[0], DEFAULT_PORT_POOL[1]]),
    slot_size: z.number().int().min(1).max(1000).default(DEFAULT_SLOT_SIZE),
    services: z.record(identifierSchema, servicePortSchema).default({}),
  })
  .strict();

export const envConfigSchema = z
  .object({
    base_files: z.array(z.string().trim().min(1)).default([".env"]),
    output_mode: z.enum(ENV_OUTPUT_MODES).default("file"),
    target: z.string().trim().min(1).default(".env.local"),
    vars: z.record(envVarNameSchema, z.string()).default({}),
    protect_main_db: z.boolean().default(true),
  })
  .strict();

export const bootstrapConfigSchema = z
  .object({
    respect_worktreeinclude: z.boolean().default(true),
    copy_files: z.array(z.string().trim().min(1)).default([]),
    deps: z.enum(BOOTSTRAP_DEPS_MODES).default("cow"),
    post_create: z.string().trim().min(1).optional(),
    post_up: z.string().trim().min(1).optional(),
    pre_down: z.string().trim().min(1).optional(),
  })
  .strict();

export const postgresStateSchema = z
  .object({
    driver: z.literal("postgres"),
    mode: z.enum(["database", "template", "schema"]).default("database"),
    strategy: z.enum(["template", "schema"]).optional(),
    admin_url_env: z.string().trim().min(1).default("WTLANE_PG_ADMIN_URL"),
    url_env: z.string().trim().min(1).default("DATABASE_URL"),
    prefix: dbPrefixSchema.default(WTLANE_DB_PREFIX),
    template: z.string().trim().min(1).optional(),
    template_db: z.string().trim().min(1).optional(),
    maintenance_db: z.string().trim().min(1).optional(),
    terminate_template_connections: z.boolean().optional(),
    on_template_busy: z.enum(PG_ON_TEMPLATE_BUSY_MODES).optional(),
    /** Opt-in zero-connection hidden template DB cache (`wtlane_tpl_*`, ALLOW_CONNECTIONS=false). */
    hidden_template: z.boolean().optional(),
    url_schema_style: z.enum(PG_URL_SCHEMA_STYLES).optional(),
    migrate_cmd: z.string().trim().min(1).optional(),
    seed_cmd: z.string().trim().min(1).optional(),
    auto_snapshot_before_migrate: z.boolean().optional(),
    host: z.string().trim().min(1).optional(),
    port: portSchema.optional(),
  })
  .strict();

export const sqliteStateSchema = z
  .object({
    driver: z.literal("sqlite"),
    mode: z.enum(["copy", "empty"]).default("copy"),
    strategy: z.enum(["copy", "empty"]).optional(),
    source: z.string().trim().min(1).optional(),
    target: z.string().trim().min(1).optional(),
    url_env: z.string().trim().min(1).optional(),
    migrate_cmd: z.string().trim().min(1).optional(),
    auto_snapshot_before_migrate: z.boolean().optional(),
  })
  .strict();

export const redisStateSchema = z
  .object({
    driver: z.literal("redis"),
    /**
     * Isolation mode. Currently `"db-index"` (alias `"db_index"`) is implemented;
     * `"key-prefix"` and `"instance"` are reserved and return `DRIVER_NOT_IMPLEMENTED` at runtime.
     */
    mode: z.enum(["db-index", "db_index", "key-prefix", "instance"]).default("db-index"),
    strategy: z.enum(["db_index", "db-index"]).optional(),
    url_env: z.string().trim().min(1).default("REDIS_URL"),
    admin_url_env: z.string().trim().min(1).optional(),
    prefix: dbPrefixSchema.default(WTLANE_DB_PREFIX),
    db_min: z.number().int().min(0).max(15).default(1),
    db_max: z.number().int().min(0).max(15).default(15),
    db_range: z
      .tuple([z.number().int().min(0).max(15), z.number().int().min(0).max(15)])
      .optional(),
    host: z.string().trim().min(1).optional(),
    port: portSchema.optional(),
    flush_on_acquire: z.boolean().optional(),
  })
  .strict();

export const dockerComposeVolumesSchema = z
  .object({
    strategy: z.literal("project_scoped").default("project_scoped"),
    external_policy: z.enum(["warn", "error", "allow"]).default("warn"),
    down_volumes: z.boolean().default(false),
  })
  .strict();

export const dockerComposePortMappingSchema = z
  .object({
    container: portSchema,
    port_ref: identifierSchema,
    bind_host: z.string().trim().min(1).optional(),
  })
  .strict();

export const dockerComposeServiceSchema = z
  .object({
    ports: z.array(dockerComposePortMappingSchema).default([]),
  })
  .strict();

export const dockerComposeStateSchema = z
  .object({
    driver: z.literal("docker-compose"),
    compose_files: z.array(z.string().trim().min(1)).min(1).default(["docker-compose.yml"]),
    project_name_prefix: composeProjectPrefixSchema.default(WTLANE_DB_PREFIX),
    override_file: z.string().trim().min(1).default(".wtlane/docker-compose.override.yml"),
    up_args: z.array(z.string().trim().min(1)).default([]),
    profiles: z.array(z.string().trim().min(1)).default([]),
    volumes: dockerComposeVolumesSchema.prefault({}),
    services: z.record(identifierSchema, dockerComposeServiceSchema).default({}),
    ports_mode: z.enum(COMPOSE_PORTS_MODES).optional(),
  })
  .strict();

export const stateDriverSchema = z.discriminatedUnion("driver", [
  postgresStateSchema,
  sqliteStateSchema,
  redisStateSchema,
  dockerComposeStateSchema,
]);

export const proxyConfigSchema = z
  .object({
    mode: z.enum(PROXY_MODES).default(DEFAULT_PROXY_MODE),
    port: portSchema.default(DEFAULT_PROXY_PORT),
    domain: z.string().trim().min(1).default(DEFAULT_PROXY_DOMAIN),
    portless_telemetry: z.enum(PORTLESS_TELEMETRY_MODES).optional(),
    tls: z.enum(PROXY_TLS_MODES).optional(),
    tls_cert: z.string().trim().min(1).optional(),
    tls_key: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((proxy, ctx) => {
    if (proxy.tls === "custom") {
      if (!proxy.tls_cert) {
        ctx.addIssue({
          code: "custom",
          path: ["tls_cert"],
          message: 'tls_cert is required when [proxy].tls is set to "custom"',
        });
      }
      if (!proxy.tls_key) {
        ctx.addIssue({
          code: "custom",
          path: ["tls_key"],
          message: 'tls_key is required when [proxy].tls is set to "custom"',
        });
      }
    }
  });

export const routeConfigSchema = z
  .object({
    subdomain: subdomainTemplateSchema,
    port_ref: identifierSchema,
    path: z
      .string()
      .trim()
      .startsWith("/", { error: 'Route path must start with "/"' })
      .default("/"),
    websocket: z.boolean().default(true),
  })
  .strict();

function normalizeComposeOverrideFileKey(relPath: string): string {
  const normalized = path.posix.normalize(relPath.trim().replace(/\\/g, "/"));
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function normalizeComposeEffectivePrefixKey(prefix: string, projectName: string): string {
  const configured = prefix.trim().toLowerCase();
  const basePrefix =
    configured.endsWith("_") || configured.endsWith("-") ? configured : `${configured}_`;
  const projPart =
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^[_-]+|[_-]+$/g, "")
      .replace(/_{2,}/g, "_") || "app";
  const includeProj =
    basePrefix === WTLANE_DB_PREFIX ||
    (!basePrefix.includes(`_${projPart}_`) && !basePrefix.includes(`_${projPart}-`));
  return includeProj ? `${basePrefix}${projPart}_` : basePrefix;
}

export const snapshotsConfigSchema = z
  .object({
    auto_snapshot_before_migrate: z.boolean().default(true),
    snapshot_max_mb: z.number().int().min(1).max(100_000).default(500),
    max_auto_snapshots: z.number().int().min(1).max(50).default(3),
  })
  .strict();

export const wtlaneConfigSchema = z
  .object({
    version: z.literal(WTLANE_CONFIG_VERSION, {
      error: `Config version must be ${WTLANE_CONFIG_VERSION}`,
    }),
    project: projectConfigSchema,
    ports: portsConfigSchema.prefault({}),
    env: envConfigSchema.prefault({}),
    state: z.record(identifierSchema, stateDriverSchema).default({}),
    proxy: proxyConfigSchema.prefault({}),
    routes: z.record(identifierSchema, routeConfigSchema).default({}),
    bootstrap: bootstrapConfigSchema.prefault({}),
    snapshots: snapshotsConfigSchema.optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const [poolStart, poolEnd] = config.ports.pool;
    const poolSize = poolEnd - poolStart + 1;

    if (poolSize <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["ports", "pool"],
        message: "Port pool capacity must be greater than 0",
      });
    } else if (poolSize < config.ports.slot_size) {
      ctx.addIssue({
        code: "custom",
        path: ["ports", "slot_size"],
        message: `slot_size (${config.ports.slot_size}) exceeds port pool capacity (${poolSize})`,
      });
    }

    const seenOffsets = new Map<number, string>();
    for (const [serviceName, serviceDef] of Object.entries(config.ports.services)) {
      const offset = typeof serviceDef === "number" ? serviceDef : serviceDef.offset;
      if (offset >= config.ports.slot_size) {
        ctx.addIssue({
          code: "custom",
          path: ["ports", "services", serviceName],
          message: `Port offset ${offset} must be less than ports.slot_size (${config.ports.slot_size})`,
        });
      }
      const existing = seenOffsets.get(offset);
      if (existing !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["ports", "services", serviceName],
          message: `Port offset ${offset} duplicates service "${existing}"`,
        });
      } else {
        seenOffsets.set(offset, serviceName);
      }
    }

    const seenComposeOverrideFiles = new Map<string, string>();
    const seenComposePrefixes = new Map<string, string>();

    for (const [stateName, stateDef] of Object.entries(config.state)) {
      if (stateDef.driver === "redis") {
        if (stateDef.db_min > stateDef.db_max) {
          ctx.addIssue({
            code: "custom",
            path: ["state", stateName, "db_min"],
            message: `db_min (${stateDef.db_min}) must be <= db_max (${stateDef.db_max})`,
          });
        }
        if (stateDef.db_range && stateDef.db_range[0] > stateDef.db_range[1]) {
          ctx.addIssue({
            code: "custom",
            path: ["state", stateName, "db_range"],
            message: `db_range start (${stateDef.db_range[0]}) must be <= end (${stateDef.db_range[1]})`,
          });
        }
      }
      if (
        stateDef.driver === "sqlite" &&
        (stateDef.strategy ?? stateDef.mode) === "copy" &&
        !stateDef.source
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["state", stateName, "source"],
          message: 'sqlite driver with mode = "copy" requires a non-empty "source" path',
        });
      }
      if (stateDef.driver === "docker-compose") {
        const overrideKey = normalizeComposeOverrideFileKey(stateDef.override_file);
        const prevOverrideState = seenComposeOverrideFiles.get(overrideKey);
        if (prevOverrideState !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["state", stateName, "override_file"],
            message: `Docker Compose override_file "${stateDef.override_file}" collides with state.${prevOverrideState}; each docker-compose state must use a distinct override_file`,
          });
        } else {
          seenComposeOverrideFiles.set(overrideKey, stateName);
        }

        const prefixKey = normalizeComposeEffectivePrefixKey(
          stateDef.project_name_prefix,
          config.project.name,
        );
        const prevPrefixState = seenComposePrefixes.get(prefixKey);
        if (prevPrefixState !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["state", stateName, "project_name_prefix"],
            message: `Docker Compose project_name_prefix "${stateDef.project_name_prefix}" would collide with state.${prevPrefixState}; configure a distinct project_name_prefix for each docker-compose state`,
          });
        } else {
          seenComposePrefixes.set(prefixKey, stateName);
        }

        for (const [svcName, svcDef] of Object.entries(stateDef.services)) {
          for (let idx = 0; idx < svcDef.ports.length; idx += 1) {
            const mapping = svcDef.ports[idx];
            if (mapping && !Object.hasOwn(config.ports.services, mapping.port_ref)) {
              ctx.addIssue({
                code: "custom",
                path: ["state", stateName, "services", svcName, "ports", idx, "port_ref"],
                message: `Docker Compose port mapping references unknown port_ref "${mapping.port_ref}" (define it under [ports.services])`,
              });
            }
          }
        }
      }
    }

    for (const [routeName, routeDef] of Object.entries(config.routes)) {
      if (!Object.hasOwn(config.ports.services, routeDef.port_ref)) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", routeName, "port_ref"],
          message: `Route references unknown port_ref "${routeDef.port_ref}" (define it under [ports.services])`,
        });
      }
    }
  });

export type BootstrapConfig = z.infer<typeof bootstrapConfigSchema>;
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type ServicePortObjectConfig = z.infer<typeof servicePortObjectSchema>;
export type ServicePortConfig = z.infer<typeof servicePortSchema>;
export type PortsConfig = z.infer<typeof portsConfigSchema>;
export type EnvConfig = z.infer<typeof envConfigSchema>;
export type PostgresStateConfig = z.infer<typeof postgresStateSchema>;
export type SqliteStateConfig = z.infer<typeof sqliteStateSchema>;
export type RedisStateConfig = z.infer<typeof redisStateSchema>;
export type DockerComposeVolumesConfig = z.infer<typeof dockerComposeVolumesSchema>;
export type DockerComposePortMappingConfig = z.infer<typeof dockerComposePortMappingSchema>;
export type DockerComposeServiceConfig = z.infer<typeof dockerComposeServiceSchema>;
export type DockerComposeStateConfig = z.infer<typeof dockerComposeStateSchema>;
export type StateDriverConfig = z.infer<typeof stateDriverSchema>;
export type ProxyConfig = z.infer<typeof proxyConfigSchema>;
export type RouteConfig = z.infer<typeof routeConfigSchema>;
export type SnapshotsConfig = z.infer<typeof snapshotsConfigSchema>;
export type WtlaneConfig = z.infer<typeof wtlaneConfigSchema>;
export type WtlaneConfigInput = z.input<typeof wtlaneConfigSchema>;
