import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { CliError } from "../cli/output.js";
import { stripDirectiveEnv } from "../utils/terminal.js";
import { type DownResult, runDown, runUp, type UpResult } from "./orchestrator.js";
import { PrimaryFuseError, type PrimaryFuseViolation } from "./primary-fuse.js";
import type { RegistryOptions } from "./registry.js";
import { canonicalizePath, GitWorktreeError } from "./worktree.js";

const execFileAsync = promisify(execFile);

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control chars and NUL bytes
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

const GIT_WORKTREE_ADD_VALUE_FLAGS = new Set(["-b", "-B", "--reason"]);

export function assertSafeWorktreeArg(value: string, label: string): void {
  if (value.length === 0) {
    throw new CliError("INVALID_ARGUMENT", `${label} must not be empty`);
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `Refusing ${label}: argument contains NUL or ASCII control characters`,
    );
  }
}

/**
 * Normalizes `wtlane wt add <path> [gitArgs...]` into a safe `git worktree add`
 * argv vector compatible across all Git versions: options such as `-b <branch>`,
 * `-B <branch>`, `--detach`, `--force`, `--lock`, `--reason <msg>` are placed
 * before `-- <targetPath>`, while positional `<commit-ish>` arguments follow.
 */
export function buildGitWorktreeAddArgs(targetPath: string, gitArgs: readonly string[]): string[] {
  const optionArgs: string[] = [];
  const positionalArgs: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < gitArgs.length; i += 1) {
    const arg = gitArgs[i] ?? "";
    assertSafeWorktreeArg(arg, `git argument #${i + 1}`);

    if (afterDoubleDash) {
      positionalArgs.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (GIT_WORKTREE_ADD_VALUE_FLAGS.has(arg)) {
      optionArgs.push(arg);
      const next = gitArgs[i + 1];
      if (next !== undefined) {
        assertSafeWorktreeArg(next, `git argument #${i + 2}`);
        optionArgs.push(next);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      optionArgs.push(arg);
      continue;
    }
    positionalArgs.push(arg);
  }

  return ["worktree", "add", ...optionArgs, "--", targetPath, ...positionalArgs];
}

async function execGitWorktree(
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      env: stripDirectiveEnv(env ?? process.env),
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error
        ? String((error as { stderr: unknown }).stderr).trim()
        : "";
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/i.test(stderr) || /not a git repository/i.test(message)) {
      throw new GitWorktreeError(
        "NOT_A_GIT_REPO",
        `Directory "${cwd}" is not inside a git repository`,
      );
    }
    throw new GitWorktreeError(
      "GIT_ERROR",
      stderr
        ? `git ${args.join(" ")} failed: ${stderr}`
        : `git ${args.join(" ")} failed: ${message}`,
    );
  }
}

export interface WtAddOptions {
  readonly targetPath: string;
  readonly gitArgs?: readonly string[];
  readonly cwd?: string;
  readonly noUp?: boolean;
  readonly skipBootstrap?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly registry?: RegistryOptions;
}

export interface WtAddFuseBlockedInfo {
  readonly message: string;
  readonly violations: readonly PrimaryFuseViolation[];
}

export interface WtAddResult {
  readonly worktreePath: string;
  readonly gitArgs: readonly string[];
  readonly upSkipped: boolean;
  readonly upResult: UpResult | null;
  readonly fuseBlocked: WtAddFuseBlockedInfo | null;
  readonly warnings: readonly string[];
}

/**
 * Wraps `git worktree add` via safe `execFile` and automatically runs `wtlane up`
 * in the new worktree unless `--no-up` is set. If Primary-State Fuse trips,
 * returns the fuse violation clearly while NEVER deleting the newly created worktree.
 */
export async function runWtAdd(options: WtAddOptions): Promise<WtAddResult> {
  assertSafeWorktreeArg(options.targetPath, "worktree path");

  const cwd = path.resolve(options.cwd ?? process.cwd());
  const resolvedTarget = path.resolve(cwd, options.targetPath);
  const gitArgs = buildGitWorktreeAddArgs(resolvedTarget, options.gitArgs ?? []);

  await execGitWorktree(gitArgs, cwd, options.env);

  const canonicalTarget = await canonicalizePath(resolvedTarget);

  if (options.noUp) {
    return {
      worktreePath: canonicalTarget,
      gitArgs,
      upSkipped: true,
      upResult: null,
      fuseBlocked: null,
      warnings: [],
    };
  }

  try {
    const upResult = await runUp({
      worktreePath: canonicalTarget,
      skipBootstrap: Boolean(options.skipBootstrap),
      registry: options.registry,
      env: options.env,
    });
    return {
      worktreePath: canonicalTarget,
      gitArgs,
      upSkipped: false,
      upResult,
      fuseBlocked: null,
      warnings: upResult.warnings,
    };
  } catch (error) {
    if (error instanceof PrimaryFuseError) {
      return {
        worktreePath: canonicalTarget,
        gitArgs,
        upSkipped: false,
        upResult: null,
        fuseBlocked: {
          message: error.message,
          violations: error.violations,
        },
        warnings: [
          `Git worktree was created and preserved at ${canonicalTarget}, but automatic "wtlane up" was halted by Primary-State Fuse.`,
        ],
      };
    }
    throw error;
  }
}

export interface WtRemoveOptions {
  readonly targetPath: string;
  readonly cwd?: string;
  readonly force?: boolean;
  readonly keepState?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly registry?: RegistryOptions;
}

export interface WtRemoveResult {
  readonly worktreePath: string;
  readonly force: boolean;
  readonly keepState: boolean;
  readonly downSkipped: boolean;
  readonly downResult: DownResult | null;
  readonly removed: boolean;
  readonly warnings: readonly string[];
}

function isBenignDownSkipError(error: unknown): boolean {
  if (error instanceof GitWorktreeError) {
    return error.code === "WORKTREE_PATH_NOT_FOUND" || error.code === "NOT_A_GIT_REPO";
  }
  if (error instanceof CliError) {
    return error.code === "CONFIG_NOT_FOUND";
  }
  return false;
}

/**
 * Runs `wtlane down` on the target worktree (gently skipping if unregistered or
 * stateless), then executes `git worktree remove [--force] -- <targetPath>`.
 */
export async function runWtRemove(options: WtRemoveOptions): Promise<WtRemoveResult> {
  assertSafeWorktreeArg(options.targetPath, "worktree path");

  const cwd = path.resolve(options.cwd ?? process.cwd());
  const resolvedTarget = path.resolve(cwd, options.targetPath);
  const canonicalTarget = await canonicalizePath(resolvedTarget);
  const force = Boolean(options.force);
  const keepState = Boolean(options.keepState);

  const warnings: string[] = [];
  let downResult: DownResult | null = null;
  let downSkipped = false;

  try {
    downResult = await runDown({
      worktreePath: canonicalTarget,
      keepState,
      registry: options.registry,
      env: options.env,
    });
    warnings.push(...downResult.warnings);
  } catch (error) {
    if (isBenignDownSkipError(error)) {
      downSkipped = true;
    } else if (force) {
      downSkipped = true;
      const msg = error instanceof Error ? error.message : String(error);
      warnings.push(`wtlane down failed prior to --force remove (continuing): ${msg}`);
    } else {
      throw error;
    }
  }

  const gitRemoveArgs = ["worktree", "remove", ...(force ? ["--force"] : []), "--", resolvedTarget];
  await execGitWorktree(gitRemoveArgs, cwd, options.env);

  return {
    worktreePath: canonicalTarget,
    force,
    keepState,
    downSkipped,
    downResult,
    removed: true,
    warnings,
  };
}
