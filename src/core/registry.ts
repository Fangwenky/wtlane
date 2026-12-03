import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../utils/atomic-file.js";
import {
  ensureStateDir,
  resolveRegistryLockPath,
  resolveRegistryPath,
  resolveStateDir,
  type StatePathOptions,
} from "../utils/xdg.js";
import { type FileLockOptions, withFileLock } from "./lock.js";
import {
  assertRegistrySafe,
  REGISTRY_VERSION,
  type Registry,
  registrySchema,
} from "./registry-schema.js";

export interface RegistryOptions extends StatePathOptions {
  lock?: FileLockOptions;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function createEmptyRegistry(now: Date = new Date()): Registry {
  return {
    version: REGISTRY_VERSION,
    workspaces: {},
    updated_at: now.toISOString(),
  };
}

export function parseRegistryData(raw: unknown): Registry {
  assertRegistrySafe(raw);
  return registrySchema.parse(raw);
}

async function readRegistryUnlocked(registryPath: string): Promise<Registry> {
  let content: string;
  try {
    content = await readFile(registryPath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return createEmptyRegistry();
    }
    throw error;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Corrupted registry file at ${registryPath}: ${message}`);
  }

  return parseRegistryData(parsedJson);
}

async function writeRegistryUnlocked(registryPath: string, registry: Registry): Promise<Registry> {
  const validated = parseRegistryData(registry);
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  await writeFileAtomic(registryPath, serialized, { mode: 0o600 });
  return validated;
}

export async function readRegistry(options: RegistryOptions = {}): Promise<Registry> {
  const registryPath = resolveRegistryPath(options);
  return readRegistryUnlocked(registryPath);
}

/**
 * Reads `registry.json` under a brief `registry.lock` critical section without
 * modifying or rewriting the file on disk.
 */
export async function readRegistryLocked(options: RegistryOptions = {}): Promise<Registry> {
  const stateDir = resolveStateDir(options);
  await ensureStateDir(stateDir);
  const registryPath = resolveRegistryPath({ stateDir });
  const lockPath = resolveRegistryLockPath({ stateDir });

  return withFileLock(lockPath, () => readRegistryUnlocked(registryPath), options.lock);
}

export async function writeRegistry(
  registry: Registry,
  options: RegistryOptions = {},
): Promise<Registry> {
  const stateDir = resolveStateDir(options);
  await ensureStateDir(stateDir);
  const registryPath = resolveRegistryPath({ stateDir });
  const lockPath = resolveRegistryLockPath({ stateDir });

  return withFileLock(
    lockPath,
    async () => writeRegistryUnlocked(registryPath, registry),
    options.lock,
  );
}

export async function updateRegistry(
  updater: (current: Registry) => Registry | Promise<Registry>,
  options: RegistryOptions = {},
): Promise<Registry> {
  const stateDir = resolveStateDir(options);
  await ensureStateDir(stateDir);
  const registryPath = resolveRegistryPath({ stateDir });
  const lockPath = resolveRegistryLockPath({ stateDir });

  return withFileLock(
    lockPath,
    async () => {
      const current = await readRegistryUnlocked(registryPath);
      const next = await updater(current);
      const stamped: Registry = {
        ...next,
        updated_at: next.updated_at || new Date().toISOString(),
      };
      return writeRegistryUnlocked(registryPath, stamped);
    },
    options.lock,
  );
}
