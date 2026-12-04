import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../utils/atomic-file.js";
import {
  ensureStateDir,
  resolveSetupManifestPath,
  resolveStateDir,
  type StatePathOptions,
} from "../utils/xdg.js";
import { isPlainObject } from "./json-merge.js";
import type { SetupManifest } from "./types.js";

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function createEmptyManifest(now: Date = new Date()): SetupManifest {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    agents: {},
  };
}

export async function readSetupManifest(
  stateOpts: StatePathOptions,
): Promise<{ manifest: SetupManifest; exists: boolean; path: string }> {
  const manifestPath = resolveSetupManifestPath(stateOpts);
  try {
    const raw = await readFile(manifestPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed) && parsed.version === 1 && isPlainObject(parsed.agents)) {
      return {
        manifest: parsed as unknown as SetupManifest,
        exists: true,
        path: manifestPath,
      };
    }
    return {
      manifest: createEmptyManifest(),
      exists: true,
      path: manifestPath,
    };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return {
        manifest: createEmptyManifest(),
        exists: false,
        path: manifestPath,
      };
    }
    return {
      manifest: createEmptyManifest(),
      exists: false,
      path: manifestPath,
    };
  }
}

export async function writeSetupManifest(
  manifest: SetupManifest,
  stateOpts: StatePathOptions,
): Promise<string> {
  await ensureStateDir(resolveStateDir(stateOpts));
  const manifestPath = resolveSetupManifestPath(stateOpts);
  await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  return manifestPath;
}
