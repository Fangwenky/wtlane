export const WTLANE_NAME = "wtlane" as const;
export const WTLANE_CONFIG_FILENAME = "wtlane.toml" as const;
export const WTLANE_CONFIG_VERSION = 1 as const;

export const WTLANE_STATE_DIR_ENV = "WTLANE_STATE_DIR" as const;
export const XDG_STATE_HOME_ENV = "XDG_STATE_HOME" as const;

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

export const STATE_DRIVERS = ["postgres", "sqlite", "redis", "docker-compose"] as const;
export type StateDriverKind = (typeof STATE_DRIVERS)[number];

export const PROXY_MODES = ["auto", "portless", "builtin", "off"] as const;
export type ProxyMode = (typeof PROXY_MODES)[number];

export const ENV_OUTPUT_MODES = ["file", "managed-block", "none"] as const;
export type EnvOutputMode = (typeof ENV_OUTPUT_MODES)[number];

/**
 * Strict POSIX-safe environment variable identifier pattern used across
 * configuration validation, dotenv parsing/serialization, and shell export.
 */
export const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
