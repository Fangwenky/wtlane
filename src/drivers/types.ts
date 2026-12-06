import type { ArtifactStorage, StateDriverKind } from "../config/constants.js";
import type { StateDriverConfig } from "../config/schema.js";
import type { Registry, ResourceMetadata } from "../core/registry-schema.js";
import type { LifecycleCommandExecution } from "./lifecycle-cmd.js";

export interface PostgresResourceMeta extends ResourceMetadata {
  readonly kind: "postgres";
  readonly strategy: "template" | "schema";
  readonly database: string;
  readonly schema?: string;
  readonly host: string;
  readonly port: number;
}

export interface SqliteResourceMeta extends ResourceMetadata {
  readonly kind: "sqlite";
  readonly strategy: "copy" | "empty";
  readonly path: string;
}

export interface RedisResourceMeta extends ResourceMetadata {
  readonly kind: "redis";
  readonly strategy: "db_index";
  readonly host: string;
  readonly port: number;
  readonly db: number;
}

export interface DockerComposeResourceMeta extends ResourceMetadata {
  readonly kind: "docker-compose";
  readonly project_name: string;
  readonly override_file?: string;
  readonly compose_files?: string[];
  readonly down_volumes?: boolean;
  readonly override_sha256?: string;
}

export type StateTemplateValue = string | Readonly<Record<string, string>>;
export type StateTemplateVars = Readonly<Record<string, StateTemplateValue>>;

export interface DriverTeardownResult {
  readonly warnings?: readonly string[];
}

export interface DriverContext {
  readonly projectName: string;
  readonly workspaceId: string;
  readonly slug: string;
  readonly slot: number;
  readonly worktreePath: string;
  readonly primaryWorktreePath: string;
  readonly repoCommonDir: string;
  readonly isPrimary: boolean;
  /** Allocated host ports for this workspace (keyed by `[ports.services]` name). */
  readonly ports?: Readonly<Record<string, number>>;
  /** Configured port pool `[start, end]` for worktree slot calculations (e.g. Compose auto-remap). */
  readonly portsPool?: readonly [number, number];
  /** Configured port slot size for worktree slot calculations. */
  readonly slotSize?: number;
  /** Explicit `[ports.services.<name>].env` bindings for child processes such as Docker Compose. */
  readonly portEnvVars?: Readonly<Record<string, string>>;
  /** Fully rendered workspace environment (available to post-env lifecycle commands). */
  readonly mergedEnv?: Readonly<Record<string, string>>;
  /** Base environment variables loaded from primary worktree `env.base_files`. */
  readonly baseVars: Readonly<Record<string, string>>;
  /** Host process environment (never dumped directly to `.env` or `registry.json`). */
  readonly hostEnv: NodeJS.ProcessEnv;
  /** Registry snapshot (protected by `registry.lock` during `up` / `down`). */
  readonly registry: Registry;
  /** Existing metadata registered in `registry.json` for this state entry, if any. */
  readonly existingMeta?: ResourceMetadata;
  /** Pre-reserved metadata (e.g. Redis db_index reserved before provisioning). */
  readonly reservedMeta?: ResourceMetadata;
  /** Allows terminating active connections on a PG template DB on error 55006. */
  readonly forceTerminate?: boolean;
  /** True when caller explicitly requested `--reset-state` (bypasses hot short-circuits). */
  readonly resetState?: boolean;
  /** Explicitly removes project-scoped Docker Compose named volumes on teardown (`down --volumes` / `gc`). */
  readonly downVolumes?: boolean;
  /** When true, skips executing repository-declared `migrate_cmd` / `seed_cmd` (e.g. untrusted repo hooks). */
  readonly skipLifecycleCommands?: boolean;
  /** Where managed runtime artifacts are stored (`"worktree"` for repo configs, `"state-dir"` for sidecar/zero-config). */
  readonly artifactStorage?: ArtifactStorage;
  /** Per-workspace artifact directory under `$WTLANE_STATE_DIR/workspaces/<workspaceId>` when `artifactStorage === "state-dir"`. */
  readonly workspaceArtifactDir?: string;
}

export interface DriverProvisionResult<TMeta extends ResourceMetadata = ResourceMetadata> {
  /** Safe metadata persisted in `registry.json` (never contains passwords/credentials). */
  readonly meta: TMeta;
  /** In-memory template variables for `{{state.<name>.*}}` (never persisted to `registry.json`). */
  readonly templateVars: Record<string, StateTemplateValue>;
  /** Whether a brand-new external state resource was created in this call (for rollback). */
  readonly created: boolean;
  /** Optional sanitized diagnostic warnings. */
  readonly warnings?: readonly string[];
  /** Optional record of lifecycle commands (`migrate_cmd`, `seed_cmd`) executed during provisioning. */
  readonly lifecycleCommands?: readonly LifecycleCommandExecution[];
}

export interface DriverHealthStatus {
  readonly healthy: boolean;
  readonly message?: string;
}

export interface StateDriver<
  TConfig extends StateDriverConfig = StateDriverConfig,
  TMeta extends ResourceMetadata = ResourceMetadata,
> {
  readonly kind: StateDriverKind;
  validateConfig(name: string, config: TConfig): void;
  provision(
    name: string,
    config: TConfig,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<TMeta>>;
  reset(
    name: string,
    config: TConfig,
    meta: TMeta,
    ctx: DriverContext,
  ): Promise<DriverProvisionResult<TMeta>>;
  teardown(
    name: string,
    config: TConfig | undefined,
    meta: TMeta,
    ctx: DriverContext,
  ): Promise<DriverTeardownResult | undefined>;
  healthcheck(
    name: string,
    config: TConfig | undefined,
    meta: TMeta,
    ctx: DriverContext,
  ): Promise<DriverHealthStatus>;
  /**
   * Resolves in-memory `{{state.<name>.*}}` template variables from registered
   * metadata (or deterministic preview when unregistered) without modifying
   * external state.
   */
  resolveTemplateVars(
    name: string,
    config: TConfig,
    meta: TMeta | undefined,
    ctx: DriverContext,
  ): Promise<Record<string, StateTemplateValue>>;
  /**
   * Optional post-env lifecycle runner (`migrate_cmd` / `seed_cmd`) invoked by
   * the orchestrator AFTER Sync Join + `deliverEnvFile()` so migrations always
   * observe the freshly rendered `.env` / `.env.local`.
   */
  runLifecycleCommands?(
    name: string,
    config: TConfig,
    meta: TMeta,
    templateVars: Readonly<Record<string, StateTemplateValue>>,
    ctx: DriverContext,
  ): Promise<readonly LifecycleCommandExecution[]>;
}
