import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./output.js";

export const WTLANE_DIRECTIVE_FILE_ENV = "WTLANE_DIRECTIVE_FILE" as const;
export const WTLANE_LANE_ENV = "WTLANE_LANE" as const;

export const SUPPORTED_SHELL_INIT_TARGETS = ["zsh", "bash", "fish"] as const;
export type ShellInitTarget = (typeof SUPPORTED_SHELL_INIT_TARGETS)[number];

export interface ShellInitOptions {
  readonly shell?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly noPrompt?: boolean;
  readonly starship?: boolean;
}

export interface WriteDirectiveOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly directiveFile?: string;
  readonly expectedUid?: number;
}

export interface WriteDirectiveResult {
  readonly written: boolean;
  readonly directiveFile?: string;
  readonly targetDir?: string;
}

export const STARSHIP_SNIPPET = `# Add to ~/.config/starship.toml for zero-fork wtlane lane badge:
[env_var.WTLANE_LANE]
format = "[\\\\[wt:$env_value\\\\]]($style) "
style = "dimmed"
`;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Resolves the target shell for `wtlane shell-init [zsh|bash|fish]`.
 * Uses the explicit argument when provided, otherwise infers from `$SHELL`.
 */
export function resolveShellInitTarget(options: ShellInitOptions = {}): ShellInitTarget {
  const explicit = options.shell?.trim().toLowerCase();
  if (explicit) {
    if ((SUPPORTED_SHELL_INIT_TARGETS as readonly string[]).includes(explicit)) {
      return explicit as ShellInitTarget;
    }
    throw new CliError(
      "INVALID_ARGUMENT",
      `Unsupported shell "${options.shell}". Supported shells: ${SUPPORTED_SHELL_INIT_TARGETS.join(", ")}`,
    );
  }

  const env = options.env ?? process.env;
  const shellPath = env.SHELL?.trim();
  if (shellPath) {
    const base = path.basename(shellPath).toLowerCase();
    if ((SUPPORTED_SHELL_INIT_TARGETS as readonly string[]).includes(base)) {
      return base as ShellInitTarget;
    }
  }

  const platform = options.platform ?? process.platform;
  return platform === "darwin" ? "zsh" : "bash";
}

function renderPosixSyncHelper(): string {
  return `__wtlane_sync_lane_env() {
  local _d="$PWD"
  while [ -n "$_d" ]; do
    if [ -f "$_d/.git" ]; then
      export WTLANE_LANE="\${_d##*/}"
      return 0
    fi
    if [ -d "$_d/.git" ]; then
      unset WTLANE_LANE
      return 0
    fi
    if [ "$_d" = "/" ]; then
      break
    fi
    _d="\${_d%/*}"
    [ -z "$_d" ] && _d="/"
  done
  unset WTLANE_LANE
}`;
}

function renderZshScript(includePrompt: boolean): string {
  const lines = [
    "# wtlane shell integration for zsh (directive file protocol)",
    "# Add to ~/.zshrc:  source <(wtlane shell-init zsh)",
    "",
    renderPosixSyncHelper(),
    "",
    "wtlane() {",
    "  local _wtlane_dir_file _wtlane_rc _wtlane_target",
    `  _wtlane_dir_file="$(mktemp "\${TMPDIR:-/tmp}/wtlane-cd.XXXXXX")" || {`,
    '    command wtlane "$@"',
    "    return $?",
    "  }",
    '  chmod 600 "$_wtlane_dir_file" 2>/dev/null || true',
    "  trap 'rm -f \"$_wtlane_dir_file\"' INT TERM",
    '  WTLANE_DIRECTIVE_FILE="$_wtlane_dir_file" command wtlane "$@"',
    "  _wtlane_rc=$?",
    '  _wtlane_target=""',
    '  if [ -f "$_wtlane_dir_file" ] && [ ! -L "$_wtlane_dir_file" ]; then',
    '    IFS= read -r _wtlane_target < "$_wtlane_dir_file" || true',
    "  fi",
    '  rm -f "$_wtlane_dir_file"',
    "  trap - INT TERM",
    '  case "$_wtlane_target" in',
    '    (*[[:cntrl:]]*) _wtlane_target="" ;;',
    "  esac",
    '  if [ "$_wtlane_rc" -eq 0 ] && [ -n "$_wtlane_target" ] && [ -d "$_wtlane_target" ]; then',
    '    builtin cd -- "$_wtlane_target" || return $?',
    "    __wtlane_sync_lane_env",
    "  fi",
    '  return "$_wtlane_rc"',
    "}",
  ];

  if (includePrompt) {
    lines.push(
      "",
      "# Zero-fork prompt badge (only shown inside linked worktree lanes)",
      "autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook chpwd __wtlane_sync_lane_env || true",
      "__wtlane_sync_lane_env",
      "setopt PROMPT_SUBST 2>/dev/null || true",
      `if [ -z "\${WTLANE_PROMPT_INSTALLED:-}" ]; then`,
      "  export WTLANE_PROMPT_INSTALLED=1",
      `  PROMPT='\${WTLANE_LANE:+[wt:$WTLANE_LANE] }'"$PROMPT"`,
      "fi",
      "",
      "# Starship alternative (run: wtlane shell-init --starship):",
      "# [env_var.WTLANE_LANE]",
      '# format = "[\\[wt:$env_value\\]]($style) "',
      '# style = "dimmed"',
    );
  }

  return `${lines.join("\n")}\n`;
}

function renderBashScript(includePrompt: boolean): string {
  const lines = [
    "# wtlane shell integration for bash (directive file protocol)",
    "# Add to ~/.bashrc:  source <(wtlane shell-init bash)",
    "",
    renderPosixSyncHelper(),
    "",
    "wtlane() {",
    "  local _wtlane_dir_file _wtlane_rc _wtlane_target",
    `  _wtlane_dir_file="$(mktemp "\${TMPDIR:-/tmp}/wtlane-cd.XXXXXX")" || {`,
    '    command wtlane "$@"',
    "    return $?",
    "  }",
    '  chmod 600 "$_wtlane_dir_file" 2>/dev/null || true',
    "  trap 'rm -f \"$_wtlane_dir_file\"' INT TERM",
    '  WTLANE_DIRECTIVE_FILE="$_wtlane_dir_file" command wtlane "$@"',
    "  _wtlane_rc=$?",
    '  _wtlane_target=""',
    '  if [ -f "$_wtlane_dir_file" ] && [ ! -L "$_wtlane_dir_file" ]; then',
    '    IFS= read -r _wtlane_target < "$_wtlane_dir_file" || true',
    "  fi",
    '  rm -f "$_wtlane_dir_file"',
    "  trap - INT TERM",
    '  case "$_wtlane_target" in',
    '    (*[[:cntrl:]]*) _wtlane_target="" ;;',
    "  esac",
    '  if [ "$_wtlane_rc" -eq 0 ] && [ -n "$_wtlane_target" ] && [ -d "$_wtlane_target" ]; then',
    '    builtin cd -- "$_wtlane_target" || return $?',
    "    __wtlane_sync_lane_env",
    "  fi",
    '  return "$_wtlane_rc"',
    "}",
  ];

  if (includePrompt) {
    lines.push(
      "",
      "# Zero-fork prompt badge (only shown inside linked worktree lanes)",
      "__wtlane_sync_lane_env",
      `case ";\${PROMPT_COMMAND:-};" in`,
      '  (*";__wtlane_sync_lane_env;"*) ;;',
      `  (*) PROMPT_COMMAND="__wtlane_sync_lane_env\${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;;`,
      "esac",
      `if [ -z "\${WTLANE_PROMPT_INSTALLED:-}" ]; then`,
      "  export WTLANE_PROMPT_INSTALLED=1",
      `  PS1='\${WTLANE_LANE:+[wt:$WTLANE_LANE] }'"$PS1"`,
      "fi",
      "",
      "# Starship alternative (run: wtlane shell-init --starship):",
      "# [env_var.WTLANE_LANE]",
      '# format = "[\\[wt:$env_value\\]]($style) "',
      '# style = "dimmed"',
    );
  }

  return `${lines.join("\n")}\n`;
}

function renderFishScript(includePrompt: boolean): string {
  const lines = [
    "# wtlane shell integration for fish (directive file protocol)",
    "# Add to ~/.config/fish/config.fish:  wtlane shell-init fish | source",
    "",
    "function __wtlane_sync_lane_env --on-variable PWD",
    "  set -l _d $PWD",
    '  while test -n "$_d"',
    '    if test -f "$_d/.git"',
    '      set -gx WTLANE_LANE (string replace -r "^.*/" "" -- "$_d")',
    "      return 0",
    "    end",
    '    if test -d "$_d/.git"',
    "      set -e WTLANE_LANE",
    "      return 0",
    "    end",
    '    if test "$_d" = "/"',
    "      break",
    "    end",
    '    set _d (string replace -r "/[^/]*$" "" -- "$_d")',
    '    if test -z "$_d"',
    '      set _d "/"',
    "    end",
    "  end",
    "  set -e WTLANE_LANE",
    "end",
    "",
    "function wtlane --wraps=wtlane",
    "  set -l _tmp /tmp",
    '  if set -q TMPDIR; and test -n "$TMPDIR"',
    "    set _tmp $TMPDIR",
    "  end",
    '  set -l _wtlane_dir_file (mktemp "$_tmp/wtlane-cd.XXXXXX")',
    "  if test $status -ne 0",
    "    command wtlane $argv",
    "    return $status",
    "  end",
    '  chmod 600 "$_wtlane_dir_file" 2>/dev/null',
    '  WTLANE_DIRECTIVE_FILE="$_wtlane_dir_file" command wtlane $argv',
    "  set -l _wtlane_rc $status",
    '  set -l _wtlane_target ""',
    '  if test -f "$_wtlane_dir_file" -a ! -L "$_wtlane_dir_file"',
    '    read -l _wtlane_target < "$_wtlane_dir_file"',
    "  end",
    '  rm -f "$_wtlane_dir_file"',
    '  if string match -qr "[\\x00-\\x1f\\x7f]" -- "$_wtlane_target"',
    '    set _wtlane_target ""',
    "  end",
    '  if test $_wtlane_rc -eq 0 -a -n "$_wtlane_target" -a -d "$_wtlane_target"',
    '    cd -- "$_wtlane_target"',
    "    __wtlane_sync_lane_env",
    "  end",
    "  return $_wtlane_rc",
    "end",
  ];

  if (includePrompt) {
    lines.push(
      "",
      "# Zero-fork prompt badge: WTLANE_LANE is kept in sync on PWD changes.",
      "__wtlane_sync_lane_env",
      "# Use $WTLANE_LANE in fish_prompt or Starship (run: wtlane shell-init --starship):",
      '# if set -q WTLANE_LANE; echo -n "[wt:$WTLANE_LANE] "; end',
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Generates zero-eval shell integration code for zsh, bash, or fish.
 */
export function renderShellInitScript(options: ShellInitOptions = {}): {
  readonly shell: ShellInitTarget;
  readonly script: string;
} {
  if (options.starship) {
    const shell = resolveShellInitTarget(options);
    return { shell, script: STARSHIP_SNIPPET };
  }

  const shell = resolveShellInitTarget(options);
  const includePrompt = !options.noPrompt;
  const script =
    shell === "zsh"
      ? renderZshScript(includePrompt)
      : shell === "fish"
        ? renderFishScript(includePrompt)
        : renderBashScript(includePrompt);
  return { shell, script };
}

/**
 * Safely writes a canonical existing directory path to `WTLANE_DIRECTIVE_FILE`.
 * Security invariants:
 * - Directive file must exist as a regular non-symlink file owned by current UID
 *   with permissions strictly <= 0o600 (`(mode & 0o077) === 0`).
 * - Opened with `O_NOFOLLOW` and re-verified via `fstat()` to eliminate TOCTOU races.
 * - Target path must contain no NUL/CR/LF/control chars and resolve via `realpath()`
 *   to an existing directory on disk.
 */
export async function writeDirectiveTarget(
  targetDir: string,
  options: WriteDirectiveOptions = {},
): Promise<WriteDirectiveResult> {
  const env = options.env ?? process.env;
  const rawDirective = options.directiveFile ?? env[WTLANE_DIRECTIVE_FILE_ENV];
  if (!rawDirective || rawDirective.trim().length === 0) {
    return { written: false };
  }
  const directiveFile = rawDirective.trim();

  if (hasControlChars(directiveFile)) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      "Refusing to write WTLANE_DIRECTIVE_FILE: directive path contains control characters",
    );
  }

  if (!targetDir || hasControlChars(targetDir)) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      "Refusing to write directive target: target directory is empty or contains control characters",
    );
  }

  // Verify targetDir exists and is a real directory before touching directive file.
  let targetStat: Awaited<ReturnType<typeof stat>>;
  try {
    targetStat = await stat(targetDir);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to write directive target "${targetDir}": ${msg}`,
    );
  }
  if (!targetStat.isDirectory()) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to write directive target "${targetDir}": target is not a directory`,
    );
  }

  const canonicalTarget = await realpath(targetDir);
  if (canonicalTarget.length === 0 || hasControlChars(canonicalTarget)) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      "Refusing to write directive target: canonical path contains control characters",
    );
  }

  const expectedUid =
    options.expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : null);

  let preStat: Awaited<ReturnType<typeof lstat>>;
  try {
    preStat = await lstat(directiveFile);
  } catch (error) {
    const code = isErrnoException(error) ? error.code : undefined;
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": file cannot be inspected (${code ?? "unknown error"})`,
    );
  }

  if (preStat.isSymbolicLink()) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": symbolic links are forbidden`,
    );
  }
  if (!preStat.isFile()) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": target is not a regular file`,
    );
  }
  if (expectedUid !== null && preStat.uid !== expectedUid) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": owner uid (${preStat.uid}) does not match current uid (${expectedUid})`,
    );
  }
  if ((preStat.mode & 0o077) !== 0) {
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": insecure permissions (${(preStat.mode & 0o777).toString(8)}); expected 0600`,
    );
  }

  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_TRUNC |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(directiveFile, flags);
  } catch (error) {
    const code = isErrnoException(error) ? error.code : undefined;
    throw new CliError(
      "DIRECTIVE_FILE_SECURITY_ERROR",
      `Refusing to open WTLANE_DIRECTIVE_FILE "${directiveFile}" safely (${code ?? "unknown error"})`,
    );
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new CliError(
        "DIRECTIVE_FILE_SECURITY_ERROR",
        `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": opened descriptor is not a regular file`,
      );
    }
    if (expectedUid !== null && fdStat.uid !== expectedUid) {
      throw new CliError(
        "DIRECTIVE_FILE_SECURITY_ERROR",
        `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": opened descriptor uid (${fdStat.uid}) does not match current uid (${expectedUid})`,
      );
    }
    if ((fdStat.mode & 0o077) !== 0) {
      throw new CliError(
        "DIRECTIVE_FILE_SECURITY_ERROR",
        `Refusing to write WTLANE_DIRECTIVE_FILE "${directiveFile}": insecure descriptor permissions (${(fdStat.mode & 0o777).toString(8)})`,
      );
    }
    await handle.writeFile(`${canonicalTarget}\n`, { encoding: "utf8" });
  } finally {
    await handle.close();
  }

  return {
    written: true,
    directiveFile,
    targetDir: canonicalTarget,
  };
}
