export const WTLANE_NAME = "wtlane" as const;
export const WTLANE_CONFIG_FILENAME = "wtlane.toml" as const;
export const WTLANE_CONFIG_VERSION = 1 as const;
export const GLOBAL_CONFIG_FILENAME = "config.toml" as const;
export const REPO_CONFIGS_DIRNAME = "repos" as const;
export const WORKSPACES_ARTIFACTS_DIRNAME = "workspaces" as const;
export const SETUP_MANIFEST_FILENAME = "setup-manifest.json" as const;
export const BACKUPS_DIRNAME = "backups" as const;

export const WTLANE_STATE_DIR_ENV = "WTLANE_STATE_DIR" as const;
export const XDG_STATE_HOME_ENV = "XDG_STATE_HOME" as const;
export const WTLANE_CONFIG_DIR_ENV = "WTLANE_CONFIG_DIR" as const;
export const XDG_CONFIG_HOME_ENV = "XDG_CONFIG_HOME" as const;

/**
 * Mandatory safety prefix for database names, schemas, and key namespaces
 * managed by wtlane so destructive operations never touch non-wtlane data.
 */
export const WTLANE_DB_PREFIX = "wtlane_" as const;

export const DEFAULT_PORT_POOL: readonly [number, number] = [14000, 19999] as const;
export const DEFAULT_SLOT_SIZE = 10;

export const DEFAULT_PROXY_MODE = "auto" as const;
export const DEFAULT_PROXY_PORT = 1355;
export const DEFAULT_PROXY_DOMAIN = "localhost" as const;
export const DEFAULT_CHAIN_RELAY_PORT = 13558;
export const DEFAULT_PROXY_TLS_MODE = "off" as const;
export const DEFAULT_PORTLESS_TELEMETRY_MODE = "chain" as const;

export const RESERVED_CONTROL_TOWER_SUBDOMAIN = "wtlane" as const;
export const RESERVED_CONTROL_TOWER_HOSTNAME = "wtlane.localhost" as const;
export const DEFAULT_UI_PORT = 13559;

export const STATE_DRIVERS = ["postgres", "sqlite", "redis", "docker-compose"] as const;
export type StateDriverKind = (typeof STATE_DRIVERS)[number];

export const PROXY_MODES = ["auto", "portless", "builtin", "off"] as const;
export type ProxyMode = (typeof PROXY_MODES)[number];

export const PROXY_TLS_MODES = ["off", "mkcert", "custom"] as const;
export type ProxyTlsMode = (typeof PROXY_TLS_MODES)[number];

export const PORTLESS_TELEMETRY_MODES = ["chain", "direct"] as const;
export type PortlessTelemetryMode = (typeof PORTLESS_TELEMETRY_MODES)[number];

export const ENV_OUTPUT_MODES = ["file", "managed-block", "none"] as const;
export type EnvOutputMode = (typeof ENV_OUTPUT_MODES)[number];

export const HOOK_MODES = ["advise", "guard", "enforce"] as const;
export type HookMode = (typeof HOOK_MODES)[number];
export const DEFAULT_HOOK_MODE: HookMode = "guard";

export const CONFIG_SOURCES = ["repo", "sidecar", "zero-config"] as const;
export type ConfigSource = (typeof CONFIG_SOURCES)[number];

export const ARTIFACT_STORAGES = ["worktree", "state-dir"] as const;
export type ArtifactStorage = (typeof ARTIFACT_STORAGES)[number];

export const BOOTSTRAP_DEPS_MODES = ["off", "cow", "auto"] as const;
export type BootstrapDepsMode = (typeof BOOTSTRAP_DEPS_MODES)[number];

export const COMPOSE_PORTS_MODES = ["auto", "manual"] as const;
export type ComposePortsMode = (typeof COMPOSE_PORTS_MODES)[number];

export const PG_ON_TEMPLATE_BUSY_MODES = ["error", "schema-dump", "terminate"] as const;
export type PgOnTemplateBusyMode = (typeof PG_ON_TEMPLATE_BUSY_MODES)[number];

export const PG_URL_SCHEMA_STYLES = ["auto", "search_path", "query-schema"] as const;
export type PgUrlSchemaStyle = (typeof PG_URL_SCHEMA_STYLES)[number];

/**
 * Strict POSIX-safe environment variable identifier pattern used across
 * configuration validation, dotenv parsing/serialization, and shell export.
 */
export const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
