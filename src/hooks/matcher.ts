export type RiskyCommandCategory = "dev-server" | "db-migration" | "docker-compose" | "test-suite";
export type HookCommandSeverity = "standard" | "destructive";

export interface HookCommandMatch {
  readonly matched: boolean;
  readonly category?: RiskyCommandCategory;
  readonly severity?: HookCommandSeverity;
  readonly reason?: string;
  readonly matchedSegment?: string;
  readonly suggestedCommand?: string;
}

const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Strips one balanced pair of outer shell grouping delimiters (`(...)` or `{ ... }`)
 * when they wrap the entire segment, so subshells like `(prisma migrate reset)` or
 * `{ cd app && prisma migrate reset; }` are inspected identically to top-level commands.
 */
function stripOuterShellGrouping(raw: string): string {
  let current = raw.trim();
  while (current.length >= 2) {
    const first = current[0];
    const last = current[current.length - 1];
    const isParen = first === "(" && last === ")";
    const isBrace = first === "{" && last === "}";
    if (!isParen && !isBrace) {
      break;
    }
    const openCh = first;
    const closeCh = last;
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    let wrapsWhole = true;

    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === openCh) {
          depth += 1;
        } else if (ch === closeCh) {
          depth -= 1;
          if (depth === 0 && i < current.length - 1) {
            wrapsWhole = false;
            break;
          }
        }
      }
    }

    if (!wrapsWhole || depth !== 0) {
      break;
    }
    current = current.slice(1, -1).trim();
  }
  return current;
}

/**
 * Splits a shell command line into top-level command segments separated by
 * unquoted `&&`, `||`, `;`, `|`, `|&`, standalone `&`, or newlines, and unwraps
 * outer subshell `(...)` / brace `{ ...; }` groupings.
 */
export function splitShellSegments(command: string): string[] {
  const splitOnce = (input: string): string[] => {
    const segments: string[] = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    let parenDepth = 0;
    let braceDepth = 0;

    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (ch === undefined) {
        break;
      }

      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }

      if (ch === "\\" && !inSingle) {
        current += ch;
        escaped = true;
        continue;
      }

      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        current += ch;
        continue;
      }

      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        current += ch;
        continue;
      }

      if (!inSingle && !inDouble) {
        if (ch === "(") {
          parenDepth += 1;
          current += ch;
          continue;
        }
        if (ch === ")" && parenDepth > 0) {
          parenDepth -= 1;
          current += ch;
          continue;
        }
        if (ch === "{" && (i === 0 || /\s|[;&|(]/.test(input[i - 1] ?? ""))) {
          braceDepth += 1;
          current += ch;
          continue;
        }
        if (ch === "}" && braceDepth > 0) {
          braceDepth -= 1;
          current += ch;
          continue;
        }

        if (parenDepth === 0 && braceDepth === 0) {
          if (ch === ";" || ch === "\n") {
            const trimmed = current.trim();
            if (trimmed.length > 0) {
              segments.push(trimmed);
            }
            current = "";
            continue;
          }
          if (
            (ch === "&" && input[i + 1] === "&") ||
            (ch === "|" && (input[i + 1] === "|" || input[i + 1] === "&"))
          ) {
            const trimmed = current.trim();
            if (trimmed.length > 0) {
              segments.push(trimmed);
            }
            current = "";
            i += 1;
            continue;
          }
          if (ch === "|") {
            const trimmed = current.trim();
            if (trimmed.length > 0) {
              segments.push(trimmed);
            }
            current = "";
            continue;
          }
          if (ch === "&") {
            // Standalone background operator `&` splits commands, EXCEPT fd redirects (`>&`, `<&`, `&>`).
            const prevCh = i > 0 ? input[i - 1] : "";
            const nextCh = input[i + 1] ?? "";
            const isRedirect = prevCh === ">" || prevCh === "<" || nextCh === ">";
            if (!isRedirect) {
              const trimmed = current.trim();
              if (trimmed.length > 0) {
                segments.push(trimmed);
              }
              current = "";
              continue;
            }
          }
        }
      }

      current += ch;
    }

    const tail = current.trim();
    if (tail.length > 0) {
      segments.push(tail);
    }
    return segments;
  };

  const results: string[] = [];
  const queue = splitOnce(command);
  let safety = 0;
  while (queue.length > 0 && safety < 256) {
    safety += 1;
    const item = queue.shift();
    if (!item) {
      continue;
    }
    const unwrapped = stripOuterShellGrouping(item);
    if (unwrapped !== item && unwrapped.length > 0) {
      const inner = splitOnce(unwrapped);
      queue.unshift(...inner);
      continue;
    }
    if (unwrapped.length > 0) {
      results.push(unwrapped);
    }
  }
  return results;
}

/**
 * Tokenizes a single shell segment into argv-like tokens, stripping quotes.
 */
export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === undefined) {
      break;
    }

    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }

    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }

    if (!inSingle && !inDouble && (ch === " " || ch === "\t" || ch === "\r")) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function baseCommandName(token: string): string {
  const slashIdx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return (slashIdx >= 0 ? token.slice(slashIdx + 1) : token).toLowerCase();
}

const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);

/**
 * Strips leading `VAR=val` assignments and benign shell prefixes (`env`,
 * `nohup`, `time`, `command`, `exec`) to locate the real executable + args.
 */
function stripCommandPrefixes(tokens: readonly string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (ENV_ASSIGNMENT_PATTERN.test(tok)) {
      idx += 1;
      continue;
    }
    const base = baseCommandName(tok);
    if (base === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx] ?? "";
        if (next === "--") {
          idx += 1;
          break;
        }
        if (ENV_VALUE_FLAGS.has(next)) {
          idx += 2;
          continue;
        }
        if (next.startsWith("-") || ENV_ASSIGNMENT_PATTERN.test(next)) {
          idx += 1;
        } else {
          break;
        }
      }
      continue;
    }
    if (base === "command") {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx] ?? "";
        if (next === "-v" || next === "-V") {
          // `command -v <bin>` only queries PATH lookup, never executes `<bin>`.
          return [];
        }
        if (next === "--") {
          idx += 1;
          break;
        }
        if (next === "-p") {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "exec") {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx] ?? "";
        if (next === "--") {
          idx += 1;
          break;
        }
        if (next === "-a") {
          idx += 2;
          continue;
        }
        if (next === "-c" || next === "-l") {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "nohup" || base === "time") {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx] ?? "";
        if (next === "--") {
          idx += 1;
          break;
        }
        if (base === "time" && next === "-p") {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

const DEV_SCRIPT_NAMES = new Set(["dev", "start", "serve", "develop"]);
const MIGRATION_SCRIPT_NAMES = new Set([
  "db:migrate",
  "db:push",
  "db:reset",
  "db:seed",
  "migrate",
  "migrate:dev",
  "migrate:deploy",
  "prisma:migrate",
]);

const UNWRAPPABLE_JS_BINARIES = new Set([
  "prisma",
  "drizzle-kit",
  "next",
  "vite",
  "nuxt",
  "astro",
  "remix",
  "svelte-kit",
  "webpack",
  "webpack-dev-server",
  "turbo",
  "nx",
  "tsx",
  "nodemon",
  "vitest",
  "jest",
  "playwright",
]);

const GOOSE_MUTATING_SUBCOMMANDS = new Set([
  "up",
  "up-by-one",
  "up-to",
  "down",
  "down-to",
  "reset",
  "redo",
  "fix",
]);

const GOOSE_VALUE_FLAGS = new Set(["-dir", "-table", "-env", "-certfile", "-ssl-cert", "-ssl-key"]);

const ELIXIR_ECTO_MUTATING_SUBCOMMANDS = new Set([
  "ecto.migrate",
  "ecto.reset",
  "ecto.setup",
  "ecto.create",
  "ecto.drop",
  "ecto.rollback",
]);

const DESTRUCTIVE_MIGRATION_SCRIPT_NAMES = new Set(["db:reset"]);
const DESTRUCTIVE_RAILS_SUBCOMMANDS = new Set([
  "db:reset",
  "db:drop",
  "db:drop:all",
  "db:purge",
  "db:purge:all",
]);
const DESTRUCTIVE_ECTO_SUBCOMMANDS = new Set(["ecto.reset", "ecto.drop"]);
const DESTRUCTIVE_ARTISAN_SUBCOMMANDS = new Set([
  "migrate:fresh",
  "migrate:refresh",
  "migrate:reset",
  "db:wipe",
]);
const DESTRUCTIVE_GOOSE_SUBCOMMANDS = new Set(["reset", "down", "down-to"]);
const ALEMBIC_VALUE_FLAGS = new Set(["-c", "--config", "-n", "--name", "-x"]);
const PRISMA_VALUE_FLAGS = new Set(["--schema", "--config", "--telemetry-information", "--url"]);
const SQLX_VALUE_FLAGS = new Set(["-D", "--database-url", "--source"]);
const REDIS_CLI_VALUE_FLAGS = new Set([
  "-h",
  "-p",
  "-s",
  "-a",
  "-u",
  "-n",
  "-r",
  "-i",
  "-d",
  "-D",
  "--user",
  "--pass",
  "--cacert",
  "--cacertdir",
  "--cert",
  "--key",
  "--sni",
  "--pattern",
]);
const PSQL_DESTRUCTIVE_SQL_PATTERN =
  /\b(?:drop\s+(?:database|schema|table)|truncate\s+(?:table\s+)?)/i;

const HELP_OR_VERSION_FLAGS = new Set(["-h", "--help", "-v", "-V", "--version", "-?"]);

function isHelpOrVersionOnly(args: readonly string[]): boolean {
  return args.length > 0 && args.every((arg) => HELP_OR_VERSION_FLAGS.has(arg));
}

function hasComposeVolumesFlag(args: readonly string[]): boolean {
  for (const tok of args) {
    if (tok === "--") {
      break;
    }
    const lower = tok.toLowerCase();
    if (tok === "-v" || lower === "--volumes" || lower === "--volumes=true") {
      return true;
    }
    if (tok.startsWith("-") && !tok.startsWith("--") && tok.includes("v")) {
      return true;
    }
  }
  return false;
}

function isPackageManagerWrapper(tokens: readonly string[]): {
  isRunner: boolean;
  subtokens: string[];
} {
  const first = baseCommandName(tokens[0] ?? "");
  if (first === "npx" || first === "bunx" || first === "pnpx") {
    let i = 1;
    while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
      const flag = tokens[i] ?? "";
      i += 1;
      if ((flag === "-p" || flag === "--package" || flag === "-c") && i < tokens.length) {
        i += 1;
      }
    }
    return { isRunner: true, subtokens: tokens.slice(i) };
  }

  if (
    (first === "pnpm" && (tokens[1] === "exec" || tokens[1] === "dlx")) ||
    (first === "npm" && tokens[1] === "exec") ||
    (first === "yarn" && (tokens[1] === "exec" || tokens[1] === "dlx")) ||
    (first === "bun" && tokens[1] === "x")
  ) {
    let i = 2;
    while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
      if (tokens[i] === "--") {
        i += 1;
        break;
      }
      i += 1;
    }
    return { isRunner: true, subtokens: tokens.slice(i) };
  }

  if (first === "uv" && tokens[1] === "run") {
    let i = 2;
    while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
      const flag = tokens[i] ?? "";
      i += 1;
      if (
        (flag === "--with" ||
          flag === "--python" ||
          flag === "-p" ||
          flag === "--directory" ||
          flag === "--project" ||
          flag === "--package") &&
        i < tokens.length
      ) {
        i += 1;
      }
    }
    return { isRunner: true, subtokens: tokens.slice(i) };
  }

  if ((first === "poetry" || first === "pipenv" || first === "bundle") && tokens[1] === "exec") {
    return { isRunner: true, subtokens: tokens.slice(2) };
  }
  if ((first === "poetry" || first === "pipenv") && tokens[1] === "run") {
    return { isRunner: true, subtokens: tokens.slice(2) };
  }

  return { isRunner: false, subtokens: [...tokens] };
}

interface ClassifiedTokens {
  readonly category: RiskyCommandCategory;
  readonly severity: HookCommandSeverity;
  readonly reason: string;
}

function classifyDockerComposeArgs(rest: readonly string[]): ClassifiedTokens | null {
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i] ?? "";
    if (
      tok === "-f" ||
      tok === "--file" ||
      tok === "-p" ||
      tok === "--project-name" ||
      tok === "--env-file" ||
      tok === "--profile" ||
      tok === "--project-directory" ||
      tok === "--ansi" ||
      tok === "--progress" ||
      tok === "--parallel"
    ) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    const sub = tok.toLowerCase();
    if (sub === "up") {
      return {
        category: "docker-compose",
        severity: "standard",
        reason: "Unwrapped Docker Compose stack startup in linked worktree",
      };
    }
    if (sub === "down" && hasComposeVolumesFlag(rest.slice(i + 1))) {
      return {
        category: "docker-compose",
        severity: "destructive",
        reason: 'Destructive "docker compose down -v/--volumes" in linked worktree',
      };
    }
    break;
  }
  return null;
}

function classifyExecutableTokens(rawTokens: readonly string[]): ClassifiedTokens | null {
  if (rawTokens.length === 0) {
    return null;
  }

  const firstBase = baseCommandName(rawTokens[0] ?? "");

  // Already wrapped with wtlane — always pass through!
  if (firstBase === "wtlane") {
    return null;
  }

  // Unwrap runner prefixes like `npx`, `pnpm exec`, `uv run`, `poetry run`, `bundle exec`.
  const unwrapped = isPackageManagerWrapper(rawTokens);
  if (unwrapped.isRunner) {
    if (unwrapped.subtokens.length === 0) {
      return null;
    }
    if (baseCommandName(unwrapped.subtokens[0] ?? "") === "wtlane") {
      return null;
    }
    return classifyExecutableTokens(unwrapped.subtokens);
  }

  // 1. Docker Compose up / destructive down -v (`docker compose` / `docker-compose`)
  if (firstBase === "docker" && (rawTokens[1] ?? "").toLowerCase() === "compose") {
    return classifyDockerComposeArgs(rawTokens.slice(2));
  }
  if (firstBase === "docker-compose") {
    return classifyDockerComposeArgs(rawTokens.slice(1));
  }

  // 2. Package manager dev / migration scripts (`pnpm`, `npm`, `yarn`, `bun`)
  if (firstBase === "pnpm" || firstBase === "npm" || firstBase === "yarn" || firstBase === "bun") {
    // Skip flags like `--filter <pkg>`, `-C <dir>`, `--prefix <dir>`, `--cwd <dir>`, `-w`
    const skipPmFlags = (startIdx: number): number => {
      let j = startIdx;
      while (j < rawTokens.length) {
        const tok = rawTokens[j] ?? "";
        if (tok === "--") {
          break;
        }
        if (
          tok === "--filter" ||
          tok === "-F" ||
          tok === "-C" ||
          tok === "--dir" ||
          tok === "--prefix" ||
          tok === "--cwd" ||
          tok === "--workspace" ||
          tok === "--config"
        ) {
          j += 2;
          continue;
        }
        if (tok === "-w" && firstBase === "npm") {
          j += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          j += 1;
          continue;
        }
        break;
      }
      return j;
    };

    const i = skipPmFlags(1);
    const cmd = (rawTokens[i] ?? "").toLowerCase();

    if (cmd === "wtlane") {
      return null;
    }

    // Handle direct CLI invocations such as `pnpm prisma migrate ...`, `pnpm turbo dev`, `pnpm vitest`
    if (UNWRAPPABLE_JS_BINARIES.has(cmd)) {
      return classifyExecutableTokens(rawTokens.slice(i));
    }

    let scriptName = cmd;
    if (cmd === "run") {
      const scriptIdx = skipPmFlags(i + 1);
      scriptName = (rawTokens[scriptIdx] ?? "").toLowerCase();
    }
    if (DEV_SCRIPT_NAMES.has(scriptName)) {
      return {
        category: "dev-server",
        severity: "standard",
        reason: `Unwrapped local dev server command ("${firstBase} ${cmd === "run" ? `run ${scriptName}` : cmd}") in linked worktree`,
      };
    }
    if (MIGRATION_SCRIPT_NAMES.has(scriptName)) {
      return {
        category: "db-migration",
        severity: DESTRUCTIVE_MIGRATION_SCRIPT_NAMES.has(scriptName) ? "destructive" : "standard",
        reason: `Unwrapped database migration script ("${firstBase} ${cmd === "run" ? `run ${scriptName}` : cmd}") in linked worktree`,
      };
    }
    return null;
  }

  // 3. Frontend & Node dev servers (`next dev`, `vite`, `nuxt dev`, `astro dev`, `webpack serve`)
  if (firstBase === "next" && (rawTokens[1] ?? "").toLowerCase() === "dev") {
    return {
      category: "dev-server",
      severity: "standard",
      reason: 'Unwrapped "next dev" server in linked worktree',
    };
  }
  if (firstBase === "vite") {
    const sub = (rawTokens[1] ?? "").toLowerCase();
    // Allow `vite build`, `vite preview`? Actually `vite` with no subcommand or `vite dev` or flags (`vite --host`) starts dev server.
    if (!sub || sub === "dev" || sub === "serve" || sub.startsWith("-")) {
      return {
        category: "dev-server",
        severity: "standard",
        reason: 'Unwrapped "vite" dev server in linked worktree',
      };
    }
    return null;
  }
  if (
    (firstBase === "nuxt" ||
      firstBase === "astro" ||
      firstBase === "remix" ||
      firstBase === "svelte-kit") &&
    (rawTokens[1] ?? "").toLowerCase() === "dev"
  ) {
    return {
      category: "dev-server",
      severity: "standard",
      reason: `Unwrapped "${firstBase} dev" server in linked worktree`,
    };
  }
  if (
    firstBase === "webpack-dev-server" ||
    (firstBase === "webpack" && (rawTokens[1] ?? "").toLowerCase() === "serve")
  ) {
    return {
      category: "dev-server",
      severity: "standard",
      reason: "Unwrapped webpack dev server in linked worktree",
    };
  }

  // 4. Python & Ruby dev servers and migrations
  if (firstBase === "uvicorn" || firstBase === "gunicorn") {
    return {
      category: "dev-server",
      severity: "standard",
      reason: `Unwrapped "${firstBase}" server in linked worktree`,
    };
  }
  if (firstBase === "flask" && (rawTokens[1] ?? "").toLowerCase() === "run") {
    return {
      category: "dev-server",
      severity: "standard",
      reason: 'Unwrapped "flask run" server in linked worktree',
    };
  }
  if (firstBase === "python" || firstBase === "python3") {
    let idx = 1;
    while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
      const flag = rawTokens[idx] ?? "";
      if (flag === "-m") {
        return classifyExecutableTokens(rawTokens.slice(idx + 1));
      }
      if (flag === "-c") {
        return null;
      }
      idx += 1;
      if ((flag === "-W" || flag === "-X") && idx < rawTokens.length) {
        idx += 1;
      }
    }
    const script = baseCommandName(rawTokens[idx] ?? "");
    const action = (rawTokens[idx + 1] ?? "").toLowerCase();
    if (script === "manage.py" && action === "runserver") {
      return {
        category: "dev-server",
        severity: "standard",
        reason: 'Unwrapped "manage.py runserver" in linked worktree',
      };
    }
    if (script === "manage.py" && action === "flush") {
      return {
        category: "db-migration",
        severity: "destructive",
        reason: 'Destructive "manage.py flush" in linked worktree',
      };
    }
    if (script === "manage.py" && action === "migrate") {
      return {
        category: "db-migration",
        severity: "standard",
        reason: 'Unwrapped "manage.py migrate" in linked worktree',
      };
    }
    return null;
  }
  if (firstBase === "rails") {
    const tasks: string[] = [];
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (tok === "-e" || tok === "--environment") {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      tasks.push(tok.toLowerCase());
    }
    const destructiveTask = tasks.find((t) => DESTRUCTIVE_RAILS_SUBCOMMANDS.has(t));
    if (destructiveTask) {
      return {
        category: "db-migration",
        severity: "destructive",
        reason: `Destructive "rails ${destructiveTask}" in linked worktree`,
      };
    }
    if (tasks.includes("server") || tasks.includes("s")) {
      return {
        category: "dev-server",
        severity: "standard",
        reason: 'Unwrapped "rails server" in linked worktree',
      };
    }
    const migrationTask = tasks.find((t) => t === "db:migrate" || t === "db:seed");
    if (migrationTask) {
      return {
        category: "db-migration",
        severity: "standard",
        reason: `Unwrapped "rails ${migrationTask}" in linked worktree`,
      };
    }
    return null;
  }

  // 5. DB migration & destructive database CLIs
  if (firstBase === "dropdb") {
    if (isHelpOrVersionOnly(rawTokens.slice(1))) {
      return null;
    }
    return {
      category: "db-migration",
      severity: "destructive",
      reason: 'Destructive "dropdb" command in linked worktree',
    };
  }
  if (firstBase === "redis-cli") {
    let idx = 1;
    while (idx < rawTokens.length) {
      const tok = rawTokens[idx] ?? "";
      if (tok === "--help" || tok === "--version" || tok === "-v" || tok === "-V") {
        return null;
      }
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (REDIS_CLI_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const redisCmd = (rawTokens[idx] ?? "").toLowerCase();
    if (redisCmd === "flushall" || redisCmd === "flushdb") {
      return {
        category: "db-migration",
        severity: "destructive",
        reason: `Destructive "redis-cli ${redisCmd}" command in linked worktree`,
      };
    }
    return null;
  }
  if (firstBase === "psql") {
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      let sql: string | null = null;
      if ((tok === "-c" || tok === "--command") && i + 1 < rawTokens.length) {
        sql = rawTokens[i + 1] ?? "";
        i += 1;
      } else if (tok.startsWith("--command=")) {
        sql = tok.slice("--command=".length);
      } else if (tok.startsWith("-c") && tok.length > 2) {
        sql = tok.slice(2);
      }
      if (sql !== null && PSQL_DESTRUCTIVE_SQL_PATTERN.test(sql)) {
        return {
          category: "db-migration",
          severity: "destructive",
          reason: 'Destructive "psql" SQL statement in linked worktree',
        };
      }
    }
    return null;
  }
  if (firstBase === "prisma") {
    const positionals: string[] = [];
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (HELP_OR_VERSION_FLAGS.has(tok)) {
        return null;
      }
      if (PRISMA_VALUE_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      positionals.push(tok.toLowerCase());
    }
    const sub = positionals[0] ?? "";
    const sub2 = positionals[1] ?? "";
    if (sub === "migrate") {
      const isReset = sub2 === "reset";
      return {
        category: "db-migration",
        severity: isReset ? "destructive" : "standard",
        reason: isReset
          ? 'Destructive "prisma migrate reset" command in linked worktree'
          : `Unwrapped "prisma ${sub}" command in linked worktree`,
      };
    }
    if (sub === "db" && (sub2 === "push" || sub2 === "seed" || sub2 === "execute")) {
      const isForceReset =
        sub2 === "push" &&
        rawTokens.slice(1).some((tok) => {
          const lower = tok.toLowerCase();
          return lower === "--force-reset" || lower === "--force-reset=true";
        });
      return {
        category: "db-migration",
        severity: isForceReset ? "destructive" : "standard",
        reason: isForceReset
          ? 'Destructive "prisma db push --force-reset" command in linked worktree'
          : `Unwrapped "prisma ${sub}" command in linked worktree`,
      };
    }
    return null;
  }
  if (firstBase === "drizzle-kit") {
    let idx = 1;
    while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
      const tok = rawTokens[idx] ?? "";
      idx += 1;
      if ((tok === "--config" || tok === "-c") && idx < rawTokens.length) {
        idx += 1;
      }
    }
    const sub = (rawTokens[idx] ?? "").toLowerCase();
    const isPush = sub === "push" || sub.startsWith("push:");
    return {
      category: "db-migration",
      severity: isPush ? "destructive" : "standard",
      reason: isPush
        ? 'Destructive "drizzle-kit push" schema push in linked worktree'
        : 'Unwrapped "drizzle-kit" migration command in linked worktree',
    };
  }
  if (firstBase === "alembic") {
    let idx = 1;
    while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
      const tok = rawTokens[idx] ?? "";
      if (HELP_OR_VERSION_FLAGS.has(tok)) {
        return null;
      }
      idx += 1;
      if (ALEMBIC_VALUE_FLAGS.has(tok) && idx < rawTokens.length) {
        idx += 1;
      }
    }
    const sub = (rawTokens[idx] ?? "").toLowerCase();
    if (sub === "upgrade" || sub === "downgrade") {
      return {
        category: "db-migration",
        severity: sub === "downgrade" ? "destructive" : "standard",
        reason:
          sub === "downgrade"
            ? 'Destructive "alembic downgrade" command in linked worktree'
            : `Unwrapped "alembic ${sub}" command in linked worktree`,
      };
    }
    return null;
  }
  if (firstBase === "knex" && (rawTokens[1] ?? "").toLowerCase().startsWith("migrate")) {
    return {
      category: "db-migration",
      severity: "standard",
      reason: 'Unwrapped "knex migrate" command in linked worktree',
    };
  }
  if (firstBase === "sequelize" && (rawTokens[1] ?? "").toLowerCase().startsWith("db:migrate")) {
    return {
      category: "db-migration",
      severity: "standard",
      reason: 'Unwrapped "sequelize db:migrate" command in linked worktree',
    };
  }

  // 6. Go (`go run`, `go test`, `air`, `goose`)
  if (firstBase === "go") {
    const sub = (rawTokens[1] ?? "").toLowerCase();
    if (sub === "run") {
      return {
        category: "dev-server",
        severity: "standard",
        reason: 'Unwrapped "go run" command in linked worktree',
      };
    }
    if (sub === "test") {
      return {
        category: "test-suite",
        severity: "standard",
        reason: 'Unwrapped "go test" suite in linked worktree',
      };
    }
    return null;
  }
  if (firstBase === "air") {
    if (isHelpOrVersionOnly(rawTokens.slice(1))) {
      return null;
    }
    return {
      category: "dev-server",
      severity: "standard",
      reason: 'Unwrapped "air" live-reload server in linked worktree',
    };
  }
  if (firstBase === "goose") {
    const positionals: string[] = [];
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (HELP_OR_VERSION_FLAGS.has(tok)) {
        return null;
      }
      if (GOOSE_VALUE_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      positionals.push(tok.toLowerCase());
    }
    const directSub = positionals[0] ?? "";
    const dsnSub = positionals.length >= 3 ? (positionals[2] ?? "") : "";
    const matchedSub = GOOSE_MUTATING_SUBCOMMANDS.has(directSub)
      ? directSub
      : GOOSE_MUTATING_SUBCOMMANDS.has(dsnSub)
        ? dsnSub
        : null;
    if (matchedSub) {
      return {
        category: "db-migration",
        severity: DESTRUCTIVE_GOOSE_SUBCOMMANDS.has(matchedSub) ? "destructive" : "standard",
        reason: DESTRUCTIVE_GOOSE_SUBCOMMANDS.has(matchedSub)
          ? `Destructive "goose ${matchedSub}" migration command in linked worktree`
          : `Unwrapped "goose ${matchedSub}" migration command in linked worktree`,
      };
    }
    return null;
  }

  // 7. Rust (`cargo run`, `cargo test`, `sqlx migrate`, `sqlx database`)
  if (firstBase === "cargo") {
    let idx = 1;
    if ((rawTokens[idx] ?? "").startsWith("+")) {
      idx += 1;
    }
    const sub = (rawTokens[idx] ?? "").toLowerCase();
    if (sub === "run") {
      return {
        category: "dev-server",
        severity: "standard",
        reason: 'Unwrapped "cargo run" command in linked worktree',
      };
    }
    if (sub === "test") {
      return {
        category: "test-suite",
        severity: "standard",
        reason: 'Unwrapped "cargo test" suite in linked worktree',
      };
    }
    return null;
  }
  if (firstBase === "sqlx") {
    const positionals: string[] = [];
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (HELP_OR_VERSION_FLAGS.has(tok)) {
        return null;
      }
      if (SQLX_VALUE_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      positionals.push(tok.toLowerCase());
    }
    const sub = positionals[0] ?? "";
    const sub2 = positionals[1] ?? "";
    if ((sub === "migrate" && sub2 !== "add") || sub === "database") {
      const isDestructive = sub === "database" && (sub2 === "drop" || sub2 === "reset");
      return {
        category: "db-migration",
        severity: isDestructive ? "destructive" : "standard",
        reason: isDestructive
          ? `Destructive "sqlx database ${sub2}" command in linked worktree`
          : `Unwrapped "sqlx ${sub}" command in linked worktree`,
      };
    }
    return null;
  }

  // 8. Java (`mvn`/`mvnw spring-boot:run`, `gradle`/`gradlew bootRun|run`)
  if (firstBase === "mvn" || firstBase === "mvnw" || firstBase === "mvnw.cmd") {
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = (rawTokens[i] ?? "").toLowerCase();
      if (tok === "spring-boot:run") {
        return {
          category: "dev-server",
          severity: "standard",
          reason: `Unwrapped "${firstBase} spring-boot:run" server in linked worktree`,
        };
      }
    }
    return null;
  }
  if (firstBase === "gradle" || firstBase === "gradlew" || firstBase === "gradlew.bat") {
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (tok.startsWith("-")) {
        continue;
      }
      const lower = tok.toLowerCase();
      if (
        lower === "bootrun" ||
        lower === "run" ||
        lower.endsWith(":bootrun") ||
        lower.endsWith(":run")
      ) {
        return {
          category: "dev-server",
          severity: "standard",
          reason: `Unwrapped "${firstBase} ${tok}" server in linked worktree`,
        };
      }
    }
    return null;
  }

  // 9. PHP (`php artisan serve|migrate|db:seed|test`)
  if (firstBase === "php") {
    let idx = 1;
    while (idx < rawTokens.length) {
      const tok = rawTokens[idx] ?? "";
      if (tok === "-d" || tok === "-c") {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    if (baseCommandName(rawTokens[idx] ?? "") === "artisan") {
      const sub = (rawTokens[idx + 1] ?? "").toLowerCase();
      if (sub === "serve") {
        return {
          category: "dev-server",
          severity: "standard",
          reason: 'Unwrapped "php artisan serve" server in linked worktree',
        };
      }
      if (
        sub === "migrate" ||
        (sub.startsWith("migrate:") && sub !== "migrate:status") ||
        sub === "db:seed" ||
        sub === "db:wipe"
      ) {
        const isDestructive = DESTRUCTIVE_ARTISAN_SUBCOMMANDS.has(sub);
        return {
          category: "db-migration",
          severity: isDestructive ? "destructive" : "standard",
          reason: isDestructive
            ? `Destructive "php artisan ${sub}" command in linked worktree`
            : `Unwrapped "php artisan ${sub}" command in linked worktree`,
        };
      }
      if (sub === "test") {
        return {
          category: "test-suite",
          severity: "standard",
          reason: 'Unwrapped "php artisan test" suite in linked worktree',
        };
      }
    }
    return null;
  }

  // 10. Elixir (`mix phx.server`, `mix ecto.*`, `mix test`, `iex -S mix phx.server`)
  if (firstBase === "iex") {
    const sIdx = rawTokens.indexOf("-S");
    if (sIdx >= 1 && sIdx + 1 < rawTokens.length) {
      return classifyExecutableTokens(rawTokens.slice(sIdx + 1));
    }
    return null;
  }
  if (firstBase === "mix") {
    const sub = (rawTokens[1] ?? "").toLowerCase();
    if (sub === "phx.server") {
      return {
        category: "dev-server",
        severity: "standard",
        reason: 'Unwrapped "mix phx.server" server in linked worktree',
      };
    }
    if (ELIXIR_ECTO_MUTATING_SUBCOMMANDS.has(sub)) {
      const isDestructive = DESTRUCTIVE_ECTO_SUBCOMMANDS.has(sub);
      return {
        category: "db-migration",
        severity: isDestructive ? "destructive" : "standard",
        reason: isDestructive
          ? `Destructive "mix ${sub}" command in linked worktree`
          : `Unwrapped "mix ${sub}" command in linked worktree`,
      };
    }
    if (sub === "test") {
      return {
        category: "test-suite",
        severity: "standard",
        reason: 'Unwrapped "mix test" suite in linked worktree',
      };
    }
    return null;
  }

  // 11. Monorepo & task runners (`turbo dev`, `nx serve|dev`, `make dev`, `just dev`, `tsx watch`, `nodemon`)
  if (firstBase === "turbo") {
    const positionals: string[] = [];
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (tok === "--") {
        break;
      }
      if (
        tok === "--filter" ||
        tok === "-F" ||
        tok === "--cwd" ||
        tok === "--concurrency" ||
        tok === "--env-mode"
      ) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      positionals.push(tok.toLowerCase());
    }
    const tasks = positionals[0] === "run" ? positionals.slice(1) : positionals;
    const matchedTask = tasks.find((task) => DEV_SCRIPT_NAMES.has(task));
    if (matchedTask) {
      return {
        category: "dev-server",
        severity: "standard",
        reason: `Unwrapped "turbo ${positionals[0] === "run" ? `run ${matchedTask}` : matchedTask}" command in linked worktree`,
      };
    }
    return null;
  }
  if (firstBase === "nx") {
    let idx = 1;
    while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
      idx += 1;
    }
    const sub = (rawTokens[idx] ?? "").toLowerCase();
    if (DEV_SCRIPT_NAMES.has(sub)) {
      return {
        category: "dev-server",
        severity: "standard",
        reason: `Unwrapped "nx ${sub}" server in linked worktree`,
      };
    }
    if (sub === "run") {
      const targetSpec = (rawTokens[idx + 1] ?? "").toLowerCase();
      const targetName = targetSpec.split(":")[1] ?? "";
      if (DEV_SCRIPT_NAMES.has(targetName)) {
        return {
          category: "dev-server",
          severity: "standard",
          reason: `Unwrapped "nx run ${rawTokens[idx + 1]}" server in linked worktree`,
        };
      }
    }
    if (sub === "run-many") {
      for (let i = idx + 1; i < rawTokens.length; i += 1) {
        const tok = rawTokens[i] ?? "";
        if (tok === "-t" || tok === "--target" || tok === "--targets") {
          const val = (rawTokens[i + 1] ?? "").toLowerCase();
          if (val.split(",").some((t) => DEV_SCRIPT_NAMES.has(t))) {
            return {
              category: "dev-server",
              severity: "standard",
              reason: `Unwrapped "nx run-many" dev target in linked worktree`,
            };
          }
          i += 1;
        } else if (tok.startsWith("--target=") || tok.startsWith("--targets=")) {
          const val = tok.slice(tok.indexOf("=") + 1).toLowerCase();
          if (val.split(",").some((t) => DEV_SCRIPT_NAMES.has(t))) {
            return {
              category: "dev-server",
              severity: "standard",
              reason: `Unwrapped "nx run-many" dev target in linked worktree`,
            };
          }
        }
      }
    }
    return null;
  }
  if (firstBase === "make" || firstBase === "gmake" || firstBase === "just") {
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (tok === "--") {
        break;
      }
      if (
        tok === "-f" ||
        tok === "-C" ||
        tok === "--justfile" ||
        (firstBase === "just" && tok === "-d")
      ) {
        i += 1;
        continue;
      }
      if ((firstBase === "make" || firstBase === "gmake") && tok === "-j") {
        if (/^\d+$/.test(rawTokens[i + 1] ?? "")) {
          i += 1;
        }
        continue;
      }
      if (tok.startsWith("-") || ENV_ASSIGNMENT_PATTERN.test(tok)) {
        continue;
      }
      const lower = tok.toLowerCase();
      if (DEV_SCRIPT_NAMES.has(lower)) {
        return {
          category: "dev-server",
          severity: "standard",
          reason: `Unwrapped "${firstBase} ${lower}" command in linked worktree`,
        };
      }
    }
    return null;
  }
  if (firstBase === "tsx" && (rawTokens[1] ?? "").toLowerCase() === "watch") {
    return {
      category: "dev-server",
      severity: "standard",
      reason: 'Unwrapped "tsx watch" dev watcher in linked worktree',
    };
  }
  if (firstBase === "nodemon") {
    if (isHelpOrVersionOnly(rawTokens.slice(1))) {
      return null;
    }
    return {
      category: "dev-server",
      severity: "standard",
      reason: 'Unwrapped "nodemon" dev server in linked worktree',
    };
  }

  // 12. Common integration / E2E test runners (`vitest`, `jest`, `pytest`, `playwright test`)
  if (firstBase === "vitest" || firstBase === "jest" || firstBase === "pytest") {
    if (isHelpOrVersionOnly(rawTokens.slice(1))) {
      return null;
    }
    return {
      category: "test-suite",
      severity: "standard",
      reason: `Unwrapped "${firstBase}" test suite in linked worktree`,
    };
  }
  if (firstBase === "playwright") {
    for (let i = 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i] ?? "";
      if (tok.startsWith("-")) {
        continue;
      }
      if (tok.toLowerCase() === "test") {
        return {
          category: "test-suite",
          severity: "standard",
          reason: 'Unwrapped "playwright test" suite in linked worktree',
        };
      }
      break;
    }
    return null;
  }

  return null;
}

/**
 * Matches high-confidence unwrapped dev server, DB migration, Docker Compose,
 * and integration/E2E test commands. Benign static/read-only commands (`git`,
 * `ls`, `rg`, `tsc`, `eslint`, `biome`, `go fmt/vet`, `cargo check/clippy/fmt`)
 * and commands already wrapped with `wtlane exec` pass through immediately.
 *
 * Across compound commands, destructive matches always take precedence over
 * standard matches so `guard` mode never misses a destructive segment.
 */
export function matchRiskyUnwrappedCommand(command: string): HookCommandMatch {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { matched: false };
  }

  let firstStandardMatch: HookCommandMatch | null = null;
  const segments = splitShellSegments(trimmed);
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment);
    const effective = stripCommandPrefixes(tokens);
    if (effective.length === 0) {
      continue;
    }

    const classified = classifyExecutableTokens(effective);
    if (classified) {
      const match: HookCommandMatch = {
        matched: true,
        category: classified.category,
        severity: classified.severity,
        reason: classified.reason,
        matchedSegment: segment,
        suggestedCommand: `wtlane exec -- ${segment}`,
      };
      if (classified.severity === "destructive") {
        return match;
      }
      if (!firstStandardMatch) {
        firstStandardMatch = match;
      }
    }
  }

  return firstStandardMatch ?? { matched: false };
}
