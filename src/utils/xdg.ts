import { chmod, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WTLANE_NAME, WTLANE_STATE_DIR_ENV, XDG_STATE_HOME_ENV } from "../config/constants.js";

export const REGISTRY_FILENAME = "registry.json" as const;
export const REGISTRY_LOCK_FILENAME = "registry.lock" as const;
export const PROXY_PID_FILENAME = "proxy.pid" as const;
export const PROXY_SOCK_FILENAME = "proxy.sock" as const;
export const PROXY_LOG_FILENAME = "proxy.log" as const;
export const PROXY_LOCK_FILENAME = "proxy.lock" as const;
export const PROXY_META_FILENAME = "proxy-meta.json" as const;

export interface StatePathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stateDir?: string;
}

/**
 * Resolves the wtlane state directory with strict precedence:
 * 1. $WTLANE_STATE_DIR (if non-empty)
 * 2. $XDG_STATE_HOME/wtlane (if $XDG_STATE_HOME is non-empty)
 * 3. ~/.local/state/wtlane
 */
export function resolveStateDir(options: StatePathOptions = {}): string {
  const explicit = options.stateDir?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }

  const env = options.env ?? process.env;

  const wtlaneStateDir = env[WTLANE_STATE_DIR_ENV]?.trim();
  if (wtlaneStateDir) {
    return path.resolve(wtlaneStateDir);
  }

  const xdgStateHome = env[XDG_STATE_HOME_ENV]?.trim();
  if (xdgStateHome) {
    return path.resolve(xdgStateHome, WTLANE_NAME);
  }

  const homeDir = options.homeDir ?? os.homedir();
  return path.resolve(homeDir, ".local", "state", WTLANE_NAME);
}

export function resolveRegistryPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), REGISTRY_FILENAME);
}

export function resolveRegistryLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), REGISTRY_LOCK_FILENAME);
}

export function resolveProxyPidPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_PID_FILENAME);
}

export function resolveProxySockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_SOCK_FILENAME);
}

export function resolveProxyLogPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_LOG_FILENAME);
}

export function resolveProxyLockPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_LOCK_FILENAME);
}

export function resolveProxyMetaPath(options: StatePathOptions = {}): string {
  return path.join(resolveStateDir(options), PROXY_META_FILENAME);
}

export async function ensureStateDir(stateDir: string): Promise<string> {
  const resolved = path.resolve(stateDir);
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  await chmod(resolved, 0o700);
  return resolved;
}
