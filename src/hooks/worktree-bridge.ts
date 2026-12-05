import { execFile } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { resolvePathInsideRootOrFuture } from "../config/env-renderer.js";
import { runDown, runUp } from "../core/orchestrator.js";
import type { RegistryOptions } from "../core/registry.js";
import { canonicalizePath, detectWorktree } from "../core/worktree.js";
import {
  CLAUDE_WORKTREE_CREATE_CMD,
  CLAUDE_WORKTREE_REMOVE_CMD,
  type ClaudeLocalWorktreeHooksOptions,
  type ClaudeLocalWorktreeHooksResult,
  mergeClaudeLocalWorktreeHooks,
} from "../setup/hooks-config.js";
import { isPlainObject } from "../setup/json-merge.js";

const execFileAsync = promisify(execFile);

export {
  CLAUDE_WORKTREE_CREATE_CMD,
  CLAUDE_WORKTREE_REMOVE_CMD,
  type ClaudeLocalWorktreeHooksOptions,
  type ClaudeLocalWorktreeHooksResult,
  mergeClaudeLocalWorktreeHooks,
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control chars and NUL bytes
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SAFE_WORKTREE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export interface ClaudeWorktreeBridgeOptions {
  readonly stdin?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly registry?: RegistryOptions;
  readonly configDir?: string;
  readonly homeDir?: string;
}

export interface ClaudeWorktreeBridgeResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function readBridgeStdin(timeoutMs = 2000): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (value: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onError);
      process.stdin.pause();
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    };
    const onEnd = (): void => finish(Buffer.concat(chunks).toString("utf8"));
    const onError = (): void => finish("");
    const timer = setTimeout(() => finish(Buffer.concat(chunks).toString("utf8")), timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
  });
}

export function validateSafeWorktreeName(name: string): {
  readonly valid: boolean;
  readonly reason?: string;
  readonly dirLeaf?: string;
  readonly branchName?: string;
} {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return { valid: false, reason: "Worktree name must not be empty" };
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return { valid: false, reason: "Worktree name contains NUL or ASCII control characters" };
  }
  if (trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/")) {
    return { valid: false, reason: `Unsafe worktree name "${trimmed}"` };
  }
  if (trimmed.toUpperCase() === "HEAD") {
    return {
      valid: false,
      reason: `Reserved git ref "${trimmed}" is not allowed as a worktree name`,
    };
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    trimmed.includes("//") ||
    trimmed.includes("/.") ||
    trimmed.endsWith(".lock") ||
    trimmed === ".git" ||
    trimmed.includes("/.git") ||
    trimmed.endsWith(".")
  ) {
    return { valid: false, reason: `Unsafe worktree/branch name "${trimmed}"` };
  }
  if (!SAFE_WORKTREE_NAME_PATTERN.test(trimmed)) {
    return {
      valid: false,
      reason: `Invalid worktree name "${trimmed}": only alphanumeric, ".", "_", "/", and "-" are allowed`,
    };
  }
  const dirLeaf = trimmed.replace(/\//g, "-").replace(/[^A-Za-z0-9._-]/g, "-");
  if (!dirLeaf || dirLeaf === "." || dirLeaf === "..") {
    return { valid: false, reason: `Invalid worktree directory leaf derived from "${trimmed}"` };
  }
  return { valid: true, dirLeaf, branchName: trimmed };
}

function validateSafeCwd(rawCwd: string): { readonly valid: boolean; readonly reason?: string } {
  if (rawCwd.trim().length === 0) {
    return { valid: false, reason: "cwd must not be empty" };
  }
  if (CONTROL_CHAR_PATTERN.test(rawCwd)) {
    return { valid: false, reason: "cwd contains NUL or ASCII control characters" };
  }
  return { valid: true };
}

async function gitBranchExists(
  branchName: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await execFileAsync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
      cwd,
      env,
      encoding: "utf8",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Implements Claude Code's `WorktreeCreate` hook contract:
 * - Parses `{ cwd, name }` from stdin JSON with strict validation.
 * - Redirects ALL git / wtlane up diagnostics exclusively to `stderr`.
 * - On success, emits ONLY a single normalized absolute path line (`<absPath>\n`)
 *   to `stdout`.
 * - On ANY failure, keeps `stdout` completely empty (`""`), writes error details
 *   to `stderr`, and returns a non-zero exit code so Claude Code never hangs.
 */
export async function runClaudeWorktreeCreate(
  options: ClaudeWorktreeBridgeOptions = {},
): Promise<ClaudeWorktreeBridgeResult> {
  const stderrLines: string[] = [];
  const logErr = (line: string): void => {
    const trimmed = line.trimEnd();
    if (trimmed.length > 0) {
      stderrLines.push(trimmed);
    }
  };
  const fail = (message: string): ClaudeWorktreeBridgeResult => {
    logErr(`[wtlane claude-worktree-create] ERROR: ${message}`);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${stderrLines.join("\n")}\n`,
    };
  };

  try {
    const env = options.env ?? process.env;
    const rawStdin = options.stdin !== undefined ? options.stdin : await readBridgeStdin();
    const trimmedStdin = rawStdin.trim();
    if (trimmedStdin.length === 0) {
      return fail("Empty stdin payload; expected JSON { cwd, name }");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmedStdin);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return fail(`Invalid JSON payload on stdin: ${msg}`);
    }

    if (!isPlainObject(parsed)) {
      return fail("Stdin payload must be a JSON object with { cwd, name }");
    }

    const rawCwd = typeof parsed.cwd === "string" ? parsed.cwd : (options.cwd ?? "");
    const cwdCheck = validateSafeCwd(rawCwd);
    if (!cwdCheck.valid) {
      return fail(cwdCheck.reason ?? "Invalid cwd");
    }

    const rawName = typeof parsed.name === "string" ? parsed.name : "";
    const nameCheck = validateSafeWorktreeName(rawName);
    if (!nameCheck.valid || !nameCheck.dirLeaf || !nameCheck.branchName) {
      return fail(nameCheck.reason ?? "Invalid worktree name");
    }

    const resolvedCwd = path.resolve(rawCwd);
    try {
      const cwdStat = await stat(resolvedCwd);
      if (!cwdStat.isDirectory()) {
        return fail(`cwd "${resolvedCwd}" is not a directory`);
      }
    } catch {
      return fail(`cwd "${resolvedCwd}" does not exist`);
    }

    const worktreeInfo = await detectWorktree(resolvedCwd);
    const worktreesParent = await resolvePathInsideRootOrFuture(
      worktreeInfo.primaryWorktreePath,
      path.join(".claude", "worktrees"),
    );
    await mkdir(worktreesParent, { recursive: true });

    const targetPath = await resolvePathInsideRootOrFuture(worktreesParent, nameCheck.dirLeaf);

    const branchExists = await gitBranchExists(
      nameCheck.branchName,
      worktreeInfo.primaryWorktreePath,
      env,
    );
    const gitArgs = branchExists
      ? ["worktree", "add", "--", targetPath, nameCheck.branchName]
      : ["worktree", "add", "-b", nameCheck.branchName, "--", targetPath, "HEAD"];

    const gitOut = await execFileAsync("git", gitArgs, {
      cwd: worktreeInfo.primaryWorktreePath,
      env,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    if (gitOut.stdout) {
      logErr(gitOut.stdout);
    }
    if (gitOut.stderr) {
      logErr(gitOut.stderr);
    }

    const canonicalTarget = await canonicalizePath(targetPath);
    const createdBranchName = branchExists ? null : nameCheck.branchName;

    const rollbackCreatedWorktree = async (): Promise<void> => {
      await execFileAsync("git", ["worktree", "remove", "--force", "--", canonicalTarget], {
        cwd: worktreeInfo.primaryWorktreePath,
        env,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      })
        .then(() => {
          logErr(`[wtlane] Rolled back worktree ${canonicalTarget} after provisioning failure`);
        })
        .catch((rbErr) => {
          const msg = rbErr instanceof Error ? rbErr.message : String(rbErr);
          logErr(`[wtlane] Rollback worktree remove note: ${msg}`);
        });
      if (createdBranchName) {
        await execFileAsync("git", ["branch", "-D", "--", createdBranchName], {
          cwd: worktreeInfo.primaryWorktreePath,
          env,
          encoding: "utf8",
        })
          .then(() => {
            logErr(`[wtlane] Rolled back newly created branch "${createdBranchName}"`);
          })
          .catch((rbErr) => {
            const msg = rbErr instanceof Error ? rbErr.message : String(rbErr);
            logErr(`[wtlane] Rollback branch delete note: ${msg}`);
          });
      }
    };

    if (CONTROL_CHAR_PATTERN.test(canonicalTarget)) {
      await rollbackCreatedWorktree();
      return fail("Resolved worktree path contains forbidden control characters");
    }

    let upResult: Awaited<ReturnType<typeof runUp>>;
    try {
      upResult = await runUp({
        worktreePath: canonicalTarget,
        env,
        registry: options.registry,
        configDir: options.configDir,
        homeDir: options.homeDir,
        nonInteractive: true,
      });
    } catch (upError) {
      await rollbackCreatedWorktree();
      throw upError;
    }

    for (const warning of upResult.warnings) {
      logErr(`[wtlane] ${warning}`);
    }
    logErr(
      `[wtlane] Provisioned lane "${upResult.slug}" (slot ${upResult.slot}) at ${canonicalTarget}`,
    );

    // Pure stdout contract: strictly ONE line containing the canonical absolute path.
    return {
      exitCode: 0,
      stdout: `${canonicalTarget}\n`,
      stderr: stderrLines.length > 0 ? `${stderrLines.join("\n")}\n` : "",
    };
  } catch (error) {
    const err = error as { stderr?: unknown; stdout?: unknown; message?: string };
    if (typeof err?.stdout === "string" && err.stdout.trim()) {
      logErr(err.stdout);
    }
    if (typeof err?.stderr === "string" && err.stderr.trim()) {
      logErr(err.stderr);
    }
    const message = error instanceof Error ? error.message : String(error);
    return fail(message);
  }
}

/**
 * Implements Claude Code's `WorktreeRemove` hook: runs `wtlane down` and
 * removes the linked git worktree, directing all diagnostics strictly to `stderr`.
 */
export async function runClaudeWorktreeRemove(
  options: ClaudeWorktreeBridgeOptions = {},
): Promise<ClaudeWorktreeBridgeResult> {
  const stderrLines: string[] = [];
  const logErr = (line: string): void => {
    const trimmed = line.trimEnd();
    if (trimmed.length > 0) {
      stderrLines.push(trimmed);
    }
  };
  const fail = (message: string): ClaudeWorktreeBridgeResult => {
    logErr(`[wtlane claude-worktree-remove] ERROR: ${message}`);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${stderrLines.join("\n")}\n`,
    };
  };

  try {
    const env = options.env ?? process.env;
    const rawStdin = options.stdin !== undefined ? options.stdin : await readBridgeStdin();
    const trimmedStdin = rawStdin.trim();
    if (trimmedStdin.length === 0) {
      return fail("Empty stdin payload; expected JSON with worktree_path or { cwd, name }");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmedStdin);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return fail(`Invalid JSON payload on stdin: ${msg}`);
    }

    if (!isPlainObject(parsed)) {
      return fail("Stdin payload must be a JSON object");
    }

    if (parsed.cwd !== undefined) {
      if (typeof parsed.cwd !== "string") {
        return fail("Invalid cwd: expected a string");
      }
      const cwdCheck = validateSafeCwd(parsed.cwd);
      if (!cwdCheck.valid) {
        return fail(cwdCheck.reason ?? "Invalid cwd");
      }
    }

    const explicitPath =
      typeof parsed.worktree_path === "string"
        ? parsed.worktree_path
        : typeof parsed.path === "string"
          ? parsed.path
          : null;

    if (explicitPath !== null) {
      const pathCheck = validateSafeCwd(explicitPath);
      if (!pathCheck.valid) {
        return fail(pathCheck.reason ?? "Invalid worktree_path");
      }
    }

    let repoCwd: string;
    if (typeof parsed.cwd === "string") {
      repoCwd = path.resolve(parsed.cwd);
    } else if (options.cwd !== undefined) {
      const optCwdCheck = validateSafeCwd(options.cwd);
      if (!optCwdCheck.valid) {
        return fail(optCwdCheck.reason ?? "Invalid cwd");
      }
      repoCwd = path.resolve(options.cwd);
    } else if (explicitPath !== null) {
      repoCwd = path.resolve(explicitPath);
    } else {
      return fail("Expected worktree_path (or cwd + name) in stdin JSON payload");
    }

    // Fail-closed repository discovery: never skip primary worktree & repo ownership checks.
    const repoWt = await detectWorktree(repoCwd);
    const canonicalPrimary = await canonicalizePath(repoWt.primaryWorktreePath);

    let targetPath: string;
    if (explicitPath !== null) {
      targetPath = path.resolve(explicitPath);
    } else if (typeof parsed.name === "string") {
      const nameCheck = validateSafeWorktreeName(parsed.name);
      if (!nameCheck.valid || !nameCheck.dirLeaf) {
        return fail(nameCheck.reason ?? "Invalid worktree name");
      }
      const worktreesParent = await resolvePathInsideRootOrFuture(
        repoWt.primaryWorktreePath,
        path.join(".claude", "worktrees"),
      );
      targetPath = await resolvePathInsideRootOrFuture(worktreesParent, nameCheck.dirLeaf);
    } else {
      return fail("Expected worktree_path (or cwd + name) in stdin JSON payload");
    }

    const canonicalTarget = await canonicalizePath(targetPath);

    // Strictly refuse to remove the primary worktree.
    if (canonicalTarget === canonicalPrimary) {
      return fail(`Refusing to remove primary worktree "${canonicalTarget}"`);
    }

    // Require canonicalTarget to EXACTLY match a registered non-primary linked worktree root
    // belonging to this repository (rejects subdirectories, other repos, and unregistered paths).
    let matchedLinkedWorktreeRoot = false;
    for (const entry of repoWt.worktrees) {
      if (entry.bare) {
        continue;
      }
      const canonicalEntry = await canonicalizePath(entry.path);
      if (canonicalEntry === canonicalPrimary) {
        continue;
      }
      if (canonicalEntry === canonicalTarget) {
        matchedLinkedWorktreeRoot = true;
        break;
      }
    }

    if (!matchedLinkedWorktreeRoot) {
      return fail(
        `Refusing to remove "${canonicalTarget}": path is not a registered linked worktree root of repository "${canonicalPrimary}"`,
      );
    }

    try {
      const downResult = await runDown({
        worktreePath: canonicalTarget,
        env,
        registry: options.registry,
        configDir: options.configDir,
        homeDir: options.homeDir,
      });
      for (const warning of downResult.warnings) {
        logErr(`[wtlane] ${warning}`);
      }
      logErr(`[wtlane] Torn down lane at ${canonicalTarget}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logErr(`[wtlane] wtlane down note (continuing removal): ${msg}`);
    }

    try {
      const gitOut = await execFileAsync(
        "git",
        ["worktree", "remove", "--force", "--", canonicalTarget],
        {
          cwd: canonicalPrimary,
          env,
          encoding: "utf8",
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      if (gitOut.stdout) {
        logErr(gitOut.stdout);
      }
      if (gitOut.stderr) {
        logErr(gitOut.stderr);
      }
    } catch (error) {
      const err = error as { stderr?: unknown; message?: string };
      const detail =
        typeof err?.stderr === "string" && err.stderr.trim()
          ? err.stderr.trim()
          : (err?.message ?? String(error));
      return fail(`git worktree remove failed: ${detail}`);
    }

    return {
      exitCode: 0,
      stdout: "",
      stderr: stderrLines.length > 0 ? `${stderrLines.join("\n")}\n` : "",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(message);
  }
}
