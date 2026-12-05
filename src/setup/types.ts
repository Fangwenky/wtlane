export const SUPPORTED_AGENT_IDS = [
  "claude",
  "codex",
  "cursor",
  "gemini",
  "antigravity",
  "opencode",
  "windsurf",
] as const;

export type AgentId = (typeof SUPPORTED_AGENT_IDS)[number];

export type SkillInstallMode = "symlink" | "copy";

export type McpInstallMethod = "cli" | "file" | "toml-block";

export type SetupActionStatus =
  | "installed"
  | "updated"
  | "unchanged"
  | "skipped"
  | "removed"
  | "planned"
  | "not_detected"
  | "failed";

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SetupCliRunner {
  /** Resolves an executable on PATH without shell interpolation; returns null if not found. */
  findBinary(name: string, env: NodeJS.ProcessEnv): Promise<string | null>;
  /** Executes a binary with explicit argv (never via shell). */
  exec(binary: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<CliRunResult>;
}

export type SymlinkCreator = (target: string, linkPath: string) => Promise<void>;

export interface SetupOptions {
  readonly agents?: readonly string[];
  readonly skillsOnly?: boolean;
  readonly mcpOnly?: boolean;
  readonly withHooks?: boolean;
  readonly noHooks?: boolean;
  readonly hookMode?: "advise" | "guard" | "enforce";
  readonly dryRun?: boolean;
  readonly status?: boolean;
  readonly uninstall?: boolean;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly configDir?: string;
  readonly bundledSkillPath?: string;
  readonly cliRunner?: SetupCliRunner;
  readonly symlinkFn?: SymlinkCreator;
}

export interface SetupActionItem {
  readonly agent: AgentId | "canonical";
  readonly component: "skill" | "mcp" | "hooks";
  readonly status: SetupActionStatus;
  readonly target: string;
  readonly method?: SkillInstallMode | McpInstallMethod | "file";
  readonly backupPath?: string;
  readonly message: string;
  readonly manualSnippet?: string;
}

export interface ManifestSkillRecord {
  readonly path: string;
  readonly mode: SkillInstallMode;
  readonly canonicalTarget: string;
  readonly installedAt: string;
}

export interface ManifestMcpRecord {
  readonly method: McpInstallMethod;
  readonly target: string;
  readonly keyPath?: readonly string[];
  readonly cliBinary?: string;
  readonly removeArgs?: readonly string[];
  readonly installedAt: string;
}

export interface ManifestHooksRecord {
  readonly path: string;
  readonly events: readonly string[];
  readonly installedAt: string;
}

export interface ManifestAgentEntry {
  readonly skill?: ManifestSkillRecord;
  readonly mcp?: ManifestMcpRecord;
  readonly hooks?: ManifestHooksRecord;
}

export interface SetupManifest {
  readonly version: 1;
  readonly updatedAt: string;
  readonly canonicalSkill?: {
    readonly dir: string;
    readonly file: string;
    readonly sha256: string;
    readonly installedAt: string;
  };
  readonly agents: Partial<Record<AgentId, ManifestAgentEntry>>;
}

export interface AgentDetectionResult {
  readonly id: AgentId;
  readonly displayName: string;
  readonly detected: boolean;
  readonly reason: string;
  readonly cliBinaryPath: string | null;
}

export interface SetupRunResult {
  readonly mode: "install" | "uninstall";
  readonly dryRun: boolean;
  readonly manifestPath: string;
  readonly canonicalSkillPath: string;
  readonly detectedAgents: readonly AgentDetectionResult[];
  readonly actions: readonly SetupActionItem[];
  readonly backups: readonly string[];
  readonly warnings: readonly string[];
  readonly restartHint?: string;
}

export interface AgentStatusEntry {
  readonly id: AgentId;
  readonly displayName: string;
  readonly detected: boolean;
  readonly detectionReason: string;
  readonly cliAvailable: boolean;
  readonly skill: {
    readonly status: "installed" | "out_of_sync" | "not_installed";
    readonly mode?: SkillInstallMode;
    readonly path: string;
  };
  readonly mcp: {
    readonly status: "installed" | "not_installed" | "user_managed" | "unknown";
    readonly method?: McpInstallMethod;
    readonly target: string;
  };
  readonly hooks: {
    readonly supported: boolean;
    readonly status: "installed" | "not_installed" | "not_supported";
    readonly path?: string;
  };
}

export interface SetupStatusResult {
  readonly wtlaneInPath: boolean;
  readonly wtlanePath: string | null;
  readonly manifestPath: string;
  readonly manifestExists: boolean;
  readonly canonicalSkill: {
    readonly path: string;
    readonly exists: boolean;
    readonly inSync: boolean;
  };
  readonly agents: readonly AgentStatusEntry[];
  readonly warnings: readonly string[];
}
