import { readFile } from "node:fs/promises";
import path from "node:path";

export type SupportedFramework =
  | "next"
  | "vite"
  | "nuxt"
  | "astro"
  | "remix"
  | "uvicorn"
  | "flask"
  | "django"
  | "rails";

export interface FrameworkPortInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly ports: Readonly<Record<string, number>>;
  readonly serviceName?: string;
  readonly preferredPort?: number;
  readonly existingEnv?: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
  readonly packageScripts?: Readonly<Record<string, string>>;
}

export interface FrameworkPortResult {
  readonly command: string;
  readonly args: readonly string[];
  readonly extraEnv: Readonly<Record<string, string>>;
  readonly injectedArgs: readonly string[];
  readonly injected: boolean;
  readonly framework?: SupportedFramework;
  readonly skippedReason?: string;
}

const PREFERRED_PORT_SERVICE_KEYS = ["web", "app", "frontend", "http", "server", "api"] as const;

const DIRECT_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const SUBCOMMAND_RUNNERS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(["exec", "dlx"]),
  npm: new Set(["exec"]),
  yarn: new Set(["exec", "dlx"]),
  bun: new Set(["x"]),
  uv: new Set(["run"]),
  poetry: new Set(["run"]),
  pipenv: new Set(["run"]),
  bundle: new Set(["exec"]),
};

const RUNNER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  npx: new Set(["-p", "--package", "-c", "--call"]),
  npm: new Set(["-p", "--package", "-w", "--workspace", "-c", "--call"]),
  pnpm: new Set(["--filter", "-F", "--dir", "-C"]),
  yarn: new Set(["--cwd"]),
  uv: new Set(["--with", "--python", "-p", "--extra", "--group", "--directory", "--project"]),
  poetry: new Set(["--directory", "-C"]),
};

const PYTHON_BIN_PATTERN = /^(?:python(?:3(?:\.\d+)?)?|py)$/;

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const RESERVED_PM_COMMANDS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "uninstall",
  "update",
  "up",
  "upgrade",
  "exec",
  "dlx",
  "x",
  "create",
  "init",
  "publish",
  "pack",
  "audit",
  "outdated",
  "list",
  "ls",
  "why",
  "cache",
  "config",
  "login",
  "logout",
  "whoami",
  "version",
  "help",
  "prune",
  "store",
]);

const GENERIC_PORT_FLAG_PATTERN =
  /^(?:--port(?:=.*)?|-p(?:=\d+|\d+)?|--bind(?:=.*)?|--listen(?:=.*)?)$/i;
const STRICT_HELP_OR_VERSION_FLAG_PATTERN = /^(?:--help|--version|-V)$/;
const DJANGO_ADDR_PORT_PATTERN = /^(?:\d{1,5}|(?:\[[^\]]+\]|[^\s:-][^:\s]*):\d{1,5})$/;
const SHELL_CHAIN_PATTERN = /[;&|><`$()]/;
const FRAMEWORK_PORT_ENV_KEYS: Readonly<Record<SupportedFramework, readonly string[]>> = {
  next: ["PORT"],
  vite: ["VITE_PORT", "PORT"],
  nuxt: ["NUXT_PORT", "NITRO_PORT", "PORT"],
  astro: ["PORT"],
  remix: ["PORT"],
  uvicorn: ["UVICORN_PORT", "PORT"],
  flask: ["FLASK_RUN_PORT", "PORT"],
  django: ["PORT"],
  rails: ["PORT"],
};

/**
 * Picks the target HTTP port for framework passthrough from a lane's port map.
 * When `serviceName` is explicitly provided, selects that service's port strictly
 * (returning `undefined` if unknown so we never inject another service's port).
 */
export function selectPrimaryLanePort(
  ports: Readonly<Record<string, number>>,
  preferredPort?: number,
  serviceName?: string,
): number | undefined {
  if (
    preferredPort !== undefined &&
    Number.isInteger(preferredPort) &&
    preferredPort >= 1 &&
    preferredPort <= 65535
  ) {
    return preferredPort;
  }
  if (serviceName !== undefined && serviceName.trim().length > 0) {
    const named = ports[serviceName.trim()];
    return named !== undefined && Number.isInteger(named) && named >= 1 && named <= 65535
      ? named
      : undefined;
  }
  for (const key of PREFERRED_PORT_SERVICE_KEYS) {
    const candidate = ports[key];
    if (
      candidate !== undefined &&
      Number.isInteger(candidate) &&
      candidate >= 1 &&
      candidate <= 65535
    ) {
      return candidate;
    }
  }
  for (const candidate of Object.values(ports)) {
    if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) {
      return candidate;
    }
  }
  return undefined;
}

function baseCommandName(raw: string): string {
  const base = path.basename(raw.trim()).toLowerCase();
  return base.replace(/\.(?:cmd|exe|bat|ps1|mjs|cjs|js)$/i, "");
}

function hasHelpOrVersionFlag(
  args: readonly string[],
  options?: { readonly shortHIsHost?: boolean },
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (STRICT_HELP_OR_VERSION_FLAG_PATTERN.test(token)) {
      return true;
    }
    if (token === "-h") {
      if (options?.shortHIsHost) {
        // In Flask (`flask run -h 0.0.0.0`), `-h` is `--host <host>`, NOT `--help`.
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          i += 1;
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

function hasExplicitPortFlag(
  args: readonly string[],
  options?: { allowShortB?: boolean },
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (GENERIC_PORT_FLAG_PATTERN.test(token)) {
      return true;
    }
    if (options?.allowShortB && (token === "-b" || token.startsWith("-b="))) {
      return true;
    }
  }
  return false;
}

function hasExplicitDjangoAddrPort(argsAfterRunserver: readonly string[]): boolean {
  for (let i = 0; i < argsAfterRunserver.length; i += 1) {
    const token = argsAfterRunserver[i] ?? "";
    if (token === "--") {
      continue;
    }
    if (token.startsWith("-")) {
      if (
        !token.includes("=") &&
        (token === "--settings" ||
          token === "--pythonpath" ||
          token === "--verbosity" ||
          token === "-v")
      ) {
        i += 1;
      }
      continue;
    }
    if (DJANGO_ADDR_PORT_PATTERN.test(token)) {
      return true;
    }
  }
  return false;
}

interface UnwrappedCommand {
  readonly bin: string;
  readonly rawBin: string;
  readonly args: readonly string[];
  readonly usedNpmExec: boolean;
}

function unwrapRunnerPrefix(command: string, args: readonly string[]): UnwrappedCommand {
  let curBin = command;
  let curArgs = [...args];
  let usedNpmExec = false;

  for (let depth = 0; depth < 3; depth += 1) {
    const name = baseCommandName(curBin);
    const valueFlags = RUNNER_VALUE_FLAGS[name];

    if (DIRECT_RUNNERS.has(name)) {
      let idx = 0;
      while (idx < curArgs.length && (curArgs[idx] ?? "").startsWith("-")) {
        const flag = curArgs[idx] ?? "";
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (valueFlags?.has(flag) && idx + 1 < curArgs.length) {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      if (idx < curArgs.length) {
        curBin = curArgs[idx] ?? curBin;
        curArgs = curArgs.slice(idx + 1);
        continue;
      }
      break;
    }

    const subSet = SUBCOMMAND_RUNNERS[name];
    if (subSet && curArgs.length >= 2) {
      const first = (curArgs[0] ?? "").toLowerCase();
      if (subSet.has(first)) {
        if (name === "npm" && first === "exec") {
          usedNpmExec = true;
        }
        let idx = 1;
        while (idx < curArgs.length && (curArgs[idx] ?? "").startsWith("-")) {
          const flag = curArgs[idx] ?? "";
          if (flag === "--") {
            idx += 1;
            break;
          }
          if (valueFlags?.has(flag) && idx + 1 < curArgs.length) {
            idx += 2;
          } else {
            idx += 1;
          }
        }
        if (idx < curArgs.length) {
          curBin = curArgs[idx] ?? curBin;
          curArgs = curArgs.slice(idx + 1);
          continue;
        }
      }
    }

    break;
  }

  return {
    bin: baseCommandName(curBin),
    rawBin: curBin,
    args: curArgs,
    usedNpmExec,
  };
}

interface FrameworkMatch {
  readonly framework: SupportedFramework;
  readonly cliArgsToInject: readonly string[];
  readonly extraEnv: Readonly<Record<string, string>>;
  readonly alreadySpecified: boolean;
  readonly usedNpmExec: boolean;
}

function matchDirectFramework(
  rawCommand: string,
  rawArgs: readonly string[],
  port: number,
): FrameworkMatch | null {
  const unwrapped = unwrapRunnerPrefix(rawCommand, rawArgs);
  const { bin, rawBin, args, usedNpmExec } = unwrapped;
  const portStr = String(port);

  // 1. Python module runners: `python3.12 -m uvicorn ...`, `python -m flask run`, `python manage.py runserver`
  if (PYTHON_BIN_PATTERN.test(bin) && args.length >= 1) {
    let idx = 0;
    while (idx < args.length && /^-[uBOEsS]+$/.test(args[idx] ?? "")) {
      idx += 1;
    }
    const token = args[idx] ?? "";
    if (token === "-m" && idx + 1 < args.length) {
      const mod = (args[idx + 1] ?? "").toLowerCase();
      const modArgs = args.slice(idx + 2);
      if (mod === "uvicorn") {
        return {
          framework: "uvicorn",
          cliArgsToInject: ["--port", portStr],
          extraEnv: { PORT: portStr },
          alreadySpecified: hasExplicitPortFlag(modArgs),
          usedNpmExec,
        };
      }
      if (mod === "flask") {
        return matchFlaskArgs(modArgs, portStr, usedNpmExec);
      }
      return null;
    }
    if (path.basename(token).toLowerCase() === "manage.py") {
      return matchDjangoArgs(args.slice(idx + 1), portStr, usedNpmExec);
    }
    return null;
  }

  // Direct `./manage.py runserver`
  if (path.basename(rawBin).toLowerCase() === "manage.py") {
    return matchDjangoArgs(args, portStr, usedNpmExec);
  }

  // 2. Next.js: `next dev` / `next start`
  if (bin === "next") {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "dev" || sub === "start") {
      return {
        framework: "next",
        cliArgsToInject: ["--port", portStr],
        extraEnv: { PORT: portStr },
        alreadySpecified: hasExplicitPortFlag(args.slice(1)),
        usedNpmExec,
      };
    }
    return null;
  }

  // 3. Vite: `vite`, `vite dev`, `vite preview` (never `vite build` / `vite optimize`)
  if (bin === "vite") {
    const first = (args[0] ?? "").toLowerCase();
    if (first === "build" || first === "optimize") {
      return null;
    }
    const hasStrictPort = args.includes("--strictPort");
    return {
      framework: "vite",
      cliArgsToInject: hasStrictPort ? ["--port", portStr] : ["--port", portStr, "--strictPort"],
      extraEnv: { PORT: portStr, VITE_PORT: portStr },
      alreadySpecified: hasExplicitPortFlag(args),
      usedNpmExec,
    };
  }

  // 4. Nuxt: `nuxt dev` / `nuxt preview` / `nuxi dev` / `nuxi preview`
  if (bin === "nuxt" || bin === "nuxi") {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "dev" || sub === "preview") {
      return {
        framework: "nuxt",
        cliArgsToInject: ["--port", portStr],
        extraEnv: { PORT: portStr, NUXT_PORT: portStr },
        alreadySpecified: hasExplicitPortFlag(args.slice(1)),
        usedNpmExec,
      };
    }
    return null;
  }

  // 5. Astro: `astro dev` / `astro preview`
  if (bin === "astro") {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "dev" || sub === "preview") {
      return {
        framework: "astro",
        cliArgsToInject: ["--port", portStr],
        extraEnv: { PORT: portStr },
        alreadySpecified: hasExplicitPortFlag(args.slice(1)),
        usedNpmExec,
      };
    }
    return null;
  }

  // 6. Remix: `remix vite:dev` / `remix dev`
  if (bin === "remix") {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "vite:dev" || sub === "dev") {
      return {
        framework: "remix",
        cliArgsToInject: ["--port", portStr],
        extraEnv: { PORT: portStr },
        alreadySpecified: hasExplicitPortFlag(args.slice(1)),
        usedNpmExec,
      };
    }
    return null;
  }

  // 7. Uvicorn: `uvicorn app:app`
  if (bin === "uvicorn") {
    return {
      framework: "uvicorn",
      cliArgsToInject: ["--port", portStr],
      extraEnv: { PORT: portStr },
      alreadySpecified: hasExplicitPortFlag(args),
      usedNpmExec,
    };
  }

  // 8. Flask: `flask run` / `flask --app app run`
  if (bin === "flask") {
    return matchFlaskArgs(args, portStr, usedNpmExec);
  }

  // 9. Rails: `rails server` / `rails s` / `bin/rails s`
  if (bin === "rails") {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "server" || sub === "s") {
      return {
        framework: "rails",
        cliArgsToInject: ["-p", portStr],
        extraEnv: { PORT: portStr },
        alreadySpecified: hasExplicitPortFlag(args.slice(1)),
        usedNpmExec,
      };
    }
    return null;
  }

  return null;
}

function matchFlaskArgs(
  args: readonly string[],
  portStr: string,
  usedNpmExec: boolean,
): FrameworkMatch | null {
  let runIdx = -1;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--app" || token === "-A" || token === "-e" || token === "--env-file") {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    if (token === "run") {
      runIdx = i;
    }
    break;
  }
  if (runIdx === -1) {
    return null;
  }
  const afterRun = args.slice(runIdx + 1);
  return {
    framework: "flask",
    cliArgsToInject: ["--port", portStr],
    extraEnv: { PORT: portStr, FLASK_RUN_PORT: portStr },
    alreadySpecified: hasExplicitPortFlag(afterRun),
    usedNpmExec,
  };
}

function matchDjangoArgs(
  args: readonly string[],
  portStr: string,
  usedNpmExec: boolean,
): FrameworkMatch | null {
  const sub = (args[0] ?? "").toLowerCase();
  if (sub !== "runserver") {
    return null;
  }
  const afterRunserver = args.slice(1);
  const usesIpv6 = afterRunserver.includes("--ipv6") || afterRunserver.includes("-6");
  const bindTarget = usesIpv6 ? `[::1]:${portStr}` : `127.0.0.1:${portStr}`;
  return {
    framework: "django",
    cliArgsToInject: [bindTarget],
    extraEnv: { PORT: portStr },
    alreadySpecified: hasExplicitDjangoAddrPort(afterRunserver),
    usedNpmExec,
  };
}

function extractPackageManagerScript(
  command: string,
  args: readonly string[],
): {
  readonly pm: string;
  readonly scriptName: string;
  readonly userExtraArgs: readonly string[];
} | null {
  const pm = baseCommandName(command);
  if (!PACKAGE_MANAGERS.has(pm) || args.length === 0) {
    return null;
  }

  const first = args[0] ?? "";
  if ((first === "run" || first === "run-script") && args.length >= 2) {
    const scriptName = args[1] ?? "";
    if (!scriptName || scriptName.startsWith("-")) {
      return null;
    }
    return { pm, scriptName, userExtraArgs: args.slice(2) };
  }

  if (first === "start") {
    return { pm, scriptName: "start", userExtraArgs: args.slice(1) };
  }

  if (pm !== "npm") {
    if (!first || first.startsWith("-") || RESERVED_PM_COMMANDS.has(first.toLowerCase())) {
      return null;
    }
    return { pm, scriptName: first, userExtraArgs: args.slice(1) };
  }

  return null;
}

function buildSafeExtraEnv(
  candidateEnv: Readonly<Record<string, string>>,
  existingEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidateEnv)) {
    if (!existingEnv || existingEnv[key] === undefined || existingEnv[key] === "") {
      out[key] = value;
    }
  }
  return out;
}

function hasFrameworkPortEnvInRecord(
  framework: SupportedFramework,
  envRecord: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!envRecord) {
    return false;
  }
  for (const key of FRAMEWORK_PORT_ENV_KEYS[framework]) {
    if (key !== "PORT" && envRecord[key] && envRecord[key].trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Pure, zero-dependency framework port smart passthrough resolver.
 * Never mutates user commands that already specify an explicit port flag,
 * pass `--help`/`--version`, or unrecognized commands (Express/Fastify/Go receive safe `PORT` env only).
 */
export function resolveFrameworkPortPassthrough(input: FrameworkPortInput): FrameworkPortResult {
  if (input.enabled === false) {
    return {
      command: input.command,
      args: [...input.args],
      extraEnv: {},
      injectedArgs: [],
      injected: false,
      skippedReason: "disabled",
    };
  }

  if (hasHelpOrVersionFlag(input.args, { shortHIsHost: true })) {
    return {
      command: input.command,
      args: [...input.args],
      extraEnv: {},
      injectedArgs: [],
      injected: false,
      skippedReason: "help_or_version",
    };
  }

  const port = selectPrimaryLanePort(input.ports, input.preferredPort, input.serviceName);
  if (port === undefined) {
    return {
      command: input.command,
      args: [...input.args],
      extraEnv: {},
      injectedArgs: [],
      injected: false,
      skippedReason: "no_lane_port",
    };
  }

  const portStr = String(port);

  // 1. Direct framework command detection
  const directMatch = matchDirectFramework(input.command, input.args, port);
  if (directMatch) {
    if (directMatch.framework !== "flask" && hasHelpOrVersionFlag(input.args)) {
      return {
        command: input.command,
        args: [...input.args],
        extraEnv: {},
        injectedArgs: [],
        injected: false,
        skippedReason: "help_or_version",
      };
    }
    if (
      directMatch.alreadySpecified ||
      hasFrameworkPortEnvInRecord(directMatch.framework, input.existingEnv)
    ) {
      return {
        command: input.command,
        args: [...input.args],
        extraEnv: {},
        injectedArgs: [],
        injected: false,
        framework: directMatch.framework,
        skippedReason: "user_specified_port",
      };
    }

    const needsDoubleDash = directMatch.usedNpmExec && !input.args.includes("--");
    const cliToAppend = needsDoubleDash
      ? ["--", ...directMatch.cliArgsToInject]
      : [...directMatch.cliArgsToInject];
    const extraEnv = buildSafeExtraEnv(directMatch.extraEnv, input.existingEnv);
    return {
      command: input.command,
      args: [...input.args, ...cliToAppend],
      extraEnv,
      injectedArgs: cliToAppend,
      injected: true,
      framework: directMatch.framework,
    };
  }

  // 2. Package manager script detection (`pnpm dev`, `npm run dev`, `npm start`, `npm run-script dev`, `yarn dev`, `bun run dev`)
  const pmScript = extractPackageManagerScript(input.command, input.args);
  if (pmScript && input.packageScripts) {
    const scriptBody = input.packageScripts[pmScript.scriptName]?.trim();
    if (scriptBody && !SHELL_CHAIN_PATTERN.test(scriptBody)) {
      const tokens = scriptBody.split(/\s+/).filter((t) => t.length > 0);
      let startIdx = 0;
      const scriptEnvAssignments: Record<string, string> = {};
      while (startIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[startIdx] ?? "")) {
        const assign = tokens[startIdx] ?? "";
        const eqIdx = assign.indexOf("=");
        if (eqIdx > 0) {
          scriptEnvAssignments[assign.slice(0, eqIdx)] = assign.slice(eqIdx + 1);
        }
        startIdx += 1;
      }
      const scriptBin = tokens[startIdx];
      const scriptArgs = tokens.slice(startIdx + 1);
      if (scriptBin) {
        const scriptMatch = matchDirectFramework(scriptBin, scriptArgs, port);
        if (scriptMatch) {
          if (scriptMatch.framework !== "flask" && hasHelpOrVersionFlag(input.args)) {
            return {
              command: input.command,
              args: [...input.args],
              extraEnv: {},
              injectedArgs: [],
              injected: false,
              skippedReason: "help_or_version",
            };
          }
          const scriptSetsFrameworkPort =
            Boolean(scriptEnvAssignments.PORT) ||
            hasFrameworkPortEnvInRecord(scriptMatch.framework, scriptEnvAssignments);
          const userSpecified =
            scriptMatch.alreadySpecified ||
            scriptSetsFrameworkPort ||
            hasFrameworkPortEnvInRecord(scriptMatch.framework, input.existingEnv) ||
            hasExplicitPortFlag(pmScript.userExtraArgs) ||
            (scriptMatch.framework === "django" &&
              hasExplicitDjangoAddrPort(pmScript.userExtraArgs));
          if (userSpecified) {
            return {
              command: input.command,
              args: [...input.args],
              extraEnv: {},
              injectedArgs: [],
              injected: false,
              framework: scriptMatch.framework,
              skippedReason: "user_specified_port",
            };
          }

          const needsDoubleDash = pmScript.pm === "npm" && !input.args.includes("--");
          const cliToAppend = needsDoubleDash
            ? ["--", ...scriptMatch.cliArgsToInject]
            : [...scriptMatch.cliArgsToInject];
          const extraEnv = buildSafeExtraEnv(scriptMatch.extraEnv, input.existingEnv);
          return {
            command: input.command,
            args: [...input.args, ...cliToAppend],
            extraEnv,
            injectedArgs: cliToAppend,
            injected: true,
            framework: scriptMatch.framework,
          };
        }
      }
    }
  }

  if (hasHelpOrVersionFlag(input.args)) {
    return {
      command: input.command,
      args: [...input.args],
      extraEnv: {},
      injectedArgs: [],
      injected: false,
      skippedReason: "help_or_version",
    };
  }

  // 3. Fallback for Express / Fastify / Go / generic servers:
  // never touch CLI args, only ensure `PORT` env var is available if unset.
  const fallbackEnv = buildSafeExtraEnv({ PORT: portStr }, input.existingEnv);
  return {
    command: input.command,
    args: [...input.args],
    extraEnv: fallbackEnv,
    injectedArgs: [],
    injected: false,
    skippedReason: "unmatched_command",
  };
}

/**
 * Async wrapper that optionally inspects `<cwd>/package.json#scripts` before
 * resolving framework port passthrough.
 */
export async function applyFrameworkPortPassthrough(
  input: Omit<FrameworkPortInput, "packageScripts"> & { readonly cwd?: string },
): Promise<FrameworkPortResult> {
  let packageScripts: Record<string, string> | undefined;

  if (
    input.enabled !== false &&
    input.cwd &&
    extractPackageManagerScript(input.command, input.args)
  ) {
    try {
      const raw = await readFile(path.join(input.cwd, "package.json"), "utf8");
      const parsed = JSON.parse(raw) as { scripts?: unknown };
      if (parsed && typeof parsed.scripts === "object" && parsed.scripts !== null) {
        const scripts: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed.scripts)) {
          if (typeof v === "string") {
            scripts[k] = v;
          }
        }
        packageScripts = scripts;
      }
    } catch {
      // Missing or invalid package.json: fall back cleanly to env-only passthrough.
    }
  }

  return resolveFrameworkPortPassthrough({
    ...input,
    ...(packageScripts ? { packageScripts } : {}),
  });
}
