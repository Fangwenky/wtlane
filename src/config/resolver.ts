import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../cli/output.js";
import {
  buildRepoKey,
  type ConfigPathOptions,
  resolveGlobalConfigPath,
  resolveRepoConfigsDir,
  resolveRepoSidecarConfigPath,
} from "../utils/xdg.js";
import { buildZeroConfig } from "./auto-detect.js";
import { type ArtifactStorage, type ConfigSource, WTLANE_CONFIG_FILENAME } from "./constants.js";
import { type GlobalConfig, loadGlobalConfig } from "./global-schema.js";
import { loadWtlaneConfig } from "./loader.js";
import type { WtlaneConfig } from "./schema.js";

export interface ResolveConfigWorktreeInput {
  readonly path: string;
  readonly primaryWorktreePath: string;
  readonly gitCommonDir: string;
}

export interface ResolveEffectiveConfigOptions extends ConfigPathOptions {
  /** Explicit `--config <path>` override. Fails immediately if missing. */
  readonly configPath?: string;
}

export interface EffectiveConfigResolution {
  readonly config: WtlaneConfig;
  readonly configSource: ConfigSource;
  readonly configPath: string | null;
  readonly artifactStorage: ArtifactStorage;
  readonly globalConfig: GlobalConfig;
  readonly globalConfigPath: string;
  readonly globalConfigExists: boolean;
  readonly repoKey: string;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return (
    rel !== "" &&
    rel !== "." &&
    !rel.startsWith(`..${path.sep}`) &&
    rel !== ".." &&
    !path.isAbsolute(rel)
  );
}

/**
 * Verifies that `candidatePath` is a genuine regular (non-symlink) file whose
 * canonical `realpath` resides strictly inside the non-symlink `reposDir`
 * sidecar directory. Prevents symlinked `--config` or sidecar files pointing
 * to untrusted repository configs from being misclassified as trusted sidecars.
 */
export async function isTrustedSidecarConfigFile(
  reposDir: string,
  candidatePath: string,
): Promise<boolean> {
  const resolvedReposDir = path.resolve(reposDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathInsideDir(resolvedReposDir, resolvedCandidate)) {
    return false;
  }

  try {
    const [dirStat, fileStat] = await Promise.all([
      lstat(resolvedReposDir),
      lstat(resolvedCandidate),
    ]);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return false;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return false;
    }

    const [realReposDir, realCandidate] = await Promise.all([
      realpath(resolvedReposDir),
      realpath(resolvedCandidate),
    ]);
    return isPathInsideDir(realReposDir, realCandidate);
  } catch {
    return false;
  }
}

/**
 * Unified 4-layer configuration resolver:
 * 1. Explicit `--config <path>` (fails immediately if missing)
 * 2. Repository-local `<worktree>/wtlane.toml` -> `<primaryWorktree>/wtlane.toml`
 *    (`configSource: "repo"`, `artifactStorage: "worktree"`)
 * 3. Global sidecar `$WTLANE_CONFIG_DIR/repos/<repoKey>.toml`
 *    (`configSource: "sidecar"`, `artifactStorage: "state-dir"`)
 * 4. Global defaults `~/.config/wtlane/config.toml` merged into undeclared fields
 *    (never overwriting explicit repo/sidecar fields)
 * 5. Runtime Zero-Config auto-detection fallback
 *    (`configSource: "zero-config"`, `artifactStorage: "state-dir"`)
 */
export async function resolveEffectiveConfig(
  worktree: ResolveConfigWorktreeInput,
  options: ResolveEffectiveConfigOptions = {},
): Promise<EffectiveConfigResolution> {
  const pathOpts: ConfigPathOptions = {
    env: options.env,
    homeDir: options.homeDir,
    configDir: options.configDir,
  };

  const globalConfigPath = resolveGlobalConfigPath(pathOpts);
  const loadedGlobal = await loadGlobalConfig(globalConfigPath);
  const globalConfig = loadedGlobal.config;
  const repoKey = buildRepoKey(worktree.gitCommonDir);

  // Layer 1: Explicit `--config <path>`
  const explicitConfigPath = options.configPath?.trim();
  if (explicitConfigPath) {
    const resolvedExplicit = path.resolve(explicitConfigPath);
    if (!(await fileExists(resolvedExplicit))) {
      throw new CliError(
        "CONFIG_NOT_FOUND",
        `Explicit configuration file not found: ${resolvedExplicit}`,
      );
    }

    const config = await loadWtlaneConfig(resolvedExplicit, globalConfig);
    const reposDir = resolveRepoConfigsDir(pathOpts);
    const isSidecar = await isTrustedSidecarConfigFile(reposDir, resolvedExplicit);

    return {
      config,
      configSource: isSidecar ? "sidecar" : "repo",
      configPath: resolvedExplicit,
      artifactStorage: isSidecar ? "state-dir" : "worktree",
      globalConfig,
      globalConfigPath,
      globalConfigExists: loadedGlobal.exists,
      repoKey,
    };
  }

  // Layer 2: Repository-local `<worktree>/wtlane.toml` -> `<primaryWorktree>/wtlane.toml`
  const repoCandidates = [path.join(worktree.path, WTLANE_CONFIG_FILENAME)];
  if (worktree.primaryWorktreePath && worktree.primaryWorktreePath !== worktree.path) {
    repoCandidates.push(path.join(worktree.primaryWorktreePath, WTLANE_CONFIG_FILENAME));
  }

  for (const candidate of repoCandidates) {
    if (await fileExists(candidate)) {
      const config = await loadWtlaneConfig(candidate, globalConfig);
      return {
        config,
        configSource: "repo",
        configPath: candidate,
        artifactStorage: "worktree",
        globalConfig,
        globalConfigPath,
        globalConfigExists: loadedGlobal.exists,
        repoKey,
      };
    }
  }

  // Layer 3: Global sidecar `$WTLANE_CONFIG_DIR/repos/<repoKey>.toml`
  const sidecarPath = resolveRepoSidecarConfigPath(repoKey, pathOpts);
  if (await fileExists(sidecarPath)) {
    const config = await loadWtlaneConfig(sidecarPath, globalConfig);
    const reposDir = resolveRepoConfigsDir(pathOpts);
    const isVerifiedSidecar = await isTrustedSidecarConfigFile(reposDir, sidecarPath);
    return {
      config,
      configSource: isVerifiedSidecar ? "sidecar" : "repo",
      configPath: sidecarPath,
      artifactStorage: "state-dir",
      globalConfig,
      globalConfigPath,
      globalConfigExists: loadedGlobal.exists,
      repoKey,
    };
  }

  // Layer 5: Runtime Zero-Config fallback (gated by `globalConfig.zero_config.enabled`)
  if (!globalConfig.zero_config.enabled) {
    throw new CliError(
      "CONFIG_NOT_FOUND",
      `No ${WTLANE_CONFIG_FILENAME} or global sidecar config (${sidecarPath}) found, and zero-config mode is disabled in ${globalConfigPath} (zero_config.enabled = false). Run "wtlane init" or "wtlane init --global", or set zero_config.enabled = true.`,
    );
  }

  const { config } = await buildZeroConfig(worktree.primaryWorktreePath, globalConfig);

  return {
    config,
    configSource: "zero-config",
    configPath: null,
    artifactStorage: "state-dir",
    globalConfig,
    globalConfigPath,
    globalConfigExists: loadedGlobal.exists,
    repoKey,
  };
}
