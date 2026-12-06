import { Command } from "commander";
import pkg from "../../package.json" with { type: "json" };
import {
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  HOOK_MODES,
  type HookMode,
  PROXY_TLS_MODES,
  type ProxyTlsMode,
} from "../config/constants.js";
import type { ProxyConfig } from "../config/schema.js";
import type { GhPrMetadataFetcher } from "../core/pr.js";
import type { ResourceMetadata } from "../core/registry-schema.js";
import type { WorktreeInfo } from "../core/worktree.js";
import type { ProxyContext } from "../proxy/types.js";
import type { SetupCliRunner } from "../setup/types.js";
import type { OpenBrowserResult } from "../ui/open-browser.js";
import { renderTopLevelHelp } from "./help.js";
import {
  CliError,
  classifyCliError,
  createErrorEnvelope,
  createSuccessEnvelope,
  formatJsonEnvelope,
  type JsonWorkspaceInfo,
} from "./output.js";
import type { PickerStdinLike } from "./picker.js";
import type { SelfHealDecision } from "./self-heal.js";

const DEFAULT_TOP_INTERVAL_MS = 1_000;

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_NOT_IMPLEMENTED = 2;

export interface SubcommandDefinition {
  readonly name: string;
  readonly description: string;
}

export const CLI_SUBCOMMANDS: readonly SubcommandDefinition[] = [
  {
    name: "init",
    description: "Initialize a wtlane.toml configuration in the current repository",
  },
  {
    name: "up",
    description:
      "Provision isolated ports, state resources, env files, and routes for this worktree",
  },
  {
    name: "down",
    description: "Tear down isolated state resources and release ports for this worktree",
  },
  {
    name: "status",
    description: "Show active workspaces, allocated ports, resources, and proxy routes",
  },
  {
    name: "env",
    description: "Render or inspect the isolated environment variables for this worktree",
  },
  {
    name: "exec",
    description: "Run a command with this worktree's isolated environment injected",
  },
  {
    name: "proxy",
    description: "Manage the local HTTP/WS reverse proxy (portless or built-in on port 1355)",
  },
  {
    name: "gc",
    description: "Garbage-collect orphaned resources from deleted git worktrees",
  },
  {
    name: "doctor",
    description: "Diagnose local toolchain, state backends, registry, and proxy health",
  },
  {
    name: "mcp",
    description: "Start the read-only MCP stdio server for AI coding agents",
  },
  {
    name: "config",
    description: "Inspect effective resolved configuration, source layer, and artifact storage",
  },
  {
    name: "setup",
    description:
      "Detect installed AI coding agents and configure global wtlane Skill, MCP, and tiered guard hooks",
  },
  {
    name: "hook",
    description: "Run lightweight deterministic hooks for AI coding agents",
  },
  {
    name: "wt",
    description: "Create or remove git worktrees with automatic wtlane up / down lifecycle",
  },
  {
    name: "top",
    description:
      "Live terminal control tower for active worktree lanes, port health, and proxy traffic",
  },
  {
    name: "ui",
    description:
      "Launch or stop the local web Control Tower dashboard (builtin proxy, portless alias, or standalone loopback)",
  },
  {
    name: "trust",
    description:
      "Approve, inspect, or revoke repository hook/script trust fingerprints in trust.json",
  },
  {
    name: "bootstrap",
    description:
      "Hydrate a linked worktree with .worktreeinclude files, CoW node_modules, and trusted post_create hook",
  },
  {
    name: "ps",
    description:
      "List managed background/foreground processes and unmanaged listening ports across worktree lanes",
  },
  {
    name: "logs",
    description:
      "Read or follow redacted rotating logs captured from managed processes in this worktree",
  },
  {
    name: "go",
    description: "Create or switch to an isolated lane, run up, and optionally launch a command",
  },
  {
    name: "pr",
    description: "Launch or tear down an isolated preview lane for a GitHub pull request",
  },
  {
    name: "snap",
    description: "Snapshot or roll back the lane's isolated database (SQLite and PostgreSQL)",
  },
  {
    name: "shell-init",
    description: "Emit zero-eval shell integration for automatic lane cd and prompt badge",
  },
] as const;

export const UNIMPLEMENTED_SUBCOMMANDS: readonly string[] = [] as const;

export interface CreateProgramOptions {
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  onExitCode?: (code: number) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  homeDir?: string;
  isTTY?: boolean;
  stdin?: PickerStdinLike;
  setupCliRunner?: SetupCliRunner;
  hookStdin?: string;
  openBrowserFn?: (url: string) => Promise<OpenBrowserResult>;
  selfHealPromptFn?: (promptText: string) => Promise<SelfHealDecision>;
  ghFetcher?: GhPrMetadataFetcher;
}

function toWorkspaceInfo(worktree: WorktreeInfo | null, slug?: string): JsonWorkspaceInfo | null {
  if (!worktree) {
    return null;
  }
  return {
    workspace_id: worktree.workspaceId,
    slug: slug ?? worktree.baseSlug,
    path: worktree.path,
    is_primary: worktree.isPrimary,
    branch: worktree.branch ?? worktree.shortHead ?? undefined,
  };
}

function formatResourceSummary(name: string, meta: ResourceMetadata): string {
  const kind = meta.kind ?? meta.driver ?? "unknown";
  if (kind === "postgres") {
    const target = meta.schema
      ? `${meta.database ?? ""}/${meta.schema}`
      : (meta.database ?? meta.name ?? "");
    const endpoint = meta.host && meta.port ? `@${meta.host}:${meta.port}` : "";
    return `${name}=postgres:${target}${endpoint}`;
  }
  if (kind === "sqlite") {
    return `${name}=sqlite:${meta.path ?? meta.name ?? ""}`;
  }
  if (kind === "redis") {
    const db = meta.db ?? meta.db_index;
    const endpoint = meta.host && meta.port ? `${meta.host}:${meta.port}` : "redis";
    return `${name}=redis:${endpoint}/db${db ?? "?"}`;
  }
  return `${name}=${kind}:${meta.project_name ?? meta.name ?? ""}`;
}

function formatResourcesList(resources: Readonly<Record<string, ResourceMetadata>>): string {
  return Object.entries(resources)
    .map(([name, meta]) => formatResourceSummary(name, meta))
    .join(", ");
}

function formatUptimeSeconds(startedAtIso: string): string {
  const startedMs = Date.parse(startedAtIso);
  if (Number.isNaN(startedMs)) {
    return "-";
  }
  const secs = Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
  if (secs < 60) {
    return `${secs}s`;
  }
  const mins = Math.floor(secs / 60);
  if (mins < 60) {
    return `${mins}m${secs % 60}s`;
  }
  const hours = Math.floor(mins / 60);
  return `${hours}h${mins % 60}m`;
}

async function tryLoadProxyConfigFromDir(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ProxyConfig> {
  const defaultProxy: ProxyConfig = {
    mode: DEFAULT_PROXY_MODE,
    port: DEFAULT_PROXY_PORT,
    domain: DEFAULT_PROXY_DOMAIN,
  };
  try {
    const [{ detectWorktree }, { resolveEffectiveConfig }] = await Promise.all([
      import("../core/worktree.js"),
      import("../config/resolver.js"),
    ]);
    const wt = await detectWorktree(cwd);
    const resolved = await resolveEffectiveConfig(wt, { env });
    return resolved.config.proxy;
  } catch {
    try {
      const [{ loadGlobalConfig }, { resolveGlobalConfigPath }] = await Promise.all([
        import("../config/global-schema.js"),
        import("../utils/xdg.js"),
      ]);
      const global = await loadGlobalConfig(resolveGlobalConfigPath({ env }));
      return global.config.proxy;
    } catch {
      return defaultProxy;
    }
  }
}

function parsePositiveIntOption(raw: string, flagName: string, max?: number): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `Invalid ${flagName} value "${raw}": expected a positive integer`,
    );
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(value) || value < 1 || (max !== undefined && value > max)) {
    const boundMsg = max !== undefined ? `between 1 and ${max}` : ">= 1";
    throw new CliError(
      "INVALID_ARGUMENT",
      `Invalid ${flagName} value "${raw}": expected an integer ${boundMsg}`,
    );
  }
  return value;
}

export function createProgram(options: CreateProgramOptions = {}): Command {
  const writeStdout = options.stdout ?? ((msg: string) => process.stdout.write(msg));
  const writeStderr = options.stderr ?? ((msg: string) => process.stderr.write(msg));
  const setExitCode =
    options.onExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  const baseCwd = options.cwd ?? process.cwd();
  const baseEnv = options.env ?? process.env;
  const registryOpts = {
    env: baseEnv,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  };

  const emitWarnings = (warnings: readonly string[]): void => {
    for (const warning of warnings) {
      writeStderr(`${warning}\n`);
    }
  };

  const resolveAutoInjectPortEnabled = async (
    portInjectFlag: boolean | undefined,
  ): Promise<boolean> => {
    if (portInjectFlag === false) {
      return false;
    }
    try {
      const [{ loadGlobalConfig }, { resolveGlobalConfigPath }] = await Promise.all([
        import("../config/global-schema.js"),
        import("../utils/xdg.js"),
      ]);
      const loadedGlobal = await loadGlobalConfig(
        resolveGlobalConfigPath({
          env: baseEnv,
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        }),
      );
      return loadedGlobal.config.exec?.auto_inject_port !== false;
    } catch {
      return true;
    }
  };

  const handleCommandError = (
    commandName: string,
    asJson: boolean,
    error: unknown,
    workspace: JsonWorkspaceInfo | null = null,
  ): void => {
    const classified = classifyCliError(error);
    if (asJson) {
      const envelope = createErrorEnvelope(commandName, workspace, {
        code: classified.code,
        message: classified.message,
        ...(classified.details !== undefined ? { details: classified.details } : {}),
      });
      writeStdout(formatJsonEnvelope(envelope));
    } else {
      writeStderr(`wtlane ${commandName}: ${classified.message}\n`);
    }
    setExitCode(classified.exitCode);
  };

  const program = new Command();
  let capturedGoExecTokens: string[] | null = null;

  program
    .name("wtlane")
    .description(
      "Declarative runtime resource, port, database & Docker Compose isolation orchestrator for parallel git worktrees",
    )
    .version(pkg.version, "-V, --version", "Output the current wtlane version")
    .option("--all", "With --help, show all plumbing commands")
    .enablePositionalOptions()
    .configureOutput({
      writeOut: writeStdout,
      writeErr: writeStderr,
    });

  program.helpInformation = () =>
    renderTopLevelHelp({
      all: Boolean(program.opts().all),
      env: baseEnv,
      isTTY: options.isTTY,
    });

  const getSubcommandDescription = (name: string): string =>
    CLI_SUBCOMMANDS.find((sub) => sub.name === name)?.description ?? "";

  // 1. init
  program
    .command("init")
    .description(getSubcommandDescription("init"))
    .option(
      "--global",
      "Write a zero-pollution sidecar config to $WTLANE_CONFIG_DIR/repos/<repoKey>.toml",
    )
    .option(
      "--auto-isolate",
      "Auto-detect Postgres, SQLite, and Redis env signals and write active [state.*] isolation blocks (env var names only, never plaintext credentials)",
    )
    .option("--with-wt", "Output Worktrunk (.config/wt.toml) hook snippet")
    .option(
      "--with-claude",
      "Opt-in: non-destructively merge Claude Code WorktreeCreate/WorktreeRemove hooks into .claude/settings.local.json",
    )
    .option(
      "--with-cursor",
      "Opt-in: non-destructively merge wtlane setup command into .cursor/worktrees.json",
    )
    .option("--force", "Overwrite an existing configuration file")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        global?: boolean;
        autoIsolate?: boolean;
        withWt?: boolean;
        withClaude?: boolean;
        withCursor?: boolean;
        force?: boolean;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runInit } = await import("../core/orchestrator.js");
          const result = await runInit({
            cwd: baseCwd,
            global: Boolean(cmdOpts.global),
            autoIsolate: Boolean(cmdOpts.autoIsolate),
            force: Boolean(cmdOpts.force),
            withWt: Boolean(cmdOpts.withWt),
            withClaude: Boolean(cmdOpts.withClaude),
            withCursor: Boolean(cmdOpts.withCursor),
            env: baseEnv,
          });

          if (result.detected.warnings?.length) {
            emitWarnings(result.detected.warnings);
          }

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "init",
              null,
              {
                config_path: result.configPath,
                config_source: result.configSource,
                artifact_storage: result.artifactStorage,
                ...(result.repoKey ? { repo_key: result.repoKey } : {}),
                config_action: result.configAction,
                overwritten: result.overwritten,
                auto_isolated: result.autoIsolated,
                isolated_states: result.isolatedStates.map((s) => ({
                  name: s.stateName,
                  driver: s.driver,
                  strategy: s.strategy,
                  ...(s.urlEnv ? { url_env: s.urlEnv } : {}),
                  ...(s.source ? { source: s.source } : {}),
                })),
                detected: {
                  project_name: result.detected.projectName,
                  has_package_json: result.detected.hasPackageJson,
                  has_env_example: result.detected.hasEnvExample,
                  compose_file: result.detected.composeFile,
                  services: result.detected.detectedServices,
                },
                gitignore_suggestions: result.gitignoreSuggestions,
                wt_hooks: result.wtHooksSnippet,
                ...(result.claudeWorktreeHooks
                  ? { claude_worktree_hooks: result.claudeWorktreeHooks }
                  : {}),
                ...(result.cursorWorktrees ? { cursor_worktrees: result.cursorWorktrees } : {}),
              },
              result.detected.warnings ?? [],
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            const verb =
              result.configAction === "unchanged"
                ? "Kept existing"
                : result.overwritten
                  ? "Overwrote"
                  : "Created";
            const wroteRepoBridge = Boolean(
              (result.claudeWorktreeHooks && result.claudeWorktreeHooks.status !== "unchanged") ||
                (result.cursorWorktrees && result.cursorWorktrees.status !== "unchanged"),
            );
            if (result.configSource === "sidecar") {
              writeStdout(
                `${verb} sidecar config ${result.configPath} (repo_key: ${result.repoKey}, project: ${result.detected.projectName})\n`,
              );
              if (wroteRepoBridge) {
                writeStdout(
                  'Sidecar config mode (artifact_storage="state-dir", env.output_mode="none"); opt-in worktree bridge file(s) were written to the repository.\n',
                );
              } else {
                writeStdout(
                  'Zero-pollution mode: no files were written to the repository worktree (artifact_storage="state-dir", env.output_mode="none").\n',
                );
              }
            } else {
              writeStdout(
                `${verb} ${result.configPath} (project: ${result.detected.projectName})\n`,
              );
              if (result.configAction !== "unchanged") {
                writeStdout(
                  `Recommended .gitignore entries: ${result.gitignoreSuggestions.join(", ")}\n`,
                );
              }
            }
            if (result.autoIsolated) {
              if (result.isolatedStates.length > 0) {
                const summary = result.isolatedStates
                  .map((s) => {
                    const detail = s.urlEnv
                      ? `${s.driver}/${s.strategy} via ${s.urlEnv}`
                      : `${s.driver}/${s.strategy}`;
                    return `${s.stateName} (${detail})`;
                  })
                  .join(", ");
                writeStdout(`Auto-isolated state drivers: ${summary}\n`);
              } else {
                writeStdout(
                  "Auto-isolate: no Postgres, SQLite, or Redis signals detected in .env/.env.local or project files.\n",
                );
              }
            }
            if (result.claudeWorktreeHooks) {
              writeStdout(`${result.claudeWorktreeHooks.message}\n`);
            }
            if (result.cursorWorktrees) {
              writeStdout(`${result.cursorWorktrees.message}\n`);
            }
            if (result.wtHooksSnippet) {
              writeStdout(`\nWorktrunk (.config/wt.toml) hooks:\n${result.wtHooksSnippet}\n`);
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("init", asJson, error);
        }
      },
    );

  // 2. up
  program
    .command("up")
    .description(getSubcommandDescription("up"))
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--reset-state", "Destroy and re-provision isolated state resources for this worktree")
    .option(
      "--no-proxy",
      "Skip starting/registering proxy routes and fall back to http://127.0.0.1:<port>",
    )
    .option(
      "--force-terminate",
      "Allow terminating active connections on PostgreSQL template database when error 55006 occurs",
    )
    .option(
      "--unsafe-allow-primary-state",
      "Allow writing env even if linked worktree points to primary database state",
    )
    .option("--skip-bootstrap", "Skip automatic worktree bootstrap (files, CoW deps, and hooks)")
    .option(
      "--non-interactive",
      "Run without interactive prompts (ideal for agent/editor worktree hooks)",
    )
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        worktree?: string;
        config?: string;
        resetState?: boolean;
        proxy?: boolean;
        forceTerminate?: boolean;
        unsafeAllowPrimaryState?: boolean;
        skipBootstrap?: boolean;
        nonInteractive?: boolean;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runUpWithPrimaryDbSelfHeal } = await import("./self-heal.js");
          const result = await runUpWithPrimaryDbSelfHeal(
            {
              worktreePath: cmdOpts.worktree ?? baseCwd,
              configPath: cmdOpts.config,
              registry: registryOpts,
              env: baseEnv,
              resetState: Boolean(cmdOpts.resetState),
              noProxy: cmdOpts.proxy === false,
              forceTerminate: Boolean(cmdOpts.forceTerminate),
              unsafeAllowPrimaryState: Boolean(cmdOpts.unsafeAllowPrimaryState),
              skipBootstrap: Boolean(cmdOpts.skipBootstrap),
              nonInteractive: Boolean(cmdOpts.nonInteractive),
            },
            {
              isTTY: options.isTTY,
              nonInteractive: Boolean(cmdOpts.nonInteractive),
              asJson,
              env: baseEnv,
              ...(options.stdin ? { stdin: options.stdin } : {}),
              writeStderr,
              ...(options.selfHealPromptFn ? { promptFn: options.selfHealPromptFn } : {}),
            },
          );

          emitWarnings(result.warnings);
          const workspace = toWorkspaceInfo(result.worktree, result.slug);

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "up",
              workspace,
              {
                config_source: result.configSource,
                config_path: result.configPath,
                artifact_storage: result.artifactStorage,
                slot: result.slot,
                reused_slot: result.reusedSlot,
                ports: result.ports,
                resources: result.resources,
                routes: result.routes,
                proxy_backend: result.proxyBackend,
                proxy_protocol: result.proxyProtocol,
                proxy_port: result.proxyPort,
                ...(result.proxyFallbackReason
                  ? { proxy_fallback_reason: result.proxyFallbackReason }
                  : {}),
                aliases: result.aliases,
                output_mode: result.delivery.outputMode,
                env_file: result.delivery.targetPath,
                ...(result.lifecycleCommands?.length
                  ? {
                      lifecycle_commands: result.lifecycleCommands.map((cmd) => ({
                        state: cmd.stateName,
                        driver: cmd.driver,
                        step: cmd.step,
                        command: cmd.command,
                        duration_ms: cmd.durationMs,
                      })),
                    }
                  : {}),
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            writeStdout(
              `Workspace "${result.slug}" is up (slot ${result.slot}, ${result.worktree.path})\n`,
            );
            const portEntries = Object.entries(result.ports);
            if (portEntries.length > 0) {
              writeStdout(`  Ports: ${portEntries.map(([k, v]) => `${k}=${v}`).join(", ")}\n`);
            }
            const resourceSummary = formatResourcesList(result.resources);
            if (resourceSummary) {
              writeStdout(`  State: ${resourceSummary}\n`);
            }
            if (result.lifecycleCommands?.length) {
              const cmdSummary = result.lifecycleCommands
                .map((cmd) => `${cmd.stateName}.${cmd.step} (${cmd.durationMs}ms)`)
                .join(", ");
              writeStdout(`  Hooks: ${cmdSummary}\n`);
            }
            const routeEntries = Object.entries(result.routes);
            if (routeEntries.length > 0) {
              writeStdout(
                `  Routes (${result.proxyBackend}): ${routeEntries.map(([k, r]) => `${k}=${r.url}`).join(", ")}\n`,
              );
            }
            if (result.delivery.targetPath) {
              writeStdout(`  Env (${result.delivery.outputMode}): ${result.delivery.targetPath}\n`);
            } else {
              writeStdout("  Env (none): in-memory only\n");
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("up", asJson, error);
        }
      },
    );

  // 3. down
  program
    .command("down")
    .description(getSubcommandDescription("down"))
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option(
      "--keep-state",
      "Keep isolated state resources intact while cleaning env files and releasing ports",
    )
    .option(
      "--volumes",
      "Also remove project-scoped Docker Compose named volumes (-v; never removes external volumes)",
    )
    .option(
      "--stop-timeout <ms>",
      "Graceful SIGTERM-to-SIGKILL timeout in milliseconds for managed processes (default: 5000)",
    )
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        worktree?: string;
        config?: string;
        keepState?: boolean;
        volumes?: boolean;
        stopTimeout?: string;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runDown } = await import("../core/orchestrator.js");
          const stopTimeoutMs =
            cmdOpts.stopTimeout !== undefined
              ? parsePositiveIntOption(cmdOpts.stopTimeout, "--stop-timeout")
              : undefined;
          const result = await runDown({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            registry: registryOpts,
            env: baseEnv,
            keepState: Boolean(cmdOpts.keepState),
            volumes: Boolean(cmdOpts.volumes),
            ...(stopTimeoutMs !== undefined ? { stopTimeoutMs } : {}),
          });

          emitWarnings(result.warnings);
          const workspace = toWorkspaceInfo(result.worktree);

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "down",
              workspace,
              {
                removed: result.removed,
                keep_state: result.keepState,
                workspace_state: result.workspaceState,
                released_slot: result.releasedSlot,
                released_ports: result.releasedPorts,
                stopped_procs: result.stoppedProcs,
                torn_down_resources: result.tornDownResources,
                kept_resources: result.keptResources,
                env_cleaned: result.cleanup.cleaned,
                env_file: result.cleanup.targetPath,
                output_mode: result.cleanup.outputMode,
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else if (result.removed) {
            const slotNote =
              result.releasedSlot !== null
                ? `released slot ${result.releasedSlot}`
                : "ports already released";
            const actionLabel =
              result.workspaceState === "stopped" ? "stopped (state kept)" : "torn down";
            writeStdout(`Workspace "${result.worktree.baseSlug}" ${actionLabel} (${slotNote})\n`);
            if (result.stoppedProcs.length > 0) {
              const procSummary = result.stoppedProcs
                .map((p) => `${p.proc_id.slice(0, 8)}(pid=${p.pid},${p.status})`)
                .join(", ");
              writeStdout(`  Stopped procs: ${procSummary}\n`);
            }
            const tornDownSummary = formatResourcesList(result.tornDownResources);
            if (tornDownSummary) {
              writeStdout(`  Destroyed state: ${tornDownSummary}\n`);
            }
            const keptSummary = formatResourcesList(result.keptResources);
            if (keptSummary) {
              writeStdout(`  Kept state (--keep-state): ${keptSummary}\n`);
            }
            if (result.cleanup.cleaned && result.cleanup.targetPath) {
              writeStdout(
                `  Cleaned env (${result.cleanup.outputMode}): ${result.cleanup.targetPath}\n`,
              );
            }
          } else if (result.workspaceState === "stopped") {
            writeStdout(
              `Workspace "${result.worktree.baseSlug}" is already stopped with kept state resources (run "wtlane down" without --keep-state to destroy them)\n`,
            );
          } else {
            writeStdout(
              `Workspace "${result.worktree.baseSlug}" is not registered (nothing to remove)\n`,
            );
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("down", asJson, error);
        }
      },
    );

  // 4. status
  program
    .command("status")
    .description(getSubcommandDescription("status"))
    .option("--all", "List registered worktrees across all repositories on this machine")
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: { all?: boolean; worktree?: string; config?: string; json?: boolean }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runStatus } = await import("../core/orchestrator.js");
          const result = await runStatus({
            all: Boolean(cmdOpts.all),
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            registry: registryOpts,
            env: baseEnv,
          });

          const currentEntry = result.workspaces.find((w) => w.is_current);
          const workspace = toWorkspaceInfo(result.currentWorktree, currentEntry?.slug);

          if (asJson) {
            const envelope = createSuccessEnvelope("status", workspace, {
              scope: result.scope,
              config_source: result.configSource,
              artifact_storage: result.artifactStorage,
              workspaces: result.workspaces,
            });
            writeStdout(formatJsonEnvelope(envelope));
          } else if (result.workspaces.length === 0) {
            if (result.configSource && result.artifactStorage) {
              writeStdout(
                `Config: ${result.configSource} (artifact_storage: ${result.artifactStorage})\n`,
              );
            }
            writeStdout(
              result.scope === "all"
                ? "No workspaces registered.\n"
                : 'No workspaces registered for this repository. Run "wtlane up" to initialize one.\n',
            );
          } else {
            if (result.configSource && result.artifactStorage) {
              writeStdout(
                `Config: ${result.configSource} (artifact_storage: ${result.artifactStorage})\n`,
              );
            }
            for (const ws of result.workspaces) {
              const marker = ws.is_current ? "*" : " ";
              const portSummary = Object.entries(ws.ports)
                .map(([k, v]) => `${k}:${v}`)
                .join(", ");
              const resourceSummary = formatResourcesList(ws.resources);
              const routeSummary = Object.entries(ws.routes)
                .map(([k, r]) => `${k}=${r.url}`)
                .join(", ");
              writeStdout(`${marker} ${ws.slug} [${ws.health}] slot=${ws.slot} ${ws.path}\n`);
              if (ws.config_source || ws.artifact_storage) {
                writeStdout(
                  `    config: source=${ws.config_source ?? "unknown"}, artifacts=${ws.artifact_storage ?? "unknown"}\n`,
                );
              }
              if (portSummary) {
                writeStdout(`    ports:  ${portSummary}\n`);
              }
              if (resourceSummary) {
                writeStdout(`    state:  ${resourceSummary}\n`);
              }
              if (routeSummary) {
                writeStdout(`    routes (${ws.proxy_backend}): ${routeSummary}\n`);
              }
              if (ws.proxy_fallback_reason) {
                writeStdout(
                  `    proxy:  fallback to ${ws.proxy_backend} (${ws.proxy_fallback_reason})\n`,
                );
              }
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("status", asJson, error);
        }
      },
    );

  // 5. env
  program
    .command("env")
    .description(getSubcommandDescription("env"))
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--shell <format>", "Output format: bash, zsh, fish, dotenv, json", "bash")
    .option(
      "--unsafe-allow-primary-state",
      "Allow emitting env even if linked worktree points to primary database state",
    )
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        worktree?: string;
        config?: string;
        shell?: string;
        unsafeAllowPrimaryState?: boolean;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const [{ ENV_SHELL_FORMATS, formatEnvForShell }, { runEnv }] = await Promise.all([
            import("../config/env-renderer.js"),
            import("../core/orchestrator.js"),
          ]);
          const shellFormat = cmdOpts.shell ?? "bash";
          if (!(ENV_SHELL_FORMATS as readonly string[]).includes(shellFormat)) {
            throw new CliError(
              "INVALID_ARGUMENT",
              `Invalid --shell format "${shellFormat}". Expected one of: ${ENV_SHELL_FORMATS.join(", ")}`,
            );
          }

          const result = await runEnv({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            registry: registryOpts,
            env: baseEnv,
            unsafeAllowPrimaryState: Boolean(cmdOpts.unsafeAllowPrimaryState),
          });

          emitWarnings(result.warnings);
          const workspace = toWorkspaceInfo(result.worktree, result.slug);

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "env",
              workspace,
              {
                config_source: result.configSource,
                artifact_storage: result.artifactStorage,
                format: shellFormat,
                registered: result.registered,
                slot: result.slot,
                ports: result.ports,
                env: result.rendered.mergedVars,
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            writeStdout(
              formatEnvForShell(
                result.rendered.mergedVars,
                shellFormat as (typeof ENV_SHELL_FORMATS)[number],
              ),
            );
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("env", asJson, error);
        }
      },
    );

  // 6. exec (with `run` alias)
  program
    .command("exec")
    .alias("run")
    .description(getSubcommandDescription("exec"))
    .passThroughOptions()
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--no-auto-up", "Fail if the worktree has not been initialized with wtlane up")
    .option("--no-auto-snap", "Skip automatic pre-migration database snapshot")
    .option("--no-port-inject", "Disable automatic framework port argument/env passthrough")
    .option("--service <name>", "Target port service name for framework port passthrough")
    .option("--non-interactive", "Disable interactive prompts (strictly fail-closed on DB fuse)")
    .option(
      "--unsafe-allow-primary-state",
      "Allow executing even if linked worktree points to primary database state",
    )
    .option(
      "-i, --interactive",
      "Run in native TTY passthrough mode (detached=false, stdio=inherit; no log capture)",
    )
    .option(
      "--managed",
      "Force managed PGID mode with redacted rotating log capture even for interactive commands",
    )
    .option(
      "--daemon",
      "Run detached in the background with redacted rotating log capture and exit immediately",
    )
    .option(
      "--stop-timeout <ms>",
      "Graceful SIGTERM-to-SIGKILL timeout in milliseconds (default: 5000)",
    )
    .option("--json", "Output machine-readable JSON envelope (primarily for --daemon mode)")
    .argument("[cmd...]", "Command and arguments to execute (use `-- <cmd...>` to pass flags)")
    .action(
      async (
        cmdArgs: string[],
        cmdOpts: {
          worktree?: string;
          config?: string;
          autoUp?: boolean;
          autoSnap?: boolean;
          portInject?: boolean;
          service?: string;
          nonInteractive?: boolean;
          unsafeAllowPrimaryState?: boolean;
          interactive?: boolean;
          managed?: boolean;
          daemon?: boolean;
          stopTimeout?: string;
          json?: boolean;
        },
      ) => {
        const asJson = Boolean(cmdOpts.json && cmdOpts.daemon);
        try {
          if (!cmdArgs || cmdArgs.length === 0) {
            throw new CliError(
              "INVALID_ARGUMENT",
              "Missing command to execute. Usage: wtlane exec [options] -- <cmd...>",
            );
          }

          const [command, ...args] = cmdArgs;
          if (!command) {
            throw new CliError("INVALID_ARGUMENT", "Missing command to execute.");
          }

          const stopTimeoutMs =
            cmdOpts.stopTimeout !== undefined
              ? parsePositiveIntOption(cmdOpts.stopTimeout, "--stop-timeout")
              : undefined;

          const [
            { prepareExecContext },
            {
              resolveExecMode,
              runInteractivePassthroughProcess,
              runManagedForegroundProcess,
              startManagedDaemonProcess,
            },
            { applyFrameworkPortPassthrough },
            { runUpWithPrimaryDbSelfHeal },
          ] = await Promise.all([
            import("../core/orchestrator.js"),
            import("../core/process-manager.js"),
            import("../core/framework-port.js"),
            import("./self-heal.js"),
          ]);

          const execMode = resolveExecMode({
            command,
            args,
            interactive: Boolean(cmdOpts.interactive),
            managed: Boolean(cmdOpts.managed),
            daemon: Boolean(cmdOpts.daemon),
            stdinIsTTY: options.isTTY ?? Boolean(process.stdin.isTTY),
            stdoutIsTTY: options.isTTY ?? Boolean(process.stdout.isTTY),
          });

          const prepared = await prepareExecContext({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            registry: registryOpts,
            env: baseEnv,
            autoUp: cmdOpts.autoUp !== false,
            unsafeAllowPrimaryState: Boolean(cmdOpts.unsafeAllowPrimaryState),
            upRunner: (upOpts) =>
              runUpWithPrimaryDbSelfHeal(upOpts, {
                isTTY: options.isTTY,
                nonInteractive: Boolean(cmdOpts.nonInteractive),
                asJson: Boolean(cmdOpts.json),
                env: baseEnv,
                ...(options.stdin ? { stdin: options.stdin } : {}),
                writeStderr,
                ...(options.selfHealPromptFn ? { promptFn: options.selfHealPromptFn } : {}),
              }),
          });

          emitWarnings(prepared.warnings);

          // Automatic rolling pre-migration snapshot on linked worktrees when running
          // a recognized database migration/seed command (configurable via `[snapshots]`).
          if (!prepared.worktree.isPrimary && cmdOpts.autoSnap !== false) {
            try {
              const [
                { matchRiskyUnwrappedCommand },
                { readRegistry },
                { resolveSnapshotSettings, saveLaneSnapshot },
              ] = await Promise.all([
                import("../hooks/matcher.js"),
                import("../core/registry.js"),
                import("../core/snapshot.js"),
              ]);
              const migrationMatch = matchRiskyUnwrappedCommand([command, ...args].join(" "));
              if (migrationMatch.matched && migrationMatch.category === "db-migration") {
                const reg = await readRegistry(registryOpts);
                const wsEntry = reg.workspaces[prepared.worktree.workspaceId];
                const hasDbState =
                  wsEntry !== undefined &&
                  Object.values(wsEntry.resources).some(
                    (r) => (r.kind ?? r.driver) === "sqlite" || (r.kind ?? r.driver) === "postgres",
                  );
                if (
                  hasDbState &&
                  resolveSnapshotSettings(prepared.config).autoSnapshotBeforeMigrate
                ) {
                  const snapRes = await saveLaneSnapshot({
                    worktreePath: prepared.worktree.path,
                    configPath: cmdOpts.config,
                    homeDir: options.homeDir,
                    registry: registryOpts,
                    env: baseEnv,
                    kind: "auto",
                    trigger: "pre_migrate",
                    force: false,
                  });
                  if (!cmdOpts.json) {
                    const [{ formatSnapMicroReceipt }, { isColorEnabled }] = await Promise.all([
                      import("./receipts.js"),
                      import("./self-heal.js"),
                    ]);
                    const color = isColorEnabled({
                      isTTY: options.isTTY ?? Boolean(process.stderr.isTTY),
                      env: baseEnv,
                    });
                    if (snapRes.pgOver500MbSkip && snapRes.skipped) {
                      writeStderr(
                        formatSnapMicroReceipt({
                          skippedOver500Mb: true,
                          dbName: snapRes.skippedDbName,
                          sizeMb: snapRes.skippedSizeMb,
                          limitMb: snapRes.limitMb,
                          color,
                        }),
                      );
                    } else if (snapRes.snapshot) {
                      writeStderr(
                        formatSnapMicroReceipt({
                          name: snapRes.snapshot.name,
                          durationMs: snapRes.durationMs,
                          color,
                        }),
                      );
                    }
                  }
                }
              }
            } catch {
              // Best-effort auto-snapshot: never block user migration command execution.
            }
          }

          const execCwd = cmdOpts.worktree ? prepared.worktree.path : baseCwd;
          const autoInjectEnabled = await resolveAutoInjectPortEnabled(cmdOpts.portInject);

          const portPass = await applyFrameworkPortPassthrough({
            command,
            args,
            ports: prepared.ports,
            ...(cmdOpts.service ? { serviceName: cmdOpts.service } : {}),
            existingEnv: prepared.childEnv,
            cwd: execCwd,
            enabled: autoInjectEnabled,
          });
          const effectiveArgs = [...portPass.args];
          const effectiveChildEnv: Record<string, string> = {
            ...prepared.childEnv,
            ...portPass.extraEnv,
          };

          if (execMode === "managed_daemon") {
            const started = await startManagedDaemonProcess({
              workspaceId: prepared.worktree.workspaceId,
              command,
              args: effectiveArgs,
              cwd: execCwd,
              env: effectiveChildEnv,
              hostEnv: baseEnv,
              stateOptions: registryOpts,
            });
            const workspace = toWorkspaceInfo(prepared.worktree, prepared.slug);
            if (cmdOpts.json) {
              const envelope = createSuccessEnvelope(
                "exec",
                workspace,
                {
                  mode: started.mode,
                  proc_id: started.procId,
                  pid: started.pid,
                  pgid: started.pgid,
                  log_path: started.logPath,
                  command_display: started.commandDisplay,
                  started_at: started.startedAt,
                },
                prepared.warnings,
              );
              writeStdout(formatJsonEnvelope(envelope));
            } else {
              writeStdout(
                `Started daemon proc_id=${started.procId} pid=${started.pid} pgid=${started.pgid} log=${started.logPath}\n`,
              );
            }
            setExitCode(EXIT_OK);
            return;
          }

          if (execMode === "interactive") {
            const childExitCode = await runInteractivePassthroughProcess({
              command,
              args: effectiveArgs,
              cwd: execCwd,
              env: effectiveChildEnv,
              writeStderr,
            });
            setExitCode(childExitCode);
            return;
          }

          const managedRes = await runManagedForegroundProcess({
            workspaceId: prepared.worktree.workspaceId,
            command,
            args: effectiveArgs,
            cwd: execCwd,
            env: effectiveChildEnv,
            stateOptions: registryOpts,
            ...(stopTimeoutMs !== undefined ? { stopTimeoutMs } : {}),
            writeStdout: (chunk) => {
              if (options.stdout) {
                options.stdout(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
              } else {
                process.stdout.write(chunk);
              }
            },
            writeStderr: (chunk) => {
              if (options.stderr) {
                options.stderr(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
              } else {
                process.stderr.write(chunk);
              }
            },
          });
          setExitCode(managedRes.exitCode);
        } catch (error) {
          handleCommandError("exec", asJson, error);
        }
      },
    );

  // 7. proxy (start / stop / status / logs)
  const proxyCtx: ProxyContext = {
    env: baseEnv,
    cwd: baseCwd,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  };

  const proxyCmd = program.command("proxy").description(getSubcommandDescription("proxy"));

  proxyCmd
    .command("start")
    .description("Start the local HTTP/WS reverse proxy (portless or built-in)")
    .option("--port <port>", "Override proxy listen port (default: 1355)")
    .option(
      "--tls [mode]",
      "Enable optional built-in TLS (mkcert, custom, or off; defaults to mkcert when flag is passed without a value)",
    )
    .option("--tls-cert <path>", "Path to custom TLS certificate PEM (for --tls custom)")
    .option("--tls-key <path>", "Path to custom TLS private key PEM (for --tls custom)")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        port?: string;
        tls?: boolean | string;
        tlsCert?: string;
        tlsKey?: string;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const loadedProxy = await tryLoadProxyConfigFromDir(baseCwd, baseEnv);
          const port = cmdOpts.port
            ? parsePositiveIntOption(cmdOpts.port, "--port", 65535)
            : loadedProxy.port;
          let tlsMode: ProxyTlsMode | undefined = loadedProxy.tls;
          if (cmdOpts.tls === true) {
            tlsMode = "mkcert";
          } else if (typeof cmdOpts.tls === "string") {
            const normalized = cmdOpts.tls.trim().toLowerCase();
            if (!(PROXY_TLS_MODES as readonly string[]).includes(normalized)) {
              throw new CliError(
                "INVALID_ARGUMENT",
                `Unsupported --tls mode "${cmdOpts.tls}". Supported modes: ${PROXY_TLS_MODES.join(", ")}`,
              );
            }
            tlsMode = normalized as ProxyTlsMode;
          }
          const { createDefaultProxyManager } = await import("../proxy/index.js");
          const manager = createDefaultProxyManager();
          const status = await manager.start(
            {
              ...loadedProxy,
              port,
              ...(tlsMode !== undefined ? { tls: tlsMode } : {}),
              ...(cmdOpts.tlsCert ? { tls_cert: cmdOpts.tlsCert } : {}),
              ...(cmdOpts.tlsKey ? { tls_key: cmdOpts.tlsKey } : {}),
            },
            proxyCtx,
          );

          if (asJson) {
            const envelope = createSuccessEnvelope("proxy start", null, {
              mode: status.mode,
              backend: status.backend,
              running: status.running,
              protocol: status.protocol,
              port: status.port,
              ...(status.pid !== undefined ? { pid: status.pid } : {}),
              active_routes: status.activeRoutes,
              ...(status.fallbackReason ? { fallback_reason: status.fallbackReason } : {}),
              ...(status.sockPath ? { sock_path: status.sockPath } : {}),
              ...(status.chainRelayPort !== undefined
                ? { chain_relay_port: status.chainRelayPort }
                : {}),
            });
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            const pidText = status.pid ? ` (PID ${status.pid})` : "";
            writeStdout(
              `Proxy started [${status.backend}] on ${status.protocol}://127.0.0.1:${status.port}${pidText} — ${status.activeRoutes} active route(s)\n`,
            );
            if (status.chainRelayPort !== undefined) {
              writeStdout(`  Telemetry chain relay: http://127.0.0.1:${status.chainRelayPort}\n`);
            }
            if (status.fallbackReason) {
              writeStdout(`  Auto fallback: ${status.fallbackReason}\n`);
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("proxy start", asJson, error);
        }
      },
    );

  proxyCmd
    .command("stop")
    .description("Gracefully stop the built-in wtlane proxy daemon")
    .option("--json", "Output machine-readable JSON envelope")
    .action(async (cmdOpts: { json?: boolean }) => {
      const asJson = Boolean(cmdOpts.json);
      try {
        const { createDefaultProxyManager } = await import("../proxy/index.js");
        const manager = createDefaultProxyManager();
        const result = await manager.stop(proxyCtx);

        if (asJson) {
          const envelope = createSuccessEnvelope("proxy stop", null, {
            stopped: result.stopped,
            pid: result.pid,
            port: result.port,
            cleaned_stale_files: result.cleanedStaleFiles,
          });
          writeStdout(formatJsonEnvelope(envelope));
        } else if (result.stopped) {
          const pidText = result.pid ? ` (PID ${result.pid})` : "";
          const portText = result.port ? ` on port ${result.port}` : "";
          writeStdout(`Stopped built-in wtlane proxy${portText}${pidText}\n`);
        } else {
          writeStdout("Built-in wtlane proxy is not running\n");
        }
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("proxy stop", asJson, error);
      }
    });

  proxyCmd
    .command("status")
    .description(
      "Show active proxy backend, running status, PID, port, routes, and fallback reason",
    )
    .option("--json", "Output machine-readable JSON envelope")
    .action(async (cmdOpts: { json?: boolean }) => {
      const asJson = Boolean(cmdOpts.json);
      try {
        const loadedProxy = await tryLoadProxyConfigFromDir(baseCwd, baseEnv);
        const { createDefaultProxyManager } = await import("../proxy/index.js");
        const manager = createDefaultProxyManager();
        const status = await manager.status(loadedProxy, proxyCtx);

        if (asJson) {
          const envelope = createSuccessEnvelope("proxy status", null, {
            mode: status.mode,
            backend: status.backend,
            running: status.running,
            protocol: status.protocol,
            port: status.port,
            ...(status.pid !== undefined ? { pid: status.pid } : {}),
            active_routes: status.activeRoutes,
            ...(status.uptimeMs !== undefined ? { uptime_ms: status.uptimeMs } : {}),
            ...(status.fallbackReason ? { fallback_reason: status.fallbackReason } : {}),
            ...(status.sockPath ? { sock_path: status.sockPath } : {}),
            ...(status.binaryPath ? { binary_path: status.binaryPath } : {}),
          });
          writeStdout(formatJsonEnvelope(envelope));
        } else {
          const stateLabel = status.running ? "running" : "stopped";
          writeStdout(`Proxy: ${stateLabel} (mode=${status.mode}, backend=${status.backend})\n`);
          writeStdout(`  Endpoint:      ${status.protocol}://127.0.0.1:${status.port}\n`);
          if (status.pid !== undefined) {
            writeStdout(`  PID:           ${status.pid}\n`);
          }
          writeStdout(`  Active routes: ${status.activeRoutes}\n`);
          if (status.uptimeMs !== undefined) {
            writeStdout(`  Uptime:        ${Math.floor(status.uptimeMs / 1000)}s\n`);
          }
          if (status.fallbackReason) {
            writeStdout(`  Fallback:      ${status.fallbackReason}\n`);
          }
        }
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("proxy status", asJson, error);
      }
    });

  proxyCmd
    .command("logs")
    .description("Show recent lines from the built-in proxy log file")
    .option("--lines <count>", "Number of trailing lines to output", "50")
    .action(async (cmdOpts: { lines?: string }) => {
      try {
        const lines = parsePositiveIntOption(cmdOpts.lines ?? "50", "--lines");
        const { readProxyLogs } = await import("../proxy/index.js");
        const logs = await readProxyLogs(proxyCtx, lines);
        if (!logs.exists) {
          writeStdout(`No proxy logs found at ${logs.logPath}\n`);
        } else if (logs.content.length === 0) {
          writeStdout(`Proxy log is empty (${logs.logPath})\n`);
        } else {
          writeStdout(logs.content);
        }
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("proxy logs", false, error);
      }
    });

  // 8. gc
  program
    .command("gc")
    .description(getSubcommandDescription("gc"))
    .option(
      "--dry-run",
      "Preview orphaned workspaces, resources, and routes without making changes",
    )
    .option("--all", "Scan and collect orphans across all repositories on this machine")
    .option("--force", "Continue cleaning remaining resources/orphans after a teardown failure")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: { dryRun?: boolean; all?: boolean; force?: boolean; json?: boolean }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runGc } = await import("../core/gc.js");
          const result = await runGc({
            cwd: baseCwd,
            all: Boolean(cmdOpts.all),
            dryRun: Boolean(cmdOpts.dryRun),
            force: Boolean(cmdOpts.force),
            registry: registryOpts,
            env: baseEnv,
          });

          emitWarnings(result.warnings);
          const workspace = toWorkspaceInfo(result.currentWorktree);

          const payload = {
            scope: result.scope,
            dry_run: result.dryRun,
            force: result.force,
            orphans: result.orphans,
            cleaned: result.cleanedWorkspaces,
            retained: result.retainedWorkspaces,
            ...(result.dockerOrphans ? { docker_orphans: result.dockerOrphans } : {}),
            ...(result.cleanedDockerOrphans
              ? { cleaned_docker_orphans: result.cleanedDockerOrphans }
              : {}),
            failures: result.failures,
            proxy_reloaded: result.proxyReloaded,
          };

          if (result.failures.length > 0) {
            const failureSummary = result.failures
              .map((f) => `${f.slug}/${f.target} (${f.kind}): ${f.message}`)
              .join("; ");
            if (asJson) {
              const envelope = createErrorEnvelope(
                "gc",
                workspace,
                {
                  code: "GC_PARTIAL_FAILURE",
                  message: `Garbage collection encountered ${result.failures.length} failure(s): ${failureSummary}`,
                  details: { failures: result.failures },
                },
                result.warnings,
                payload,
              );
              writeStdout(formatJsonEnvelope(envelope));
            } else {
              if (result.cleanedWorkspaces.length > 0) {
                writeStdout(
                  `Cleaned ${result.cleanedWorkspaces.length} orphaned workspace(s): ${result.cleanedWorkspaces.map((w) => w.slug).join(", ")}\n`,
                );
              }
              writeStderr(
                `wtlane gc: ${result.failures.length} cleanup failure(s); failed entries retained in registry.json:\n`,
              );
              for (const fail of result.failures) {
                writeStderr(`  - ${fail.slug} [${fail.target}/${fail.kind}]: ${fail.message}\n`);
              }
            }
            setExitCode(EXIT_ERROR);
            return;
          }

          if (asJson) {
            const envelope = createSuccessEnvelope("gc", workspace, payload, result.warnings);
            writeStdout(formatJsonEnvelope(envelope));
          } else if (result.orphans.length === 0) {
            writeStdout(
              result.scope === "all"
                ? "No orphaned workspaces found across all repositories.\n"
                : "No orphaned workspaces found for this repository.\n",
            );
          } else if (result.dryRun) {
            writeStdout(`Dry run: found ${result.orphans.length} orphaned workspace(s):\n`);
            for (const orphan of result.orphans) {
              const resList = formatResourcesList(orphan.resources);
              const routeList = Object.keys(orphan.routes).join(", ");
              writeStdout(
                `  - ${orphan.slug} [${orphan.state}, ${orphan.reason}] slot=${orphan.slot} ${orphan.worktree_path}\n`,
              );
              if (resList) {
                writeStdout(`      state:  ${resList}\n`);
              }
              if (routeList) {
                writeStdout(`      routes: ${routeList} (${orphan.proxy_backend})\n`);
              }
            }
          } else {
            writeStdout(`Cleaned ${result.cleanedWorkspaces.length} orphaned workspace(s):\n`);
            for (const cleaned of result.cleanedWorkspaces) {
              const resList = formatResourcesList(cleaned.torn_down_resources);
              writeStdout(`  - ${cleaned.slug} (slot ${cleaned.slot}, ${cleaned.worktree_path})\n`);
              if (resList) {
                writeStdout(`      destroyed state: ${resList}\n`);
              }
              if (cleaned.removed_routes.length > 0) {
                writeStdout(`      removed routes:  ${cleaned.removed_routes.join(", ")}\n`);
              }
            }
            if (result.cleanedWorkspaces.length > 0) {
              const [{ formatGcMicroReceipt }, { isColorEnabled }] = await Promise.all([
                import("./receipts.js"),
                import("./self-heal.js"),
              ]);
              const portsCount = result.cleanedWorkspaces.reduce(
                (acc, w) => acc + Object.keys(w.released_ports).length,
                0,
              );
              const color = isColorEnabled({
                isTTY: options.isTTY ?? Boolean(process.stderr.isTTY),
                env: baseEnv,
              });
              writeStderr(
                formatGcMicroReceipt({
                  lanes: result.cleanedWorkspaces.length,
                  ports: portsCount,
                  color,
                }),
              );
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("gc", asJson, error);
        }
      },
    );

  // 9. doctor
  program
    .command("doctor")
    .description(getSubcommandDescription("doctor"))
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--fix", "Automatically fix supported issues (such as missing .gitignore entries)")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: { worktree?: string; config?: string; fix?: boolean; json?: boolean }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runDoctor } = await import("../core/doctor.js");
          const result = await runDoctor({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            fix: Boolean(cmdOpts.fix),
            registry: registryOpts,
            env: baseEnv,
          });

          const workspace = toWorkspaceInfo(result.worktree);
          const payload = {
            config_path: result.configPath,
            config_source: result.configSource,
            artifact_storage: result.artifactStorage,
            summary: result.summary,
            checks: result.checks,
          };

          if (asJson) {
            if (result.hasErrors) {
              const envelope = createErrorEnvelope(
                "doctor",
                workspace,
                {
                  code: "DOCTOR_CHECKS_FAILED",
                  message: `Doctor found ${result.summary.error} unfixed error(s)`,
                },
                [],
                payload,
              );
              writeStdout(formatJsonEnvelope(envelope));
              setExitCode(EXIT_ERROR);
              return;
            }
            const envelope = createSuccessEnvelope("doctor", workspace, payload);
            writeStdout(formatJsonEnvelope(envelope));
            setExitCode(EXIT_OK);
            return;
          }

          if (result.configSource && result.artifactStorage) {
            writeStdout(
              `Config: ${result.configSource} (artifact_storage: ${result.artifactStorage}${result.configPath ? `, path: ${result.configPath}` : ""})\n`,
            );
          }

          for (const check of result.checks) {
            const badge = check.fixed
              ? "[FIXED]"
              : check.severity === "pass"
                ? "[PASS] "
                : check.severity === "warn"
                  ? "[WARN] "
                  : "[ERROR]";
            const line = `${badge} (${check.category}) ${check.id}: ${check.message}\n`;
            if (check.severity === "error") {
              writeStderr(line);
              if (check.fix_hint) {
                writeStderr(`        hint: ${check.fix_hint}\n`);
              }
            } else {
              writeStdout(line);
              if (check.fix_hint) {
                writeStdout(`        hint: ${check.fix_hint}\n`);
              }
            }
          }

          const fixedNote = result.summary.fixed > 0 ? `, ${result.summary.fixed} fixed` : "";
          const summaryLine = `Doctor summary: ${result.summary.pass} passed, ${result.summary.warn} warning(s), ${result.summary.error} error(s)${fixedNote}.\n`;
          if (result.hasErrors) {
            writeStderr(summaryLine);
            setExitCode(EXIT_ERROR);
          } else {
            writeStdout(summaryLine);
            setExitCode(EXIT_OK);
          }
        } catch (error) {
          handleCommandError("doctor", asJson, error);
        }
      },
    );

  // 10. mcp (read-only JSON-RPC 2.0 stdio server, opt-in --allow-up / --allow-ops)
  program
    .command("mcp")
    .description(getSubcommandDescription("mcp"))
    .option("--worktree <path>", "Target git worktree directory")
    .option(
      "--allow-up",
      "Additionally expose the idempotent wtlane_ensure tool (Primary-State Fuse remains strictly enforced)",
    )
    .option(
      "--allow-ops",
      "Expose controlled operational write tools (wtlane_ensure, wtlane_restart, wtlane_snapshot, wtlane_restore; strictly forbids Primary lane and arbitrary commands)",
    )
    .action(async (cmdOpts: { worktree?: string; allowUp?: boolean; allowOps?: boolean }) => {
      try {
        const { runMcpStdioServer } = await import("../mcp/index.js");
        await runMcpStdioServer({
          cwd: cmdOpts.worktree ?? baseCwd,
          allowUp: Boolean(cmdOpts.allowUp || cmdOpts.allowOps),
          allowOps: Boolean(cmdOpts.allowOps),
          env: baseEnv,
          ...(options.stateDir ? { stateDir: options.stateDir } : {}),
          stderr: writeStderr,
        });
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("mcp", false, error);
      }
    });

  // 11. config (show)
  const configCmd = program.command("config").description(getSubcommandDescription("config"));

  configCmd
    .command("show")
    .description("Show effective resolved configuration, source layer, and artifact storage mode")
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--json", "Output machine-readable JSON envelope")
    .action(async (cmdOpts: { worktree?: string; config?: string; json?: boolean }) => {
      const asJson = Boolean(cmdOpts.json);
      try {
        const { runConfigShow } = await import("../core/orchestrator.js");
        const { worktree, resolution } = await runConfigShow({
          worktreePath: cmdOpts.worktree ?? baseCwd,
          configPath: cmdOpts.config,
          env: baseEnv,
        });

        const workspace = toWorkspaceInfo(worktree);

        if (asJson) {
          const envelope = createSuccessEnvelope("config show", workspace, {
            config_source: resolution.configSource,
            config_path: resolution.configPath,
            artifact_storage: resolution.artifactStorage,
            global_config_path: resolution.globalConfigPath,
            global_config_exists: resolution.globalConfigExists,
            repo_key: resolution.repoKey,
            config: resolution.config,
            global_config: resolution.globalConfig,
          });
          writeStdout(formatJsonEnvelope(envelope));
        } else {
          const serviceKeys = Object.keys(resolution.config.ports.services);
          const stateKeys = Object.keys(resolution.config.state);
          const routeKeys = Object.keys(resolution.config.routes);
          writeStdout(`Config source:      ${resolution.configSource}\n`);
          writeStdout(
            `Config path:        ${resolution.configPath ?? "(runtime auto-detected)"}\n`,
          );
          writeStdout(`Artifact storage:   ${resolution.artifactStorage}\n`);
          writeStdout(
            `Global config path: ${resolution.globalConfigPath} (${resolution.globalConfigExists ? "loaded" : "defaults"})\n`,
          );
          writeStdout(`Repo key:           ${resolution.repoKey}\n`);
          writeStdout(`Project:            ${resolution.config.project.name}\n`);
          writeStdout(
            `Ports:              pool=${resolution.config.ports.pool[0]}-${resolution.config.ports.pool[1]}, slot_size=${resolution.config.ports.slot_size}, services=${serviceKeys.length > 0 ? serviceKeys.join(", ") : "(none)"}\n`,
          );
          writeStdout(
            `Env:                output_mode=${resolution.config.env.output_mode}, protect_main_db=${resolution.config.env.protect_main_db}\n`,
          );
          writeStdout(
            `Proxy:              mode=${resolution.config.proxy.mode}, port=${resolution.config.proxy.port}, domain=${resolution.config.proxy.domain}\n`,
          );
          writeStdout(
            `State drivers:      ${stateKeys.length > 0 ? stateKeys.join(", ") : "(none)"}\n`,
          );
          writeStdout(
            `Routes:             ${routeKeys.length > 0 ? routeKeys.join(", ") : "(none)"}\n`,
          );
        }
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("config show", asJson, error);
      }
    });

  // 12. setup
  program
    .command("setup")
    .description(getSubcommandDescription("setup"))
    .option(
      "--agents <list>",
      "Comma-separated agent filter (claude,codex,cursor,gemini,antigravity,opencode,windsurf)",
    )
    .option("--skills-only", "Install or remove only the global wtlane Skill")
    .option("--mcp-only", "Install or remove only the global wtlane MCP Server")
    .option("--no-hooks", "Skip installing tiered guard hooks for detected agents")
    .option(
      "--with-hooks",
      "Install tiered guard hooks (enabled by default; kept for backward compatibility)",
    )
    .option(
      "--hook-mode <mode>",
      `Set global [hooks].mode in config.toml (${HOOK_MODES.join("|")}; default: guard)`,
    )
    .option("--dry-run", "Preview planned setup or uninstall actions without modifying any files")
    .option("--status", "Inspect detected agents, Skill/MCP/Hook status, and PATH reachability")
    .option("--uninstall", "Cleanly remove wtlane-managed Skills, MCP entries, and Hooks")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        agents?: string;
        skillsOnly?: boolean;
        mcpOnly?: boolean;
        hooks?: boolean;
        withHooks?: boolean;
        hookMode?: string;
        dryRun?: boolean;
        status?: boolean;
        uninstall?: boolean;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const setupOpts = {
            agents: cmdOpts.agents ? [cmdOpts.agents] : undefined,
            skillsOnly: Boolean(cmdOpts.skillsOnly),
            mcpOnly: Boolean(cmdOpts.mcpOnly),
            withHooks: Boolean(cmdOpts.withHooks),
            noHooks: cmdOpts.hooks === false,
            ...(cmdOpts.hookMode !== undefined
              ? { hookMode: cmdOpts.hookMode.trim().toLowerCase() as HookMode }
              : {}),
            dryRun: Boolean(cmdOpts.dryRun),
            status: Boolean(cmdOpts.status),
            uninstall: Boolean(cmdOpts.uninstall),
            env: baseEnv,
            ...(options.stateDir ? { stateDir: options.stateDir } : {}),
            ...(options.homeDir ? { homeDir: options.homeDir } : {}),
            ...(options.setupCliRunner ? { cliRunner: options.setupCliRunner } : {}),
          };

          const { runSetup, runSetupStatus, runSetupUninstall } = await import("../setup/index.js");

          if (cmdOpts.status) {
            const status = await runSetupStatus(setupOpts);
            emitWarnings(status.warnings);

            if (asJson) {
              const envelope = createSuccessEnvelope(
                "setup",
                null,
                {
                  mode: "status",
                  wtlane_in_path: status.wtlaneInPath,
                  wtlane_path: status.wtlanePath,
                  manifest_path: status.manifestPath,
                  manifest_exists: status.manifestExists,
                  canonical_skill: status.canonicalSkill,
                  agents: status.agents,
                },
                status.warnings,
              );
              writeStdout(formatJsonEnvelope(envelope));
            } else {
              writeStdout(
                `wtlane in PATH:  ${status.wtlaneInPath ? `yes (${status.wtlanePath})` : "no"}\n`,
              );
              writeStdout(
                `Canonical skill: ${status.canonicalSkill.exists ? (status.canonicalSkill.inSync ? "in sync" : "out of sync") : "not installed"} (${status.canonicalSkill.path})\n`,
              );
              writeStdout(
                `Setup manifest:  ${status.manifestExists ? status.manifestPath : "(none)"}\n`,
              );
              for (const agent of status.agents) {
                const detLabel = agent.detected ? "detected" : "not detected";
                const skillLabel = agent.skill.mode
                  ? `${agent.skill.status} (${agent.skill.mode})`
                  : agent.skill.status;
                const mcpLabel = agent.mcp.method
                  ? `${agent.mcp.status} (${agent.mcp.method})`
                  : agent.mcp.status;
                const hooksLabel = agent.hooks.supported ? agent.hooks.status : "n/a";
                writeStdout(
                  `  ${agent.displayName} [${detLabel}]: skill=${skillLabel}, mcp=${mcpLabel}, hooks=${hooksLabel}\n`,
                );
              }
            }
            setExitCode(EXIT_OK);
            return;
          }

          const result = cmdOpts.uninstall
            ? await runSetupUninstall(setupOpts)
            : await runSetup(setupOpts);

          emitWarnings(result.warnings);

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "setup",
              null,
              {
                mode: result.mode,
                dry_run: result.dryRun,
                manifest_path: result.manifestPath,
                canonical_skill_path: result.canonicalSkillPath,
                detected_agents: result.detectedAgents,
                actions: result.actions,
                backups: result.backups,
                ...(result.restartHint
                  ? { restart_required: true, next_step: result.restartHint }
                  : {}),
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            const prefix = result.dryRun ? "[dry-run] " : "";
            if (result.actions.length === 0) {
              writeStdout(
                result.mode === "uninstall"
                  ? `${prefix}No wtlane-managed setup items found to uninstall.\n`
                  : `${prefix}No supported coding agents detected on this machine; nothing was modified.\n`,
              );
            } else {
              writeStdout(
                `${prefix}wtlane setup (${result.mode}) completed with ${result.actions.length} action(s):\n`,
              );
              for (const action of result.actions) {
                writeStdout(
                  `  [${action.status.toUpperCase()}] (${action.agent}/${action.component}) ${action.message}\n`,
                );
                if (action.backupPath) {
                  writeStdout(`      backup: ${action.backupPath}\n`);
                }
                if (action.manualSnippet) {
                  writeStdout(`      manual snippet:\n${action.manualSnippet}\n`);
                }
              }
              if (result.restartHint) {
                writeStdout(`\n${result.restartHint}\n`);
              }
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("setup", asJson, error);
        }
      },
    );

  // 13. hook
  const hookCmd = program.command("hook").description(getSubcommandDescription("hook"));

  hookCmd
    .command("claude-session-start")
    .description("Emit read-only wtlane context reminder on Claude Code SessionStart")
    .action(async () => {
      const { runHook } = await import("../hooks/runner.js");
      const result = await runHook({
        event: "claude-session-start",
        cwd: baseCwd,
        env: baseEnv,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  hookCmd
    .command("claude-pre-tool")
    .description("Advise (or enforce) wtlane exec wrapping on Claude Code PreToolUse (Bash)")
    .action(async () => {
      const { runHook } = await import("../hooks/runner.js");
      const result = await runHook({
        event: "claude-pre-tool",
        cwd: baseCwd,
        env: baseEnv,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  hookCmd
    .command("cursor-before-shell")
    .description("Guard/advise/enforce wtlane exec wrapping on Cursor beforeShellExecution")
    .action(async () => {
      const { runHook } = await import("../hooks/runner.js");
      const result = await runHook({
        event: "cursor-before-shell",
        cwd: baseCwd,
        env: baseEnv,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  hookCmd
    .command("codex-pre-tool")
    .description("Guard/advise/enforce wtlane exec wrapping on Codex CLI PreToolUse (Bash)")
    .action(async () => {
      const { runHook } = await import("../hooks/runner.js");
      const result = await runHook({
        event: "codex-pre-tool",
        cwd: baseCwd,
        env: baseEnv,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  hookCmd
    .command("gemini-before-tool")
    .description(
      "Guard/advise/enforce wtlane exec wrapping on Gemini CLI BeforeTool (pure JSON stdout)",
    )
    .action(async () => {
      const { runHook } = await import("../hooks/runner.js");
      const result = await runHook({
        event: "gemini-before-tool",
        cwd: baseCwd,
        env: baseEnv,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  hookCmd
    .command("antigravity-pre-tool")
    .description("Guard/advise/enforce wtlane exec wrapping on Antigravity PreToolUse")
    .action(async () => {
      const { runHook } = await import("../hooks/runner.js");
      const result = await runHook({
        event: "antigravity-pre-tool",
        cwd: baseCwd,
        env: baseEnv,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  hookCmd
    .command("claude-worktree-create")
    .description(
      "Claude Code WorktreeCreate hook: creates worktree + wtlane up (pure single-line path on stdout)",
    )
    .action(async () => {
      const { runClaudeWorktreeCreate } = await import("../hooks/worktree-bridge.js");
      const result = await runClaudeWorktreeCreate({
        cwd: baseCwd,
        env: baseEnv,
        registry: registryOpts,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  hookCmd
    .command("claude-worktree-remove")
    .description(
      "Claude Code WorktreeRemove hook: runs wtlane down and removes the linked worktree",
    )
    .action(async () => {
      const { runClaudeWorktreeRemove } = await import("../hooks/worktree-bridge.js");
      const result = await runClaudeWorktreeRemove({
        cwd: baseCwd,
        env: baseEnv,
        registry: registryOpts,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.hookStdin !== undefined ? { stdin: options.hookStdin } : {}),
      });
      if (result.stdout) {
        writeStdout(result.stdout);
      }
      if (result.stderr) {
        writeStderr(result.stderr);
      }
      setExitCode(result.exitCode);
    });

  // 14. wt (add / remove)
  const wtCmd = program.command("wt").description(getSubcommandDescription("wt"));

  wtCmd
    .command("add")
    .description("Create a git worktree and automatically run wtlane up (unless --no-up)")
    .passThroughOptions()
    .allowUnknownOption(true)
    .option("--no-up", "Skip running wtlane up after creating the git worktree")
    .option("--skip-bootstrap", "Skip automatic worktree bootstrap during wtlane up")
    .option("--json", "Output machine-readable JSON envelope")
    .argument("<path>", "Path for the new git worktree")
    .argument(
      "[gitArgs...]",
      "Additional arguments forwarded to `git worktree add` (e.g. -b <branch>)",
    )
    .action(
      async (
        targetPath: string,
        rawGitArgs: string[],
        cmdOpts: { up?: boolean; skipBootstrap?: boolean; json?: boolean },
      ) => {
        let noUp = cmdOpts.up === false;
        let skipBootstrap = Boolean(cmdOpts.skipBootstrap);
        let asJson = Boolean(cmdOpts.json);
        const forwardedGitArgs: string[] = [];
        let pastSeparator = false;

        for (const arg of rawGitArgs) {
          if (!pastSeparator && arg === "--") {
            pastSeparator = true;
            forwardedGitArgs.push(arg);
            continue;
          }
          if (!pastSeparator && arg === "--no-up") {
            noUp = true;
            continue;
          }
          if (!pastSeparator && arg === "--skip-bootstrap") {
            skipBootstrap = true;
            continue;
          }
          if (!pastSeparator && arg === "--json") {
            asJson = true;
            continue;
          }
          forwardedGitArgs.push(arg);
        }

        try {
          const { runWtAdd } = await import("../core/worktree-ops.js");
          const result = await runWtAdd({
            targetPath,
            gitArgs: forwardedGitArgs,
            cwd: baseCwd,
            noUp,
            skipBootstrap,
            env: baseEnv,
            registry: registryOpts,
          });

          emitWarnings(result.warnings);

          if (result.fuseBlocked) {
            const payload = {
              worktree_created: true,
              worktree_path: result.worktreePath,
              up_skipped: false,
              up_blocked_by_fuse: true,
              violations: result.fuseBlocked.violations,
            };
            if (asJson) {
              const envelope = createErrorEnvelope(
                "wt add",
                { path: result.worktreePath, is_primary: false },
                {
                  code: "PRIMARY_DB_FUSE",
                  message: result.fuseBlocked.message,
                  details: {
                    worktree_created: true,
                    worktree_path: result.worktreePath,
                    violations: result.fuseBlocked.violations,
                  },
                },
                result.warnings,
                payload,
              );
              writeStdout(formatJsonEnvelope(envelope));
            } else {
              writeStderr(
                `Created worktree at ${result.worktreePath} (preserved on disk), but automatic "wtlane up" was blocked:\n${result.fuseBlocked.message}\n`,
              );
            }
            setExitCode(EXIT_ERROR);
            return;
          }

          const workspace = result.upResult
            ? toWorkspaceInfo(result.upResult.worktree, result.upResult.slug)
            : { path: result.worktreePath, is_primary: false };

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "wt add",
              workspace,
              {
                worktree_created: true,
                worktree_path: result.worktreePath,
                up_skipped: result.upSkipped,
                ...(result.upResult
                  ? {
                      config_source: result.upResult.configSource,
                      artifact_storage: result.upResult.artifactStorage,
                      slot: result.upResult.slot,
                      ports: result.upResult.ports,
                      resources: result.upResult.resources,
                      routes: result.upResult.routes,
                    }
                  : {}),
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else if (result.upSkipped) {
            writeStdout(
              `Created worktree at ${result.worktreePath} (skipped "wtlane up" due to --no-up)\n`,
            );
          } else if (result.upResult) {
            writeStdout(
              `Created worktree "${result.upResult.slug}" at ${result.worktreePath} (slot ${result.upResult.slot}, config=${result.upResult.configSource})\n`,
            );
            const portEntries = Object.entries(result.upResult.ports);
            if (portEntries.length > 0) {
              writeStdout(`  Ports: ${portEntries.map(([k, v]) => `${k}=${v}`).join(", ")}\n`);
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("wt add", asJson, error);
        }
      },
    );

  wtCmd
    .command("remove")
    .description("Run wtlane down on a worktree and then remove it via `git worktree remove`")
    .option("--force", "Force removal via `git worktree remove --force`")
    .option("--keep-state", "Keep isolated state resources intact during wtlane down")
    .option("--json", "Output machine-readable JSON envelope")
    .argument("<path>", "Path of the git worktree to remove")
    .action(
      async (
        targetPath: string,
        cmdOpts: { force?: boolean; keepState?: boolean; json?: boolean },
      ) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runWtRemove } = await import("../core/worktree-ops.js");
          const result = await runWtRemove({
            targetPath,
            cwd: baseCwd,
            force: Boolean(cmdOpts.force),
            keepState: Boolean(cmdOpts.keepState),
            env: baseEnv,
            registry: registryOpts,
          });

          emitWarnings(result.warnings);

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "wt remove",
              result.downResult ? toWorkspaceInfo(result.downResult.worktree) : null,
              {
                worktree_path: result.worktreePath,
                removed: result.removed,
                force: result.force,
                keep_state: result.keepState,
                down_skipped: result.downSkipped,
                ...(result.downResult
                  ? {
                      down_removed: result.downResult.removed,
                      workspace_state: result.downResult.workspaceState,
                      released_slot: result.downResult.releasedSlot,
                    }
                  : {}),
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            const stateNote = result.keepState ? " (state kept via --keep-state)" : "";
            writeStdout(`Removed worktree ${result.worktreePath}${stateNote}\n`);
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("wt remove", asJson, error);
        }
      },
    );

  // 15. top
  program
    .command("top")
    .description(getSubcommandDescription("top"))
    .option(
      "--interval <ms>",
      "Refresh interval in milliseconds (minimum: 500)",
      String(DEFAULT_TOP_INTERVAL_MS),
    )
    .option("--once", "Render a single snapshot without entering live terminal mode")
    .option("--repo", "Filter lanes to the current git repository")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: { interval?: string; once?: boolean; repo?: boolean; json?: boolean }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { executeTopCommand } = await import("./top.js");
          const isTTY = options.isTTY ?? (options.stdout ? false : Boolean(process.stdout.isTTY));
          const result = await executeTopCommand({
            cwd: baseCwd,
            env: baseEnv,
            ...(options.stateDir ? { stateDir: options.stateDir } : {}),
            ...(options.homeDir ? { homeDir: options.homeDir } : {}),
            interval: cmdOpts.interval,
            once: Boolean(cmdOpts.once),
            repo: Boolean(cmdOpts.repo),
            json: asJson,
            isTTY,
            stdin: process.stdin,
            stdout: process.stdout,
            writeStdout,
          });

          if (result.mode === "json" && result.snapshot) {
            const currentLane = result.snapshot.lanes.find((lane) => lane.is_current);
            const workspace: JsonWorkspaceInfo | null = currentLane
              ? {
                  workspace_id: currentLane.workspace_id,
                  slug: currentLane.slug,
                  path: currentLane.worktree_path,
                  is_primary: currentLane.is_primary,
                  ...(currentLane.branch ? { branch: currentLane.branch } : {}),
                }
              : null;
            const envelope = createSuccessEnvelope("top", workspace, result.snapshot);
            writeStdout(formatJsonEnvelope(envelope));
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("top", asJson, error);
        }
      },
    );

  // 16. ui
  program
    .command("ui")
    .description(getSubcommandDescription("ui"))
    .option("--port <n>", "Run standalone Control Tower on an explicit loopback port (1-65535)")
    .option("--no-open", "Print the Control Tower URL without opening a browser")
    .option(
      "--foreground",
      "Run Control Tower in the foreground until interrupted (SIGINT/SIGTERM)",
    )
    .option(
      "--stop",
      "Stop a running standalone/portless Control Tower daemon without stopping the built-in proxy",
    )
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        port?: string;
        open?: boolean;
        foreground?: boolean;
        stop?: boolean;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        const shouldOpen = cmdOpts.open !== false;
        const isForeground = Boolean(cmdOpts.foreground);
        const isStop = Boolean(cmdOpts.stop);

        try {
          const {
            ensureControlTowerRunning,
            openBrowserSafely,
            startForegroundUiServer,
            stopStandaloneUiServer,
          } = await import("../ui/index.js");

          if (isStop && isForeground) {
            throw new CliError("INVALID_ARGUMENT", "--stop cannot be combined with --foreground.");
          }
          if (isStop && cmdOpts.port !== undefined) {
            throw new CliError("INVALID_ARGUMENT", "--stop cannot be combined with --port.");
          }

          if (isStop) {
            const stopResult = await stopStandaloneUiServer({
              cwd: baseCwd,
              env: baseEnv,
              ...(options.stateDir ? { stateDir: options.stateDir } : {}),
            });
            emitWarnings(stopResult.warnings);

            if (asJson) {
              const envelope = createSuccessEnvelope("ui", null, stopResult, stopResult.warnings);
              writeStdout(formatJsonEnvelope(envelope));
            } else if (stopResult.stopped) {
              const aliasNote = stopResult.removed_alias
                ? `, removed portless alias "${stopResult.removed_alias}"`
                : "";
              writeStdout(
                `Stopped wtlane Control Tower UI server (PID ${stopResult.pid}, port ${stopResult.port}${aliasNote})\n`,
              );
            } else if (stopResult.builtin_proxy_preserved) {
              writeStdout(
                'No standalone Control Tower UI server is running (built-in proxy daemon serving worktree routes was left running; run "wtlane proxy stop" to stop it).\n',
              );
            } else {
              writeStdout("No standalone Control Tower UI server is running.\n");
            }
            setExitCode(EXIT_OK);
            return;
          }

          const explicitPort =
            cmdOpts.port !== undefined
              ? parsePositiveIntOption(cmdOpts.port, "--port", 65535)
              : undefined;

          const openUrl = async (url: string): Promise<boolean> => {
            if (!shouldOpen) {
              return false;
            }
            const res = options.openBrowserFn
              ? await options.openBrowserFn(url)
              : await openBrowserSafely(url, { env: baseEnv });
            return res.opened;
          };

          if (isForeground) {
            const running = await startForegroundUiServer({
              cwd: baseCwd,
              env: baseEnv,
              ...(options.stateDir ? { stateDir: options.stateDir } : {}),
              ...(options.homeDir ? { homeDir: options.homeDir } : {}),
              ...(explicitPort !== undefined ? { port: explicitPort } : {}),
            });

            const opened = await openUrl(running.url);
            if (asJson) {
              const envelope = createSuccessEnvelope("ui", null, {
                url: running.url,
                host: "127.0.0.1",
                port: running.port,
                hosting_mode: "standalone",
                opened,
                pid: running.pid,
              });
              writeStdout(formatJsonEnvelope(envelope));
            } else {
              writeStdout(
                `wtlane Control Tower running in foreground at ${running.url} (PID ${running.pid}${opened ? ", opened in browser" : ""}). Press Ctrl+C to stop.\n`,
              );
            }

            await new Promise<void>((resolve) => {
              const onSignal = (signal: NodeJS.Signals): void => {
                process.off("SIGINT", onSigInt);
                process.off("SIGTERM", onSigTerm);
                void running.shutdown(signal).finally(() => resolve());
              };
              const onSigInt = (): void => onSignal("SIGINT");
              const onSigTerm = (): void => onSignal("SIGTERM");
              process.on("SIGINT", onSigInt);
              process.on("SIGTERM", onSigTerm);
            });

            setExitCode(EXIT_OK);
            return;
          }

          const started = await ensureControlTowerRunning({
            cwd: baseCwd,
            env: baseEnv,
            ...(options.stateDir ? { stateDir: options.stateDir } : {}),
            ...(options.homeDir ? { homeDir: options.homeDir } : {}),
            ...(explicitPort !== undefined ? { port: explicitPort } : {}),
          });

          const opened = await openUrl(started.url);
          emitWarnings(started.warnings);

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "ui",
              null,
              {
                url: started.url,
                host: started.host,
                port: started.port,
                hosting_mode: started.hosting_mode,
                opened,
                pid: started.pid,
                ...(started.ui_port !== undefined ? { ui_port: started.ui_port } : {}),
                ...(started.portless_alias ? { portless_alias: started.portless_alias } : {}),
              },
              started.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            const pidPart = started.pid !== null ? `, PID ${started.pid}` : "";
            const openedPart = opened ? ", opened in browser" : "";
            writeStdout(
              `wtlane Control Tower: ${started.url} (mode: ${started.hosting_mode}${pidPart}${openedPart})\n`,
            );
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("ui", asJson, error);
        }
      },
    );

  // 17. trust
  program
    .command("trust")
    .description(getSubcommandDescription("trust"))
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--revoke", "Revoke the stored trust fingerprint for this repository")
    .option("--status", "Show current repository hook trust status and fingerprint details")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: {
        worktree?: string;
        config?: string;
        revoke?: boolean;
        status?: boolean;
        json?: boolean;
      }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runTrust } = await import("../core/trust.js");
          if (cmdOpts.revoke && cmdOpts.status) {
            throw new CliError("INVALID_ARGUMENT", "--revoke cannot be combined with --status.");
          }

          const result = await runTrust({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            env: baseEnv,
            ...(options.stateDir ? { stateDir: options.stateDir } : {}),
            ...(options.homeDir ? { homeDir: options.homeDir } : {}),
            revoke: Boolean(cmdOpts.revoke),
            status: Boolean(cmdOpts.status),
          });

          const workspace = toWorkspaceInfo(result.worktree);
          const ev = result.evaluation;

          if (asJson) {
            const envelope = createSuccessEnvelope("trust", workspace, {
              action: result.action,
              status: ev.status,
              allowed: ev.allowed,
              revoked: result.revoked,
              repo_key: ev.repoKey,
              config_source: ev.configSource,
              config_path: ev.configPath,
              canonical_config_path: ev.canonicalConfigPath,
              fingerprint: ev.fingerprint,
              stored_fingerprint: ev.storedFingerprint,
              trusted_at: ev.trustedAt,
              trust_path: ev.trustPath,
              commands: ev.commands,
              message: ev.message,
            });
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            writeStdout(`Trust status: ${ev.status} (config_source=${ev.configSource})\n`);
            if (ev.configPath) {
              writeStdout(`  Config:      ${ev.configPath}\n`);
            }
            if (ev.fingerprint) {
              writeStdout(`  Fingerprint: sha256:${ev.fingerprint}\n`);
            }
            if (ev.storedFingerprint && ev.storedFingerprint !== ev.fingerprint) {
              writeStdout(`  Stored:      sha256:${ev.storedFingerprint}\n`);
            }
            if (ev.commands.length > 0) {
              writeStdout("  Commands:\n");
              for (const cmd of ev.commands) {
                writeStdout(`    - ${cmd.label}: ${cmd.command}\n`);
              }
            }
            if (result.action === "trusted") {
              writeStdout(`Approved repository hooks in ${ev.trustPath}\n`);
            } else if (result.action === "revoked") {
              writeStdout(`Revoked repository hook trust in ${ev.trustPath}\n`);
            } else {
              writeStdout(`${ev.message}\n`);
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("trust", asJson, error);
        }
      },
    );

  // 18. bootstrap
  program
    .command("bootstrap")
    .description(getSubcommandDescription("bootstrap"))
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--force", "Re-run bootstrap even if this worktree was already bootstrapped")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (cmdOpts: { worktree?: string; config?: string; force?: boolean; json?: boolean }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { runBootstrap } = await import("../core/bootstrap.js");
          const result = await runBootstrap({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            force: Boolean(cmdOpts.force),
            registry: registryOpts,
            env: baseEnv,
          });

          emitWarnings(result.warnings);
          const workspace = toWorkspaceInfo(result.worktree);

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "bootstrap",
              workspace,
              {
                status: result.status,
                ...(result.skippedReason ? { skipped_reason: result.skippedReason } : {}),
                copied_files: result.copiedFiles,
                skipped_files: result.skippedFiles,
                deps: result.deps,
                ...(result.postCreate ? { post_create: result.postCreate } : {}),
                bootstrapped_at: result.bootstrappedAt,
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else if (result.status === "skipped") {
            const reasonText =
              result.skippedReason === "primary_worktree"
                ? "primary worktree is always skipped"
                : "worktree already bootstrapped (pass --force to re-run)";
            writeStdout(`Bootstrap skipped for "${result.worktree.baseSlug}": ${reasonText}\n`);
          } else {
            writeStdout(
              `Bootstrapped worktree "${result.worktree.baseSlug}" (${result.worktree.path})\n`,
            );
            writeStdout(`  Copied files: ${result.copiedFiles.length}\n`);
            writeStdout(`  Deps (${result.deps.mode}): ${result.deps.action}\n`);
            if (result.postCreate) {
              const statusLabel = result.postCreate.executed
                ? `executed (${result.postCreate.durationMs ?? 0}ms)`
                : `skipped (${result.postCreate.skippedReason ?? "untrusted"})`;
              writeStdout(`  post_create: ${statusLabel}\n`);
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("bootstrap", asJson, error);
        }
      },
    );

  // 19. ps
  program
    .command("ps")
    .description(getSubcommandDescription("ps"))
    .option("--all", "List managed processes across all registered repositories")
    .option("--worktree <path>", "Target git worktree directory")
    .option("--json", "Output machine-readable JSON envelope")
    .action(async (cmdOpts: { all?: boolean; worktree?: string; json?: boolean }) => {
      const asJson = Boolean(cmdOpts.json);
      try {
        const [{ runStatus }, { listManagedProcessesWithStatus }, { probePorts }] =
          await Promise.all([
            import("../core/orchestrator.js"),
            import("../core/process-manager.js"),
            import("../ui/probe.js"),
          ]);
        const statusRes = await runStatus({
          all: Boolean(cmdOpts.all),
          worktreePath: cmdOpts.worktree ?? baseCwd,
          registry: registryOpts,
          env: baseEnv,
        });

        const allPorts: number[] = [];
        for (const ws of statusRes.workspaces) {
          for (const port of Object.values(ws.ports)) {
            allPorts.push(port);
          }
        }
        const probeResults = allPorts.length > 0 ? await probePorts(allPorts) : [];
        const listeningPorts = new Set(probeResults.filter((r) => r.listening).map((r) => r.port));

        const processRows: Array<{
          readonly proc_id: string;
          readonly workspace_id: string;
          readonly lane: string;
          readonly pid: number;
          readonly pgid: number;
          readonly mode: string;
          readonly status: "running" | "stale";
          readonly uptime: string;
          readonly started_at: string;
          readonly command: string;
          readonly log_path: string;
        }> = [];

        const unmanagedPorts: Array<{
          readonly workspace_id: string;
          readonly lane: string;
          readonly service: string;
          readonly port: number;
          readonly label: "External (unmanaged)";
        }> = [];

        for (const ws of statusRes.workspaces) {
          const tracked = await listManagedProcessesWithStatus(ws.workspace_id, registryOpts);
          const hasLiveManaged = tracked.some((item) => item.alive);
          for (const item of tracked) {
            processRows.push({
              proc_id: item.entry.proc_id,
              workspace_id: ws.workspace_id,
              lane: ws.slug,
              pid: item.entry.pid,
              pgid: item.entry.pgid,
              mode: item.entry.mode,
              status: item.alive ? "running" : "stale",
              uptime: item.alive ? formatUptimeSeconds(item.entry.started_at) : "-",
              started_at: item.entry.started_at,
              command: item.entry.command_display,
              log_path: item.entry.log_path,
            });
          }

          if (!hasLiveManaged) {
            for (const [service, port] of Object.entries(ws.ports)) {
              if (listeningPorts.has(port)) {
                unmanagedPorts.push({
                  workspace_id: ws.workspace_id,
                  lane: ws.slug,
                  service,
                  port,
                  label: "External (unmanaged)",
                });
              }
            }
          }
        }

        const currentEntry = statusRes.workspaces.find((w) => w.is_current);
        const workspace = toWorkspaceInfo(statusRes.currentWorktree, currentEntry?.slug);

        if (asJson) {
          const envelope = createSuccessEnvelope("ps", workspace, {
            scope: statusRes.scope,
            processes: processRows,
            unmanaged_ports: unmanagedPorts,
          });
          writeStdout(formatJsonEnvelope(envelope));
        } else if (processRows.length === 0 && unmanagedPorts.length === 0) {
          writeStdout(
            statusRes.scope === "all"
              ? "No managed processes running across registered repositories.\n"
              : "No managed processes running for this repository.\n",
          );
        } else {
          if (processRows.length > 0) {
            writeStdout(
              "PROC_ID   LANE                PID/PGID        MODE        STATUS   UPTIME  COMMAND\n",
            );
            for (const row of processRows) {
              const idCol = row.proc_id.slice(0, 8).padEnd(9);
              const laneCol = row.lane.slice(0, 18).padEnd(19);
              const pidCol = `${row.pid}/${row.pgid}`.padEnd(15);
              const modeCol = row.mode.padEnd(11);
              const statusCol = row.status.padEnd(8);
              const upCol = row.uptime.padEnd(7);
              writeStdout(
                `${idCol} ${laneCol} ${pidCol} ${modeCol} ${statusCol} ${upCol} ${row.command}\n`,
              );
            }
          }
          if (unmanagedPorts.length > 0) {
            writeStdout("\nListening ports without managed processes (will not be killed):\n");
            for (const ext of unmanagedPorts) {
              writeStdout(`  - ${ext.lane} ${ext.service}:${ext.port}  ${ext.label}\n`);
            }
          }
        }
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("ps", asJson, error);
      }
    });

  // 20. logs
  program
    .command("logs")
    .description(getSubcommandDescription("logs"))
    .option("--worktree <path>", "Target git worktree directory")
    .option("--proc <id>", "Specific managed process ID (defaults to latest process in this lane)")
    .option("--tail <n>", "Number of trailing lines to display", "100")
    .option("-f, --follow", "Stream new redacted log lines in real time (rotation-aware)")
    .action(
      async (cmdOpts: { worktree?: string; proc?: string; tail?: string; follow?: boolean }) => {
        try {
          const [
            { detectWorktree },
            { listWorkspaceLogCandidates },
            { followRotatingLog, readTailLines },
            { assertValidProcId },
          ] = await Promise.all([
            import("../core/worktree.js"),
            import("../core/process-manager.js"),
            import("../core/log-rotator.js"),
            import("../utils/xdg.js"),
          ]);
          const tail = parsePositiveIntOption(cmdOpts.tail ?? "100", "--tail");
          const worktree = await detectWorktree(cmdOpts.worktree ?? baseCwd);
          const candidates = await listWorkspaceLogCandidates(worktree.workspaceId, registryOpts);

          let target = candidates[0];
          if (cmdOpts.proc) {
            const validProcId = assertValidProcId(cmdOpts.proc);
            target = candidates.find(
              (c) => c.procId === validProcId || c.procId.startsWith(validProcId),
            );
            if (!target) {
              throw new CliError(
                "PROCESS_NOT_FOUND",
                `No logs found for process "${cmdOpts.proc}" in worktree "${worktree.baseSlug}".`,
              );
            }
          }

          if (!target) {
            writeStdout(`No managed process logs found for worktree "${worktree.baseSlug}".\n`);
            setExitCode(EXIT_OK);
            return;
          }

          if (!cmdOpts.follow) {
            const readRes = await readTailLines(target.logPath, tail);
            if (!readRes.exists || readRes.lines.length === 0) {
              writeStdout(`Log file is empty (${target.procId}).\n`);
            } else {
              writeStdout(`${readRes.lines.join("\n")}\n`);
            }
            setExitCode(EXIT_OK);
            return;
          }

          const ac = new AbortController();
          const onSig = (): void => {
            ac.abort();
          };
          process.on("SIGINT", onSig);
          process.on("SIGTERM", onSig);

          try {
            const handle = await followRotatingLog({
              logPath: target.logPath,
              tailLines: tail,
              keepAlive: true,
              signal: ac.signal,
              onLine: (line) => {
                writeStdout(`${line}\n`);
              },
              onError: (err) => {
                writeStderr(`wtlane logs: ${err.message}\n`);
              },
            });

            await new Promise<void>((resolve) => {
              if (ac.signal.aborted) {
                resolve();
                return;
              }
              ac.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            handle.close();
          } finally {
            process.off("SIGINT", onSig);
            process.off("SIGTERM", onSig);
          }

          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("logs", false, error);
        }
      },
    );

  // 21. go
  program
    .command("go")
    .description(getSubcommandDescription("go"))
    .argument("<branch>", 'Target branch name, or "-" to switch to the previous lane')
    .option("-x, --exec <cmd...>", "Launch a command/agent directly inside the lane (no shell)")
    .option("--no-up", "Skip running wtlane up after creating/switching to the worktree")
    .option("--no-proxy", "Skip starting/registering proxy routes")
    .option("--no-port-inject", "Disable automatic framework port passthrough for -x")
    .option("--service <name>", "Target port service name for -x framework port passthrough")
    .option("--skip-bootstrap", "Skip automatic worktree bootstrap")
    .option("--non-interactive", "Disable interactive prompts (strictly fail-closed on DB fuse)")
    .option("--unsafe-allow-primary-state", "Allow bypassing Primary-State Fuse")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (
        branch: string,
        cmdOpts: {
          exec?: string[];
          up?: boolean;
          proxy?: boolean;
          portInject?: boolean;
          service?: string;
          skipBootstrap?: boolean;
          nonInteractive?: boolean;
          unsafeAllowPrimaryState?: boolean;
          json?: boolean;
        },
      ) => {
        const asJson = Boolean(cmdOpts.json);
        const rawExecTokens = capturedGoExecTokens ?? cmdOpts.exec ?? null;
        capturedGoExecTokens = null;

        try {
          const [
            { formatGoReceipt, parseGoExecTokens, runGo, spawnDirectNoShell },
            { isColorEnabled, runUpWithPrimaryDbSelfHeal },
            { sanitizeTerminalText, stripDirectiveEnv },
          ] = await Promise.all([
            import("../core/go.js"),
            import("./self-heal.js"),
            import("../utils/terminal.js"),
          ]);

          const parsedExec = rawExecTokens ? parseGoExecTokens(rawExecTokens) : null;
          const isTTY = options.isTTY ?? Boolean(process.stderr.isTTY);
          const color = isColorEnabled({ isTTY, env: baseEnv });
          const stepState: Record<"worktree" | "deps" | "db" | "ports", string> = {
            worktree: "",
            deps: "",
            db: "",
            ports: "",
          };
          let drewProgress = false;

          const renderProgress = (
            step: "worktree" | "deps" | "db" | "ports",
            status: string,
          ): void => {
            if (asJson || !isTTY) {
              return;
            }
            stepState[step] = status;
            const fmt = (name: "worktree" | "deps" | "db" | "ports"): string => {
              const s = stepState[name];
              if (s === "done") return `${name} ${color ? "✓" : "ok"}`;
              if (s === "running") return `${name} ${color ? "…" : "..."}`;
              if (s === "failed") return `${name} ${color ? "\x1b[31m✗\x1b[0m" : "x"}`;
              return name;
            };
            const label = sanitizeTerminalText(branch === "-" ? "previous" : branch);
            const line = `${color ? "\x1b[2m" : ""}${label}   ${fmt("worktree")}   ${fmt("deps")}   ${fmt("db")}   ${fmt("ports")}${color ? "\x1b[0m" : ""}`;
            writeStderr(`\r\x1b[K${line}`);
            drewProgress = true;
          };

          const selfHealUpRunner = (upOpts: Parameters<typeof runUpWithPrimaryDbSelfHeal>[0]) => {
            if (drewProgress) {
              writeStderr("\r\x1b[K");
              drewProgress = false;
            }
            return runUpWithPrimaryDbSelfHeal(upOpts, {
              isTTY: options.isTTY,
              nonInteractive: Boolean(cmdOpts.nonInteractive),
              asJson,
              env: baseEnv,
              ...(options.stdin ? { stdin: options.stdin } : {}),
              writeStderr,
              ...(options.selfHealPromptFn ? { promptFn: options.selfHealPromptFn } : {}),
            });
          };

          let result: Awaited<ReturnType<typeof runGo>>;
          try {
            result = await runGo({
              target: branch,
              cwd: baseCwd,
              env: baseEnv,
              registry: registryOpts,
              homeDir: options.homeDir,
              noUp: cmdOpts.up === false,
              noProxy: cmdOpts.proxy === false,
              skipBootstrap: Boolean(cmdOpts.skipBootstrap),
              nonInteractive: Boolean(cmdOpts.nonInteractive),
              unsafeAllowPrimaryState: Boolean(cmdOpts.unsafeAllowPrimaryState),
              onProgress: renderProgress,
              upRunner: selfHealUpRunner,
            });
          } finally {
            if (drewProgress) {
              writeStderr("\r\x1b[K");
              drewProgress = false;
            }
          }

          emitWarnings(result.warnings);

          const workspace: JsonWorkspaceInfo = {
            ...(result.upResult?.worktree.workspaceId
              ? { workspace_id: result.upResult.worktree.workspaceId }
              : {}),
            slug: result.slug,
            path: result.worktreePath,
            is_primary: result.worktreePath === result.primaryWorktreePath,
            branch: result.branch,
          };

          if (asJson && !parsedExec) {
            const envelope = createSuccessEnvelope(
              "go",
              workspace,
              {
                branch: result.branch,
                slug: result.slug,
                worktree_path: result.worktreePath,
                created_worktree: result.createdWorktree,
                switched_to_previous: result.switchedToPrevious,
                up_skipped: result.upSkipped,
                directive_written: result.directiveWritten,
                duration_ms: result.durationMs,
                ports: result.upResult?.ports ?? {},
                routes: result.upResult?.routes ?? {},
                resources: result.upResult?.resources ?? {},
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else if (!asJson) {
            const execDisplay = parsedExec
              ? [parsedExec.command, ...parsedExec.args].join(" ")
              : undefined;
            writeStderr(formatGoReceipt(result, { color, execDisplay }));
          }

          if (parsedExec) {
            // P0-1: Always enforce Primary-State Fuse on the merged childEnv via prepareExecContext
            // (even under `--no-up -x`) and strip `WTLANE_DIRECTIVE_FILE` before spawning.
            const [{ prepareExecContext }, { applyFrameworkPortPassthrough }] = await Promise.all([
              import("../core/orchestrator.js"),
              import("../core/framework-port.js"),
            ]);
            const prepared = await prepareExecContext({
              worktreePath: result.worktreePath,
              registry: registryOpts,
              env: baseEnv,
              homeDir: options.homeDir,
              autoUp: cmdOpts.up !== false,
              unsafeAllowPrimaryState: Boolean(cmdOpts.unsafeAllowPrimaryState),
              upRunner: selfHealUpRunner,
            });
            emitWarnings(prepared.warnings);

            const autoInjectEnabled = await resolveAutoInjectPortEnabled(cmdOpts.portInject);
            const portPass = await applyFrameworkPortPassthrough({
              command: parsedExec.command,
              args: parsedExec.args,
              ports: prepared.ports,
              ...(cmdOpts.service ? { serviceName: cmdOpts.service } : {}),
              existingEnv: prepared.childEnv,
              cwd: result.worktreePath,
              enabled: autoInjectEnabled,
            });
            const childEnv: NodeJS.ProcessEnv = stripDirectiveEnv({
              ...prepared.childEnv,
              ...portPass.extraEnv,
            });
            const exitCode = await spawnDirectNoShell({
              command: parsedExec.command,
              args: portPass.args,
              cwd: result.worktreePath,
              env: childEnv,
              writeStderr,
            });
            setExitCode(exitCode);
            return;
          }

          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("go", asJson, error);
        }
      },
    );

  // 22. pr
  program
    .command("pr")
    .description(getSubcommandDescription("pr"))
    .argument(
      "<target>",
      "GitHub PR number (e.g. 142) or https://github.com/<owner>/<repo>/pull/<num>",
    )
    .option("--open", "Open the PR preview .localhost URL in the system browser")
    .option("--done", "Tear down the PR lane, remove its worktree, and delete temporary PR branch")
    .option("--force", "Force worktree removal during --done even if dirty")
    .option("--no-up", "Skip running wtlane up after creating the PR worktree")
    .option("--no-proxy", "Skip starting/registering proxy routes")
    .option("--skip-bootstrap", "Skip automatic worktree bootstrap")
    .option("--non-interactive", "Disable interactive prompts (strictly fail-closed on DB fuse)")
    .option("--unsafe-allow-primary-state", "Allow bypassing Primary-State Fuse")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (
        target: string,
        cmdOpts: {
          open?: boolean;
          done?: boolean;
          force?: boolean;
          up?: boolean;
          proxy?: boolean;
          skipBootstrap?: boolean;
          nonInteractive?: boolean;
          unsafeAllowPrimaryState?: boolean;
          json?: boolean;
        },
      ) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const [
            { formatPrDoneReceipt, formatPrPreviewReceipt, runPr },
            { isColorEnabled, runUpWithPrimaryDbSelfHeal },
          ] = await Promise.all([import("../core/pr.js"), import("./self-heal.js")]);

          const result = await runPr({
            target,
            cwd: baseCwd,
            env: baseEnv,
            registry: registryOpts,
            homeDir: options.homeDir,
            open: Boolean(cmdOpts.open),
            done: Boolean(cmdOpts.done),
            force: Boolean(cmdOpts.force),
            noUp: cmdOpts.up === false,
            noProxy: cmdOpts.proxy === false,
            skipBootstrap: Boolean(cmdOpts.skipBootstrap),
            nonInteractive: Boolean(cmdOpts.nonInteractive),
            unsafeAllowPrimaryState: Boolean(cmdOpts.unsafeAllowPrimaryState),
            ...(options.ghFetcher ? { ghFetcher: options.ghFetcher } : {}),
            ...(options.openBrowserFn ? { openBrowserFn: options.openBrowserFn } : {}),
            upRunner: (upOpts) =>
              runUpWithPrimaryDbSelfHeal(upOpts, {
                isTTY: options.isTTY,
                nonInteractive: Boolean(cmdOpts.nonInteractive),
                asJson: Boolean(cmdOpts.json),
                env: baseEnv,
                ...(options.stdin ? { stdin: options.stdin } : {}),
                writeStderr,
                ...(options.selfHealPromptFn ? { promptFn: options.selfHealPromptFn } : {}),
              }),
          });

          emitWarnings(result.warnings);
          const color = isColorEnabled({
            isTTY: options.isTTY ?? Boolean(process.stderr.isTTY),
            env: baseEnv,
          });

          if (result.mode === "done") {
            if (asJson) {
              const envelope = createSuccessEnvelope(
                "pr",
                null,
                {
                  mode: "done",
                  pr_number: result.prNumber,
                  branch: result.branch,
                  worktree_path: result.worktreePath,
                  removed_worktree: result.removedWorktree,
                  deleted_branch: result.deletedBranch,
                  duration_ms: result.durationMs,
                },
                result.warnings,
              );
              writeStdout(formatJsonEnvelope(envelope));
            } else {
              writeStderr(formatPrDoneReceipt(result, { color }));
            }
            setExitCode(EXIT_OK);
            return;
          }

          const workspace: JsonWorkspaceInfo = {
            ...(result.upResult?.worktree.workspaceId
              ? { workspace_id: result.upResult.worktree.workspaceId }
              : {}),
            slug: result.slug,
            path: result.worktreePath,
            is_primary: false,
            branch: result.branch,
          };

          if (asJson) {
            const envelope = createSuccessEnvelope(
              "pr",
              workspace,
              {
                mode: "preview",
                pr_number: result.prNumber,
                branch: result.branch,
                slug: result.slug,
                worktree_path: result.worktreePath,
                created_worktree: result.createdWorktree,
                metadata: result.metadata,
                preview_url: result.previewUrl,
                opened: result.opened,
                directive_written: result.directiveWritten,
                duration_ms: result.durationMs,
                ports: result.upResult?.ports ?? {},
                routes: result.upResult?.routes ?? {},
                resources: result.upResult?.resources ?? {},
              },
              result.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            writeStderr(formatPrPreviewReceipt(result, { color }));
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("pr", asJson, error);
        }
      },
    );

  // 23. snap (database time-machine for SQLite & PostgreSQL)
  const snapCmd = program.command("snap").description(getSubcommandDescription("snap"));

  snapCmd
    .command("save")
    .description("Save a point-in-time snapshot of this lane's isolated SQLite/PostgreSQL database")
    .argument("[name]", "Optional snapshot name (alphanumeric, '.', '_', '-')")
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--force", "Allow manual snapshot even if PostgreSQL database exceeds 500 MB")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (
        name: string | undefined,
        cmdOpts: { worktree?: string; config?: string; force?: boolean; json?: boolean },
      ) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const [{ saveLaneSnapshot }, { formatSnapMicroReceipt }, { isColorEnabled }] =
            await Promise.all([
              import("../core/snapshot.js"),
              import("./receipts.js"),
              import("./self-heal.js"),
            ]);
          const res = await saveLaneSnapshot({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            registry: registryOpts,
            env: baseEnv,
            homeDir: options.homeDir,
            name,
            kind: "manual",
            trigger: "manual",
            force: Boolean(cmdOpts.force),
          });
          emitWarnings(res.warnings);
          const workspace = toWorkspaceInfo(res.worktree, res.slug);
          if (asJson) {
            const envelope = createSuccessEnvelope(
              "snap save",
              workspace,
              {
                snapshot: res.snapshot,
                skipped: res.skipped,
                pg_over_500mb_skip: res.pgOver500MbSkip,
                pruned_snapshot_ids: res.prunedSnapshotIds,
                duration_ms: res.durationMs,
              },
              res.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            const color = isColorEnabled({
              isTTY: options.isTTY ?? Boolean(process.stderr.isTTY),
              env: baseEnv,
            });
            if (res.snapshot) {
              writeStderr(
                formatSnapMicroReceipt({
                  name: res.snapshot.name,
                  durationMs: res.durationMs,
                  color,
                }),
              );
              writeStdout(
                `Saved snapshot "${res.snapshot.name}" (${res.snapshot.id}) for "${res.slug}" in ${res.durationMs}ms\n`,
              );
            } else {
              writeStderr(
                formatSnapMicroReceipt({
                  skippedOver500Mb: true,
                  dbName: res.skippedDbName,
                  sizeMb: res.skippedSizeMb,
                  limitMb: res.limitMb,
                  color,
                }),
              );
            }
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("snap save", asJson, error);
        }
      },
    );

  snapCmd
    .command("restore")
    .description("Restore this lane's isolated SQLite/PostgreSQL database from a snapshot")
    .argument("[name]", 'Snapshot name, ID, or "latest"', "latest")
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--no-safety-snap", "Skip taking an automatic safety snapshot before restoring")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (
        name: string | undefined,
        cmdOpts: { worktree?: string; config?: string; safetySnap?: boolean; json?: boolean },
      ) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { restoreLaneSnapshot } = await import("../core/snapshot.js");
          const res = await restoreLaneSnapshot({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            registry: registryOpts,
            env: baseEnv,
            homeDir: options.homeDir,
            target: name ?? "latest",
            skipSafetySnapshot: cmdOpts.safetySnap === false,
          });
          emitWarnings(res.warnings);
          const workspace = toWorkspaceInfo(res.worktree, res.slug);
          if (asJson) {
            const envelope = createSuccessEnvelope(
              "snap restore",
              workspace,
              {
                restored: res.restored,
                safety_snapshot: res.safetySnapshot,
                safety_skipped_over_500mb: res.safetySkippedOver500Mb,
                duration_ms: res.durationMs,
              },
              res.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            const safetyNote = res.safetySnapshot
              ? ` (safety snapshot "${res.safetySnapshot.name}" saved first)`
              : "";
            writeStdout(
              `Restored "${res.slug}" to snapshot "${res.restored.name}" in ${res.durationMs}ms${safetyNote}\n`,
            );
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("snap restore", asJson, error);
        }
      },
    );

  snapCmd
    .command("list")
    .alias("ls")
    .description("List saved database snapshots for this lane")
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--json", "Output machine-readable JSON envelope")
    .action(async (cmdOpts: { worktree?: string; config?: string; json?: boolean }) => {
      const asJson = Boolean(cmdOpts.json);
      try {
        const { listLaneSnapshots } = await import("../core/snapshot.js");
        const res = await listLaneSnapshots({
          worktreePath: cmdOpts.worktree ?? baseCwd,
          configPath: cmdOpts.config,
          registry: registryOpts,
          env: baseEnv,
          homeDir: options.homeDir,
        });
        const workspace = toWorkspaceInfo(res.worktree, res.slug);
        if (asJson) {
          const envelope = createSuccessEnvelope("snap list", workspace, {
            snapshots: res.snapshots,
          });
          writeStdout(formatJsonEnvelope(envelope));
        } else if (res.snapshots.length === 0) {
          writeStdout(`No snapshots saved for lane "${res.slug}".\n`);
        } else {
          writeStdout("NAME                      KIND    SIZE      CREATED_AT                ID\n");
          for (const snap of res.snapshots) {
            const sizeKb =
              snap.size_bytes >= 1024 * 1024
                ? `${(snap.size_bytes / (1024 * 1024)).toFixed(1)} MB`
                : `${Math.max(1, Math.round(snap.size_bytes / 1024))} KB`;
            writeStdout(
              `${snap.name.slice(0, 24).padEnd(25)} ${snap.kind.padEnd(7)} ${sizeKb.padEnd(9)} ${snap.created_at.padEnd(25)} ${snap.id}\n`,
            );
          }
        }
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("snap list", asJson, error);
      }
    });

  snapCmd
    .command("delete")
    .alias("rm")
    .description("Delete a saved database snapshot by name or ID")
    .argument("<name>", "Snapshot name or ID to delete")
    .option("--worktree <path>", "Target git worktree directory")
    .option("--config <path>", "Explicit path to a wtlane.toml configuration file")
    .option("--json", "Output machine-readable JSON envelope")
    .action(
      async (name: string, cmdOpts: { worktree?: string; config?: string; json?: boolean }) => {
        const asJson = Boolean(cmdOpts.json);
        try {
          const { deleteLaneSnapshot } = await import("../core/snapshot.js");
          const res = await deleteLaneSnapshot({
            worktreePath: cmdOpts.worktree ?? baseCwd,
            configPath: cmdOpts.config,
            registry: registryOpts,
            env: baseEnv,
            homeDir: options.homeDir,
            target: name,
          });
          emitWarnings(res.warnings);
          const workspace = toWorkspaceInfo(res.worktree, res.slug);
          if (asJson) {
            const envelope = createSuccessEnvelope(
              "snap delete",
              workspace,
              {
                deleted: res.deleted,
                remaining_count: res.remaining.length,
              },
              res.warnings,
            );
            writeStdout(formatJsonEnvelope(envelope));
          } else {
            writeStdout(
              `Deleted snapshot "${res.deleted.name}" (${res.deleted.id}) from "${res.slug}"\n`,
            );
          }
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("snap delete", asJson, error);
        }
      },
    );

  // 24. shell-init
  program
    .command("shell-init")
    .description(getSubcommandDescription("shell-init"))
    .argument("[shell]", "Target shell: zsh, bash, or fish (inferred from $SHELL when omitted)")
    .option("--no-prompt", "Omit zero-fork [wt:<lane>] prompt badge setup")
    .option("--starship", "Print Starship prompt configuration snippet for WTLANE_LANE")
    .action(
      async (shell: string | undefined, cmdOpts: { prompt?: boolean; starship?: boolean }) => {
        try {
          const { renderShellInitScript } = await import("./shell-init.js");
          const rendered = renderShellInitScript({
            shell,
            env: baseEnv,
            noPrompt: cmdOpts.prompt === false,
            starship: Boolean(cmdOpts.starship),
          });
          writeStdout(rendered.script);
          setExitCode(EXIT_OK);
        } catch (error) {
          handleCommandError("shell-init", false, error);
        }
      },
    );

  // Wrap parseAsync so:
  // 1. Bare `wtlane` (no subcommand) launches the inline interactive picker on TTY
  //    or degrades to slim 6-verb help on non-TTY / CI while keeping Commander's
  //    native `unknown command` error for invalid subcommands.
  // 2. `wtlane --help --all` prints full Plumbing help.
  // 3. `wtlane go <branch> -x <cmd...>` captures all tokens after `-x`/`--exec` verbatim.
  const originalParseAsync = program.parseAsync.bind(program);
  program.parseAsync = async (
    argv?: readonly string[],
    parseOptions?: Parameters<Command["parseAsync"]>[1],
  ) => {
    capturedGoExecTokens = null;
    const effectiveArgv = argv ?? process.argv;
    const rawArgs = effectiveArgv.slice(2);

    if (rawArgs.length === 0) {
      try {
        const { isInteractiveTerminal } = await import("./self-heal.js");
        const interactive = isInteractiveTerminal({
          isTTY: options.isTTY,
          env: baseEnv,
        });

        if (!interactive) {
          writeStdout(
            renderTopLevelHelp({
              all: false,
              env: baseEnv,
              isTTY: false,
            }),
          );
          setExitCode(EXIT_OK);
          return program;
        }

        const { runInteractiveLanePicker } = await import("./picker.js");
        await runInteractiveLanePicker({
          cwd: baseCwd,
          env: baseEnv,
          ...(options.stateDir ? { stateDir: options.stateDir } : {}),
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          ...(options.stdin ? { stdin: options.stdin } : {}),
          writeStderr,
          isTTY: true,
        });
        setExitCode(EXIT_OK);
      } catch (error) {
        handleCommandError("picker", false, error);
      }
      return program;
    }

    if (
      (rawArgs.length === 1 && rawArgs[0] === "--all") ||
      (rawArgs.length === 2 &&
        (rawArgs.includes("--help") || rawArgs.includes("-h")) &&
        rawArgs.includes("--all"))
    ) {
      writeStdout(
        renderTopLevelHelp({
          all: true,
          env: baseEnv,
          isTTY: options.isTTY,
        }),
      );
      setExitCode(EXIT_OK);
      return program;
    }

    if (effectiveArgv[2] === "go") {
      const rest = effectiveArgv.slice(3);
      const execIdx = rest.findIndex(
        (tok) => tok === "-x" || tok === "--exec" || tok.startsWith("--exec="),
      );
      const hasHelpBeforeExec = rest
        .slice(0, execIdx === -1 ? rest.length : execIdx)
        .some((tok) => tok === "--help" || tok === "-h");
      if (!hasHelpBeforeExec && execIdx !== -1) {
        const execTok = rest[execIdx] ?? "";
        if (execTok.startsWith("--exec=")) {
          const inlineCmd = execTok.slice("--exec=".length);
          capturedGoExecTokens = [inlineCmd, ...rest.slice(execIdx + 1)];
        } else {
          capturedGoExecTokens = rest.slice(execIdx + 1);
        }
        const trimmedArgv = [...effectiveArgv.slice(0, 3), ...rest.slice(0, execIdx)];
        return originalParseAsync(trimmedArgv, parseOptions);
      }
    }
    return originalParseAsync(effectiveArgv, parseOptions);
  };

  return program;
}

export async function runCli(
  argv: readonly string[] = process.argv,
  options: CreateProgramOptions = {},
): Promise<void> {
  const program = createProgram(options);
  await program.parseAsync([...argv]);
}
