export type RiskyCommandCategory = "dev-server" | "db-migration" | "docker-compose";

export interface HookCommandMatch {
  readonly matched: boolean;
  readonly category?: RiskyCommandCategory;
  readonly reason?: string;
  readonly matchedSegment?: string;
  readonly suggestedCommand?: string;
}

const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Splits a shell command line into top-level command segments separated by
 * unquoted `&&`, `||`, `;`, `|`, or newlines.
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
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
      if (ch === ";" || ch === "\n") {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          segments.push(trimmed);
        }
        current = "";
        continue;
      }
      if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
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
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return segments;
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
        if (next.startsWith("-") || ENV_ASSIGNMENT_PATTERN.test(next)) {
          idx += 1;
        } else {
          break;
        }
      }
      continue;
    }
    if (base === "nohup" || base === "time" || base === "command" || base === "exec") {
      idx += 1;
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

  if (first === "pnpm" && (tokens[1] === "exec" || tokens[1] === "dlx")) {
    return { isRunner: true, subtokens: tokens.slice(2) };
  }

  if (first === "uv" && tokens[1] === "run") {
    let i = 2;
    while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
      i += 1;
    }
    return { isRunner: true, subtokens: tokens.slice(i) };
  }

  if ((first === "poetry" || first === "pipenv" || first === "bundle") && tokens[1] === "exec") {
    return { isRunner: true, subtokens: tokens.slice(2) };
  }
  if (first === "poetry" && tokens[1] === "run") {
    return { isRunner: true, subtokens: tokens.slice(2) };
  }

  return { isRunner: false, subtokens: [...tokens] };
}

function classifyExecutableTokens(
  rawTokens: readonly string[],
): { category: RiskyCommandCategory; reason: string } | null {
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

  // 1. Docker Compose up (`docker compose ... up` / `docker-compose ... up`)
  if (firstBase === "docker" && (rawTokens[1] ?? "").toLowerCase() === "compose") {
    const rest = rawTokens.slice(2);
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i] ?? "";
      if (
        tok === "-f" ||
        tok === "--file" ||
        tok === "-p" ||
        tok === "--project-name" ||
        tok === "--env-file" ||
        tok === "--profile"
      ) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      if (tok.toLowerCase() === "up") {
        return {
          category: "docker-compose",
          reason: "Unwrapped Docker Compose stack startup in linked worktree",
        };
      }
      break;
    }
    return null;
  }
  if (firstBase === "docker-compose") {
    const rest = rawTokens.slice(1);
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i] ?? "";
      if (
        tok === "-f" ||
        tok === "--file" ||
        tok === "-p" ||
        tok === "--project-name" ||
        tok === "--env-file" ||
        tok === "--profile"
      ) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      if (tok.toLowerCase() === "up") {
        return {
          category: "docker-compose",
          reason: "Unwrapped Docker Compose stack startup in linked worktree",
        };
      }
      break;
    }
    return null;
  }

  // 2. Package manager dev / migration scripts (`pnpm`, `npm`, `yarn`, `bun`)
  if (firstBase === "pnpm" || firstBase === "npm" || firstBase === "yarn" || firstBase === "bun") {
    // Skip flags like `--filter <pkg>`, `-C <dir>`, `--prefix <dir>`, `--cwd <dir>`, `-w`
    let i = 1;
    while (i < rawTokens.length) {
      const tok = rawTokens[i] ?? "";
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
        tok === "-w"
      ) {
        i += tok === "-w" ? 1 : 2;
        continue;
      }
      if (tok.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }

    const cmd = (rawTokens[i] ?? "").toLowerCase();
    const next = (rawTokens[i + 1] ?? "").toLowerCase();

    // Handle `pnpm prisma migrate ...` / `pnpm drizzle-kit ...`
    if (
      cmd === "prisma" ||
      cmd === "drizzle-kit" ||
      cmd === "next" ||
      cmd === "vite" ||
      cmd === "nuxt" ||
      cmd === "astro"
    ) {
      return classifyExecutableTokens(rawTokens.slice(i));
    }

    const scriptName = cmd === "run" ? next : cmd;
    if (DEV_SCRIPT_NAMES.has(scriptName)) {
      return {
        category: "dev-server",
        reason: `Unwrapped local dev server command ("${firstBase} ${cmd === "run" ? `run ${next}` : cmd}") in linked worktree`,
      };
    }
    if (MIGRATION_SCRIPT_NAMES.has(scriptName)) {
      return {
        category: "db-migration",
        reason: `Unwrapped database migration script ("${firstBase} ${cmd === "run" ? `run ${next}` : cmd}") in linked worktree`,
      };
    }
    return null;
  }

  // 3. Frontend & Node dev servers (`next dev`, `vite`, `nuxt dev`, `astro dev`, `webpack serve`)
  if (firstBase === "next" && (rawTokens[1] ?? "").toLowerCase() === "dev") {
    return {
      category: "dev-server",
      reason: 'Unwrapped "next dev" server in linked worktree',
    };
  }
  if (firstBase === "vite") {
    const sub = (rawTokens[1] ?? "").toLowerCase();
    // Allow `vite build`, `vite preview`? Actually `vite` with no subcommand or `vite dev` or flags (`vite --host`) starts dev server.
    if (!sub || sub === "dev" || sub === "serve" || sub.startsWith("-")) {
      return {
        category: "dev-server",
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
      reason: `Unwrapped "${firstBase} dev" server in linked worktree`,
    };
  }
  if (
    firstBase === "webpack-dev-server" ||
    (firstBase === "webpack" && (rawTokens[1] ?? "").toLowerCase() === "serve")
  ) {
    return {
      category: "dev-server",
      reason: "Unwrapped webpack dev server in linked worktree",
    };
  }

  // 4. Python & Ruby dev servers and migrations
  if (firstBase === "uvicorn" || firstBase === "gunicorn") {
    return {
      category: "dev-server",
      reason: `Unwrapped "${firstBase}" server in linked worktree`,
    };
  }
  if (firstBase === "flask" && (rawTokens[1] ?? "").toLowerCase() === "run") {
    return {
      category: "dev-server",
      reason: 'Unwrapped "flask run" server in linked worktree',
    };
  }
  if (firstBase === "python" || firstBase === "python3") {
    if (rawTokens[1] === "-m") {
      return classifyExecutableTokens(rawTokens.slice(2));
    }
    const script = baseCommandName(rawTokens[1] ?? "");
    const action = (rawTokens[2] ?? "").toLowerCase();
    if (script === "manage.py" && action === "runserver") {
      return {
        category: "dev-server",
        reason: 'Unwrapped "manage.py runserver" in linked worktree',
      };
    }
    if (script === "manage.py" && action === "migrate") {
      return {
        category: "db-migration",
        reason: 'Unwrapped "manage.py migrate" in linked worktree',
      };
    }
    return null;
  }
  if (firstBase === "rails") {
    const sub = (rawTokens[1] ?? "").toLowerCase();
    if (sub === "server" || sub === "s") {
      return {
        category: "dev-server",
        reason: 'Unwrapped "rails server" in linked worktree',
      };
    }
    if (sub === "db:migrate" || sub === "db:reset" || sub === "db:seed") {
      return {
        category: "db-migration",
        reason: `Unwrapped "rails ${sub}" in linked worktree`,
      };
    }
    return null;
  }

  // 5. DB migration CLIs (`prisma migrate`, `prisma db push`, `drizzle-kit`, `alembic upgrade`, `knex migrate`, `sequelize db:migrate`)
  if (firstBase === "prisma") {
    const sub = (rawTokens[1] ?? "").toLowerCase();
    const sub2 = (rawTokens[2] ?? "").toLowerCase();
    if (
      sub === "migrate" ||
      (sub === "db" && (sub2 === "push" || sub2 === "seed" || sub2 === "execute"))
    ) {
      return {
        category: "db-migration",
        reason: `Unwrapped "prisma ${sub}" command in linked worktree`,
      };
    }
    return null;
  }
  if (firstBase === "drizzle-kit") {
    return {
      category: "db-migration",
      reason: 'Unwrapped "drizzle-kit" migration command in linked worktree',
    };
  }
  if (firstBase === "alembic") {
    const sub = (rawTokens[1] ?? "").toLowerCase();
    if (sub === "upgrade" || sub === "downgrade") {
      return {
        category: "db-migration",
        reason: `Unwrapped "alembic ${sub}" command in linked worktree`,
      };
    }
    return null;
  }
  if (firstBase === "knex" && (rawTokens[1] ?? "").toLowerCase().startsWith("migrate")) {
    return {
      category: "db-migration",
      reason: 'Unwrapped "knex migrate" command in linked worktree',
    };
  }
  if (firstBase === "sequelize" && (rawTokens[1] ?? "").toLowerCase().startsWith("db:migrate")) {
    return {
      category: "db-migration",
      reason: 'Unwrapped "sequelize db:migrate" command in linked worktree',
    };
  }

  return null;
}

/**
 * Matches high-confidence unwrapped dev server, DB migration, or Docker Compose
 * commands. Benign commands (`git`, `ls`, `rg`, `tsc`, `biome`, unit tests) and
 * commands already wrapped with `wtlane exec` pass through immediately.
 */
export function matchRiskyUnwrappedCommand(command: string): HookCommandMatch {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { matched: false };
  }

  const segments = splitShellSegments(trimmed);
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment);
    const effective = stripCommandPrefixes(tokens);
    if (effective.length === 0) {
      continue;
    }

    const classified = classifyExecutableTokens(effective);
    if (classified) {
      return {
        matched: true,
        category: classified.category,
        reason: classified.reason,
        matchedSegment: segment,
        suggestedCommand: `wtlane exec -- ${segment}`,
      };
    }
  }

  return { matched: false };
}
