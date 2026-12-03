import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { RouteRegistryEntry } from "../core/registry-schema.js";
import { toDnsSafeSlug } from "../core/worktree.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import type { WtlaneConfig } from "./schema.js";

export const MANAGED_BLOCK_START = "# >>> wtlane managed" as const;
export const MANAGED_BLOCK_END = "# <<< wtlane managed" as const;

export const ENV_SHELL_FORMATS = ["bash", "zsh", "fish", "dotenv", "json"] as const;
export type EnvShellFormat = (typeof ENV_SHELL_FORMATS)[number];

export class EnvTemplateError extends Error {
  readonly variableName: string;
  readonly templateKey: string;

  constructor(variableName: string, templateKey: string, message?: string) {
    super(message ?? `Unknown template key "{{${templateKey}}}" while rendering "${variableName}"`);
    this.name = "EnvTemplateError";
    this.variableName = variableName;
    this.templateKey = templateKey;
  }
}

export class ManagedBlockError extends Error {
  readonly targetPath: string;

  constructor(targetPath: string, message: string) {
    super(`Malformed wtlane managed block in ${targetPath}: ${message}`);
    this.name = "ManagedBlockError";
    this.targetPath = targetPath;
  }
}

export interface RenderedRoute {
  readonly name: string;
  readonly service: string;
  readonly subdomain: string;
  readonly host: string;
  readonly path: string;
  readonly port: number;
  readonly url: string;
  readonly proxyMode: RouteRegistryEntry["proxy_mode"];
}

export interface WorktreeTemplateContext {
  readonly slug: string;
  readonly workspace_id: string;
  readonly path: string;
  readonly primary_path: string;
  readonly branch: string;
  readonly is_primary: string;
  readonly slot: string;
}

export interface RenderEnvInput {
  readonly config: WtlaneConfig;
  readonly worktree: WorktreeTemplateContext;
  readonly ports: Readonly<Record<string, number>>;
  readonly baseVars: Readonly<Record<string, string>>;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly stateContext?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface RenderEnvResult {
  readonly routes: Record<string, RenderedRoute>;
  readonly routeRegistryEntries: Record<string, RouteRegistryEntry>;
  readonly baseVars: Record<string, string>;
  readonly overrideVars: Record<string, string>;
  readonly mergedVars: Record<string, string>;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Strips any valid wtlane managed block from dotenv source text so previously
 * generated lines in a primary worktree are not re-ingested as user base vars.
 */
function stripManagedBlockForReading(content: string): string {
  const lines = content.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line.trim() === MANAGED_BLOCK_START);
  const endIdx = lines.findIndex((line) => line.trim() === MANAGED_BLOCK_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    return [...lines.slice(0, startIdx), ...lines.slice(endIdx + 1)].join("\n");
  }
  return content;
}

/**
 * Parses standard `.env` syntax: comments, blank lines, optional `export`,
 * single-quoted literals, double-quoted strings with escapes and multiline
 * values, and unquoted values with inline `#` comment stripping.
 */
export function parseDotenv(rawContent: string): Record<string, string> {
  const content = rawContent.startsWith("\uFEFF") ? rawContent.slice(1) : rawContent;
  const result: Record<string, string> = {};
  const len = content.length;
  let i = 0;

  while (i < len) {
    // Skip leading horizontal whitespace and empty lines.
    while (
      i < len &&
      (content[i] === " " || content[i] === "\t" || content[i] === "\r" || content[i] === "\n")
    ) {
      i += 1;
    }
    if (i >= len) {
      break;
    }

    // Comment line.
    if (content[i] === "#") {
      while (i < len && content[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Optional `export ` prefix.
    if (content.startsWith("export", i) && (content[i + 6] === " " || content[i + 6] === "\t")) {
      i += 6;
      while (i < len && (content[i] === " " || content[i] === "\t")) {
        i += 1;
      }
    }

    // Parse key up to `=` or newline.
    const keyStart = i;
    while (i < len && content[i] !== "=" && content[i] !== "\n" && content[i] !== "\r") {
      i += 1;
    }

    if (i >= len || content[i] !== "=") {
      // Malformed line without `=`; skip to next line.
      while (i < len && content[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    const key = content.slice(keyStart, i).trim();
    i += 1; // skip `=`

    // Skip spaces/tabs immediately after `=`.
    while (i < len && (content[i] === " " || content[i] === "\t")) {
      i += 1;
    }

    let value = "";
    if (i < len && content[i] === "'") {
      // Single-quoted value: literal until next `'`.
      i += 1;
      const valStart = i;
      while (i < len && content[i] !== "'") {
        i += 1;
      }
      value = content.slice(valStart, i);
      if (i < len && content[i] === "'") {
        i += 1;
      }
      // Consume rest of line (trailing whitespace / comment).
      while (i < len && content[i] !== "\n") {
        i += 1;
      }
    } else if (i < len && content[i] === '"') {
      // Double-quoted value: supports standard escapes and multiline text.
      i += 1;
      let buf = "";
      while (i < len && content[i] !== '"') {
        if (content[i] === "\\" && i + 1 < len) {
          const next = content[i + 1];
          if (next === "n") {
            buf += "\n";
          } else if (next === "r") {
            buf += "\r";
          } else if (next === "t") {
            buf += "\t";
          } else if (next === '"' || next === "\\" || next === "$") {
            buf += next;
          } else {
            buf += `\\${next}`;
          }
          i += 2;
        } else {
          buf += content[i];
          i += 1;
        }
      }
      value = buf;
      if (i < len && content[i] === '"') {
        i += 1;
      }
      while (i < len && content[i] !== "\n") {
        i += 1;
      }
    } else {
      // Unquoted value: up to end of line, stripping inline `#` comment preceded by whitespace.
      const valStart = i;
      while (i < len && content[i] !== "\n" && content[i] !== "\r") {
        i += 1;
      }
      let rawVal = content.slice(valStart, i);
      const commentMatch = /\s+#/.exec(rawVal);
      if (commentMatch && commentMatch.index !== undefined) {
        rawVal = rawVal.slice(0, commentMatch.index);
      }
      value = rawVal.trim();
    }

    if (key.length > 0) {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Loads `env.base_files` sequentially from the primary worktree directory.
 * Missing files are silently skipped; later files override earlier ones.
 */
export async function loadBaseEnvFiles(
  primaryWorktreePath: string,
  baseFiles: readonly string[],
): Promise<Record<string, string>> {
  const merged: Record<string, string> = {};

  for (const relPath of baseFiles) {
    const absPath = path.resolve(primaryWorktreePath, relPath);
    let raw: string;
    try {
      raw = await readFile(absPath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    const parsed = parseDotenv(stripManagedBlockForReading(raw));
    Object.assign(merged, parsed);
  }

  return merged;
}

function lookupTemplateKey(
  rootContext: Record<string, unknown>,
  rawExpr: string,
  variableName: string,
): string {
  const keyPath = rawExpr.trim();
  if (keyPath.length === 0) {
    throw new EnvTemplateError(
      variableName,
      keyPath,
      `Empty template expression in "${variableName}"`,
    );
  }

  const segments = keyPath.split(".");
  let current: unknown = rootContext;

  for (const segment of segments) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, segment)) {
      throw new EnvTemplateError(variableName, keyPath);
    }
    current = (current as Record<string, unknown>)[segment];
  }

  if (typeof current !== "string") {
    throw new EnvTemplateError(
      variableName,
      keyPath,
      `Template key "{{${keyPath}}}" in "${variableName}" does not resolve to a scalar string value`,
    );
  }

  return current;
}

function expandMustacheTemplates(
  template: string,
  rootContext: Record<string, unknown>,
  variableName: string,
): string {
  return template.replace(/\{\{([^{}]*)\}\}/g, (_match, expr: string) =>
    lookupTemplateKey(rootContext, expr, variableName),
  );
}

function expandShellVarRefs(
  template: string,
  lookup: (name: string) => string | undefined,
): string {
  let out = "";
  let i = 0;

  while (i < template.length) {
    if (template[i] === "\\" && template.startsWith("${", i + 1)) {
      out += "${";
      i += 3;
      continue;
    }
    if (template[i] === "$" && template[i + 1] === "{") {
      const closeIdx = template.indexOf("}", i + 2);
      if (closeIdx !== -1) {
        const inner = template.slice(i + 2, closeIdx);
        const defaultSep = inner.indexOf(":-");
        const varName = defaultSep === -1 ? inner : inner.slice(0, defaultSep);
        const fallback = defaultSep === -1 ? "" : inner.slice(defaultSep + 2);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
          const resolved = lookup(varName);
          out += resolved !== undefined && resolved !== "" ? resolved : fallback;
          i = closeIdx + 1;
          continue;
        }
      }
    }
    out += template[i];
    i += 1;
  }

  return out;
}

function normalizeRenderedSubdomain(rawSubdomain: string): string {
  const labels = rawSubdomain
    .split(".")
    .map((label) => toDnsSafeSlug(label, 63))
    .filter((label) => label.length > 0);
  return labels.length > 0 ? labels.join(".") : "wt";
}

export function renderRoutes(
  config: WtlaneConfig,
  worktree: WorktreeTemplateContext,
  ports: Readonly<Record<string, number>>,
): {
  routes: Record<string, RenderedRoute>;
  routeRegistryEntries: Record<string, RouteRegistryEntry>;
} {
  const routes: Record<string, RenderedRoute> = {};
  const routeRegistryEntries: Record<string, RouteRegistryEntry> = {};

  const routeTemplateContext: Record<string, unknown> = {
    worktree,
    slug: worktree.slug,
  };

  for (const [routeName, routeDef] of Object.entries(config.routes)) {
    const port = ports[routeDef.port_ref];
    if (port === undefined) {
      throw new EnvTemplateError(
        `routes.${routeName}`,
        `ports.${routeDef.port_ref}`,
        `Route "${routeName}" references port_ref "${routeDef.port_ref}" which has no allocated port`,
      );
    }

    // Support both `{{worktree.slug}}` / `{{slug}}` and M0 `{slug}` shorthand.
    const expandedMustache = expandMustacheTemplates(
      routeDef.subdomain,
      routeTemplateContext,
      `routes.${routeName}.subdomain`,
    );
    const expandedShort = expandedMustache.replace(/\{slug\}/g, worktree.slug);
    const subdomain = normalizeRenderedSubdomain(expandedShort);

    const pathSuffix = routeDef.path === "/" ? "" : routeDef.path;
    const isProxyOff = config.proxy.mode === "off";
    const proxyMode: RouteRegistryEntry["proxy_mode"] = isProxyOff
      ? "off"
      : config.proxy.mode === "portless"
        ? "portless"
        : "builtin";

    const host = isProxyOff ? "127.0.0.1" : `${subdomain}.${config.proxy.domain}`;
    const url = isProxyOff
      ? `http://127.0.0.1:${port}${pathSuffix}`
      : `http://${host}:${config.proxy.port}${pathSuffix}`;

    routes[routeName] = {
      name: routeName,
      service: routeDef.port_ref,
      subdomain,
      host,
      path: routeDef.path,
      port,
      url,
      proxyMode,
    };

    routeRegistryEntries[routeName] = {
      service: routeDef.port_ref,
      host,
      path: routeDef.path,
      port,
      proxy_mode: proxyMode,
    };
  }

  return { routes, routeRegistryEntries };
}

/**
 * Renders routes and isolated environment variables from `wtlane.toml`,
 * base `.env` files, and fallback `process.env` references.
 */
export function renderEnv(input: RenderEnvInput): RenderEnvResult {
  const { config, worktree, ports, baseVars } = input;
  const hostEnv = input.hostEnv ?? process.env;
  const stateContext = input.stateContext ?? {};

  const { routes, routeRegistryEntries } = renderRoutes(config, worktree, ports);

  const portsContext: Record<string, string> = {};
  for (const [name, port] of Object.entries(ports)) {
    portsContext[name] = String(port);
  }

  const routesContext: Record<string, Record<string, string>> = {};
  for (const [name, route] of Object.entries(routes)) {
    routesContext[name] = {
      url: route.url,
      host: route.host,
      subdomain: route.subdomain,
      port: String(route.port),
    };
  }

  const templateContext: Record<string, unknown> = {
    worktree,
    ports: portsContext,
    routes: routesContext,
    state: stateContext,
  };

  const overrideVars: Record<string, string> = {};

  // Populate any `[ports.services.<name>]` objects with explicit `env = "VAR"`.
  for (const [serviceName, serviceDef] of Object.entries(config.ports.services)) {
    if (typeof serviceDef === "object" && serviceDef.env) {
      const port = ports[serviceName];
      if (port !== undefined) {
        overrideVars[serviceDef.env] = String(port);
      }
    }
  }

  // Render `[env.vars]` in declared order, allowing references to base vars,
  // earlier overrides, and host `process.env` without dumping host env into output.
  for (const [varName, rawTemplate] of Object.entries(config.env.vars)) {
    const afterMustache = expandMustacheTemplates(rawTemplate, templateContext, varName);
    const afterVars = expandShellVarRefs(afterMustache, (refName) => {
      if (Object.hasOwn(overrideVars, refName)) {
        return overrideVars[refName];
      }
      if (Object.hasOwn(baseVars, refName)) {
        return baseVars[refName];
      }
      return hostEnv[refName];
    });
    overrideVars[varName] = afterVars;
  }

  const baseCopy: Record<string, string> = { ...baseVars };
  const mergedVars: Record<string, string> = {
    ...baseCopy,
    ...overrideVars,
  };

  return {
    routes,
    routeRegistryEntries,
    baseVars: baseCopy,
    overrideVars,
    mergedVars,
  };
}

/**
 * Formats a single value safely for `.env` output, quoting and escaping values
 * containing whitespace, quotes, newlines, `#`, or other special characters.
 */
export function formatDotenvValue(value: string): string {
  if (value.length === 0) {
    return '""';
  }
  const needsQuotes = /[\s#"'\\$`\r\n\t]/.test(value);
  if (!needsQuotes) {
    return value;
  }
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

export function serializeDotenvEntries(vars: Readonly<Record<string, string>>): string[] {
  return Object.keys(vars)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => `${key}=${formatDotenvValue(vars[key] ?? "")}`);
}

export function renderDotenvFileContent(vars: Readonly<Record<string, string>>): string {
  const lines = ["# Generated by wtlane — do not edit manually", ...serializeDotenvEntries(vars)];
  return `${lines.join("\n")}\n`;
}

interface ManagedBlockLocation {
  readonly found: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
}

function locateManagedBlock(lines: readonly string[], targetPath: string): ManagedBlockLocation {
  const startIndices: number[] = [];
  const endIndices: number[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (trimmed === MANAGED_BLOCK_START) {
      startIndices.push(i);
    } else if (trimmed === MANAGED_BLOCK_END) {
      endIndices.push(i);
    }
  }

  if (startIndices.length === 0 && endIndices.length === 0) {
    return { found: false, startIndex: -1, endIndex: -1 };
  }

  if (startIndices.length !== 1 || endIndices.length !== 1) {
    throw new ManagedBlockError(
      targetPath,
      `expected exactly one "${MANAGED_BLOCK_START}" and one "${MANAGED_BLOCK_END}" marker (found ${startIndices.length} start and ${endIndices.length} end markers)`,
    );
  }

  const startIndex = startIndices[0] ?? -1;
  const endIndex = endIndices[0] ?? -1;
  if (startIndex >= endIndex) {
    throw new ManagedBlockError(
      targetPath,
      `"${MANAGED_BLOCK_END}" appears before "${MANAGED_BLOCK_START}"`,
    );
  }

  return { found: true, startIndex, endIndex };
}

/**
 * Pure helper that applies a managed block update onto existing file content,
 * strictly preserving all user-written lines outside the markers.
 */
export function applyManagedBlock(
  existingContent: string | null,
  vars: Readonly<Record<string, string>>,
  targetPath: string,
): string {
  const blockLines = [MANAGED_BLOCK_START, ...serializeDotenvEntries(vars), MANAGED_BLOCK_END];

  if (existingContent === null || existingContent.length === 0) {
    return `${blockLines.join("\n")}\n`;
  }

  const hadTrailingNewline = existingContent.endsWith("\n");
  const rawLines = existingContent.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline) {
    rawLines.pop();
  }

  const loc = locateManagedBlock(rawLines, targetPath);
  let nextLines: string[];

  if (loc.found) {
    nextLines = [
      ...rawLines.slice(0, loc.startIndex),
      ...blockLines,
      ...rawLines.slice(loc.endIndex + 1),
    ];
  } else {
    const needsBlankSeparator =
      rawLines.length > 0 && (rawLines[rawLines.length - 1]?.trim().length ?? 0) > 0;
    nextLines = needsBlankSeparator
      ? [...rawLines, "", ...blockLines]
      : [...rawLines, ...blockLines];
  }

  return `${nextLines.join("\n")}\n`;
}

/**
 * Pure helper that removes the wtlane managed block from file content while
 * strictly preserving all user-written lines outside the markers.
 */
export function removeManagedBlock(
  existingContent: string,
  targetPath: string,
): { content: string; removed: boolean } {
  const hadTrailingNewline = existingContent.endsWith("\n");
  const rawLines = existingContent.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline) {
    rawLines.pop();
  }

  const loc = locateManagedBlock(rawLines, targetPath);
  if (!loc.found) {
    return { content: existingContent, removed: false };
  }

  const before = rawLines.slice(0, loc.startIndex);
  const after = rawLines.slice(loc.endIndex + 1);

  // If the block was at the end of the file and preceded by a single blank separator
  // line, drop that trailing blank separator to restore the original file cleanly.
  if (after.length === 0 && before.length > 0 && before[before.length - 1] === "") {
    before.pop();
  }

  const remaining = [...before, ...after];
  if (remaining.length === 0) {
    return { content: "", removed: true };
  }
  return { content: `${remaining.join("\n")}\n`, removed: true };
}

export interface DeliverEnvResult {
  readonly outputMode: WtlaneConfig["env"]["output_mode"];
  readonly written: boolean;
  readonly targetPath: string | null;
}

/**
 * Writes the rendered environment to disk according to `config.env.output_mode`
 * (`file`, `managed-block`, or `none`). Never touches original `.env` in `file`
 * mode unless explicitly configured as target.
 */
export async function deliverEnvFile(
  worktreePath: string,
  config: WtlaneConfig,
  rendered: RenderEnvResult,
): Promise<DeliverEnvResult> {
  const mode = config.env.output_mode;
  if (mode === "none") {
    return { outputMode: mode, written: false, targetPath: null };
  }

  const targetPath = path.resolve(worktreePath, config.env.target);

  if (mode === "file") {
    const content = renderDotenvFileContent(rendered.mergedVars);
    await writeFileAtomic(targetPath, content, { mode: 0o600 });
    return { outputMode: mode, written: true, targetPath };
  }

  // `managed-block` mode
  let existing: string | null = null;
  try {
    existing = await readFile(targetPath, "utf8");
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  const nextContent = applyManagedBlock(existing, rendered.mergedVars, targetPath);
  await writeFileAtomic(targetPath, nextContent, { mode: 0o600 });
  return { outputMode: mode, written: true, targetPath };
}

export interface CleanupEnvResult {
  readonly outputMode: WtlaneConfig["env"]["output_mode"];
  readonly cleaned: boolean;
  readonly targetPath: string | null;
}

/**
 * Cleans up managed env files on `wtlane down`:
 * - `file`: removes the target file (idempotent if missing)
 * - `managed-block`: strips only the managed block, preserving user lines
 * - `none`: leaves the filesystem untouched
 */
export async function cleanupEnvFile(
  worktreePath: string,
  config: WtlaneConfig,
): Promise<CleanupEnvResult> {
  const mode = config.env.output_mode;
  if (mode === "none") {
    return { outputMode: mode, cleaned: false, targetPath: null };
  }

  const targetPath = path.resolve(worktreePath, config.env.target);

  if (mode === "file") {
    let existed = true;
    try {
      await readFile(targetPath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        existed = false;
      } else {
        throw error;
      }
    }
    if (existed) {
      await rm(targetPath, { force: true });
    }
    return { outputMode: mode, cleaned: existed, targetPath };
  }

  // `managed-block` mode
  let existing: string;
  try {
    existing = await readFile(targetPath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { outputMode: mode, cleaned: false, targetPath };
    }
    throw error;
  }

  const { content, removed } = removeManagedBlock(existing, targetPath);
  if (removed) {
    await writeFileAtomic(targetPath, content, { mode: 0o600 });
  }
  return { outputMode: mode, cleaned: removed, targetPath };
}

export function formatEnvForShell(
  vars: Readonly<Record<string, string>>,
  format: EnvShellFormat,
): string {
  const sortedKeys = Object.keys(vars).sort((a, b) => a.localeCompare(b));

  if (format === "json") {
    const sortedObj: Record<string, string> = {};
    for (const key of sortedKeys) {
      sortedObj[key] = vars[key] ?? "";
    }
    return `${JSON.stringify(sortedObj, null, 2)}\n`;
  }

  if (format === "dotenv") {
    const lines = sortedKeys.map((key) => `${key}=${formatDotenvValue(vars[key] ?? "")}`);
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  }

  if (format === "fish") {
    const lines = sortedKeys.map((key) => {
      const escaped = (vars[key] ?? "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      return `set -gx ${key} '${escaped}'`;
    });
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  }

  // `bash` / `zsh`
  const lines = sortedKeys.map((key) => {
    const escaped = (vars[key] ?? "").replace(/'/g, "'\\''");
    return `export ${key}='${escaped}'`;
  });
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
