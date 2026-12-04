import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readlink, realpath, rm, symlink, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliError } from "../cli/output.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import { resolveBundledSkillPath } from "../utils/skill.js";
import type { StatePathOptions } from "../utils/xdg.js";
import {
  type AgentSpec,
  buildAgentSpecs,
  createDefaultSetupCliRunner,
  detectAgent,
  resolveCanonicalSkillDir,
  resolveCanonicalSkillFile,
} from "./agents.js";
import { createConfigBackup } from "./backup.js";
import {
  inspectClaudeHooksInstalled,
  inspectCursorHooksInstalled,
  installClaudeHooks,
  installCursorHooks,
  uninstallClaudeHooks,
  uninstallCursorHooks,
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
  return parseAgentFilter(options.agents);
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

async function installAgentSkill(options: {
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
}> {
  const { spec, canonicalSkillDir, bundledContent, bundledHash } = options;
  const targetDir = spec.skillTargetDir;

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
      if (!options.existingManifestEntry?.skill) {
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
    } else if (existingStat.isDirectory()) {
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
      if (!options.existingManifestEntry?.skill && existingSkillContent === null) {
        return {
          action: {
            agent: spec.id,
            component: "skill",
            status: "skipped",
            target: targetDir,
            message: `Skipped ${targetDir}: directory exists without a wtlane SKILL.md`,
          },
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

  const allSpecs = buildAgentSpecs(homeDir);
  const candidateSpecs = agentFilter
    ? allSpecs.filter((spec) => agentFilter.includes(spec.id))
    : allSpecs;

  const canonicalSkillDir = resolveCanonicalSkillDir(homeDir);
  const canonicalSkillFile = resolveCanonicalSkillFile(homeDir);

  const { manifest: loadedManifest, path: manifestPath } = await readSetupManifest(stateOpts);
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
  const installHooks = Boolean(options.withHooks);
  const nowIso = new Date().toISOString();

  let bundledContent = "";
  let bundledHash = "";

  // 1. Canonical Skill installation (~/.agents/skills/wtlane/SKILL.md)
  if (installSkills) {
    const bundledSkillPath = options.bundledSkillPath ?? resolveBundledSkillPath();
    bundledContent = await readFile(bundledSkillPath, "utf8");
    bundledHash = sha256Hex(bundledContent);

    const existingCanonical = await readFileIfExists(canonicalSkillFile);
    if (existingCanonical !== null && sha256Hex(existingCanonical) === bundledHash) {
      actions.push({
        agent: "canonical",
        component: "skill",
        status: "unchanged",
        target: canonicalSkillFile,
        method: "copy",
        message: `Canonical skill at ${canonicalSkillFile} is already up to date`,
      });
      nextCanonicalSkill = {
        dir: canonicalSkillDir,
        file: canonicalSkillFile,
        sha256: bundledHash,
        installedAt: loadedManifest.canonicalSkill?.installedAt ?? nowIso,
      };
    } else if (dryRun) {
      actions.push({
        agent: "canonical",
        component: "skill",
        status: "planned",
        target: canonicalSkillFile,
        method: "copy",
        message:
          existingCanonical !== null
            ? `Would update canonical skill at ${canonicalSkillFile}`
            : `Would install canonical skill to ${canonicalSkillFile}`,
      });
    } else {
      let backupPath: string | undefined;
      if (existingCanonical !== null) {
        backupPath = await createConfigBackup(canonicalSkillFile, stateOpts);
        backups.push(backupPath);
      }
      await mkdir(canonicalSkillDir, { recursive: true });
      await writeFileAtomic(canonicalSkillFile, bundledContent, { mode: 0o644 });
      actions.push({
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
      });
      nextCanonicalSkill = {
        dir: canonicalSkillDir,
        file: canonicalSkillFile,
        sha256: bundledHash,
        installedAt: nowIso,
      };
    }
  }

  let claudeHooksActiveInRun = false;
  let cursorHooksActiveInRun = false;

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
      const skillRes = await installAgentSkill({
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

    // 2c. Optional Hooks (ONLY when --with-hooks is explicitly passed)
    if (installHooks && spec.hooksPath) {
      if (spec.id === "claude") {
        const hookRes = await installClaudeHooks({
          filePath: spec.hooksPath,
          dryRun,
          stateOpts,
        });
        actions.push({
          agent: "claude",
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
        if (
          hookRes.status === "installed" ||
          hookRes.status === "updated" ||
          hookRes.status === "unchanged" ||
          hookRes.status === "planned"
        ) {
          claudeHooksActiveInRun = true;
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
      } else if (spec.id === "cursor") {
        const hookRes = await installCursorHooks({
          filePath: spec.hooksPath,
          dryRun,
          stateOpts,
        });
        actions.push({
          agent: "cursor",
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
        if (
          hookRes.status === "installed" ||
          hookRes.status === "updated" ||
          hookRes.status === "unchanged" ||
          hookRes.status === "planned"
        ) {
          cursorHooksActiveInRun = true;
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

  const allSpecs = buildAgentSpecs(homeDir);
  const specById = new Map<AgentId, AgentSpec>(allSpecs.map((s) => [s.id, s]));
  const canonicalSkillFile = resolveCanonicalSkillFile(homeDir);

  const {
    manifest,
    exists: manifestExists,
    path: manifestPath,
  } = await readSetupManifest(stateOpts);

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
    if (entry.hooks && ((!options.skillsOnly && !options.mcpOnly) || options.withHooks)) {
      if (agentId === "claude") {
        const res = await uninstallClaudeHooks({
          filePath: entry.hooks.path,
          dryRun,
          stateOpts,
        });
        actions.push({
          agent: "claude",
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
      } else if (agentId === "cursor") {
        const res = await uninstallCursorHooks({
          filePath: entry.hooks.path,
          dryRun,
          stateOpts,
        });
        actions.push({
          agent: "cursor",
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
      const skillPath = entry.skill.path;
      let targetStat: Awaited<ReturnType<typeof lstat>> | null = null;
      try {
        targetStat = await lstat(skillPath);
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
          target: skillPath,
          method: entry.skill.mode,
          message: `${skillPath} already absent`,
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
            target: skillPath,
            method: "symlink",
            message: `Skipped removing ${skillPath}: expected a symlink managed by wtlane`,
          });
        } else {
          const matchesCanonical = await resolveLinkPointsToDir(
            skillPath,
            entry.skill.canonicalTarget,
          );
          if (!matchesCanonical) {
            actions.push({
              agent: agentId,
              component: "skill",
              status: "skipped",
              target: skillPath,
              method: "symlink",
              message: `Skipped removing ${skillPath}: symlink no longer points to ${entry.skill.canonicalTarget}`,
            });
          } else if (dryRun) {
            actions.push({
              agent: agentId,
              component: "skill",
              status: "planned",
              target: skillPath,
              method: "symlink",
              message: `Would remove skill symlink ${skillPath}`,
            });
          } else {
            await unlink(skillPath);
            actions.push({
              agent: agentId,
              component: "skill",
              status: "removed",
              target: skillPath,
              method: "symlink",
              message: `Removed skill symlink ${skillPath}`,
            });
            remainingSkill = undefined;
          }
        }
      } else {
        // mode === "copy"
        if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) {
          actions.push({
            agent: agentId,
            component: "skill",
            status: "skipped",
            target: skillPath,
            method: "copy",
            message: `Skipped removing ${skillPath}: expected a copied skill directory`,
          });
        } else if (dryRun) {
          actions.push({
            agent: agentId,
            component: "skill",
            status: "planned",
            target: skillPath,
            method: "copy",
            message: `Would remove copied skill directory ${skillPath}`,
          });
        } else {
          await rm(skillPath, { recursive: true, force: true });
          actions.push({
            agent: agentId,
            component: "skill",
            status: "removed",
            target: skillPath,
            method: "copy",
            message: `Removed copied skill directory ${skillPath}`,
          });
          remainingSkill = undefined;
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
    const canonicalDir = manifest.canonicalSkill.dir;
    let dirStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      dirStat = await lstat(canonicalDir);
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
      actions.push({
        agent: "canonical",
        component: "skill",
        status: "skipped",
        target: canonicalDir,
        message: `Skipped removing canonical skill ${canonicalDir}: not a regular directory`,
      });
    } else if (dryRun) {
      actions.push({
        agent: "canonical",
        component: "skill",
        status: "planned",
        target: canonicalDir,
        message: `Would remove canonical skill directory ${canonicalDir}`,
      });
    } else {
      await rm(canonicalDir, { recursive: true, force: true });
      actions.push({
        agent: "canonical",
        component: "skill",
        status: "removed",
        target: canonicalDir,
        message: `Removed canonical skill directory ${canonicalDir}`,
      });
      nextCanonicalSkill = undefined;
    }
  }

  if (!dryRun) {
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

  const allSpecs = buildAgentSpecs(homeDir);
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
    if (!spec.hooksPath) {
      hooksEntry = { supported: false, status: "not_supported" };
    } else if (spec.id === "claude") {
      const installed = await inspectClaudeHooksInstalled(spec.hooksPath);
      hooksEntry = {
        supported: true,
        status: installed ? "installed" : "not_installed",
        path: spec.hooksPath,
      };
    } else if (spec.id === "cursor") {
      const installed = await inspectCursorHooksInstalled(spec.hooksPath);
      hooksEntry = {
        supported: true,
        status: installed ? "installed" : "not_installed",
        path: spec.hooksPath,
      };
    } else {
      hooksEntry = { supported: false, status: "not_supported" };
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
