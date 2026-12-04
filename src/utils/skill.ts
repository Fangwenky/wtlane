import { accessSync, constants as fsConstants, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUNDLED_SKILL_NAME = "wtlane" as const;
export const BUNDLED_SKILL_RELATIVE_PATH = path.posix.join(
  "skills",
  BUNDLED_SKILL_NAME,
  "SKILL.md",
);

const MAX_ANCESTOR_SEARCH_DEPTH = 6;

/**
 * Resolves and validates the bundled `skills/wtlane/SKILL.md` path from either
 * compiled `dist/` bundles or TypeScript `src/` modules via `import.meta.url`.
 */
export function resolveBundledSkillPath(moduleUrl: string = import.meta.url): string {
  const startDir = path.dirname(fileURLToPath(moduleUrl));
  const checked: string[] = [];

  let currentDir = startDir;
  for (let depth = 0; depth < MAX_ANCESTOR_SEARCH_DEPTH; depth += 1) {
    const candidate = path.join(currentDir, "skills", BUNDLED_SKILL_NAME, "SKILL.md");
    checked.push(candidate);

    try {
      const info = statSync(candidate);
      if (info.isFile()) {
        accessSync(candidate, fsConstants.R_OK);
        return candidate;
      }
    } catch {
      // Keep walking upward until the package root is reached.
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  throw new Error(
    `Bundled wtlane skill file not found (${BUNDLED_SKILL_RELATIVE_PATH}). Checked: ${checked.join(", ")}`,
  );
}
