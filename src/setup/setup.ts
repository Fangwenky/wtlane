import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readlink, realpath, rm, symlink, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { CliError } from "../cli/output.js";
import { HOOK_MODES, type HookMode, WTLANE_CONFIG_VERSION } from "../config/constants.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { resolveBundledSkillPath } from "../utils/skill.js";
import { resolveGlobalConfigPath, type StatePathOptions } from "../utils/xdg.js";
import {
  type AgentSpec,
  buildAgentSpecs,
  createDefaultSetupCliRunner,
  detectAgent,
  resolveCanonicalSkillDir,
  resolveCanonicalSkillFile,
} from "./agents.js";
import { createConfigBackup } from "./backup.js";
import { installHookFastPathSh, removeHookFastPathSh } from "./hook-fastpath-sh.js";
import {
  CODEX_HOOKS_TRUST_HINT,
  inspectAntigravityHooksInstalled,
  inspectClaudeHooksInstalled,
  inspectCodexHooksInstalled,
  inspectCursorHooksInstalled,
  inspectGeminiHooksInstalled,
  installAntigravityHooks,
  installClaudeHooks,
  installCodexHooks,
  installCursorHooks,
  installGeminiHooks,
  uninstallAntigravityHooks,
  uninstallClaudeHooks,
  uninstallCodexHooks,
  uninstallCursorHooks,
  uninstallGeminiHooks,
} from "./hooks-config.js";
import {
  isPlainObject,
  mergeJsonMcpEntry,
  readJsonObjectFile,
  removeJsonMcpEntry,
} from "./json-merge.js";
import { createEmptyManifest, readSetupManifest, writeSetupManifest } from "./manifest.js";
import { inspectCodexTomlStatus, mergeCodexTomlMcp, removeCodexTomlMcp } from "./toml-block.js";
import {
  type AgentDetectionResult,
  type AgentId,
  type AgentStatusEntry,
  type ManifestAgentEntry,
  type SetupActionItem,
  type SetupManifest,
  type SetupOptions,
  type SetupRunResult,
  type SetupStatusResult,
  type SkillInstallMode,
  SUPPORTED_AGENT_IDS,
  type SymlinkCreator,
} from "./types.js";

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isSupportedAgentId(value: string): value is AgentId {
  return (SUPPORTED_AGENT_IDS as readonly string[]).includes(value);
}

export function parseAgentFilter(rawAgents?: readonly string[]): readonly AgentId[] | null {
  if (!rawAgents || rawAgents.length === 0) {
    return null;
  }

  const parsed: AgentId[] = [];
  const seen = new Set<AgentId>();

  for (const item of rawAgents) {
    for (const part of item.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (!normalized) {
        continue;
      }
      if (!isSupportedAgentId(normalized)) {
        throw new CliError(
          "INVALID_ARGUMENT",
          `Unsupported agent "${part.trim()}". Supported agents: ${SUPPORTED_AGENT_IDS.join(", ")}`,
        );
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        parsed.push(normalized);
      }
    }
  }

  if (parsed.length === 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `Empty --agents filter. Supported agents: ${SUPPORTED_AGENT_IDS.join(", ")}`,
    );
  }

  return parsed;
}

export function validateSetupOptions(options: SetupOptions): readonly AgentId[] | null {
  if (options.skillsOnly && options.mcpOnly) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "Cannot combine --skills-only and --mcp-only. Choose one or omit both to install Skill and MCP together.",
    );
  }
  if (options.status && options.uninstall) {
    throw new CliError("INVALID_ARGUMENT", "Cannot combine --status and --uninstall.");
  }
  if (options.withHooks && options.noHooks) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "Cannot combine --with-hooks and --no-hooks. Tiered guard hooks are enabled by default; pass --no-hooks to skip installing hooks.",
    );
  }
  if (
    options.hookMode !== undefined &&
    !(HOOK_MODES as readonly string[]).includes(options.hookMode)
  ) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `Unsupported --hook-mode "${String(options.hookMode)}". Supported modes: ${HOOK_MODES.join(", ")}`,
    );
  }
  return parseAgentFilter(options.agents);
}

function inferManifestAntigravityBaseDir(manifest: SetupManifest): string | undefined {
  const entry = manifest.agents.antigravity;
  if (!entry) {
    return undefined;
  }
  if (entry.hooks?.path) {
    return path.dirname(entry.hooks.path);
  }
  if (entry.mcp?.target) {
    return path.dirname(entry.mcp.target);
  }
  if (entry.skill?.path) {
    return path.dirname(path.dirname(entry.skill.path));
  }
  return undefined;
}

async function persistGlobalHookMode(options: {
  readonly hookMode: HookMode;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly configDir?: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<{
  readonly action: SetupActionItem;
  readonly backupPath?: string;
}> {
  const configPath = resolveGlobalConfigPath({
    env: options.env,
    homeDir: options.homeDir,
    ...(options.configDir ? { configDir: options.configDir } : {}),
  });
  const existing = await readFileIfExists(configPath);
  let preservedMode = 0o600;
  if (existing !== null) {
    try {
      const info = await lstat(configPath);
      preservedMode = info.mode & 0o777;
    } catch {
      preservedMode = 0o600;
    }
  }
  let parsed: Record<string, unknown> = { version: WTLANE_CONFIG_VERSION };
  if (existing !== null && existing.trim().length > 0) {
    try {
      const raw = parseToml(existing);
      if (isPlainObject(raw)) {
        parsed = { ...raw };
      }
    } catch {
      return {
        action: {
          agent: "canonical",
          component: "hooks",
          status: "skipped",
          target: configPath,
          method: "file",
          message: `Skipped updating [hooks].mode in ${configPath}: existing file has invalid TOML.`,
        },
      };
    }
  }

  if (parsed.hooks !== undefined && !isPlainObject(parsed.hooks)) {
    return {
      action: {
        agent: "canonical",
        component: "hooks",
        status: "skipped",
        target: configPath,
        method: "file",
        message: `Skipped updating [hooks].mode in ${configPath}: existing "hooks" key is not a TOML table.`,
      },
    };
  }

  const existingHooks = isPlainObject(parsed.hooks) ? { ...parsed.hooks } : {};
  if (existingHooks.mode === options.hookMode) {
    return {
      action: {
        agent: "canonical",
        component: "hooks",
        status: "unchanged",
        target: configPath,
        method: "file",
        message: `Global hook mode is already "${options.hookMode}" in ${configPath}`,
      },
    };
  }

  if (options.dryRun) {
    return {
      action: {
        agent: "canonical",
        component: "hooks",
        status: "planned",
        target: configPath,
        method: "file",
        message: `Would set [hooks].mode = "${options.hookMode}" in ${configPath}`,
      },
    };
  }

  let backupPath: string | undefined;
  if (existing !== null) {
    backupPath = await createConfigBackup(configPath, options.stateOpts);
  }

  if (parsed.version === undefined) {
    parsed.version = WTLANE_CONFIG_VERSION;
  }
  existingHooks.mode = options.hookMode;
  parsed.hooks = existingHooks;

  await writeFileAtomic(configPath, `${stringifyToml(parsed).trimEnd()}\n`, {
    mode: preservedMode,
  });
  return {
    action: {
      agent: "canonical",
      component: "hooks",
      status: existing !== null ? "updated" : "installed",
      target: configPath,
      method: "file",
      ...(backupPath ? { backupPath } : {}),
      message: `Set global [hooks].mode = "${options.hookMode}" in ${configPath}`,
    },
    ...(backupPath ? { backupPath } : {}),
  };
}

const defaultSymlinkCreator: SymlinkCreator = async (target, linkPath) => {
  await symlink(target, linkPath, "dir");
};

async function readFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function resolveLinkPointsToDir(linkPath: string, expectedDir: string): Promise<boolean> {
  try {
    const linkTarget = await readlink(linkPath);
    const resolvedLinkTarget = path.resolve(path.dirname(linkPath), linkTarget);
    if (resolvedLinkTarget === path.resolve(expectedDir)) {
      return true;
    }
    const [realLink, realExpected] = await Promise.all([
      realpath(linkPath).catch(() => resolvedLinkTarget),
      realpath(expectedDir).catch(() => path.resolve(expectedDir)),
    ]);
    return realLink === realExpected;
  } catch {
    return false;
  }
}

function isPathInsideDir(candidatePath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, candidatePath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function resolveCanonicalHomeDir(homeDir: string): Promise<string> {
  const resolved = path.resolve(homeDir);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

interface PathSafetyCheckResult {
  readonly safe: boolean;
  readonly reason?: string;
}

/**
 * Validates that every existing path segment strictly below `homeDir` down to
 * `targetPath` is free of symlinks and resolves inside the canonical `homeDir`.
 */
async function validatePathChainUnderHome(options: {
  readonly homeDir: string;
  readonly targetPath: string;
  readonly checkTarget: "none" | "directory" | "file";
}): Promise<PathSafetyCheckResult> {
  const resolvedHome = path.resolve(options.homeDir);
  const resolvedTarget = path.resolve(options.targetPath);

  if (!isPathInsideDir(resolvedTarget, resolvedHome)) {
    return {
      safe: false,
      reason: `path "${resolvedTarget}" escapes home directory "${resolvedHome}"`,
    };
  }

  const canonicalHome = await resolveCanonicalHomeDir(resolvedHome);
  const rel = path.relative(resolvedHome, resolvedTarget);
  const segments = rel.split(path.sep).filter((segment) => segment.length > 0);
  const limit = options.checkTarget === "none" ? segments.length - 1 : segments.length;

  let current = resolvedHome;
  for (let i = 0; i < limit; i += 1) {
    const segment = segments[i];
    if (!segment) {
      continue;
    }
    current = path.join(current, segment);
    const isFinalTarget = i === segments.length - 1;

    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        break;
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        safe: false,
        reason: `could not inspect "${current}": ${message}`,
      };
    }

    if (info.isSymbolicLink()) {
      return {
        safe: false,
        reason: isFinalTarget
          ? `target path "${current}" is a symbolic link`
          : `parent directory "${current}" is a symbolic link`,
      };
    }

    if (isFinalTarget && options.checkTarget === "file") {
      if (!info.isFile()) {
        return {
          safe: false,
          reason: `target path "${current}" is not a regular file`,
        };
      }
    } else if (!info.isDirectory()) {
      return {
        safe: false,
        reason: isFinalTarget
          ? `target path "${current}" is not a directory`
          : `parent path "${current}" is not a directory`,
      };
    }

    let realCurrent: string;
    try {
      realCurrent = await realpath(current);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        safe: false,
        reason: `could not resolve realpath for "${current}": ${message}`,
      };
    }

    if (!isPathInsideDir(realCurrent, canonicalHome)) {
      return {
        safe: false,
        reason: `path "${current}" resolves to "${realCurrent}" outside home directory "${canonicalHome}"`,
      };
    }
  }

  return { safe: true };
}

function isManagedSkillEntry(
  skillRecord: ManifestAgentEntry["skill"] | undefined,
  expectedTargetDir: string,
): boolean {
  return Boolean(skillRecord && path.resolve(skillRecord.path) === path.resolve(expectedTargetDir));
}

async function installCanonicalSkill(options: {
  readonly homeDir: string;
  readonly canonicalSkillDir: string;
  readonly canonicalSkillFile: string;
  readonly bundledContent: string;
  readonly bundledHash: string;
  readonly existingCanonicalManifest?: SetupManifest["canonicalSkill"];
  readonly dryRun: boolean;
  readonly nowIso: string;
  readonly stateOpts: StatePathOptions;
}): Promise<{
  readonly safe: boolean;
  readonly action: SetupActionItem;
  readonly backupPath?: string;
  readonly warning?: string;
  readonly nextCanonicalSkill?: SetupManifest["canonicalSkill"];
}> {
  const {
    homeDir,
    canonicalSkillDir,
    canonicalSkillFile,
    bundledContent,
    bundledHash,
    existingCanonicalManifest,
    dryRun,
    nowIso,
    stateOpts,
  } = options;

  // Validate ~/.agents, ~/.agents/skills, ~/.agents/skills/wtlane, and SKILL.md
  // to ensure none is a symlink and all resolve strictly inside homeDir.
  const safety = await validatePathChainUnderHome({
    homeDir,
    targetPath: canonicalSkillFile,
    checkTarget: "file",
  });
  if (!safety.safe) {
    const warning = `Security warning: refused to write canonical skill at "${canonicalSkillFile}": ${safety.reason}.`;
    return {
      safe: false,
      action: {
        agent: "canonical",
        component: "skill",
        status: "skipped",
        target: canonicalSkillFile,
        method: "copy",
        message: warning,
      },
      warning,
      nextCanonicalSkill: existingCanonicalManifest,
    };
  }

  const existingCanonical = await readFileIfExists(canonicalSkillFile);
  if (existingCanonical !== null && sha256Hex(existingCanonical) === bundledHash) {
    return {
      safe: true,
      action: {
        agent: "canonical",
        component: "skill",
        status: "unchanged",
        target: canonicalSkillFile,
        method: "copy",
        message: `Canonical skill at ${canonicalSkillFile} is already up to date`,
      },
      nextCanonicalSkill: {
        dir: canonicalSkillDir,
        file: canonicalSkillFile,
        sha256: bundledHash,
        installedAt: existingCanonicalManifest?.installedAt ?? nowIso,
      },
    };
  }

  if (dryRun) {
    return {
      safe: true,
      action: {
        agent: "canonical",
        component: "skill",
        status: "planned",
        target: canonicalSkillFile,
        method: "copy",
        message:
          existingCanonical !== null
            ? `Would update canonical skill at ${canonicalSkillFile}`
            : `Would install canonical skill to ${canonicalSkillFile}`,
      },
      nextCanonicalSkill: existingCanonicalManifest,
    };
  }

  let backupPath: string | undefined;
  if (existingCanonical !== null) {
    backupPath = await createConfigBackup(canonicalSkillFile, stateOpts);
  }
  await mkdir(canonicalSkillDir, { recursive: true });
  await writeFileAtomic(canonicalSkillFile, bundledContent, { mode: 0o644 });

  return {
    safe: true,
    action: {
      agent: "canonical",
      component: "skill",
      status: existingCanonical !== null ? "updated" : "installed",
      target: canonicalSkillFile,
      method: "copy",
      ...(backupPath ? { backupPath } : {}),
      message:
        existingCanonical !== null
          ? `Updated canonical skill at ${canonicalSkillFile}`
          : `Installed canonical skill to ${canonicalSkillFile}`,
    },
    ...(backupPath ? { backupPath } : {}),
    nextCanonicalSkill: {
      dir: canonicalSkillDir,
      file: canonicalSkillFile,
      sha256: bundledHash,
      installedAt: nowIso,
    },
  };
}

async function installAgentSkill(options: {
  readonly homeDir: string;
  readonly spec: AgentSpec;
  readonly canonicalSkillDir: string;
  readonly bundledContent: string;
  readonly bundledHash: string;
  readonly existingManifestEntry?: ManifestAgentEntry;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
  readonly symlinkFn: SymlinkCreator;
}): Promise<{
  action: SetupActionItem;
  mode?: SkillInstallMode;
  backupPath?: string;
  warning?: string;
}> {
  const { homeDir, spec, canonicalSkillDir, bundledContent, bundledHash } = options;
  const targetDir = spec.skillTargetDir;

  const parentSafety = await validatePathChainUnderHome({
    homeDir,
    targetPath: targetDir,
    checkTarget: "none",
  });
  if (!parentSafety.safe) {
    const warning = `Security warning: skipped installing ${spec.displayName} skill at "${targetDir}": ${parentSafety.reason}.`;
    return {
      action: {
        agent: spec.id,
        component: "skill",
        status: "skipped",
        target: targetDir,
        message: warning,
      },
      warning,
    };
  }

  const managedByWtlane = isManagedSkillEntry(options.existingManifestEntry?.skill, targetDir);

  let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    existingStat = await lstat(targetDir);
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      const pointsToCanonical = await resolveLinkPointsToDir(targetDir, canonicalSkillDir);
      if (pointsToCanonical) {
        return {
          action: {
            agent: spec.id,
            component: "skill",
            status: "unchanged",
            target: targetDir,
            method: "symlink",
            message: `Skill symlink already points to ${canonicalSkillDir}`,
          },
          mode: "symlink",
        };
      }
      // Symlink points elsewhere: only replace if previously managed by wtlane.
      if (!managedByWtlane) {
        return {
          action: {
            agent: spec.id,
            component: "skill",
            status: "skipped",
            target: targetDir,
            message: `Skipped ${targetDir}: existing symlink points outside ${canonicalSkillDir}`,
          },
        };
      }
    } else if (!managedByWtlane) {
      // Protect user-authored unmanaged directory or file at targetDir; never silently overwrite or delete.
      const kind = existingStat.isDirectory() ? "directory" : "file";
      return {
        action: {
          agent: spec.id,
          component: "skill",
          status: "skipped",
          target: targetDir,
          message: `Skipped ${targetDir}: existing ${kind} is not managed by wtlane (preserving user content; remove or rename it to let wtlane manage this skill)`,
        },
      };
    } else if (existingStat.isDirectory()) {
      const targetSafety = await validatePathChainUnderHome({
        homeDir,
        targetPath: targetDir,
        checkTarget: "directory",
      });
      if (!targetSafety.safe) {
        const warning = `Security warning: skipped updating ${spec.displayName} skill at "${targetDir}": ${targetSafety.reason}.`;
        return {
          action: {
            agent: spec.id,
            component: "skill",
            status: "skipped",
            target: targetDir,
            message: warning,
          },
          warning,
        };
      }
      const existingSkillFile = path.join(targetDir, "SKILL.md");
      const existingSkillContent = await readFileIfExists(existingSkillFile);
      if (existingSkillContent !== null && sha256Hex(existingSkillContent) === bundledHash) {
        return {
          action: {
            agent: spec.id,
            component: "skill",
            status: "unchanged",
            target: targetDir,
            method: "copy",
            message: `Skill copy at ${targetDir} is already up to date`,
          },
          mode: "copy",
        };
      }
    } else {
      return {
        action: {
          agent: spec.id,
          component: "skill",
          status: "skipped",
          target: targetDir,
          message: `Skipped ${targetDir}: path exists and is not a directory or symlink`,
        },
      };
    }
  }

  if (options.dryRun) {
    return {
      action: {
        agent: spec.id,
        component: "skill",
        status: "planned",
        target: targetDir,
        method: "symlink",
        message: `Would link ${targetDir} -> ${canonicalSkillDir} (with copy fallback)`,
      },
      mode: "symlink",
    };
  }

  let backupPath: string | undefined;
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      await unlink(targetDir);
    } else if (existingStat.isDirectory()) {
      const existingSkillFile = path.join(targetDir, "SKILL.md");
      if ((await readFileIfExists(existingSkillFile)) !== null) {
        backupPath = await createConfigBackup(existingSkillFile, options.stateOpts);
      }
      await rm(targetDir, { recursive: true, force: true });
    }
  }

  await mkdir(path.dirname(targetDir), { recursive: true });

  try {
    await options.symlinkFn(canonicalSkillDir, targetDir);
    return {
      action: {
        agent: spec.id,
        component: "skill",
        status: existingStat ? "updated" : "installed",
        target: targetDir,
        method: "symlink",
        ...(backupPath ? { backupPath } : {}),
        message: `Linked ${targetDir} -> ${canonicalSkillDir}`,
      },
      mode: "symlink",
      backupPath,
    };
  } catch {
    // Fallback to physical copy when symlinks are unsupported or restricted.
    await mkdir(targetDir, { recursive: true });
    await writeFileAtomic(path.join(targetDir, "SKILL.md"), bundledContent, { mode: 0o644 });
    return {
      action: {
        agent: spec.id,
        component: "skill",
        status: existingStat ? "updated" : "installed",
        target: targetDir,
        method: "copy",
        ...(backupPath ? { backupPath } : {}),
        message: `Copied SKILL.md to ${targetDir} (symlink fallback)`,
      },
      mode: "copy",
      backupPath,
    };
  }
}

function isCliAlreadyExistsError(output: string): boolean {
  return /already\s+(?:exists|configured|registered|added)|duplicate/i.test(output);
}

const CURSOR_CLAUDE_DOUBLE_TRIGGER_WARNING =
  "Warning: Both Claude Code and Cursor hooks are installed. Cursor's third-party Claude Code hook import may cause wtlane hooks to fire twice; disable third-party hook import in Cursor settings if you see duplicate hook prompts.";

function buildSetupRestartHint(components: {
  readonly skills: boolean;
  readonly mcp: boolean;
  readonly hooks: boolean;
}): string {
  const parts: string[] = [];
  if (components.skills) {
    parts.push("Skill");
  }
  if (components.mcp) {
    parts.push("MCP server");
  }
  if (components.hooks) {
    parts.push("Hooks");
  }
  const summary =
    parts.length === 0
      ? "configuration"
      : parts.length === 1
        ? parts[0]
        : parts.length === 2
          ? `${parts[0]} and ${parts[1]}`
          : `${parts[0]}, ${parts[1]}, and ${parts[2]}`;
  return `Next step: start a new agent session or restart your editor/CLI to load the latest global wtlane ${summary}.`;
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupRunResult> {
  const agentFilter = validateSetupOptions(options);
  if (options.uninstall) {
    return runSetupUninstall(options);
  }

  const env = options.env ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? env.HOME ?? os.homedir());
  const dryRun = Boolean(options.dryRun);
  const stateOpts: StatePathOptions = {
    env,
    homeDir,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  };
  const cliRunner = options.cliRunner ?? createDefaultSetupCliRunner();
  const symlinkFn = options.symlinkFn ?? defaultSymlinkCreator;

  const { manifest: loadedManifest, path: manifestPath } = await readSetupManifest(stateOpts);
  const allSpecs = buildAgentSpecs(homeDir, {
    preferredAntigravityBaseDir: inferManifestAntigravityBaseDir(loadedManifest),
  });
  const candidateSpecs = agentFilter
    ? allSpecs.filter((spec) => agentFilter.includes(spec.id))
    : allSpecs;

  const canonicalSkillDir = resolveCanonicalSkillDir(homeDir);
  const canonicalSkillFile = resolveCanonicalSkillFile(homeDir);

  const nextAgents: Partial<Record<AgentId, ManifestAgentEntry>> = { ...loadedManifest.agents };
  let nextCanonicalSkill = loadedManifest.canonicalSkill;

  const detectedAgents: AgentDetectionResult[] = [];
  const actions: SetupActionItem[] = [];
  const backups: string[] = [];
  const warnings: string[] = [];

  for (const spec of candidateSpecs) {
    const detection = await detectAgent(spec, env, cliRunner);
    detectedAgents.push(detection);
  }

  const detectedList = detectedAgents.filter((d) => d.detected);
  const specById = new Map<AgentId, AgentSpec>(candidateSpecs.map((s) => [s.id, s]));
  const detectionById = new Map<AgentId, AgentDetectionResult>(
    detectedAgents.map((d) => [d.id, d]),
  );

  // If user explicitly filtered --agents, note any undetected agents clearly.
  if (agentFilter) {
    for (const det of detectedAgents) {
      if (!det.detected) {
        actions.push({
          agent: det.id,
          component: "skill",
          status: "not_detected",
          target: specById.get(det.id)?.skillTargetDir ?? det.id,
          message: `${det.displayName} was not detected on this machine (skipped to preserve detect-only guarantee)`,
        });
      }
    }
  }

  // Persist explicit --hook-mode to global config.toml when requested
  if (options.hookMode) {
    const modeRes = await persistGlobalHookMode({
      hookMode: options.hookMode,
      env,
      homeDir,
      ...(options.configDir ? { configDir: options.configDir } : {}),
      dryRun,
      stateOpts,
    });
    actions.push(modeRes.action);
    if (modeRes.backupPath) {
      backups.push(modeRes.backupPath);
    }
  }

  if (detectedList.length === 0) {
    return {
      mode: "install",
      dryRun,
      manifestPath,
      canonicalSkillPath: canonicalSkillFile,
      detectedAgents,
      actions,
      backups,
      warnings,
    };
  }

  const installSkills = !options.mcpOnly;
  const installMcp = !options.skillsOnly;
  const installHooks =
    !options.noHooks && (Boolean(options.withHooks) || (!options.skillsOnly && !options.mcpOnly));
  const nowIso = new Date().toISOString();

  let bundledContent = "";
  let bundledHash = "";
  let canonicalSkillSafe = true;

  // 1. Canonical Skill installation (~/.agents/skills/wtlane/SKILL.md)
  if (installSkills) {
    const bundledSkillPath = options.bundledSkillPath ?? resolveBundledSkillPath();
    bundledContent = await readFile(bundledSkillPath, "utf8");
    bundledHash = sha256Hex(bundledContent);

    const canonicalRes = await installCanonicalSkill({
      homeDir,
      canonicalSkillDir,
      canonicalSkillFile,
      bundledContent,
      bundledHash,
      existingCanonicalManifest: loadedManifest.canonicalSkill,
      dryRun,
      nowIso,
      stateOpts,
    });
    canonicalSkillSafe = canonicalRes.safe;
    actions.push(canonicalRes.action);
    if (canonicalRes.backupPath) {
      backups.push(canonicalRes.backupPath);
    }
    if (canonicalRes.warning) {
      warnings.push(canonicalRes.warning);
    }
    nextCanonicalSkill = canonicalRes.nextCanonicalSkill;
  }

  let claudeHooksActiveInRun = false;
  let cursorHooksActiveInRun = false;
  let hookFastWrapperPath: string | undefined;

  // 2. Per-agent Skill, MCP, and optional Hooks
  for (const det of detectedList) {
    const spec = specById.get(det.id);
    if (!spec) {
      continue;
    }

    const prevEntry = nextAgents[spec.id] ?? {};
    let updatedSkill = prevEntry.skill;
    let updatedMcp = prevEntry.mcp;
    let updatedHooks = prevEntry.hooks;

    // 2a. Skill symlink/copy
    if (installSkills) {
      if (!canonicalSkillSafe) {
        actions.push({
          agent: spec.id,
          component: "skill",
          status: "skipped",
          target: spec.skillTargetDir,
          message: `Skipped ${spec.skillTargetDir}: canonical skill path ${canonicalSkillDir} failed safety check`,
        });
      } else {
        const skillRes = await installAgentSkill({
          homeDir,
          spec,
          canonicalSkillDir,
          bundledContent,
          bundledHash,
          existingManifestEntry: prevEntry,
          dryRun,
          stateOpts,
          symlinkFn,
        });
        actions.push(skillRes.action);
        if (skillRes.backupPath) {
          backups.push(skillRes.backupPath);
        }
        if (skillRes.warning) {
          warnings.push(skillRes.warning);
        }
        if (
          !dryRun &&
          skillRes.mode &&
          (skillRes.action.status === "installed" ||
            skillRes.action.status === "updated" ||
            skillRes.action.status === "unchanged")
        ) {
          updatedSkill = {
            path: spec.skillTargetDir,
            mode: skillRes.mode,
            canonicalTarget: canonicalSkillDir,
            installedAt: prevEntry.skill?.installedAt ?? nowIso,
          };
        }
      }
    }

    // 2b. MCP Server registration
    if (installMcp) {
      const detection = detectionById.get(spec.id);
      const cliBinaryPath = detection?.cliBinaryPath ?? null;
      let handledByCli = false;

      if (spec.cliMcp && cliBinaryPath) {
        if (dryRun) {
          actions.push({
            agent: spec.id,
            component: "mcp",
            status: "planned",
            target: `${spec.cliMcp.binary} ${spec.cliMcp.addArgs.join(" ")}`,
            method: "cli",
            message: `Would run: ${spec.cliMcp.binary} ${spec.cliMcp.addArgs.join(" ")}`,
          });
          handledByCli = true;
        } else {
          const cliResult = await cliRunner.exec(cliBinaryPath, spec.cliMcp.addArgs, env);
          if (cliResult.exitCode === 0) {
            const alreadyRecorded = prevEntry.mcp?.method === "cli";
            actions.push({
              agent: spec.id,
              component: "mcp",
              status: alreadyRecorded ? "unchanged" : "installed",
              target: `${spec.cliMcp.binary} ${spec.cliMcp.addArgs.join(" ")}`,
              method: "cli",
              message: `Registered wtlane MCP server via ${spec.cliMcp.binary} CLI`,
            });
            updatedMcp = {
              method: "cli",
              target: spec.cliMcp.binary,
              cliBinary: spec.cliMcp.binary,
              removeArgs: [...spec.cliMcp.removeArgs],
              installedAt: prevEntry.mcp?.installedAt ?? nowIso,
            };
            handledByCli = true;
          } else if (isCliAlreadyExistsError(`${cliResult.stdout}\n${cliResult.stderr}`)) {
            actions.push({
              agent: spec.id,
              component: "mcp",
              status: "unchanged",
              target: `${spec.cliMcp.binary} ${spec.cliMcp.addArgs.join(" ")}`,
              method: "cli",
              message: `wtlane MCP server is already registered in ${spec.displayName}`,
            });
            updatedMcp = {
              method: "cli",
              target: spec.cliMcp.binary,
              cliBinary: spec.cliMcp.binary,
              removeArgs: [...spec.cliMcp.removeArgs],
              installedAt: prevEntry.mcp?.installedAt ?? nowIso,
            };
            handledByCli = true;
          } else {
            warnings.push(
              `${spec.displayName} CLI "${spec.cliMcp.binary} ${spec.cliMcp.addArgs.join(" ")}" failed (exit ${cliResult.exitCode}); falling back to config file merge.`,
            );
          }
        }
      }

      if (!handledByCli) {
        if (spec.fileMcp.kind === "json") {
          const mergeRes = await mergeJsonMcpEntry({
            filePath: spec.fileMcp.path,
            containerKey: spec.fileMcp.containerKey,
            entryKey: spec.fileMcp.entryKey,
            entryValue: spec.fileMcp.entryValue,
            dryRun,
            stateOpts,
            manualSnippet: spec.fileMcp.manualSnippet,
          });
          actions.push({
            agent: spec.id,
            component: "mcp",
            status: mergeRes.status,
            target: spec.fileMcp.path,
            method: "file",
            ...(mergeRes.backupPath ? { backupPath: mergeRes.backupPath } : {}),
            message: mergeRes.message,
            ...(mergeRes.manualSnippet ? { manualSnippet: mergeRes.manualSnippet } : {}),
          });
          if (mergeRes.backupPath) {
            backups.push(mergeRes.backupPath);
          }
          if (
            !dryRun &&
            (mergeRes.status === "installed" ||
              mergeRes.status === "updated" ||
              mergeRes.status === "unchanged")
          ) {
            updatedMcp = {
              method: "file",
              target: spec.fileMcp.path,
              keyPath: [spec.fileMcp.containerKey, spec.fileMcp.entryKey],
              installedAt: prevEntry.mcp?.installedAt ?? nowIso,
            };
          }
        } else {
          const tomlRes = await mergeCodexTomlMcp({
            filePath: spec.fileMcp.path,
            dryRun,
            stateOpts,
          });
          actions.push({
            agent: spec.id,
            component: "mcp",
            status: tomlRes.status,
            target: spec.fileMcp.path,
            method: "toml-block",
            ...(tomlRes.backupPath ? { backupPath: tomlRes.backupPath } : {}),
            message: tomlRes.message,
            ...(tomlRes.manualSnippet ? { manualSnippet: tomlRes.manualSnippet } : {}),
          });
          if (tomlRes.backupPath) {
            backups.push(tomlRes.backupPath);
          }
          if (
            !dryRun &&
            (tomlRes.status === "installed" ||
              tomlRes.status === "updated" ||
              tomlRes.status === "unchanged")
          ) {
            updatedMcp = {
              method: "toml-block",
              target: spec.fileMcp.path,
              installedAt: prevEntry.mcp?.installedAt ?? nowIso,
            };
          }
        }
      }
    }

    // 2c. Tiered guard Hooks (enabled by default unless --no-hooks, --skills-only, or --mcp-only)
    if (installHooks && spec.hooksPath) {
      if (!hookFastWrapperPath) {
        const wrapperRes = await installHookFastPathSh(stateOpts, { dryRun });
        hookFastWrapperPath = wrapperRes.wrapperPath;
      }
      const hookInstallers = {
        claude: installClaudeHooks,
        cursor: installCursorHooks,
        codex: installCodexHooks,
        gemini: installGeminiHooks,
        antigravity: installAntigravityHooks,
      } as const;
      const installer = hookInstallers[spec.id as keyof typeof hookInstallers];
      if (installer) {
        const hookRes = await installer({
          filePath: spec.hooksPath,
          dryRun,
          stateOpts,
          wrapperPath: hookFastWrapperPath,
        });
        actions.push({
          agent: spec.id,
          component: "hooks",
          status: hookRes.status,
          target: spec.hooksPath,
          method: "file",
          ...(hookRes.backupPath ? { backupPath: hookRes.backupPath } : {}),
          message: hookRes.message,
          ...(hookRes.manualSnippet ? { manualSnippet: hookRes.manualSnippet } : {}),
        });
        if (hookRes.backupPath) {
          backups.push(hookRes.backupPath);
        }
        const hookActive =
          hookRes.status === "installed" ||
          hookRes.status === "updated" ||
          hookRes.status === "unchanged" ||
          hookRes.status === "planned";
        if (spec.id === "claude" && hookActive) {
          claudeHooksActiveInRun = true;
        }
        if (spec.id === "cursor" && hookActive) {
          cursorHooksActiveInRun = true;
        }
        if (
          spec.id === "codex" &&
          (hookRes.status === "installed" ||
            hookRes.status === "updated" ||
            hookRes.status === "planned")
        ) {
          warnings.push(CODEX_HOOKS_TRUST_HINT);
        }
        if (
          !dryRun &&
          (hookRes.status === "installed" ||
            hookRes.status === "updated" ||
            hookRes.status === "unchanged")
        ) {
          updatedHooks = {
            path: spec.hooksPath,
            events: [...hookRes.events],
            installedAt: prevEntry.hooks?.installedAt ?? nowIso,
          };
        }
      }
    }

    if (updatedSkill || updatedMcp || updatedHooks) {
      nextAgents[spec.id] = {
        ...(updatedSkill ? { skill: updatedSkill } : {}),
        ...(updatedMcp ? { mcp: updatedMcp } : {}),
        ...(updatedHooks ? { hooks: updatedHooks } : {}),
      };
    }
  }

  // Cross-agent double-trigger warning when both Claude Code and Cursor hooks are active
  if (installHooks && (cursorHooksActiveInRun || claudeHooksActiveInRun)) {
    const claudeSpec = allSpecs.find((s) => s.id === "claude");
    const cursorSpec = allSpecs.find((s) => s.id === "cursor");
    const hasClaudeHooks =
      claudeHooksActiveInRun ||
      Boolean(nextAgents.claude?.hooks) ||
      (claudeSpec?.hooksPath ? await inspectClaudeHooksInstalled(claudeSpec.hooksPath) : false);
    const hasCursorHooks =
      cursorHooksActiveInRun ||
      Boolean(nextAgents.cursor?.hooks) ||
      (cursorSpec?.hooksPath ? await inspectCursorHooksInstalled(cursorSpec.hooksPath) : false);

    if (hasClaudeHooks && hasCursorHooks) {
      warnings.push(CURSOR_CLAUDE_DOUBLE_TRIGGER_WARNING);
    }
  }

  if (!dryRun) {
    const nextManifest: SetupManifest = {
      version: 1,
      updatedAt: nowIso,
      ...(nextCanonicalSkill ? { canonicalSkill: nextCanonicalSkill } : {}),
      agents: nextAgents,
    };
    await writeSetupManifest(nextManifest, stateOpts);
  }

  const hasAppliedChanges =
    !dryRun &&
    actions.some((action) => action.status === "installed" || action.status === "updated");
  const restartHint = hasAppliedChanges
    ? buildSetupRestartHint({
        skills: installSkills,
        mcp: installMcp,
        hooks: installHooks,
      })
    : undefined;

  return {
    mode: "install",
    dryRun,
    manifestPath,
    canonicalSkillPath: canonicalSkillFile,
    detectedAgents,
    actions,
    backups,
    warnings,
    ...(restartHint ? { restartHint } : {}),
  };
}

export async function runSetupUninstall(options: SetupOptions = {}): Promise<SetupRunResult> {
  const agentFilter = validateSetupOptions(options);
  const env = options.env ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? env.HOME ?? os.homedir());
  const dryRun = Boolean(options.dryRun);
  const stateOpts: StatePathOptions = {
    env,
    homeDir,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  };
  const cliRunner = options.cliRunner ?? createDefaultSetupCliRunner();

  const {
    manifest,
    exists: manifestExists,
    path: manifestPath,
  } = await readSetupManifest(stateOpts);
  const allSpecs = buildAgentSpecs(homeDir, {
    preferredAntigravityBaseDir: inferManifestAntigravityBaseDir(manifest),
  });
  const specById = new Map<AgentId, AgentSpec>(allSpecs.map((s) => [s.id, s]));
  const expectedCanonicalSkillDir = path.resolve(resolveCanonicalSkillDir(homeDir));
  const canonicalSkillFile = resolveCanonicalSkillFile(homeDir);

  const actions: SetupActionItem[] = [];
  const backups: string[] = [];
  const warnings: string[] = [];

  if (!manifestExists) {
    return {
      mode: "uninstall",
      dryRun,
      manifestPath,
      canonicalSkillPath: canonicalSkillFile,
      detectedAgents: [],
      actions,
      backups,
      warnings: ["No wtlane setup manifest found; nothing managed by wtlane to uninstall."],
    };
  }

  const nextAgents: Partial<Record<AgentId, ManifestAgentEntry>> = { ...manifest.agents };
  const targetAgentIds = (Object.keys(manifest.agents) as AgentId[]).filter(
    (id) => !agentFilter || agentFilter.includes(id),
  );

  const uninstallSkills = !options.mcpOnly;
  const uninstallMcp = !options.skillsOnly;
  const uninstallHooks =
    !options.noHooks && ((!options.skillsOnly && !options.mcpOnly) || Boolean(options.withHooks));

  for (const agentId of targetAgentIds) {
    const entry = manifest.agents[agentId];
    if (!entry) {
      continue;
    }
    const spec = specById.get(agentId);

    let remainingSkill = entry.skill;
    let remainingMcp = entry.mcp;
    let remainingHooks = entry.hooks;

    // 1. Uninstall hooks if present in manifest
    if (entry.hooks && uninstallHooks) {
      const hookUninstallers = {
        claude: uninstallClaudeHooks,
        cursor: uninstallCursorHooks,
        codex: uninstallCodexHooks,
        gemini: uninstallGeminiHooks,
        antigravity: uninstallAntigravityHooks,
      } as const;
      const uninstaller = hookUninstallers[agentId as keyof typeof hookUninstallers];
      if (uninstaller) {
        const res = await uninstaller({
          filePath: entry.hooks.path,
          dryRun,
          stateOpts,
        });
        actions.push({
          agent: agentId,
          component: "hooks",
          status: res.status,
          target: entry.hooks.path,
          method: "file",
          ...(res.backupPath ? { backupPath: res.backupPath } : {}),
          message: res.message,
        });
        if (res.backupPath) {
          backups.push(res.backupPath);
        }
        if (!dryRun && (res.status === "removed" || res.status === "unchanged")) {
          remainingHooks = undefined;
        }
      }
    }

    // 2. Uninstall MCP if present in manifest
    if (entry.mcp && uninstallMcp) {
      if (entry.mcp.method === "cli") {
        const binaryName = entry.mcp.cliBinary ?? spec?.cliMcp?.binary ?? agentId;
        const removeArgs = entry.mcp.removeArgs ?? spec?.cliMcp?.removeArgs ?? [];
        if (dryRun) {
          actions.push({
            agent: agentId,
            component: "mcp",
            status: "planned",
            target: `${binaryName} ${removeArgs.join(" ")}`,
            method: "cli",
            message: `Would run: ${binaryName} ${removeArgs.join(" ")}`,
          });
        } else {
          const binPath = await cliRunner.findBinary(binaryName, env);
          if (!binPath) {
            warnings.push(
              `Could not find "${binaryName}" in PATH to remove CLI-registered MCP server for ${agentId}.`,
            );
            actions.push({
              agent: agentId,
              component: "mcp",
              status: "skipped",
              target: binaryName,
              method: "cli",
              message: `Skipped MCP CLI removal for ${agentId}: "${binaryName}" not found in PATH`,
            });
          } else {
            const cliRes = await cliRunner.exec(binPath, removeArgs, env);
            if (cliRes.exitCode === 0) {
              actions.push({
                agent: agentId,
                component: "mcp",
                status: "removed",
                target: `${binaryName} ${removeArgs.join(" ")}`,
                method: "cli",
                message: `Removed wtlane MCP server via ${binaryName} CLI`,
              });
              remainingMcp = undefined;
            } else {
              warnings.push(
                `"${binaryName} ${removeArgs.join(" ")}" exited with code ${cliRes.exitCode}: ${cliRes.stderr.trim()}`,
              );
              actions.push({
                agent: agentId,
                component: "mcp",
                status: "failed",
                target: `${binaryName} ${removeArgs.join(" ")}`,
                method: "cli",
                message: `Failed to remove wtlane MCP server via ${binaryName} CLI`,
              });
            }
          }
        }
      } else if (entry.mcp.method === "toml-block") {
        const res = await removeCodexTomlMcp({
          filePath: entry.mcp.target,
          dryRun,
          stateOpts,
        });
        actions.push({
          agent: agentId,
          component: "mcp",
          status: res.status,
          target: entry.mcp.target,
          method: "toml-block",
          ...(res.backupPath ? { backupPath: res.backupPath } : {}),
          message: res.message,
        });
        if (res.backupPath) {
          backups.push(res.backupPath);
        }
        if (!dryRun && (res.status === "removed" || res.status === "unchanged")) {
          remainingMcp = undefined;
        }
      } else {
        const [containerKey = "mcpServers", entryKey = "wtlane"] = entry.mcp.keyPath ?? [];
        const res = await removeJsonMcpEntry({
          filePath: entry.mcp.target,
          containerKey,
          entryKey,
          dryRun,
          stateOpts,
        });
        actions.push({
          agent: agentId,
          component: "mcp",
          status: res.status,
          target: entry.mcp.target,
          method: "file",
          ...(res.backupPath ? { backupPath: res.backupPath } : {}),
          message: res.message,
        });
        if (res.backupPath) {
          backups.push(res.backupPath);
        }
        if (!dryRun && (res.status === "removed" || res.status === "unchanged")) {
          remainingMcp = undefined;
        }
      }
    }

    // 3. Uninstall Skill if present in manifest
    if (entry.skill && uninstallSkills) {
      const manifestSkillPath = entry.skill.path;
      const expectedSkillPath = spec ? path.resolve(spec.skillTargetDir) : null;

      // Never trust arbitrary paths from setup-manifest.json: require an exact match
      // against the known agent skill target directory.
      if (!spec || !expectedSkillPath || path.resolve(manifestSkillPath) !== expectedSkillPath) {
        const warning = `Security warning: skipped removing ${agentId} skill at "${manifestSkillPath}" because it does not match expected target "${spec?.skillTargetDir ?? "(unknown agent)"}".`;
        warnings.push(warning);
        actions.push({
          agent: agentId,
          component: "skill",
          status: "skipped",
          target: manifestSkillPath,
          method: entry.skill.mode,
          message: warning,
        });
      } else {
        const chainSafety = await validatePathChainUnderHome({
          homeDir,
          targetPath: expectedSkillPath,
          checkTarget: entry.skill.mode === "copy" ? "directory" : "none",
        });

        if (!chainSafety.safe) {
          const warning = `Security warning: skipped removing ${agentId} skill at "${expectedSkillPath}": ${chainSafety.reason}.`;
          warnings.push(warning);
          actions.push({
            agent: agentId,
            component: "skill",
            status: "skipped",
            target: expectedSkillPath,
            method: entry.skill.mode,
            message: warning,
          });
        } else {
          let targetStat: Awaited<ReturnType<typeof lstat>> | null = null;
          try {
            targetStat = await lstat(expectedSkillPath);
          } catch (error) {
            if (!(isErrnoException(error) && error.code === "ENOENT")) {
              throw error;
            }
          }

          if (!targetStat) {
            actions.push({
              agent: agentId,
              component: "skill",
              status: "unchanged",
              target: expectedSkillPath,
              method: entry.skill.mode,
              message: `${expectedSkillPath} already absent`,
            });
            if (!dryRun) {
              remainingSkill = undefined;
            }
          } else if (entry.skill.mode === "symlink") {
            if (!targetStat.isSymbolicLink()) {
              actions.push({
                agent: agentId,
                component: "skill",
                status: "skipped",
                target: expectedSkillPath,
                method: "symlink",
                message: `Skipped removing ${expectedSkillPath}: expected a symlink managed by wtlane`,
              });
            } else {
              const expectedCanonicalTarget =
                path.resolve(entry.skill.canonicalTarget) === expectedCanonicalSkillDir
                  ? expectedCanonicalSkillDir
                  : null;
              const matchesCanonical = expectedCanonicalTarget
                ? await resolveLinkPointsToDir(expectedSkillPath, expectedCanonicalTarget)
                : false;
              if (!matchesCanonical) {
                const warning = `Security warning: skipped removing ${expectedSkillPath}: symlink does not point to canonical skill directory "${expectedCanonicalSkillDir}".`;
                warnings.push(warning);
                actions.push({
                  agent: agentId,
                  component: "skill",
                  status: "skipped",
                  target: expectedSkillPath,
                  method: "symlink",
                  message: warning,
                });
              } else if (dryRun) {
                actions.push({
                  agent: agentId,
                  component: "skill",
                  status: "planned",
                  target: expectedSkillPath,
                  method: "symlink",
                  message: `Would remove skill symlink ${expectedSkillPath}`,
                });
              } else {
                await unlink(expectedSkillPath);
                actions.push({
                  agent: agentId,
                  component: "skill",
                  status: "removed",
                  target: expectedSkillPath,
                  method: "symlink",
                  message: `Removed skill symlink ${expectedSkillPath}`,
                });
                remainingSkill = undefined;
              }
            }
          } else {
            // mode === "copy"
            if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) {
              const warning = `Security warning: skipped removing ${expectedSkillPath}: expected a regular copied skill directory.`;
              warnings.push(warning);
              actions.push({
                agent: agentId,
                component: "skill",
                status: "skipped",
                target: expectedSkillPath,
                method: "copy",
                message: warning,
              });
            } else if (dryRun) {
              actions.push({
                agent: agentId,
                component: "skill",
                status: "planned",
                target: expectedSkillPath,
                method: "copy",
                message: `Would remove copied skill directory ${expectedSkillPath}`,
              });
            } else {
              await rm(expectedSkillPath, { recursive: true, force: true });
              actions.push({
                agent: agentId,
                component: "skill",
                status: "removed",
                target: expectedSkillPath,
                method: "copy",
                message: `Removed copied skill directory ${expectedSkillPath}`,
              });
              remainingSkill = undefined;
            }
          }
        }
      }
    }

    if (remainingSkill || remainingMcp || remainingHooks) {
      nextAgents[agentId] = {
        ...(remainingSkill ? { skill: remainingSkill } : {}),
        ...(remainingMcp ? { mcp: remainingMcp } : {}),
        ...(remainingHooks ? { hooks: remainingHooks } : {}),
      };
    } else {
      delete nextAgents[agentId];
    }
  }

  // 4. Remove canonical skill directory if no remaining agent references it
  let nextCanonicalSkill = manifest.canonicalSkill;
  const anyRemainingSkill = Object.values(nextAgents).some((entry) => Boolean(entry?.skill));

  if (manifest.canonicalSkill && uninstallSkills && !anyRemainingSkill) {
    const manifestCanonicalDir = manifest.canonicalSkill.dir;
    if (path.resolve(manifestCanonicalDir) !== expectedCanonicalSkillDir) {
      const warning = `Security warning: skipped removing canonical skill directory "${manifestCanonicalDir}" because it does not match expected path "${expectedCanonicalSkillDir}".`;
      warnings.push(warning);
      actions.push({
        agent: "canonical",
        component: "skill",
        status: "skipped",
        target: manifestCanonicalDir,
        message: warning,
      });
    } else {
      const canonicalSafety = await validatePathChainUnderHome({
        homeDir,
        targetPath: expectedCanonicalSkillDir,
        checkTarget: "directory",
      });
      if (!canonicalSafety.safe) {
        const warning = `Security warning: skipped removing canonical skill directory "${expectedCanonicalSkillDir}": ${canonicalSafety.reason}.`;
        warnings.push(warning);
        actions.push({
          agent: "canonical",
          component: "skill",
          status: "skipped",
          target: expectedCanonicalSkillDir,
          message: warning,
        });
      } else {
        let dirStat: Awaited<ReturnType<typeof lstat>> | null = null;
        try {
          dirStat = await lstat(expectedCanonicalSkillDir);
        } catch (error) {
          if (!(isErrnoException(error) && error.code === "ENOENT")) {
            throw error;
          }
        }

        if (!dirStat) {
          if (!dryRun) {
            nextCanonicalSkill = undefined;
          }
        } else if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          const warning = `Security warning: skipped removing canonical skill directory "${expectedCanonicalSkillDir}": not a regular directory.`;
          warnings.push(warning);
          actions.push({
            agent: "canonical",
            component: "skill",
            status: "skipped",
            target: expectedCanonicalSkillDir,
            message: warning,
          });
        } else if (dryRun) {
          actions.push({
            agent: "canonical",
            component: "skill",
            status: "planned",
            target: expectedCanonicalSkillDir,
            message: `Would remove canonical skill directory ${expectedCanonicalSkillDir}`,
          });
        } else {
          await rm(expectedCanonicalSkillDir, { recursive: true, force: true });
          actions.push({
            agent: "canonical",
            component: "skill",
            status: "removed",
            target: expectedCanonicalSkillDir,
            message: `Removed canonical skill directory ${expectedCanonicalSkillDir}`,
          });
          nextCanonicalSkill = undefined;
        }
      }
    }
  }

  if (!dryRun) {
    const anyRemainingHooks = Object.values(nextAgents).some((entry) => Boolean(entry?.hooks));
    if (uninstallHooks && !anyRemainingHooks) {
      await removeHookFastPathSh(stateOpts).catch(() => {});
    }
    const remainingKeys = Object.keys(nextAgents);
    if (remainingKeys.length === 0 && !nextCanonicalSkill) {
      await unlink(manifestPath).catch(() => {});
    } else {
      const updatedManifest: SetupManifest = {
        ...createEmptyManifest(),
        ...(nextCanonicalSkill ? { canonicalSkill: nextCanonicalSkill } : {}),
        agents: nextAgents,
      };
      await writeSetupManifest(updatedManifest, stateOpts);
    }
  }

  return {
    mode: "uninstall",
    dryRun,
    manifestPath,
    canonicalSkillPath: canonicalSkillFile,
    detectedAgents: [],
    actions,
    backups,
    warnings,
  };
}

export async function runSetupStatus(options: SetupOptions = {}): Promise<SetupStatusResult> {
  const agentFilter = validateSetupOptions(options);
  const env = options.env ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? env.HOME ?? os.homedir());
  const stateOpts: StatePathOptions = {
    env,
    homeDir,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  };
  const cliRunner = options.cliRunner ?? createDefaultSetupCliRunner();

  const bundledSkillPath = options.bundledSkillPath ?? resolveBundledSkillPath();
  const bundledContent = await readFile(bundledSkillPath, "utf8");
  const bundledHash = sha256Hex(bundledContent);

  const canonicalSkillDir = resolveCanonicalSkillDir(homeDir);
  const canonicalSkillFile = resolveCanonicalSkillFile(homeDir);
  const canonicalContent = await readFileIfExists(canonicalSkillFile);
  const canonicalExists = canonicalContent !== null;
  const canonicalInSync = canonicalExists && sha256Hex(canonicalContent) === bundledHash;

  const wtlanePath = await cliRunner.findBinary("wtlane", env);
  const {
    manifest,
    exists: manifestExists,
    path: manifestPath,
  } = await readSetupManifest(stateOpts);

  const allSpecs = buildAgentSpecs(homeDir, {
    preferredAntigravityBaseDir: inferManifestAntigravityBaseDir(manifest),
  });
  const specs = agentFilter ? allSpecs.filter((spec) => agentFilter.includes(spec.id)) : allSpecs;

  const agents: AgentStatusEntry[] = [];
  const warnings: string[] = [];

  if (!wtlanePath) {
    warnings.push(
      '"wtlane" binary was not found in PATH. MCP servers and hooks require "wtlane" to be reachable in PATH.',
    );
  }

  for (const spec of specs) {
    const detection = await detectAgent(spec, env, cliRunner);
    const manifestEntry = manifest.agents[spec.id];

    // Inspect skill status
    let skillStatus: "installed" | "out_of_sync" | "not_installed" = "not_installed";
    let skillMode: SkillInstallMode | undefined;
    try {
      const targetStat = await lstat(spec.skillTargetDir);
      if (targetStat.isSymbolicLink()) {
        skillMode = "symlink";
        const pointsToCanonical = await resolveLinkPointsToDir(
          spec.skillTargetDir,
          canonicalSkillDir,
        );
        if (pointsToCanonical && canonicalInSync) {
          skillStatus = "installed";
        } else {
          const linkedContent = await readFileIfExists(path.join(spec.skillTargetDir, "SKILL.md"));
          skillStatus =
            linkedContent !== null && sha256Hex(linkedContent) === bundledHash
              ? "installed"
              : "out_of_sync";
        }
      } else if (targetStat.isDirectory()) {
        skillMode = "copy";
        const copiedContent = await readFileIfExists(path.join(spec.skillTargetDir, "SKILL.md"));
        if (copiedContent !== null) {
          skillStatus = sha256Hex(copiedContent) === bundledHash ? "installed" : "out_of_sync";
        }
      }
    } catch {
      skillStatus = "not_installed";
    }

    // Inspect MCP status
    let mcpStatus: "installed" | "not_installed" | "user_managed" | "unknown" = "not_installed";
    let mcpMethod = manifestEntry?.mcp?.method;
    let mcpTarget = spec.fileMcp.path;

    if (manifestEntry?.mcp?.method === "cli") {
      mcpStatus = "installed";
      mcpMethod = "cli";
      mcpTarget = manifestEntry.mcp.target;
    } else if (spec.fileMcp.kind === "json") {
      const jsonRes = await readJsonObjectFile(spec.fileMcp.path);
      if (jsonRes.kind === "ok") {
        const container = jsonRes.data[spec.fileMcp.containerKey];
        if (isPlainObject(container) && spec.fileMcp.entryKey in container) {
          mcpStatus = "installed";
          mcpMethod = "file";
        }
      } else if (jsonRes.kind === "invalid") {
        mcpStatus = "unknown";
      }
    } else {
      const tomlContent = await readFileIfExists(spec.fileMcp.path);
      if (tomlContent !== null) {
        const tomlState = inspectCodexTomlStatus(tomlContent);
        if (tomlState === "managed") {
          mcpStatus = "installed";
          mcpMethod = "toml-block";
        } else if (tomlState === "user_managed") {
          mcpStatus = "user_managed";
          mcpMethod = "toml-block";
        }
      }
    }

    // Inspect hooks status
    let hooksEntry: AgentStatusEntry["hooks"];
    const hookInspectors = {
      claude: inspectClaudeHooksInstalled,
      cursor: inspectCursorHooksInstalled,
      codex: inspectCodexHooksInstalled,
      gemini: inspectGeminiHooksInstalled,
      antigravity: inspectAntigravityHooksInstalled,
    } as const;
    const inspector = spec.hooksPath
      ? hookInspectors[spec.id as keyof typeof hookInspectors]
      : undefined;
    if (!spec.hooksPath || !inspector) {
      hooksEntry = { supported: false, status: "not_supported" };
    } else {
      const installed = await inspector(spec.hooksPath);
      hooksEntry = {
        supported: true,
        status: installed ? "installed" : "not_installed",
        path: spec.hooksPath,
      };
    }

    agents.push({
      id: spec.id,
      displayName: spec.displayName,
      detected: detection.detected,
      detectionReason: detection.reason,
      cliAvailable: detection.cliBinaryPath !== null,
      skill: {
        status: skillStatus,
        ...(skillMode ? { mode: skillMode } : {}),
        path: spec.skillTargetDir,
      },
      mcp: {
        status: mcpStatus,
        ...(mcpMethod ? { method: mcpMethod } : {}),
        target: mcpTarget,
      },
      hooks: hooksEntry,
    });
  }

  return {
    wtlaneInPath: wtlanePath !== null,
    wtlanePath,
    manifestPath,
    manifestExists,
    canonicalSkill: {
      path: canonicalSkillFile,
      exists: canonicalExists,
      inSync: canonicalInSync,
    },
    agents,
    warnings,
  };
}
