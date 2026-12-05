import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ConfigSource } from "../config/constants.js";
import { isTrustedSidecarConfigFile, resolveEffectiveConfig } from "../config/resolver.js";
import type { WtlaneConfig } from "../config/schema.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import {
  type ConfigPathOptions,
  ensureStateDir,
  resolveRepoConfigsDir,
  resolveStateDir,
  resolveTrustPath,
  type StatePathOptions,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { canonicalizePath, detectWorktree, type WorktreeInfo } from "./worktree.js";

export const TRUST_STORE_VERSION = 1 as const;
export const TRUST_APPROVAL_HINT = 'Run "wtlane trust" to approve repository hooks' as const;

export type RepoTrustStatus =
  | "trusted"
  | "untrusted"
  | "changed"
  | "sidecar-trusted"
  | "no-scripts";

export interface RepoScriptSet {
  readonly post_create: string | null;
  readonly post_up: string | null;
  readonly pre_down: string | null;
  readonly migrate_cmds: Record<string, string>;
  readonly seed_cmds: Record<string, string>;
}

const isoDateTimeSchema = z.iso.datetime({ offset: true });

export const trustEntrySchema = z
  .object({
    repo_key: z.string().min(1),
    config_path: z.string().min(1),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    trusted_at: isoDateTimeSchema,
  })
  .strict();

export const trustStoreSchema = z
  .object({
    version: z.literal(TRUST_STORE_VERSION),
    entries: z.record(z.string().min(1), trustEntrySchema),
    updated_at: isoDateTimeSchema,
  })
  .strict();

export type TrustEntry = z.infer<typeof trustEntrySchema>;
export type TrustStore = z.infer<typeof trustStoreSchema>;

export interface TrustCommandItem {
  readonly label: string;
  readonly command: string;
}

export interface RepoTrustEvaluation {
  readonly status: RepoTrustStatus;
  readonly allowed: boolean;
  readonly repoKey: string;
  readonly configSource: ConfigSource;
  readonly configPath: string | null;
  readonly canonicalConfigPath: string | null;
  readonly fingerprint: string | null;
  readonly storedFingerprint: string | null;
  readonly trustedAt: string | null;
  readonly scripts: RepoScriptSet;
  readonly commands: readonly TrustCommandItem[];
  readonly trustPath: string;
  readonly message: string;
}

export interface TrustCommandOptions extends StatePathOptions {
  readonly worktreePath?: string;
  readonly configPath?: string;
  readonly configDir?: string;
  readonly revoke?: boolean;
  readonly status?: boolean;
}

export interface TrustCommandResult {
  readonly worktree: WorktreeInfo;
  readonly action: "trusted" | "revoked" | "status" | "noop";
  readonly evaluation: RepoTrustEvaluation;
  readonly revoked: boolean;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function createEmptyTrustStore(): TrustStore {
  return {
    version: TRUST_STORE_VERSION,
    entries: {},
    updated_at: new Date().toISOString(),
  };
}

/**
 * Extracts all executable hook / lifecycle script commands declared in a
 * validated `WtlaneConfig` in deterministic sorted order.
 */
export function extractRepoScripts(config: WtlaneConfig): RepoScriptSet {
  const migrateCmds: Record<string, string> = {};
  const seedCmds: Record<string, string> = {};

  for (const stateName of Object.keys(config.state).sort((a, b) => a.localeCompare(b))) {
    const stateDef = config.state[stateName];
    if (!stateDef) {
      continue;
    }
    if ("migrate_cmd" in stateDef && stateDef.migrate_cmd) {
      migrateCmds[stateName] = stateDef.migrate_cmd;
    }
    if ("seed_cmd" in stateDef && stateDef.seed_cmd) {
      seedCmds[stateName] = stateDef.seed_cmd;
    }
  }

  return {
    post_create: config.bootstrap?.post_create ?? null,
    post_up: config.bootstrap?.post_up ?? null,
    pre_down: config.bootstrap?.pre_down ?? null,
    migrate_cmds: migrateCmds,
    seed_cmds: seedCmds,
  };
}

export function hasAnyRepoScripts(scripts: RepoScriptSet): boolean {
  return (
    scripts.post_create !== null ||
    scripts.post_up !== null ||
    scripts.pre_down !== null ||
    Object.keys(scripts.migrate_cmds).length > 0 ||
    Object.keys(scripts.seed_cmds).length > 0
  );
}

export function listTrustCommands(scripts: RepoScriptSet): TrustCommandItem[] {
  const items: TrustCommandItem[] = [];
  if (scripts.post_create) {
    items.push({ label: "bootstrap.post_create", command: scripts.post_create });
  }
  if (scripts.post_up) {
    items.push({ label: "bootstrap.post_up", command: scripts.post_up });
  }
  if (scripts.pre_down) {
    items.push({ label: "bootstrap.pre_down", command: scripts.pre_down });
  }
  for (const [stateName, cmd] of Object.entries(scripts.migrate_cmds)) {
    items.push({ label: `state.${stateName}.migrate_cmd`, command: cmd });
  }
  for (const [stateName, cmd] of Object.entries(scripts.seed_cmds)) {
    items.push({ label: `state.${stateName}.seed_cmd`, command: cmd });
  }
  return items;
}

/**
 * Computes the canonical SHA-256 trust fingerprint over the normalized config
 * path and every executable script declared in the repository config.
 */
export function computeTrustFingerprint(configPath: string, scripts: RepoScriptSet): string {
  const sortedMigrate: Record<string, string> = {};
  for (const key of Object.keys(scripts.migrate_cmds).sort((a, b) => a.localeCompare(b))) {
    const value = scripts.migrate_cmds[key];
    if (value !== undefined) {
      sortedMigrate[key] = value;
    }
  }

  const sortedSeed: Record<string, string> = {};
  for (const key of Object.keys(scripts.seed_cmds).sort((a, b) => a.localeCompare(b))) {
    const value = scripts.seed_cmds[key];
    if (value !== undefined) {
      sortedSeed[key] = value;
    }
  }

  const payload = JSON.stringify({
    configPath,
    post_create: scripts.post_create,
    post_up: scripts.post_up,
    pre_down: scripts.pre_down,
    migrate_cmds: sortedMigrate,
    seed_cmds: sortedSeed,
  });

  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Normalizes a repository config path across primary and linked worktrees of
 * the same repository so trusting `wtlane.toml` once covers linked worktrees
 * with the exact same script fingerprint while still invalidating immediately
 * if a branch edits any script.
 */
export async function normalizeTrustConfigPath(
  configPath: string,
  worktree: Pick<WorktreeInfo, "path" | "primaryWorktreePath">,
): Promise<string> {
  const [canonicalConfig, canonicalWt, canonicalPrimary] = await Promise.all([
    canonicalizePath(configPath),
    canonicalizePath(worktree.path),
    canonicalizePath(worktree.primaryWorktreePath),
  ]);

  const relFromWt = path.relative(canonicalWt, canonicalConfig);
  if (
    relFromWt !== "" &&
    relFromWt !== "." &&
    relFromWt !== ".." &&
    !relFromWt.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relFromWt)
  ) {
    return path.join(canonicalPrimary, relFromWt);
  }

  return canonicalConfig;
}

async function assertTrustFileNotSymlink(trustPath: string): Promise<void> {
  try {
    const info = await lstat(trustPath);
    if (info.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        trustPath,
        `Refusing to access trust store "${trustPath}": path is a symbolic link`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

export async function readTrustStore(options: StatePathOptions = {}): Promise<TrustStore> {
  const trustPath = resolveTrustPath(options);
  await assertTrustFileNotSymlink(trustPath);

  let raw: string;
  try {
    raw = await readFile(trustPath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return createEmptyTrustStore();
    }
    throw error;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return createEmptyTrustStore();
  }

  const parsed = trustStoreSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return createEmptyTrustStore();
  }
  return parsed.data;
}

export async function writeTrustStore(
  store: TrustStore,
  options: StatePathOptions = {},
): Promise<string> {
  const stateDir = resolveStateDir(options);
  await ensureStateDir(stateDir);
  const trustPath = resolveTrustPath(options);
  await assertTrustFileNotSymlink(trustPath);

  const normalized: TrustStore = trustStoreSchema.parse({
    version: TRUST_STORE_VERSION,
    entries: store.entries,
    updated_at: store.updated_at || new Date().toISOString(),
  });

  await writeFileAtomic(trustPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  return trustPath;
}

function buildTrustEntryKey(repoKey: string, canonicalConfigPath: string): string {
  return `${repoKey}::${canonicalConfigPath}`;
}

export async function evaluateRepoTrust(params: {
  readonly config: WtlaneConfig;
  readonly configSource: ConfigSource;
  readonly configPath: string | null;
  readonly repoKey: string;
  readonly worktree: Pick<WorktreeInfo, "path" | "primaryWorktreePath">;
  readonly stateOptions?: StatePathOptions;
  readonly configPathOptions?: ConfigPathOptions;
}): Promise<RepoTrustEvaluation> {
  const { config, configSource, configPath, repoKey, worktree, stateOptions, configPathOptions } =
    params;
  const trustPath = resolveTrustPath(stateOptions);
  const scripts = extractRepoScripts(config);
  const commands = listTrustCommands(scripts);

  if (configSource === "sidecar" && configPath) {
    const reposDir = resolveRepoConfigsDir({
      env: configPathOptions?.env ?? stateOptions?.env,
      homeDir: configPathOptions?.homeDir ?? stateOptions?.homeDir,
      configDir: configPathOptions?.configDir,
    });
    if (await isTrustedSidecarConfigFile(reposDir, configPath)) {
      return {
        status: "sidecar-trusted",
        allowed: true,
        repoKey,
        configSource,
        configPath,
        canonicalConfigPath: await canonicalizePath(configPath),
        fingerprint: null,
        storedFingerprint: null,
        trustedAt: null,
        scripts,
        commands,
        trustPath,
        message: "Sidecar configuration under $WTLANE_CONFIG_DIR/repos/ is trusted by default.",
      };
    }
  }

  if (configSource === "zero-config" || !configPath || !hasAnyRepoScripts(scripts)) {
    return {
      status: "no-scripts",
      allowed: true,
      repoKey,
      configSource,
      configPath,
      canonicalConfigPath: configPath ? await normalizeTrustConfigPath(configPath, worktree) : null,
      fingerprint: null,
      storedFingerprint: null,
      trustedAt: null,
      scripts,
      commands,
      trustPath,
      message: "No repository hook scripts declared.",
    };
  }

  const canonicalConfigPath = await normalizeTrustConfigPath(configPath, worktree);
  const fingerprint = computeTrustFingerprint(canonicalConfigPath, scripts);
  const entryKey = buildTrustEntryKey(repoKey, canonicalConfigPath);
  const store = await readTrustStore(stateOptions);
  const existing = store.entries[entryKey];

  if (!existing) {
    return {
      status: "untrusted",
      allowed: false,
      repoKey,
      configSource,
      configPath,
      canonicalConfigPath,
      fingerprint,
      storedFingerprint: null,
      trustedAt: null,
      scripts,
      commands,
      trustPath,
      message: `Repository hooks in "${configPath}" are not trusted. ${TRUST_APPROVAL_HINT}.`,
    };
  }

  if (existing.fingerprint !== fingerprint) {
    return {
      status: "changed",
      allowed: false,
      repoKey,
      configSource,
      configPath,
      canonicalConfigPath,
      fingerprint,
      storedFingerprint: existing.fingerprint,
      trustedAt: existing.trusted_at,
      scripts,
      commands,
      trustPath,
      message: `Repository hooks in "${configPath}" changed since they were last trusted. ${TRUST_APPROVAL_HINT}.`,
    };
  }

  return {
    status: "trusted",
    allowed: true,
    repoKey,
    configSource,
    configPath,
    canonicalConfigPath,
    fingerprint,
    storedFingerprint: existing.fingerprint,
    trustedAt: existing.trusted_at,
    scripts,
    commands,
    trustPath,
    message: `Repository hooks in "${configPath}" are trusted (sha256:${fingerprint.slice(0, 12)}).`,
  };
}

export async function runTrust(options: TrustCommandOptions = {}): Promise<TrustCommandResult> {
  const hostEnv = options.env ?? process.env;
  const stateOptions: StatePathOptions = {
    env: hostEnv,
    homeDir: options.homeDir,
    stateDir: options.stateDir,
  };
  const worktree = await detectWorktree(options.worktreePath);
  const resolved = await resolveEffectiveConfig(worktree, {
    configPath: options.configPath,
    configDir: options.configDir,
    homeDir: options.homeDir,
    env: hostEnv,
  });

  const configPathOptions: ConfigPathOptions = {
    env: hostEnv,
    homeDir: options.homeDir,
    configDir: options.configDir,
  };

  const before = await evaluateRepoTrust({
    config: resolved.config,
    configSource: resolved.configSource,
    configPath: resolved.configPath,
    repoKey: resolved.repoKey,
    worktree,
    stateOptions,
    configPathOptions,
  });

  if (options.status) {
    return {
      worktree,
      action: "status",
      evaluation: before,
      revoked: false,
    };
  }

  if (options.revoke) {
    const store = await readTrustStore(stateOptions);
    let revoked = false;
    const nextEntries: Record<string, TrustEntry> = { ...store.entries };

    if (before.canonicalConfigPath) {
      const exactKey = buildTrustEntryKey(resolved.repoKey, before.canonicalConfigPath);
      if (Object.hasOwn(nextEntries, exactKey)) {
        delete nextEntries[exactKey];
        revoked = true;
      }
    }
    // Also remove any stored entries belonging to this repoKey.
    for (const [key, entry] of Object.entries(nextEntries)) {
      if (entry.repo_key === resolved.repoKey) {
        delete nextEntries[key];
        revoked = true;
      }
    }

    if (revoked) {
      await writeTrustStore(
        {
          version: TRUST_STORE_VERSION,
          entries: nextEntries,
          updated_at: new Date().toISOString(),
        },
        stateOptions,
      );
    }

    const after = await evaluateRepoTrust({
      config: resolved.config,
      configSource: resolved.configSource,
      configPath: resolved.configPath,
      repoKey: resolved.repoKey,
      worktree,
      stateOptions,
      configPathOptions,
    });

    return {
      worktree,
      action: revoked ? "revoked" : "noop",
      evaluation: after,
      revoked,
    };
  }

  // Approve / record fingerprint for repo configs with scripts
  if (
    resolved.configSource !== "repo" ||
    !before.canonicalConfigPath ||
    !before.fingerprint ||
    before.commands.length === 0
  ) {
    return {
      worktree,
      action: "noop",
      evaluation: before,
      revoked: false,
    };
  }

  const now = new Date().toISOString();
  const store = await readTrustStore(stateOptions);
  const entryKey = buildTrustEntryKey(resolved.repoKey, before.canonicalConfigPath);
  const nextStore: TrustStore = {
    version: TRUST_STORE_VERSION,
    entries: {
      ...store.entries,
      [entryKey]: {
        repo_key: resolved.repoKey,
        config_path: before.canonicalConfigPath,
        fingerprint: before.fingerprint,
        trusted_at: now,
      },
    },
    updated_at: now,
  };
  await writeTrustStore(nextStore, stateOptions);

  const after = await evaluateRepoTrust({
    config: resolved.config,
    configSource: resolved.configSource,
    configPath: resolved.configPath,
    repoKey: resolved.repoKey,
    worktree,
    stateOptions,
    configPathOptions,
  });

  return {
    worktree,
    action: "trusted",
    evaluation: after,
    revoked: false,
  };
}
