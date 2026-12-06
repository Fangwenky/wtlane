import pkg from "../../package.json" with { type: "json" };

export interface HelpRow {
  readonly command: string;
  readonly args?: string;
  readonly description: string;
  readonly flagHint?: string;
}

export const CORE_HELP_ROWS: readonly HelpRow[] = [
  {
    command: "go",
    args: "<branch|->",
    description: "Create or switch to a lane, cd into it",
    flagHint: "-x claude",
  },
  {
    command: "pr",
    args: "<num|url>",
    description: "Try a pull request in its own lane",
    flagHint: "--done",
  },
  {
    command: "run",
    args: "<cmd…>",
    description: "Run a dev server with the lane's ports",
  },
  {
    command: "snap",
    args: "[save|restore]",
    description: "Snapshot or roll back the lane's database",
  },
  {
    command: "ui · top",
    description: "Control Tower in the browser · terminal",
  },
  {
    command: "down",
    description: "Stop the lane, free its ports and memory",
  },
] as const;

export const PLUMBING_HELP_ROWS: readonly HelpRow[] = [
  { command: "up", description: "Provision ports, isolated state, env, and routes" },
  { command: "status", description: "Show registered lanes, ports, state, and routes" },
  { command: "ps", description: "List managed processes and unmanaged listening ports" },
  { command: "logs", description: "Read or follow redacted logs for managed processes" },
  { command: "env", description: "Render or inspect isolated environment variables" },
  {
    command: "exec",
    args: "-- <cmd…>",
    description: "Alias target of run; run command in lane env",
  },
  { command: "init", description: "Create repo or --global sidecar wtlane config" },
  {
    command: "doctor",
    description: "Diagnose toolchain, backends, and proxy",
    flagHint: "--fix",
  },
  { command: "gc", description: "Clean orphaned resources from removed git worktrees" },
  { command: "proxy", description: "Manage local HTTP/WS reverse proxy on port 1355" },
  { command: "wt", args: "<add|remove>", description: "Wrap git worktree add/remove with up/down" },
  {
    command: "mcp",
    description: "Start stdio MCP server for AI agents",
    flagHint: "--allow-ops",
  },
  { command: "config", args: "show", description: "Inspect effective resolved config and storage" },
  { command: "setup", description: "Configure global Skill, MCP, and tiered guard hooks" },
  { command: "hook", description: "Run deterministic guard hooks for AI coding agents" },
  { command: "trust", description: "Approve, inspect, or revoke repository hook trust" },
  { command: "bootstrap", description: "Hydrate linked worktree files and CoW node_modules" },
  {
    command: "shell-init",
    args: "[shell]",
    description: "Emit zero-eval shell cd integration & badge",
  },
] as const;

export const HELP_EXAMPLES: readonly {
  readonly command: string;
  readonly comment: string;
}[] = [
  { command: "wtlane go feat-auth -x claude", comment: "new lane, open Claude Code in it" },
  { command: "wtlane pr 142", comment: "review PR #142 without touching main" },
  { command: "wtlane doctor --fix", comment: "something off? repair it" },
] as const;

export const HELP_PLUMBING_FOOTER = `Run wtlane --help --all for ${PLUMBING_HELP_ROWS.length} plumbing commands`;

const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_DIM = "\x1b[2m";

function shouldColorHelp(options: {
  readonly color?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly isTTY?: boolean;
}): boolean {
  if (options.color !== undefined) {
    return options.color;
  }
  const env = options.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.TERM === "dumb") {
    return false;
  }
  return Boolean(options.isTTY ?? process.stdout.isTTY);
}

function formatHelpRow(row: HelpRow, color: boolean): string {
  const bold = (t: string): string => (color ? `${ANSI_BOLD}${t}${ANSI_RESET}` : t);
  const dim = (t: string): string => (color ? `${ANSI_DIM}${t}${ANSI_RESET}` : t);

  const plainCmd = row.args ? `${row.command} ${row.args}` : row.command;
  const styledCmd = row.args ? `${bold(row.command)} ${dim(row.args)}` : bold(row.command);
  const cmdPad = Math.max(2, 23 - plainCmd.length);

  if (row.flagHint) {
    const descPad = Math.max(2, 44 - row.description.length);
    return `  ${styledCmd}${" ".repeat(cmdPad)}${row.description}${" ".repeat(descPad)}${dim(row.flagHint)}`;
  }

  return `  ${styledCmd}${" ".repeat(cmdPad)}${row.description}`;
}

/**
 * Renders the zero-dependency slim 6-verb top-level help (Designer spec §10),
 * or full help including all Plumbing commands when `all: true`.
 */
export function renderTopLevelHelp(
  options: {
    readonly all?: boolean;
    readonly color?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly isTTY?: boolean;
  } = {},
): string {
  const color = shouldColorHelp(options);
  const bold = (t: string): string => (color ? `${ANSI_BOLD}${t}${ANSI_RESET}` : t);
  const dim = (t: string): string => (color ? `${ANSI_DIM}${t}${ANSI_RESET}` : t);

  const lines: string[] = [
    `${bold("wtlane")} ${pkg.version}  isolated lanes for parallel coding agents`,
    "",
    `${dim("Usage")}  wtlane <command> [options]      ${dim("no command: pick a lane")}`,
    "",
    ...CORE_HELP_ROWS.map((row) => formatHelpRow(row, color)),
    "",
    dim("Examples"),
    ...HELP_EXAMPLES.map((ex) => {
      const pad = Math.max(2, 34 - ex.command.length);
      return `  ${ex.command}${" ".repeat(pad)}${dim(ex.comment)}`;
    }),
  ];

  if (options.all) {
    lines.push("", dim("Plumbing"), ...PLUMBING_HELP_ROWS.map((row) => formatHelpRow(row, color)));
  } else {
    lines.push("", dim(HELP_PLUMBING_FOOTER));
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Detects top-level `--help` / `-h` (optionally paired with `--all`) directly
 * from `process.argv` so `wtlane --help` never imports Commander or heavy deps.
 */
export function matchTopLevelHelpArgv(
  argv: readonly string[],
): { readonly matched: true; readonly all: boolean } | { readonly matched: false } {
  const args = argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { matched: true, all: false };
  }
  if (args.length === 2) {
    const [a, b] = args;
    const hasHelp = a === "--help" || a === "-h" || b === "--help" || b === "-h";
    const hasAll = a === "--all" || b === "--all";
    if (hasHelp && hasAll) {
      return { matched: true, all: true };
    }
  }
  return { matched: false };
}
