import type { ProxyConfig, ProxyMode } from "../config/index.js";
import type { RouteRegistryEntry } from "../core/index.js";

export type EffectiveProxyBackend = Exclude<ProxyMode, "auto">;

export interface ProxyRegistration {
  workspaceId: string;
  routes: readonly RouteRegistryEntry[];
}

export interface ProxyStatus {
  mode: ProxyMode;
  backend: EffectiveProxyBackend;
  running: boolean;
  port: number;
  activeRoutes: number;
}

export interface ProxyAdapter {
  readonly backend: EffectiveProxyBackend;
  isAvailable(): Promise<boolean>;
  start(config: ProxyConfig): Promise<void>;
  stop(): Promise<void>;
  syncRoutes(registrations: readonly ProxyRegistration[]): Promise<void>;
  status(): Promise<ProxyStatus>;
}
