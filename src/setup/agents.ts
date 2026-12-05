import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { access, constants as fsConstants, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CODEX_WTLANE_MCP_SNIPPET } from "./toml-block.js";
import type { AgentDetectionResult, AgentId, CliRunResult, SetupCliRunner } from "./types.js";

const execFileAsync = promisify(execFile);

export interface AgentCliMcpSpec {
  readonly binary: string;
  readonly addArgs: readonly string[];
  readonly removeArgs: readonly string[];
}

export interface AgentJsonMcpSpec {
  readonly kind: "json";
  readonly path: string;
  readonly containerKey: string;
  readonly entryKey: string;
  readonly entryValue: unknown;
  readonly manualSnippet: string;
}

export interface AgentTomlMcpSpec {
  readonly kind: "toml-block";
  readonly path: string;
  readonly manualSnippet: string;
}

export interface AgentSpec {
  readonly id: AgentId;
  readonly displayName: string;
  readonly skillTargetDir: string;
  readonly detectDirs: readonly string[];
  readonly detectFiles: readonly string[];
  readonly detectBinary?: string;
  readonly cliMcp?: AgentCliMcpSpec;
  readonly fileMcp: AgentJsonMcpSpec | AgentTomlMcpSpec;
  readonly hooksPath?: string;
}

const STANDARD_MCP_ENTRY = {
  command: "wtlane",
  args: ["mcp"],
} as const;

const OPENCODE_MCP_ENTRY = {
  type: "local",
  command: ["wtlane", "mcp"],
} as const;

const STANDARD_MCP_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      wtlane: STANDARD_MCP_ENTRY,
    },
  },
  null,
  2,
);

const OPENCODE_MCP_SNIPPET = JSON.stringify(
  {
    mcp: {
      wtlane: OPENCODE_MCP_ENTRY,
    },
  },
  null,
  2,
);

export function resolveCanonicalSkillDir(homeDir: string): string {
  return path.join(path.resolve(homeDir), ".agents", "skills", "wtlane");
}

export function resolveCanonicalSkillFile(homeDir: string): string {
  return path.join(resolveCanonicalSkillDir(homeDir), "SKILL.md");
}

function isExistingDirectorySync(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function resolveAntigravityBaseDir(homeDir: string, preferredBaseDir?: string): string {
  const home = path.resolve(homeDir);
  const configDir = path.join(home, ".gemini", "config");
  const cliDir = path.join(home, ".gemini", "antigravity-cli");
  if (preferredBaseDir) {
    const normalizedPreferred = path.resolve(preferredBaseDir);
    if (normalizedPreferred === configDir || normalizedPreferred === cliDir) {
      return normalizedPreferred;
    }
  }
  if (isExistingDirectorySync(configDir)) {
    return configDir;
  }
  if (isExistingDirectorySync(cliDir)) {
    return cliDir;
  }
  return configDir;
}

export interface BuildAgentSpecsOptions {
  readonly preferredAntigravityBaseDir?: string;
}

export function buildAgentSpecs(
  homeDir: string,
  options: BuildAgentSpecsOptions = {},
): readonly AgentSpec[] {
  const home = path.resolve(homeDir);
  const antigravityBaseDir = resolveAntigravityBaseDir(home, options.preferredAntigravityBaseDir);
  return [
    {
      id: "claude",
      displayName: "Claude Code",
      skillTargetDir: path.join(home, ".claude", "skills", "wtlane"),
      detectDirs: [path.join(home, ".claude")],
      detectFiles: [],
      detectBinary: "claude",
      cliMcp: {
        binary: "claude",
        addArgs: ["mcp", "add", "--scope", "user", "wtlane", "--", "wtlane", "mcp"],
        removeArgs: ["mcp", "remove", "--scope", "user", "wtlane"],
      },
      fileMcp: {
        kind: "json",
        path: path.join(home, ".claude.json"),
        containerKey: "mcpServers",
        entryKey: "wtlane",
        entryValue: STANDARD_MCP_ENTRY,
        manualSnippet: STANDARD_MCP_SNIPPET,
      },
      hooksPath: path.join(home, ".claude", "settings.json"),
    },
    {
      id: "codex",
      displayName: "OpenAI Codex CLI",
      skillTargetDir: path.join(home, ".codex", "skills", "wtlane"),
      detectDirs: [path.join(home, ".codex")],
      detectFiles: [],
      detectBinary: "codex",
      cliMcp: {
        binary: "codex",
        addArgs: ["mcp", "add", "wtlane", "--", "wtlane", "mcp"],
        removeArgs: ["mcp", "remove", "wtlane"],
      },
      fileMcp: {
        kind: "toml-block",
        path: path.join(home, ".codex", "config.toml"),
        manualSnippet: CODEX_WTLANE_MCP_SNIPPET,
      },
      hooksPath: path.join(home, ".codex", "hooks.json"),
    },
    {
      id: "cursor",
      displayName: "Cursor",
      skillTargetDir: path.join(home, ".cursor", "skills", "wtlane"),
      detectDirs: [path.join(home, ".cursor")],
      detectFiles: [],
      fileMcp: {
        kind: "json",
        path: path.join(home, ".cursor", "mcp.json"),
        containerKey: "mcpServers",
        entryKey: "wtlane",
        entryValue: STANDARD_MCP_ENTRY,
        manualSnippet: STANDARD_MCP_SNIPPET,
      },
      hooksPath: path.join(home, ".cursor", "hooks.json"),
    },
    {
      id: "gemini",
      displayName: "Gemini CLI",
      skillTargetDir: path.join(home, ".gemini", "skills", "wtlane"),
      detectDirs: [],
      detectFiles: [path.join(home, ".gemini", "settings.json")],
      detectBinary: "gemini",
      cliMcp: {
        binary: "gemini",
        // Note: Gemini CLI syntax intentionally has NO `--` separator before the command.
        addArgs: ["mcp", "add", "--scope", "user", "wtlane", "wtlane", "mcp"],
        removeArgs: ["mcp", "remove", "--scope", "user", "wtlane"],
      },
      fileMcp: {
        kind: "json",
        path: path.join(home, ".gemini", "settings.json"),
        containerKey: "mcpServers",
        entryKey: "wtlane",
        entryValue: STANDARD_MCP_ENTRY,
        manualSnippet: STANDARD_MCP_SNIPPET,
      },
      hooksPath: path.join(home, ".gemini", "settings.json"),
    },
    {
      id: "antigravity",
      displayName: "Antigravity",
      skillTargetDir: path.join(antigravityBaseDir, "skills", "wtlane"),
      detectDirs: [
        path.join(home, ".gemini", "config"),
        path.join(home, ".gemini", "antigravity-cli"),
      ],
      detectFiles: [],
      fileMcp: {
        kind: "json",
        path: path.join(antigravityBaseDir, "mcp_config.json"),
        containerKey: "mcpServers",
        entryKey: "wtlane",
        entryValue: STANDARD_MCP_ENTRY,
        manualSnippet: STANDARD_MCP_SNIPPET,
      },
      hooksPath: path.join(antigravityBaseDir, "hooks.json"),
    },
    {
      id: "opencode",
      displayName: "OpenCode",
      skillTargetDir: path.join(home, ".config", "opencode", "skills", "wtlane"),
      detectDirs: [path.join(home, ".config", "opencode")],
      detectFiles: [],
      detectBinary: "opencode",
      fileMcp: {
        kind: "json",
        path: path.join(home, ".config", "opencode", "opencode.json"),
        containerKey: "mcp",
        entryKey: "wtlane",
        entryValue: OPENCODE_MCP_ENTRY,
        manualSnippet: OPENCODE_MCP_SNIPPET,
      },
    },
    {
      id: "windsurf",
      displayName: "Windsurf",
      skillTargetDir: path.join(home, ".codeium", "windsurf", "skills", "wtlane"),
      detectDirs: [path.join(home, ".codeium", "windsurf")],
      detectFiles: [],
      fileMcp: {
        kind: "json",
        path: path.join(home, ".codeium", "windsurf", "mcp_config.json"),
        containerKey: "mcpServers",
        entryKey: "wtlane",
        entryValue: STANDARD_MCP_ENTRY,
        manualSnippet: STANDARD_MCP_SNIPPET,
      },
    },
  ];
}

async function pathIsDirectory(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function pathIsFile(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function findBinaryInPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue.trim()) {
    return null;
  }
  const dirs = pathValue.split(path.delimiter).filter((segment) => segment.length > 0);
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter((ext) => ext.length > 0)
      : [""];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      try {
        const info = await stat(candidate);
        if (!info.isFile()) {
          continue;
        }
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Keep searching PATH entries.
      }
    }
  }
  return null;
}

export function createDefaultSetupCliRunner(): SetupCliRunner {
  return {
    async findBinary(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
      return findBinaryInPath(name, env);
    },
    async exec(
      binary: string,
      args: readonly string[],
      env: NodeJS.ProcessEnv,
    ): Promise<CliRunResult> {
      try {
        const { stdout, stderr } = await execFileAsync(binary, [...args], {
          env,
          encoding: "utf8",
          timeout: 15_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        const err = error as NodeJS.ErrnoException & {
          code?: number | string;
          stdout?: string;
          stderr?: string;
        };
        const exitCode = typeof err.code === "number" ? err.code : 1;
        return {
          exitCode,
          stdout: typeof err.stdout === "string" ? err.stdout : "",
          stderr: typeof err.stderr === "string" ? err.stderr : (err.message ?? String(error)),
        };
      }
    },
  };
}

export async function detectAgent(
  spec: AgentSpec,
  env: NodeJS.ProcessEnv,
  cliRunner: SetupCliRunner,
): Promise<AgentDetectionResult> {
  const reasons: string[] = [];

  for (const dir of spec.detectDirs) {
    if (await pathIsDirectory(dir)) {
      reasons.push(`directory ${dir}`);
    }
  }

  for (const file of spec.detectFiles) {
    if (await pathIsFile(file)) {
      reasons.push(`file ${file}`);
    }
  }

  let cliBinaryPath: string | null = null;
  if (spec.detectBinary) {
    cliBinaryPath = await cliRunner.findBinary(spec.detectBinary, env);
    if (cliBinaryPath) {
      reasons.push(`CLI ${cliBinaryPath}`);
    }
  }

  return {
    id: spec.id,
    displayName: spec.displayName,
    detected: reasons.length > 0,
    reason:
      reasons.length > 0 ? `Detected via ${reasons.join(", ")}` : "Not detected on this machine",
    cliBinaryPath,
  };
}
