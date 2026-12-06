import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import pkg from "../../package.json" with { type: "json" };
import { CLI_SUBCOMMANDS, createProgram } from "../../src/cli/program.js";
import { getMcpToolDefinitions } from "../../src/mcp/index.js";
import { BUNDLED_SKILL_NAME, resolveBundledSkillPath } from "../../src/utils/index.js";

const execFileAsync = promisify(execFile);

interface ParsedSkillDocument {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

function parseSkillMarkdown(raw: string): ParsedSkillDocument {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    throw new Error("SKILL.md is missing valid YAML frontmatter delimited by ---");
  }
  const frontmatter = parseYaml(match[1] ?? "") as Record<string, unknown>;
  return {
    frontmatter,
    body: match[2] ?? "",
  };
}

describe("bundled agentskills.io SKILL.md", () => {
  it("resolves skills/wtlane/SKILL.md from both src/ and simulated dist/ entry points", async () => {
    const resolvedFromSrc = resolveBundledSkillPath();
    const expectedPath = path.resolve("skills/wtlane/SKILL.md");
    expect(resolvedFromSrc).toBe(expectedPath);

    const simulatedDistUrl = pathToFileURL(path.resolve("dist/cli.js")).href;
    expect(resolveBundledSkillPath(simulatedDistUrl)).toBe(expectedPath);

    const content = await readFile(resolvedFromSrc, "utf8");
    expect(content.length).toBeGreaterThan(200);

    const emptyTempDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-no-skill-"));
    try {
      const missingUrl = pathToFileURL(path.join(emptyTempDir, "dist", "cli.js")).href;
      expect(() => resolveBundledSkillPath(missingUrl)).toThrow(/Bundled wtlane skill/);
    } finally {
      await rm(emptyTempDir, { recursive: true, force: true });
    }
  });

  it("conforms to agentskills.io frontmatter rules and covers required operational guardrails", async () => {
    const skillPath = resolveBundledSkillPath();
    const parentDirName = path.basename(path.dirname(skillPath));
    const raw = await readFile(skillPath, "utf8");
    const { frontmatter, body } = parseSkillMarkdown(raw);

    expect(frontmatter.name).toBe(BUNDLED_SKILL_NAME);
    expect(frontmatter.name).toBe(parentDirName);
    expect(frontmatter.name).toMatch(/^[a-z0-9-]+$/);

    expect(typeof frontmatter.description).toBe("string");
    const description = String(frontmatter.description).trim();
    expect(description.length).toBeGreaterThan(20);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).toMatch(/worktree/i);
    expect(description).toMatch(/parallel/i);
    expect(description).toMatch(/conflict/i);
    expect(description).toMatch(/clean/i);

    expect(frontmatter.license).toBe("MIT");
    expect(typeof frontmatter.compatibility).toBe("string");
    expect(String(frontmatter.compatibility)).toContain("Node.js");
    expect(String(frontmatter.compatibility)).toContain("Git");
    expect(String(frontmatter.compatibility)).toContain("wtlane");

    // Keep SKILL.md concise and token-efficient.
    const totalLines = raw.trimEnd().split(/\r?\n/).length;
    expect(totalLines).toBeGreaterThanOrEqual(100);
    expect(totalLines).toBeLessThanOrEqual(140);

    // Core behavioral guidance must be clearly present.
    expect(body).toContain("Zero-Config");
    expect(body).toContain("wtlane wt add");
    expect(body).toContain("wtlane wt remove");
    expect(body).toContain("wtlane exec --");
    expect(body).toContain("wtlane doctor --json");
    expect(body).toMatch(/hardcoded port/i);
    expect(body).toContain("--port");
    expect(body).toContain("PRIMARY_DB_FUSE");
    expect(body).toContain("--unsafe-allow-primary-state");
    expect(body).toContain("wtlane init --global");
    expect(body).toContain("wtlane down");
    expect(body).toContain("wtlane gc");
  });

  it("only references real MCP tool names and real CLI subcommands defined in source", async () => {
    const raw = await readFile(resolveBundledSkillPath(), "utf8");
    const { body } = parseSkillMarkdown(raw);

    const definedMcpTools = new Set(
      getMcpToolDefinitions({ allowUp: true, allowOps: true }).map((tool) => tool.name),
    );
    const mentionedMcpTools = new Set(
      Array.from(body.matchAll(/\b(wtlane_[a-z0-9_]+)\b/g), (m) => m[1] ?? ""),
    );

    expect(mentionedMcpTools.size).toBeGreaterThan(0);
    for (const toolName of mentionedMcpTools) {
      expect(
        definedMcpTools.has(toolName as never),
        `Unknown MCP tool in SKILL.md: ${toolName}`,
      ).toBe(true);
    }
    for (const definedTool of definedMcpTools) {
      expect(
        mentionedMcpTools.has(definedTool),
        `SKILL.md should document MCP tool ${definedTool}`,
      ).toBe(true);
    }

    const definedCliSubcommands = new Set(CLI_SUBCOMMANDS.map((sub) => sub.name));
    const program = createProgram();
    const nestedSubcommands = new Map<string, Set<string>>();
    for (const cmd of program.commands) {
      definedCliSubcommands.add(cmd.name());
      for (const alias of cmd.aliases()) {
        definedCliSubcommands.add(alias);
      }
      if (cmd.commands.length > 0) {
        nestedSubcommands.set(cmd.name(), new Set(cmd.commands.map((sub) => sub.name())));
      }
    }
    expect(raw.trimEnd().split("\n").length).toBeLessThanOrEqual(140);

    // Extract CLI invocations inside inline code spans and fenced code blocks.
    const codeSnippets: string[] = [];
    for (const fenced of body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
      codeSnippets.push(fenced[1] ?? "");
    }
    for (const inline of body.matchAll(/`([^`\n]+)`/g)) {
      codeSnippets.push(inline[1] ?? "");
    }

    const mentionedCliSubcommands = new Set<string>();
    const mentionedNestedSubcommands = new Set<string>();
    for (const snippet of codeSnippets) {
      for (const match of snippet.matchAll(
        /\bwtlane\s+([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*))?/g,
      )) {
        const sub = match[1];
        const nested = match[2];
        if (!sub) {
          continue;
        }
        mentionedCliSubcommands.add(sub);
        expect(
          definedCliSubcommands.has(sub),
          `Unknown CLI subcommand "wtlane ${sub}" in SKILL.md snippet: ${snippet}`,
        ).toBe(true);

        const validNested = nestedSubcommands.get(sub);
        if (validNested && nested) {
          mentionedNestedSubcommands.add(`${sub} ${nested}`);
          expect(
            validNested.has(nested),
            `Unknown nested CLI subcommand "wtlane ${sub} ${nested}" in SKILL.md snippet: ${snippet}`,
          ).toBe(true);
        }
      }
    }

    for (const requiredSubcommand of [
      "wt",
      "status",
      "env",
      "doctor",
      "exec",
      "up",
      "init",
      "down",
      "gc",
      "mcp",
    ]) {
      expect(
        mentionedCliSubcommands.has(requiredSubcommand),
        `SKILL.md should reference "wtlane ${requiredSubcommand}"`,
      ).toBe(true);
    }

    for (const requiredNested of ["wt add", "wt remove"]) {
      expect(
        mentionedNestedSubcommands.has(requiredNested),
        `SKILL.md should reference "wtlane ${requiredNested}"`,
      ).toBe(true);
    }
  });

  it("includes skills/wtlane/SKILL.md in package.json files and npm pack --dry-run output", async () => {
    expect(pkg.files).toContain("skills");

    const { stdout, stderr } = await execFileAsync("npm", ["pack", "--dry-run"], {
      cwd: path.resolve("."),
      encoding: "utf8",
      timeout: 30_000,
    });
    const combinedOutput = `${stdout}\n${stderr}`;
    expect(combinedOutput).toContain("skills/wtlane/SKILL.md");
  });
});
