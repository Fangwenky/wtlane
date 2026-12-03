import { Command } from "commander";
import pkg from "../../package.json" with { type: "json" };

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
] as const;

export interface CreateProgramOptions {
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  onExitCode?: (code: number) => void;
}

export function createProgram(options: CreateProgramOptions = {}): Command {
  const writeStdout = options.stdout ?? ((msg: string) => process.stdout.write(msg));
  const writeStderr = options.stderr ?? ((msg: string) => process.stderr.write(msg));
  const setExitCode =
    options.onExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });

  const program = new Command();

  program
    .name("wtlane")
    .description(
      "Declarative runtime resource, port, database & Docker Compose isolation orchestrator for parallel git worktrees",
    )
    .version(pkg.version, "-V, --version", "Output the current wtlane version")
    .configureOutput({
      writeOut: writeStdout,
      writeErr: writeStderr,
    });

  for (const sub of CLI_SUBCOMMANDS) {
    const cmd = program.command(sub.name).description(sub.description);

    if (sub.name === "exec") {
      cmd.allowUnknownOption().allowExcessArguments();
    }

    cmd.action(() => {
      writeStderr(
        `wtlane ${sub.name}: not implemented yet (scaffolded in M0; implementation lands in upcoming milestones).\n`,
      );
      setExitCode(EXIT_NOT_IMPLEMENTED);
    });
  }

  return program;
}

export async function runCli(
  argv: readonly string[] = process.argv,
  options: CreateProgramOptions = {},
): Promise<void> {
  const program = createProgram(options);
  await program.parseAsync([...argv]);
}
