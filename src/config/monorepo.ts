import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

export const MAX_MONOREPO_SERVICES = 6;
const MAX_SCAN_DEPTH = 3;
const MAX_MANIFEST_BYTES = 1024 * 1024; // 1 MiB safety limit for static manifest reads
const MAX_GLOB_PATTERNS = 256;
const MAX_GLOB_PATTERN_LENGTH = 512;

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "target",
  ".turbo",
  ".nx",
  ".wtlane",
  ".venv",
  "venv",
  ".cache",
  "coverage",
]);

const APP_DIR_PREFIXES = new Set([
  "apps",
  "services",
  "servers",
  "cmd",
  "web",
  "api",
  "backend",
  "frontend",
]);

const RUNNABLE_SCRIPT_NAMES = new Set(["dev", "start", "serve", "develop"]);

const FRONTEND_FRAMEWORKS = new Set([
  "next",
  "vite",
  "nuxt",
  "astro",
  "@remix-run/dev",
  "@remix-run/node",
  "remix",
  "@sveltejs/kit",
  "react-scripts",
  "webpack-dev-server",
  "solid-start",
  "@builder.io/qwik",
]);

const BACKEND_JS_FRAMEWORKS = new Set([
  "express",
  "fastify",
  "hono",
  "koa",
  "@nestjs/core",
  "elysia",
  "nitropack",
  "@trpc/server",
  "@apollo/server",
  "apollo-server",
  "graphql-yoga",
  "socket.io",
  "strapi",
  "payload",
]);

const ALL_JS_WEB_FRAMEWORKS = new Set([...FRONTEND_FRAMEWORKS, ...BACKEND_JS_FRAMEWORKS]);

const GO_WEB_FRAMEWORK_PATTERNS: ReadonlyArray<{
  readonly name: "gin" | "echo" | "fiber" | "chi";
  readonly pattern: RegExp;
}> = [
  { name: "gin", pattern: /\bgithub\.com\/gin-gonic\/gin\b/ },
  { name: "echo", pattern: /\bgithub\.com\/labstack\/echo\b/ },
  { name: "fiber", pattern: /\bgithub\.com\/gofiber\/fiber\b/ },
  { name: "chi", pattern: /\bgithub\.com\/go-chi\/chi\b/ },
];

const RUST_WEB_FRAMEWORKS = ["axum", "actix-web", "rocket"] as const;

export type MonorepoKind = "pnpm" | "npm" | "nx" | "turbo" | "cargo" | "multi-lang" | "none";

export interface DetectedMonorepoService {
  readonly name: string;
  readonly relPath: string;
  readonly packageJsonRelPath: string | null;
  readonly language: "js" | "go" | "rust";
  readonly framework: string | null;
  readonly isPrimaryWeb: boolean;
  readonly subdomainTemplate: string;
  readonly runnableScripts: readonly string[];
}

export interface MonorepoDetectionResult {
  readonly isMonorepo: boolean;
  readonly kind: MonorepoKind;
  readonly workspaceDirs: readonly string[];
  readonly persistentTasks: readonly string[];
  readonly services: readonly DetectedMonorepoService[];
  readonly totalRunnableCount: number;
  readonly capped: boolean;
  readonly warnings: readonly string[];
  readonly goFrameworks: readonly string[];
  readonly rustFrameworks: readonly string[];
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPathInsideCanonicalRoot(candidatePath: string, realRoot: string): boolean {
  const rel = path.relative(realRoot, candidatePath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readSafeTextSync(realRoot: string, relPath: string): string | null {
  if (relPath.includes("..") || path.isAbsolute(relPath)) {
    return null;
  }
  const candidate = path.resolve(realRoot, relPath);
  if (!isPathInsideCanonicalRoot(candidate, realRoot)) {
    return null;
  }
  try {
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_MANIFEST_BYTES) {
      return null;
    }
    const realCandidate = realpathSync(candidate);
    if (!isPathInsideCanonicalRoot(realCandidate, realRoot)) {
      return null;
    }
    return readFileSync(realCandidate, "utf8");
  } catch {
    return null;
  }
}

function isDirectoryInsideRootSync(realRoot: string, relPath: string): boolean {
  if (relPath.includes("..") || path.isAbsolute(relPath)) {
    return false;
  }
  const candidate = path.resolve(realRoot, relPath);
  if (!isPathInsideCanonicalRoot(candidate, realRoot)) {
    return false;
  }
  try {
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return false;
    }
    const realCandidate = realpathSync(candidate);
    return isPathInsideCanonicalRoot(realCandidate, realRoot);
  } catch {
    return false;
  }
}

function normalizePosixRel(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return cleaned;
}

function collapseSegmentStars(pattern: string): string {
  return pattern.replace(/\*+/g, "*");
}

/**
 * Linear-time non-backtracking glob matcher for a single path segment (`*` and `?`).
 * Guaranteed O(N + M) / O(N * M) worst-case with zero regex backtracking / ReDoS.
 */
function segmentMatchesGlob(segment: string, rawPattern: string): boolean {
  const pattern = collapseSegmentStars(rawPattern);
  if (pattern === "*") {
    return true;
  }
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < segment.length) {
    const pch = pattern[pi];
    if (pi < pattern.length && (pch === "?" || pch === segment[si])) {
      si += 1;
      pi += 1;
    } else if (pi < pattern.length && pch === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

function splitCollapsedGlobSegments(rawPattern: string): string[] {
  const normalized = normalizePosixRel(rawPattern);
  if (!normalized || normalized.length > MAX_GLOB_PATTERN_LENGTH) {
    return [];
  }
  const rawSegs = normalized.split("/").filter((s) => s.length > 0);
  const collapsed: string[] = [];
  for (const seg of rawSegs) {
    const next = seg === "**" ? "**" : collapseSegmentStars(seg);
    if (next === "**" && collapsed[collapsed.length - 1] === "**") {
      continue;
    }
    collapsed.push(next);
  }
  return collapsed;
}

/**
 * Polynomial-time DP matcher for POSIX relative path globs supporting `*`, `?`, and `**`.
 * Immune to catastrophic regex backtracking regardless of wildcard repetition.
 */
function pathMatchesGlob(relPath: string, rawPattern: string): boolean {
  const patSegs = splitCollapsedGlobSegments(rawPattern);
  if (patSegs.length === 0) {
    return false;
  }
  const pathSegs = normalizePosixRel(relPath)
    .split("/")
    .filter((s) => s.length > 0);
  const m = patSegs.length;
  const n = pathSegs.length;

  let prev = new Uint8Array(n + 1);
  prev[0] = 1;

  for (let i = 1; i <= m; i += 1) {
    const pat = patSegs[i - 1] ?? "";
    const curr = new Uint8Array(n + 1);
    if (pat === "**") {
      curr[0] = prev[0] ?? 0;
      for (let j = 1; j <= n; j += 1) {
        curr[j] = (prev[j] ?? 0) | (curr[j - 1] ?? 0);
      }
    } else {
      for (let j = 1; j <= n; j += 1) {
        if (prev[j - 1] === 1 && segmentMatchesGlob(pathSegs[j - 1] ?? "", pat)) {
          curr[j] = 1;
        }
      }
    }
    prev = curr;
  }

  return prev[n] === 1;
}

/**
 * Expands a single positive workspace glob relative to `rootDir` while skipping
 * `IGNORED_DIRS` and bounding directory traversal strictly to `MAX_SCAN_DEPTH`.
 */
function expandPositiveGlobSync(rootDir: string, rawPattern: string, outDirs: Set<string>): void {
  const normalized = normalizePosixRel(rawPattern);
  if (
    !normalized ||
    normalized === "." ||
    normalized.includes("..") ||
    normalized.length > MAX_GLOB_PATTERN_LENGTH
  ) {
    return;
  }

  const segments = splitCollapsedGlobSegments(normalized);
  if (segments.length === 0 || segments.length > MAX_SCAN_DEPTH + 2) {
    return;
  }

  const visited = new Set<string>();

  const walk = (currentRel: string, segIdx: number, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) {
      return;
    }
    const visitKey = `${currentRel}\0${segIdx}`;
    if (visited.has(visitKey)) {
      return;
    }
    visited.add(visitKey);

    if (segIdx >= segments.length) {
      if (currentRel && isDirectoryInsideRootSync(rootDir, currentRel)) {
        outDirs.add(currentRel);
      }
      return;
    }

    const seg = segments[segIdx] ?? "";
    if (seg === "**") {
      // Match zero segments
      walk(currentRel, segIdx + 1, depth);
      if (depth >= MAX_SCAN_DEPTH) {
        return;
      }
      if (currentRel && !isDirectoryInsideRootSync(rootDir, currentRel)) {
        return;
      }
      const absDir = currentRel ? path.join(rootDir, currentRel) : rootDir;
      let entries: Dirent[];
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        const nextRel = currentRel ? `${currentRel}/${entry.name}` : entry.name;
        if (!isDirectoryInsideRootSync(rootDir, nextRel)) {
          continue;
        }
        walk(nextRel, segIdx, depth + 1);
      }
      return;
    }

    if (!seg.includes("*") && !seg.includes("?")) {
      if (IGNORED_DIRS.has(seg)) {
        return;
      }
      const nextRel = currentRel ? `${currentRel}/${seg}` : seg;
      if (isDirectoryInsideRootSync(rootDir, nextRel)) {
        walk(nextRel, segIdx + 1, depth + 1);
      }
      return;
    }

    if (currentRel && !isDirectoryInsideRootSync(rootDir, currentRel)) {
      return;
    }
    const absDir = currentRel ? path.join(rootDir, currentRel) : rootDir;
    let entries: Dirent[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      if (!segmentMatchesGlob(entry.name, seg)) {
        continue;
      }
      const nextRel = currentRel ? `${currentRel}/${entry.name}` : entry.name;
      if (!isDirectoryInsideRootSync(rootDir, nextRel)) {
        continue;
      }
      walk(nextRel, segIdx + 1, depth + 1);
    }
  };

  walk("", 0, 0);
}

function expandWorkspacePatternsSync(rootDir: string, rawPatterns: readonly string[]): string[] {
  const positive: string[] = [];
  const negativePatterns: string[] = [];

  for (const raw of rawPatterns.slice(0, MAX_GLOB_PATTERNS)) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_GLOB_PATTERN_LENGTH) {
      continue;
    }
    if (trimmed.startsWith("!")) {
      const negPattern = normalizePosixRel(trimmed.slice(1));
      if (negPattern) {
        negativePatterns.push(negPattern);
      }
    } else {
      positive.push(trimmed);
    }
  }

  const matched = new Set<string>();
  for (const pattern of positive) {
    expandPositiveGlobSync(rootDir, pattern, matched);
  }

  return Array.from(matched)
    .filter((rel) => !negativePatterns.some((pat) => pathMatchesGlob(rel, pat)))
    .sort(compareCodePoint);
}

function sanitizeServiceKey(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/^@[^/]+\//, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "app";
}

function detectGoFrameworks(goModContent: string): string[] {
  const activeLines: string[] = [];
  for (const rawLine of goModContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//")) {
      continue;
    }
    if (/\/\/\s*indirect\b/i.test(rawLine)) {
      continue;
    }
    const commentIdx = rawLine.indexOf("//");
    const codePart = commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine;
    if (codePart.trim().length > 0) {
      activeLines.push(codePart);
    }
  }
  const activeText = activeLines.join("\n");
  const found: string[] = [];
  for (const item of GO_WEB_FRAMEWORK_PATTERNS) {
    if (item.pattern.test(activeText)) {
      found.push(item.name);
    }
  }
  return found;
}

function detectRustFrameworks(cargoTomlContent: string): {
  readonly frameworks: string[];
  readonly workspaceMembers: string[];
  readonly workspaceExclude: string[];
} {
  const frameworks: string[] = [];
  const workspaceMembers: string[] = [];
  const workspaceExclude: string[] = [];

  try {
    const parsed = parseToml(cargoTomlContent) as Record<string, unknown>;
    const depTables: Record<string, unknown>[] = [];
    if (isPlainObject(parsed.dependencies)) {
      depTables.push(parsed.dependencies);
    }
    if (isPlainObject(parsed.workspace)) {
      if (isPlainObject(parsed.workspace.dependencies)) {
        depTables.push(parsed.workspace.dependencies);
      }
      if (Array.isArray(parsed.workspace.members)) {
        for (const member of parsed.workspace.members) {
          if (typeof member === "string" && member.trim()) {
            workspaceMembers.push(member.trim());
          }
        }
      }
      if (Array.isArray(parsed.workspace.exclude)) {
        for (const excl of parsed.workspace.exclude) {
          if (typeof excl === "string" && excl.trim()) {
            workspaceExclude.push(excl.trim());
          }
        }
      }
    }
    for (const fw of RUST_WEB_FRAMEWORKS) {
      if (depTables.some((table) => fw in table)) {
        frameworks.push(fw);
      }
    }
  } catch {
    for (const fw of RUST_WEB_FRAMEWORKS) {
      const rx = new RegExp(`^\\s*${fw.replace("-", "[-_]")}\\s*=`, "m");
      if (rx.test(cargoTomlContent)) {
        frameworks.push(fw);
      }
    }
  }

  return { frameworks, workspaceMembers, workspaceExclude };
}

function isLibraryBuildOnlyScript(scriptCmd: string): boolean {
  const trimmed = scriptCmd.trim();
  if (trimmed.length === 0) {
    return true;
  }
  // Pure bundler/typechecker watch commands that do not serve HTTP/TCP traffic.
  return /^(?:(?:pnpm|npm|yarn|bun)\s+(?:exec\s+)?)?(?:npx\s+)?(?:vite\s+build\b|tsc\b|tsup\b|rollup\b|esbuild\b|swc\b|unbuild\b|microbundle\b|pkgroll\b|babel\b|tailwindcss\b)/i.test(
    trimmed,
  );
}

function extractTurboPersistentTasks(turboRaw: string): string[] {
  try {
    const parsed = JSON.parse(turboRaw) as Record<string, unknown>;
    const taskMap = isPlainObject(parsed.tasks)
      ? parsed.tasks
      : isPlainObject(parsed.pipeline)
        ? parsed.pipeline
        : null;
    if (!taskMap) {
      return [];
    }
    const persistent: string[] = [];
    for (const [taskKey, taskVal] of Object.entries(taskMap)) {
      if (isPlainObject(taskVal) && taskVal.persistent === true) {
        // Strip optional package#task prefix to extract base script name.
        const hashIdx = taskKey.indexOf("#");
        const baseName = hashIdx >= 0 ? taskKey.slice(hashIdx + 1) : taskKey;
        if (baseName && !persistent.includes(baseName)) {
          persistent.push(baseName);
        }
      }
    }
    return persistent;
  } catch {
    return [];
  }
}

interface RawServiceCandidate {
  readonly relPath: string;
  readonly baseName: string;
  readonly packageJsonRelPath: string | null;
  readonly language: "js" | "go" | "rust";
  readonly framework: string | null;
  readonly isFrontend: boolean;
  readonly runnableScripts: readonly string[];
}

function listSubdirsBoundedSync(rootDir: string, relDir: string): string[] {
  if (relDir && !isDirectoryInsideRootSync(rootDir, relDir)) {
    return [];
  }
  const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
  let entries: Dirent[];
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    if (entry.name.startsWith(".")) {
      continue;
    }
    const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (!isDirectoryInsideRootSync(rootDir, nextRel)) {
      continue;
    }
    dirs.push(nextRel);
  }
  return dirs.sort(compareCodePoint);
}

/**
 * Two-stage static monorepo & multi-language service detector (`<50ms` target):
 *
 * Stage 1: Discovers workspace directories from `pnpm-workspace.yaml` (with `!`
 * negation support), root `package.json#workspaces`, `nx.json` (`apps|services|packages/*\/project.json`),
 * `turbo.json` (`persistent: true` tasks), plus `go.mod` and `Cargo.toml`
 * at root and top-level service directories (depth <= 3, skipping `node_modules` etc.).
 *
 * Stage 2: Filters strictly to runnable services (excluding pure library packages
 * such as `packages/utils`, `packages/ui`, `packages/types`), sorts deterministically
 * by path, enforces a hard cap of 6 services with an explicit warning when exceeded,
 * and assigns route subdomain templates (`{{worktree.slug}}` for primary web,
 * `<service>-{{worktree.slug}}` for all others).
 */
export async function detectMonorepo(rootDir: string): Promise<MonorepoDetectionResult> {
  const warnings: string[] = [];
  const workspaceDirSet = new Set<string>();
  let kind: MonorepoKind = "none";

  let realRoot: string;
  try {
    const info = statSync(rootDir);
    if (!info.isDirectory()) {
      return {
        isMonorepo: false,
        kind: "none",
        workspaceDirs: [],
        persistentTasks: [],
        services: [],
        totalRunnableCount: 0,
        capped: false,
        warnings: [],
        goFrameworks: [],
        rustFrameworks: [],
      };
    }
    realRoot = realpathSync(path.resolve(rootDir));
  } catch {
    return {
      isMonorepo: false,
      kind: "none",
      workspaceDirs: [],
      persistentTasks: [],
      services: [],
      totalRunnableCount: 0,
      capped: false,
      warnings: [],
      goFrameworks: [],
      rustFrameworks: [],
    };
  }

  // Stage 1: Read root manifests synchronously (avoids libuv threadpool overhead, <5ms)
  const pnpmWsRaw = readSafeTextSync(realRoot, "pnpm-workspace.yaml");
  const rootPkgRaw = readSafeTextSync(realRoot, "package.json");
  const nxRaw = readSafeTextSync(realRoot, "nx.json");
  const turboRaw = readSafeTextSync(realRoot, "turbo.json");
  const rootCargoRaw = readSafeTextSync(realRoot, "Cargo.toml");
  const topLevelDirs = listSubdirsBoundedSync(realRoot, "");

  // Stage 1a: pnpm-workspace.yaml
  if (pnpmWsRaw !== null) {
    try {
      const parsed = parseYaml(pnpmWsRaw) as unknown;
      if (isPlainObject(parsed) && Array.isArray(parsed.packages)) {
        kind = "pnpm";
        const dirs = expandWorkspacePatternsSync(
          realRoot,
          parsed.packages.filter((p): p is string => typeof p === "string"),
        );
        for (const d of dirs) {
          workspaceDirSet.add(d);
        }
      }
    } catch {
      // Malformed pnpm-workspace.yaml; continue gracefully.
    }
  }

  // Stage 1b: root package.json#workspaces (array or `{ packages: [...] }`)
  if (workspaceDirSet.size === 0 && rootPkgRaw !== null) {
    try {
      const parsedPkg = JSON.parse(rootPkgRaw) as Record<string, unknown>;
      const rawWorkspaces = parsedPkg.workspaces;
      let patterns: string[] = [];
      if (Array.isArray(rawWorkspaces)) {
        patterns = rawWorkspaces.filter((p): p is string => typeof p === "string");
      } else if (isPlainObject(rawWorkspaces) && Array.isArray(rawWorkspaces.packages)) {
        patterns = rawWorkspaces.packages.filter((p): p is string => typeof p === "string");
      }
      if (patterns.length > 0) {
        kind = "npm";
        const dirs = expandWorkspacePatternsSync(realRoot, patterns);
        for (const d of dirs) {
          workspaceDirSet.add(d);
        }
      }
    } catch {
      // Ignore malformed package.json.
    }
  }

  // Stage 1c: nx.json (probe apps|services|packages/*/project.json)
  const hasNx = nxRaw !== null;
  if (hasNx) {
    if (kind === "none") {
      kind = "nx";
    }
    const nxRoots = ["apps", "services", "packages"] as const;
    for (const parent of nxRoots) {
      for (const rel of listSubdirsBoundedSync(realRoot, parent)) {
        if (readSafeTextSync(realRoot, `${rel}/project.json`) !== null) {
          workspaceDirSet.add(rel);
        }
      }
    }
  }

  // Stage 1d: turbo.json (extract `"persistent": true` task names)
  const persistentTasks = turboRaw !== null ? extractTurboPersistentTasks(turboRaw) : [];
  if (turboRaw !== null && kind === "none") {
    kind = "turbo";
  }
  const runnableScriptSet = new Set<string>([...RUNNABLE_SCRIPT_NAMES, ...persistentTasks]);

  // Stage 1e: Go (`go.mod`) & Rust (`Cargo.toml`) at root and APP_DIR_PREFIXES service dirs
  // (explicitly excludes examples/, fixtures/, tests/ to avoid false positives).
  const goFrameworksSet = new Set<string>();
  const rustFrameworksSet = new Set<string>();
  const nativeScanDirs = new Set<string>(["."]);

  for (const dir of topLevelDirs) {
    if (APP_DIR_PREFIXES.has(dir.toLowerCase())) {
      nativeScanDirs.add(dir);
      for (const nested of listSubdirsBoundedSync(realRoot, dir)) {
        nativeScanDirs.add(nested);
      }
    }
  }

  // Check root Cargo.toml workspace members too (respecting [workspace].exclude)
  if (rootCargoRaw !== null) {
    const rootCargo = detectRustFrameworks(rootCargoRaw);
    for (const fw of rootCargo.frameworks) {
      rustFrameworksSet.add(fw);
    }
    if (rootCargo.workspaceMembers.length > 0) {
      if (kind === "none") {
        kind = "cargo";
      }
      const cargoPatterns = [
        ...rootCargo.workspaceMembers,
        ...rootCargo.workspaceExclude.map((excl) => (excl.startsWith("!") ? excl : `!${excl}`)),
      ];
      const cargoDirs = expandWorkspacePatternsSync(realRoot, cargoPatterns);
      for (const d of cargoDirs) {
        workspaceDirSet.add(d);
        nativeScanDirs.add(d);
      }
    }
  }

  const allWorkspaceDirs = Array.from(workspaceDirSet).sort(compareCodePoint);
  const rawCandidates: RawServiceCandidate[] = [];
  const seenCandidateDirs = new Set<string>();

  // Stage 2a: Inspect JS/TS/Nx workspace directories
  for (const relPath of allWorkspaceDirs) {
    const topSegment = relPath.split("/")[0]?.toLowerCase() ?? "";
    const isAppDir = APP_DIR_PREFIXES.has(topSegment);
    const baseName = sanitizeServiceKey(path.posix.basename(relPath));

    const pkgRel = `${relPath}/package.json`;
    const pkgRaw = readSafeTextSync(realRoot, pkgRel);
    const nxProjRaw = hasNx ? readSafeTextSync(realRoot, `${relPath}/project.json`) : null;

    let scriptsObj: Record<string, unknown> = {};
    let allDeps: Record<string, unknown> = {};
    let hasPkg = false;

    if (pkgRaw !== null) {
      hasPkg = true;
      try {
        const parsed = JSON.parse(pkgRaw) as Record<string, unknown>;
        if (isPlainObject(parsed.scripts)) {
          scriptsObj = parsed.scripts;
        }
        allDeps = {
          ...(isPlainObject(parsed.dependencies) ? parsed.dependencies : {}),
          ...(isPlainObject(parsed.devDependencies) ? parsed.devDependencies : {}),
        };
      } catch {
        // Ignore malformed package.json
      }
    }

    const runnableScripts = Object.keys(scriptsObj).filter((name) => {
      const cmd = scriptsObj[name];
      if (typeof cmd !== "string" || !runnableScriptSet.has(name)) {
        return false;
      }
      return !isLibraryBuildOnlyScript(cmd);
    });

    let hasNxRunnableTarget = false;
    if (nxProjRaw !== null) {
      try {
        const parsedProj = JSON.parse(nxProjRaw) as Record<string, unknown>;
        if (isPlainObject(parsedProj.targets)) {
          for (const targetName of Object.keys(parsedProj.targets)) {
            if (runnableScriptSet.has(targetName)) {
              hasNxRunnableTarget = true;
              if (!runnableScripts.includes(targetName)) {
                runnableScripts.push(targetName);
              }
            }
          }
        }
      } catch {
        // Ignore malformed project.json
      }
    }

    const depKeys = Object.keys(allDeps);
    const matchedFrontend = depKeys.find((d) => FRONTEND_FRAMEWORKS.has(d)) ?? null;
    const matchedBackend = depKeys.find((d) => BACKEND_JS_FRAMEWORKS.has(d)) ?? null;
    const matchedFramework = matchedFrontend ?? matchedBackend;
    const hasKnownFramework = depKeys.some((d) => ALL_JS_WEB_FRAMEWORKS.has(d));
    const hasRunnableScript = runnableScripts.length > 0 || hasNxRunnableTarget;

    // Strict library filter:
    // - Under apps/* or services/*: runnable script OR known framework qualifies
    // - Under packages/* or other dirs: MUST have BOTH runnable server script AND known web/server framework
    const qualifies = isAppDir
      ? hasRunnableScript || hasKnownFramework
      : hasRunnableScript && hasKnownFramework;

    if (!qualifies) {
      continue;
    }

    seenCandidateDirs.add(relPath);
    rawCandidates.push({
      relPath,
      baseName,
      packageJsonRelPath: hasPkg ? pkgRel : null,
      language: "js",
      framework: matchedFramework,
      isFrontend: matchedFrontend !== null || baseName === "web" || baseName === "frontend",
      runnableScripts,
    });
  }

  // Stage 2b: Inspect Go (`go.mod`) and Rust (`Cargo.toml`) candidates
  const sortedNativeDirs = Array.from(nativeScanDirs).sort(compareCodePoint);
  let detectedNativeSubdirServiceCount = 0;
  for (const relPath of sortedNativeDirs) {
    const goModRel = relPath === "." ? "go.mod" : `${relPath}/go.mod`;
    const cargoRel = relPath === "." ? "Cargo.toml" : `${relPath}/Cargo.toml`;
    const goModRaw = readSafeTextSync(realRoot, goModRel);
    const cargoRaw = relPath === "." ? rootCargoRaw : readSafeTextSync(realRoot, cargoRel);
    const goFws = goModRaw !== null ? detectGoFrameworks(goModRaw) : [];
    const rustFws = cargoRaw !== null ? detectRustFrameworks(cargoRaw).frameworks : [];

    for (const fw of goFws) {
      goFrameworksSet.add(fw);
    }
    for (const fw of rustFws) {
      rustFrameworksSet.add(fw);
    }
    if (goFws.length > 0 && relPath !== "." && !seenCandidateDirs.has(relPath)) {
      seenCandidateDirs.add(relPath);
      detectedNativeSubdirServiceCount += 1;
      rawCandidates.push({
        relPath,
        baseName: sanitizeServiceKey(path.posix.basename(relPath)),
        packageJsonRelPath: null,
        language: "go",
        framework: goFws[0] ?? "go",
        isFrontend: false,
        runnableScripts: [],
      });
    } else if (rustFws.length > 0 && relPath !== "." && !seenCandidateDirs.has(relPath)) {
      seenCandidateDirs.add(relPath);
      detectedNativeSubdirServiceCount += 1;
      rawCandidates.push({
        relPath,
        baseName: sanitizeServiceKey(path.posix.basename(relPath)),
        packageJsonRelPath: null,
        language: "rust",
        framework: rustFws[0] ?? "rust",
        isFrontend: false,
        runnableScripts: [],
      });
    }
  }

  // Stage 2c: Hybrid repo with runnable root frontend package.json (no JS workspaces)
  // alongside native Go/Rust subdir service(s) — preserve root `web` so it is never dropped!
  if (
    allWorkspaceDirs.length === 0 &&
    detectedNativeSubdirServiceCount > 0 &&
    rootPkgRaw !== null &&
    !seenCandidateDirs.has(".")
  ) {
    try {
      const parsedRoot = JSON.parse(rootPkgRaw) as Record<string, unknown>;
      const rootScripts = isPlainObject(parsedRoot.scripts) ? parsedRoot.scripts : {};
      const rootDeps = {
        ...(isPlainObject(parsedRoot.dependencies) ? parsedRoot.dependencies : {}),
        ...(isPlainObject(parsedRoot.devDependencies) ? parsedRoot.devDependencies : {}),
      };
      const rootRunnable = Object.keys(rootScripts).filter((name) => {
        const cmd = rootScripts[name];
        return (
          typeof cmd === "string" && runnableScriptSet.has(name) && !isLibraryBuildOnlyScript(cmd)
        );
      });
      const rootDepKeys = Object.keys(rootDeps);
      const rootFrontend = rootDepKeys.find((d) => FRONTEND_FRAMEWORKS.has(d)) ?? null;
      const rootBackend = rootDepKeys.find((d) => BACKEND_JS_FRAMEWORKS.has(d)) ?? null;
      if (rootRunnable.length > 0 || rootFrontend !== null || rootBackend !== null) {
        seenCandidateDirs.add(".");
        rawCandidates.push({
          relPath: ".",
          baseName: "web",
          packageJsonRelPath: "package.json",
          language: "js",
          framework: rootFrontend ?? rootBackend,
          isFrontend: true,
          runnableScripts: rootRunnable,
        });
      }
    } catch {
      // Ignore malformed root package.json
    }
  }

  // Deterministic code-point sort with priority preservation before 6-service cap:
  // primary web/frontend and api + APP_DIR_PREFIXES are retained before lower-priority dirs.
  const candidatePriorityRank = (c: RawServiceCandidate): number => {
    if (c.baseName === "web" || c.baseName === "frontend") {
      return 0;
    }
    if (c.isFrontend) {
      return 1;
    }
    if (c.baseName === "api" || c.baseName === "backend") {
      return 2;
    }
    const topSeg = c.relPath.split("/")[0]?.toLowerCase() ?? "";
    if (c.relPath === "." || APP_DIR_PREFIXES.has(topSeg)) {
      return 3;
    }
    return 4;
  };

  const prioritized = [...rawCandidates].sort((a, b) => {
    const rankDiff = candidatePriorityRank(a) - candidatePriorityRank(b);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return compareCodePoint(a.relPath, b.relPath);
  });

  const totalRunnableCount = prioritized.length;
  const capped = totalRunnableCount > MAX_MONOREPO_SERVICES;
  const selectedRaw = (capped ? prioritized.slice(0, MAX_MONOREPO_SERVICES) : prioritized).sort(
    (a, b) => compareCodePoint(a.relPath, b.relPath),
  );
  const skippedRaw = capped ? prioritized.slice(MAX_MONOREPO_SERVICES) : [];

  // Deduplicate service names deterministically
  const usedNames = new Set<string>();
  const namedCandidates = selectedRaw.map((item) => {
    let candidateName = item.baseName;
    if (usedNames.has(candidateName)) {
      const parentSlug = sanitizeServiceKey(path.posix.dirname(item.relPath));
      candidateName = `${parentSlug}-${item.baseName}`;
    }
    let suffix = 2;
    while (usedNames.has(candidateName)) {
      candidateName = `${item.baseName}-${suffix}`;
      suffix += 1;
    }
    usedNames.add(candidateName);
    return { ...item, name: candidateName };
  });

  // Determine primary web service (prefer exact "web", then first frontend, then first service)
  let primaryIndex = namedCandidates.findIndex((c) => c.name === "web");
  if (primaryIndex < 0) {
    primaryIndex = namedCandidates.findIndex((c) => c.isFrontend);
  }
  if (primaryIndex < 0 && namedCandidates.length > 0) {
    primaryIndex = 0;
  }

  const services: DetectedMonorepoService[] = namedCandidates.map((item, idx) => {
    const isPrimaryWeb = idx === primaryIndex;
    return {
      name: item.name,
      relPath: item.relPath,
      packageJsonRelPath: item.packageJsonRelPath,
      language: item.language,
      framework: item.framework,
      isPrimaryWeb,
      subdomainTemplate: isPrimaryWeb ? "{{worktree.slug}}" : `${item.name}-{{worktree.slug}}`,
      runnableScripts: item.runnableScripts,
    };
  });

  if (capped) {
    const skipped = skippedRaw.map((c) => c.relPath).sort(compareCodePoint);
    warnings.push(
      `Detected ${totalRunnableCount} runnable monorepo services; capped at ${MAX_MONOREPO_SERVICES} (${services.map((s) => s.name).join(", ")}). Skipped: ${skipped.join(", ")}.`,
    );
  }

  const isMonorepo =
    kind !== "none" ||
    allWorkspaceDirs.length > 0 ||
    services.length > 1 ||
    (services.length >= 1 && services.some((s) => s.relPath !== "."));

  if (isMonorepo && kind === "none" && services.length > 0) {
    kind = "multi-lang";
  }

  return {
    isMonorepo,
    kind,
    workspaceDirs: allWorkspaceDirs,
    persistentTasks,
    services,
    totalRunnableCount,
    capped,
    warnings,
    goFrameworks: Array.from(goFrameworksSet).sort(),
    rustFrameworks: Array.from(rustFrameworksSet).sort(),
  };
}
