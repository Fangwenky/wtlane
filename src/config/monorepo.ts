import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

export const MAX_MONOREPO_SERVICES = 6;
const MAX_SCAN_DEPTH = 3;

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
    if (info.isSymbolicLink() || !info.isFile()) {
      return null;
    }
    return readFileSync(candidate, "utf8");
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
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

function normalizePosixRel(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return cleaned;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePosixRel(pattern);
  let regexStr = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i] ?? "";
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.+/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      continue;
    }
    regexStr += ch;
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

function segmentMatchesGlob(segment: string, pattern: string): boolean {
  if (pattern === "*" || pattern === "**") {
    return true;
  }
  return globToRegExp(pattern).test(segment);
}

/**
 * Expands a single positive workspace glob relative to `rootDir` while skipping
 * `IGNORED_DIRS` and bounding directory traversal strictly to `MAX_SCAN_DEPTH`.
 */
function expandPositiveGlobSync(rootDir: string, rawPattern: string, outDirs: Set<string>): void {
  const normalized = normalizePosixRel(rawPattern);
  if (!normalized || normalized === "." || normalized.includes("..")) {
    return;
  }

  const segments = normalized.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.length > MAX_SCAN_DEPTH + 1) {
    return;
  }

  const walk = (currentRel: string, segIdx: number, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) {
      return;
    }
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
      walk(nextRel, segIdx + 1, depth + 1);
    }
  };

  walk("", 0, 0);
}

function expandWorkspacePatternsSync(rootDir: string, rawPatterns: readonly string[]): string[] {
  const positive: string[] = [];
  const negativeRegexes: RegExp[] = [];

  for (const raw of rawPatterns) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith("!")) {
      const negPattern = normalizePosixRel(trimmed.slice(1));
      if (negPattern) {
        negativeRegexes.push(globToRegExp(negPattern));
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
    .filter((rel) => !negativeRegexes.some((rx) => rx.test(rel)))
    .sort((a, b) => a.localeCompare(b));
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
  const found: string[] = [];
  for (const item of GO_WEB_FRAMEWORK_PATTERNS) {
    if (item.pattern.test(goModContent)) {
      found.push(item.name);
    }
  }
  return found;
}

function detectRustFrameworks(cargoTomlContent: string): {
  readonly frameworks: string[];
  readonly workspaceMembers: string[];
} {
  const frameworks: string[] = [];
  const workspaceMembers: string[] = [];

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

  return { frameworks, workspaceMembers };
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
    dirs.push(relDir ? `${relDir}/${entry.name}` : entry.name);
  }
  return dirs.sort((a, b) => a.localeCompare(b));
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

  // Stage 1e: Go (`go.mod`) & Rust (`Cargo.toml`) at root and top-level service dirs
  const goFrameworksSet = new Set<string>();
  const rustFrameworksSet = new Set<string>();
  const nativeScanDirs = new Set<string>(["."]);

  for (const dir of topLevelDirs) {
    nativeScanDirs.add(dir);
    if (APP_DIR_PREFIXES.has(dir.toLowerCase())) {
      for (const nested of listSubdirsBoundedSync(realRoot, dir)) {
        nativeScanDirs.add(nested);
      }
    }
  }

  // Check root Cargo.toml workspace members too
  if (rootCargoRaw !== null) {
    const rootCargo = detectRustFrameworks(rootCargoRaw);
    for (const fw of rootCargo.frameworks) {
      rustFrameworksSet.add(fw);
    }
    if (rootCargo.workspaceMembers.length > 0) {
      if (kind === "none") {
        kind = "cargo";
      }
      const cargoDirs = expandWorkspacePatternsSync(realRoot, rootCargo.workspaceMembers);
      for (const d of cargoDirs) {
        workspaceDirSet.add(d);
        nativeScanDirs.add(d);
      }
    }
  }

  const allWorkspaceDirs = Array.from(workspaceDirSet).sort((a, b) => a.localeCompare(b));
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

    const runnableScripts = Object.keys(scriptsObj).filter(
      (name) => typeof scriptsObj[name] === "string" && runnableScriptSet.has(name),
    );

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
    // - Under packages/* or other dirs: MUST have BOTH runnable script AND known web/server framework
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
  const sortedNativeDirs = Array.from(nativeScanDirs).sort((a, b) => a.localeCompare(b));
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

  // Deterministic sort by relPath
  rawCandidates.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const totalRunnableCount = rawCandidates.length;
  const capped = totalRunnableCount > MAX_MONOREPO_SERVICES;
  const selectedRaw = capped ? rawCandidates.slice(0, MAX_MONOREPO_SERVICES) : rawCandidates;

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
    const skipped = rawCandidates.slice(MAX_MONOREPO_SERVICES).map((c) => c.relPath);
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
