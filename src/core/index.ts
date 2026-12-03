export {
  acquireFileLock,
  DEFAULT_LOCK_RETRY_MS,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  type FileLockHandle,
  type FileLockOptions,
  isProcessAlive,
  type LockMetadata,
  LockTimeoutError,
  withFileLock,
} from "./lock.js";
export {
  createEmptyRegistry,
  parseRegistryData,
  type RegistryOptions,
  readRegistry,
  updateRegistry,
  writeRegistry,
} from "./registry.js";
export {
  assertRegistrySafe,
  isSensitiveRegistryKey,
  REGISTRY_VERSION,
  type Registry,
  RegistrySecurityError,
  type ResourceMetadata,
  type RouteRegistryEntry,
  registrySchema,
  resourceMetadataSchema,
  routeRegistryEntrySchema,
  type WorkspaceRegistryEntry,
  workspaceRegistryEntrySchema,
} from "./registry-schema.js";
