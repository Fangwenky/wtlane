import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyManagedBlock,
  cleanupEnvFile,
  deliverEnvFile,
  EnvTemplateError,
  formatDotenvValue,
  formatEnvForShell,
  loadBaseEnvFiles,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  ManagedBlockError,
  parseDotenv,
  parseWtlaneConfig,
  removeManagedBlock,
  renderEnv,
} from "../../src/config/index.js";

describe("env template renderer and delivery modes", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "wtlane-env-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("parses standard .env syntax including export, quotes, escapes, multiline, and inline comments", () => {
    const parsed = parseDotenv(`
# Full-line comment
SIMPLE=hello_world
export EXPORTED_KEY=42   # trailing comment
SINGLE_QUOTED='literal # not a comment \\n kept'
DOUBLE_QUOTED="line1\\nline2\\t\\"quoted\\""
EMPTY_VAL=
HASH_IN_QUOTES="foo#bar"
`);

    expect(parsed).toEqual({
      SIMPLE: "hello_world",
      EXPORTED_KEY: "42",
      SINGLE_QUOTED: "literal # not a comment \\n kept",
      DOUBLE_QUOTED: 'line1\nline2\t"quoted"',
      EMPTY_VAL: "",
      HASH_IN_QUOTES: "foo#bar",
    });
  });

  it("loads base_files in order, skipping missing files silently", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, ".env"), "A=from_env\nB=from_env\n", "utf8");
    await writeFile(path.join(dir, ".env.local"), "B=from_local\nC=only_local\n", "utf8");

    const loaded = await loadBaseEnvFiles(dir, [".env", ".env.missing", ".env.local"]);
    expect(loaded).toEqual({
      A: "from_env",
      B: "from_local",
      C: "only_local",
    });
  });

  it("renders worktree, ports, routes, and shell-style env var references without dumping host process.env", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "render-test"

[ports.services]
web = 0
api = { offset = 1, env = "SERVICE_API_PORT" }

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"

[env.vars]
PORT = "{{ports.web}}"
API_URL = "{{routes.api.url}}"
APP_HOST = "{{routes.web.host}}"
WT_SLUG = "{{worktree.slug}}"
WT_SLOT = "{{worktree.slot}}"
FROM_BASE = "\${BASE_SECRET}_isolated"
FROM_HOST = "\${HOST_ONLY_TOKEN}"
WITH_DEFAULT = "\${MISSING_VAR:-fallback_val}"

[proxy]
mode = "auto"
port = 1355

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"

[routes.api]
subdomain = "api-{{worktree.slug}}"
port_ref = "api"
path = "/api"
`);

    const rendered = renderEnv({
      config,
      worktree: {
        slug: "feat-auth",
        workspace_id: "abc123",
        path: "/repo-wt",
        primary_path: "/repo",
        branch: "feat/auth",
        is_primary: "false",
        slot: "3",
      },
      ports: { web: 40030, api: 40031 },
      baseVars: { BASE_SECRET: "baseval", UNCHANGED_BASE: "keep_me" },
      hostEnv: {
        HOST_ONLY_TOKEN: "host_tok",
        SHOULD_NOT_LEAK_INTO_DOTENV: "leaked",
      },
    });

    expect(rendered.routes.web?.url).toBe("http://feat-auth.localhost:1355");
    expect(rendered.routes.api?.url).toBe("http://api-feat-auth.localhost:1355/api");
    expect(rendered.mergedVars).toEqual({
      BASE_SECRET: "baseval",
      UNCHANGED_BASE: "keep_me",
      SERVICE_API_PORT: "40031",
      PORT: "40030",
      API_URL: "http://api-feat-auth.localhost:1355/api",
      APP_HOST: "feat-auth.localhost",
      WT_SLUG: "feat-auth",
      WT_SLOT: "3",
      FROM_BASE: "baseval_isolated",
      FROM_HOST: "host_tok",
      WITH_DEFAULT: "fallback_val",
    });
    expect(Object.hasOwn(rendered.mergedVars, "SHOULD_NOT_LEAK_INTO_DOTENV")).toBe(false);
  });

  it("renders direct 127.0.0.1 route URLs when proxy.mode = 'off'", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "proxy-off-test"

[ports.services]
web = 0

[proxy]
mode = "off"

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`);

    const rendered = renderEnv({
      config,
      worktree: {
        slug: "feat-direct",
        workspace_id: "id1",
        path: "/wt",
        primary_path: "/main",
        branch: "feat/direct",
        is_primary: "false",
        slot: "0",
      },
      ports: { web: 41234 },
      baseVars: {},
    });

    expect(rendered.routes.web?.url).toBe("http://127.0.0.1:41234");
    expect(rendered.routes.web?.host).toBe("127.0.0.1");
    expect(rendered.routeRegistryEntries.web?.proxy_mode).toBe("off");
  });

  it("throws EnvTemplateError naming variable and key on unknown {{...}} or unprovisioned {{state.*}}", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "unknown-template"

[ports.services]
web = 0

[env.vars]
BAD_VAR = "{{ports.nonexistent}}"
`);

    expect(() =>
      renderEnv({
        config,
        worktree: {
          slug: "main",
          workspace_id: "id1",
          path: "/main",
          primary_path: "/main",
          branch: "main",
          is_primary: "true",
          slot: "0",
        },
        ports: { web: 40000 },
        baseVars: {},
      }),
    ).toThrow(EnvTemplateError);

    const stateConfig = parseWtlaneConfig(`
version = 1

[project]
name = "unknown-state"

[env.vars]
DATABASE_URL = "{{state.db.url}}"
`);

    let caught: unknown;
    try {
      renderEnv({
        config: stateConfig,
        worktree: {
          slug: "main",
          workspace_id: "id1",
          path: "/main",
          primary_path: "/main",
          branch: "main",
          is_primary: "true",
          slot: "0",
        },
        ports: {},
        baseVars: {},
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EnvTemplateError);
    expect((caught as EnvTemplateError).variableName).toBe("DATABASE_URL");
    expect((caught as EnvTemplateError).templateKey).toBe("state.db.url");
  });

  it("escapes special characters cleanly in dotenv and shell formats", () => {
    const special = {
      SIMPLE: "plain123",
      WITH_SPACES: "hello world",
      WITH_HASH: "abc#123",
      WITH_QUOTES: `it's "quoted"`,
      WITH_NEWLINE: "line1\nline2",
    };

    // Round-trip dotenv formatting -> parsing
    const dotenvText = formatEnvForShell(special, "dotenv");
    expect(parseDotenv(dotenvText)).toEqual(special);

    expect(formatDotenvValue("")).toBe('""');
    expect(formatEnvForShell(special, "bash")).toContain(`export WITH_QUOTES='it'\\''s "quoted"'`);
    expect(formatEnvForShell(special, "fish")).toContain(`set -gx WITH_QUOTES 'it\\'s "quoted"'`);
    expect(JSON.parse(formatEnvForShell(special, "json"))).toEqual(special);
  });

  it("is strictly idempotent across 5 managed-block up runs and preserves user lines on down", async () => {
    const dir = await makeTempDir();
    const targetFile = path.join(dir, ".env.local");

    const initialUserContent = [
      "# User header comment",
      "CUSTOM_BEFORE=keep_before",
      "",
      MANAGED_BLOCK_START,
      "STALE_KEY=old_value",
      MANAGED_BLOCK_END,
      "",
      "# User footer comment",
      "CUSTOM_AFTER=keep_after",
      "",
    ].join("\n");
    await writeFile(targetFile, initialUserContent, "utf8");

    const config = parseWtlaneConfig(`
version = 1

[project]
name = "managed-block-test"

[ports.services]
web = 0

[env]
base_files = [".env"]
output_mode = "managed-block"
target = ".env.local"

[env.vars]
PORT = "{{ports.web}}"
`);

    const rendered = renderEnv({
      config,
      worktree: {
        slug: "feat-mb",
        workspace_id: "id-mb",
        path: dir,
        primary_path: dir,
        branch: "feat/mb",
        is_primary: "true",
        slot: "0",
      },
      ports: { web: 41000 },
      baseVars: {},
    });

    const snapshots: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const delivered = await deliverEnvFile(dir, config, rendered);
      expect(delivered.written).toBe(true);
      snapshots.push(await readFile(targetFile, "utf8"));
    }

    // All 5 iterations must produce byte-for-byte identical content.
    for (let i = 1; i < snapshots.length; i += 1) {
      expect(snapshots[i]).toBe(snapshots[0]);
    }
    expect(snapshots[0]).toContain("# User header comment\nCUSTOM_BEFORE=keep_before");
    expect(snapshots[0]).toContain("PORT=41000");
    expect(snapshots[0]).not.toContain("STALE_KEY=old_value");
    expect(snapshots[0]).toContain("# User footer comment\nCUSTOM_AFTER=keep_after");

    // `down` removes only the managed block and preserves user lines before & after.
    const cleaned = await cleanupEnvFile(dir, config);
    expect(cleaned.cleaned).toBe(true);
    const afterDown = await readFile(targetFile, "utf8");
    expect(afterDown).toContain("# User header comment\nCUSTOM_BEFORE=keep_before");
    expect(afterDown).toContain("# User footer comment\nCUSTOM_AFTER=keep_after");
    expect(afterDown).not.toContain(MANAGED_BLOCK_START);
    expect(afterDown).not.toContain(MANAGED_BLOCK_END);
    expect(afterDown).not.toContain("PORT=41000");
  });

  it("refuses to overwrite files containing half/corrupt managed-block markers", () => {
    const halfStart = `USER=1\n${MANAGED_BLOCK_START}\nPORT=4000\n`;
    expect(() => applyManagedBlock(halfStart, { PORT: "4001" }, ".env.local")).toThrow(
      ManagedBlockError,
    );

    const reversed = `USER=1\n${MANAGED_BLOCK_END}\n${MANAGED_BLOCK_START}\n`;
    expect(() => removeManagedBlock(reversed, ".env.local")).toThrow(ManagedBlockError);
  });

  it("does not touch disk in 'none' mode and leaves original .env intact in 'file' mode", async () => {
    const dir = await makeTempDir();
    const originalEnv = "ORIGINAL=untouched\n";
    await writeFile(path.join(dir, ".env"), originalEnv, "utf8");

    const fileConfig = parseWtlaneConfig(`
version = 1
[project]
name = "file-mode"
[ports.services]
web = 0
[env]
output_mode = "file"
target = ".env.wtlane"
[env.vars]
PORT = "{{ports.web}}"
`);
    const rendered = renderEnv({
      config: fileConfig,
      worktree: {
        slug: "s",
        workspace_id: "id",
        path: dir,
        primary_path: dir,
        branch: "main",
        is_primary: "true",
        slot: "0",
      },
      ports: { web: 40000 },
      baseVars: { ORIGINAL: "untouched" },
    });

    const delivered = await deliverEnvFile(dir, fileConfig, rendered);
    expect(delivered.written).toBe(true);
    expect(await readFile(path.join(dir, ".env"), "utf8")).toBe(originalEnv);
    expect(await readFile(path.join(dir, ".env.wtlane"), "utf8")).toContain("PORT=40000");

    const noneConfig = parseWtlaneConfig(`
version = 1
[project]
name = "none-mode"
[env]
output_mode = "none"
`);
    const noneDelivered = await deliverEnvFile(dir, noneConfig, rendered);
    expect(noneDelivered.written).toBe(false);
    expect(noneDelivered.targetPath).toBeNull();
  });
});
