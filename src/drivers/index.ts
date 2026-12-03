import type { StateDriverConfig, StateDriverKind } from "../config/index.js";
import type { ResourceMetadata } from "../core/index.js";

export interface DriverContext {
  workspaceId: string;
  slug: string;
  slot: number;
  worktreePath: string;
  repoCommonDir: string;
}

export interface DriverProvisionResult {
  resource: ResourceMetadata;
  /** Environment variables produced for the worktree (written to .env, never to registry.json). */
  env: Record<string, string>;
}

export interface DriverHealthStatus {
  healthy: boolean;
  message?: string;
}

export interface StateDriver<TConfig extends StateDriverConfig = StateDriverConfig> {
  readonly kind: StateDriverKind;
  provision(name: string, config: TConfig, ctx: DriverContext): Promise<DriverProvisionResult>;
  teardown(name: string, metadata: ResourceMetadata, ctx: DriverContext): Promise<void>;
  healthCheck(name: string, metadata: ResourceMetadata): Promise<DriverHealthStatus>;
}
