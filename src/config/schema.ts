import { z } from "zod";
import {
  DEFAULT_PORT_POOL,
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  DEFAULT_SLOT_SIZE,
  ENV_OUTPUT_MODES,
  PROXY_MODES,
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

export const projectConfigSchema = z
  .object({
    name: identifierSchema,
    description: z.string().trim().min(1).optional(),
  })
  .strict();

export const servicePortObjectSchema = z
  .object({
    offset: z.number().int().min(0, { error: "Service port offset must be >= 0" }),
    env: z.string().trim().min(1).optional(),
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
    vars: z.record(z.string().min(1), z.string()).default({}),
    protect_main_db: z.boolean().default(true),
  })
  .strict();

export const postgresStateSchema = z
  .object({
    driver: z.literal("postgres"),
    mode: z.enum(["database", "schema"]).default("database"),
    admin_url_env: z.string().trim().min(1).default("WTLANE_PG_ADMIN_URL"),
    url_env: z.string().trim().min(1).default("DATABASE_URL"),
    prefix: dbPrefixSchema.default(WTLANE_DB_PREFIX),
    template: z.string().trim().min(1).optional(),
    migrate_cmd: z.string().trim().min(1).optional(),
    seed_cmd: z.string().trim().min(1).optional(),
    host: z.string().trim().min(1).optional(),
    port: portSchema.optional(),
  })
  .strict();

export const sqliteStateSchema = z
  .object({
    driver: z.literal("sqlite"),
    mode: z.enum(["copy", "empty"]).default("copy"),
    source: z.string().trim().min(1).optional(),
    target: z.string().trim().min(1),
    url_env: z.string().trim().min(1).optional(),
    migrate_cmd: z.string().trim().min(1).optional(),
  })
  .strict();

export const redisStateSchema = z
  .object({
    driver: z.literal("redis"),
    mode: z.enum(["db-index", "key-prefix", "instance"]).default("db-index"),
    url_env: z.string().trim().min(1).default("REDIS_URL"),
    admin_url_env: z.string().trim().min(1).optional(),
    prefix: dbPrefixSchema.default(WTLANE_DB_PREFIX),
    db_min: z.number().int().min(0).max(15).default(1),
    db_max: z.number().int().min(0).max(15).default(15),
    host: z.string().trim().min(1).optional(),
    port: portSchema.optional(),
  })
  .strict();

export const dockerComposeStateSchema = z
  .object({
    driver: z.literal("docker-compose"),
    files: z.array(z.string().trim().min(1)).min(1).default(["docker-compose.yml"]),
    project_prefix: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]*$/, {
        error: "Docker Compose project_prefix must contain lowercase letters, digits, '_' or '-'",
      })
      .default("wtlane"),
    services: z.array(z.string().trim().min(1)).optional(),
    profiles: z.array(z.string().trim().min(1)).optional(),
    env_files: z.array(z.string().trim().min(1)).optional(),
    remove_volumes: z.boolean().default(true),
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
  })
  .strict();

export const routeConfigSchema = z
  .object({
    service: identifierSchema,
    host: z.string().trim().min(1).optional(),
    subdomain: z.string().trim().min(1).optional(),
    path: z
      .string()
      .trim()
      .startsWith("/", { error: 'Route path must start with "/"' })
      .default("/"),
    port: portSchema.optional(),
    websocket: z.boolean().default(true),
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
  })
  .strict()
  .superRefine((config, ctx) => {
    const [poolStart, poolEnd] = config.ports.pool;
    const poolSize = poolEnd - poolStart + 1;

    if (poolSize < config.ports.slot_size) {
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

    for (const [stateName, stateDef] of Object.entries(config.state)) {
      if (stateDef.driver === "redis" && stateDef.db_min > stateDef.db_max) {
        ctx.addIssue({
          code: "custom",
          path: ["state", stateName, "db_min"],
          message: `db_min (${stateDef.db_min}) must be <= db_max (${stateDef.db_max})`,
        });
      }
      if (stateDef.driver === "sqlite" && stateDef.mode === "copy" && !stateDef.source) {
        ctx.addIssue({
          code: "custom",
          path: ["state", stateName, "source"],
          message: 'sqlite driver with mode = "copy" requires a non-empty "source" path',
        });
      }
    }

    for (const [routeName, routeDef] of Object.entries(config.routes)) {
      if (routeDef.port === undefined && !(routeDef.service in config.ports.services)) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", routeName, "service"],
          message: `Route references unknown service "${routeDef.service}" (define it under [ports.services] or set an explicit port)`,
        });
      }
    }
  });

export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type ServicePortObjectConfig = z.infer<typeof servicePortObjectSchema>;
export type ServicePortConfig = z.infer<typeof servicePortSchema>;
export type PortsConfig = z.infer<typeof portsConfigSchema>;
export type EnvConfig = z.infer<typeof envConfigSchema>;
export type PostgresStateConfig = z.infer<typeof postgresStateSchema>;
export type SqliteStateConfig = z.infer<typeof sqliteStateSchema>;
export type RedisStateConfig = z.infer<typeof redisStateSchema>;
export type DockerComposeStateConfig = z.infer<typeof dockerComposeStateSchema>;
export type StateDriverConfig = z.infer<typeof stateDriverSchema>;
export type ProxyConfig = z.infer<typeof proxyConfigSchema>;
export type RouteConfig = z.infer<typeof routeConfigSchema>;
export type WtlaneConfig = z.infer<typeof wtlaneConfigSchema>;
export type WtlaneConfigInput = z.input<typeof wtlaneConfigSchema>;
