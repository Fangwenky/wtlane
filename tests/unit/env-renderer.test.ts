import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyManagedBlock,
  cleanupEnvFile,
  deliverEnvFile,
  ENV_SHELL_FORMATS,
  EnvPathSecurityError,
  EnvTemplateError,
  EnvVarNameError,
  formatDotenvValue,
  formatEnvForShell,
  loadBaseEnvFiles,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  MANAGED_FILE_HEADER,
  ManagedBlockError,
  parseDotenv,
  parseWtlaneConfig,
  removeManagedBlock,
  renderEnv,
  resolvePathInsideRoot,
  serializeDotenvEntries,
  UnmanagedEnvFileError,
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
APP_HOSTNAME = "{{routes.web.hostname}}"
APP_PROTOCOL = "{{routes.web.protocol}}"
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
      APP_HOST: "feat-auth.localhost:1355",
      APP_HOSTNAME: "feat-auth.localhost",
      APP_PROTOCOL: "http",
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
    expect(rendered.routes.web?.host).toBe("127.0.0.1:41234");
    expect(rendered.routes.web?.hostname).toBe("127.0.0.1");
    expect(rendered.routes.web?.protocol).toBe("http");
    expect(rendered.routeRegistryEntries.web?.proxy_mode).toBe("off");
  });

  it("omits standard :80 and :443 ports from routes.<name>.url and routes.<name>.host", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "std-ports-test"

[ports.services]
web = 0

[env.vars]
WEB_URL = "{{routes.web.url}}"
WEB_HOST = "{{routes.web.host}}"
WEB_HOSTNAME = "{{routes.web.hostname}}"
WEB_PROTO = "{{routes.web.protocol}}"

[proxy]
mode = "portless"
port = 1355

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`);

    const https443 = renderEnv({
      config,
      worktree: {
        slug: "feat-tls",
        workspace_id: "id-tls",
        path: "/wt",
        primary_path: "/main",
        branch: "feat/tls",
        is_primary: "false",
        slot: "0",
      },
      ports: { web: 41234 },
      baseVars: {},
      proxy: { kind: "portless", protocol: "https", port: 443 },
    });
    expect(https443.mergedVars).toEqual({
      WEB_URL: "https://feat-tls.localhost",
      WEB_HOST: "feat-tls.localhost",
      WEB_HOSTNAME: "feat-tls.localhost",
      WEB_PROTO: "https",
    });

    const http80 = renderEnv({
      config,
      worktree: {
        slug: "feat-http80",
        workspace_id: "id-http80",
        path: "/wt",
        primary_path: "/main",
        branch: "feat/http80",
        is_primary: "false",
        slot: "0",
      },
      ports: { web: 41235 },
      baseVars: {},
      proxy: { kind: "portless", protocol: "http", port: 80 },
    });
    expect(http80.mergedVars).toEqual({
      WEB_URL: "http://feat-http80.localhost",
      WEB_HOST: "feat-http80.localhost",
      WEB_HOSTNAME: "feat-http80.localhost",
      WEB_PROTO: "http",
    });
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

  it("rejects invalid env var names in parseDotenv, serializeDotenvEntries, and all formatEnvForShell formats", () => {
    const parsed = parseDotenv(`
VALID_KEY=ok
_ALSO_VALID2=yes
BAD KEY=drop
FOO;id=drop
$(whoami)=drop
\`id\`=drop
123NUM=drop
`);
    expect(parsed).toEqual({
      VALID_KEY: "ok",
      _ALSO_VALID2: "yes",
    });

    const illegalKeys = [
      "BAD KEY",
      "FOO;id",
      "$(whoami)",
      "`id`",
      "LINE1\nLINE2",
      "A=B",
      "1BAD",
      "",
    ];

    for (const badKey of illegalKeys) {
      const payload = { [badKey]: "val" };
      expect(() => serializeDotenvEntries(payload), `serialize ${JSON.stringify(badKey)}`).toThrow(
        EnvVarNameError,
      );
      for (const fmt of ENV_SHELL_FORMATS) {
        expect(
          () => formatEnvForShell(payload, fmt),
          `formatEnvForShell(${fmt}) for ${JSON.stringify(badKey)}`,
        ).toThrow(EnvVarNameError);
      }
    }
  });

  it("blocks path traversal, absolute paths, and file/dir symlink escapes in deliverEnvFile, cleanupEnvFile, and loadBaseEnvFiles", async () => {
    const sandbox = await makeTempDir();
    const rootDir = path.join(sandbox, "worktree");
    const outsideDir = path.join(sandbox, "outside");
    await mkdir(rootDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const outsideFile = path.join(outsideDir, "secret.env");
    await writeFile(outsideFile, "OUTSIDE_SECRET=do_not_read\n", "utf8");

    // Leaf symlink pointing outside root (existing file)
    await symlink(outsideFile, path.join(rootDir, "leaf-escape.env"));
    // Dangling leaf symlink pointing outside root
    await symlink(
      path.join(outsideDir, "nonexistent.env"),
      path.join(rootDir, "dangling-escape.env"),
    );
    // Intermediate directory symlink pointing outside root
    await symlink(outsideDir, path.join(rootDir, "dir-escape"));

    const forbiddenRelPaths = [
      "../outside/secret.env",
      outsideFile,
      "/tmp/outside.env",
      "leaf-escape.env",
      "dangling-escape.env",
      "dir-escape/.env.wtlane",
      "dir-escape/secret.env",
      ".env\0evil",
    ];

    for (const badPath of forbiddenRelPaths) {
      await expect(
        resolvePathInsideRoot(rootDir, badPath),
        `resolvePathInsideRoot(${JSON.stringify(badPath)})`,
      ).rejects.toThrow(EnvPathSecurityError);

      await expect(
        loadBaseEnvFiles(rootDir, [badPath]),
        `loadBaseEnvFiles(${JSON.stringify(badPath)})`,
      ).rejects.toThrow(EnvPathSecurityError);

      const cfg = parseWtlaneConfig(`
version = 1
[project]
name = "escape-test"
[env]
output_mode = "file"
target = ${JSON.stringify(badPath)}
`);
      const rendered = renderEnv({
        config: cfg,
        worktree: {
          slug: "wt",
          workspace_id: "id1",
          path: rootDir,
          primary_path: rootDir,
          branch: "main",
          is_primary: "true",
          slot: "0",
        },
        ports: {},
        baseVars: {},
      });

      await expect(
        deliverEnvFile(rootDir, cfg, rendered),
        `deliverEnvFile(${JSON.stringify(badPath)})`,
      ).rejects.toThrow(EnvPathSecurityError);

      await expect(
        cleanupEnvFile(rootDir, cfg),
        `cleanupEnvFile(${JSON.stringify(badPath)})`,
      ).rejects.toThrow(EnvPathSecurityError);
    }

    // Confirm outside file was never modified or deleted.
    expect(await readFile(outsideFile, "utf8")).toBe("OUTSIDE_SECRET=do_not_read\n");
  });

  it("protects unmanaged user files from overwrite and deletion in file mode while managing wtlane-generated files normally", async () => {
    const dir = await makeTempDir();
    const unmanagedPath = path.join(dir, ".env.local");
    const userContent = "# Hand-written local env\nMY_API_KEY=keep_me\n";
    await writeFile(unmanagedPath, userContent, "utf8");

    const unmanagedCfg = parseWtlaneConfig(`
version = 1
[project]
name = "unmanaged-protect"
[ports.services]
web = 0
[env]
output_mode = "file"
target = ".env.local"
[env.vars]
PORT = "{{ports.web}}"
`);
    const rendered = renderEnv({
      config: unmanagedCfg,
      worktree: {
        slug: "wt",
        workspace_id: "id",
        path: dir,
        primary_path: dir,
        branch: "main",
        is_primary: "true",
        slot: "0",
      },
      ports: { web: 41000 },
      baseVars: {},
    });

    // `deliverEnvFile` refuses to overwrite unmanaged `.env.local`.
    await expect(deliverEnvFile(dir, unmanagedCfg, rendered)).rejects.toThrow(
      UnmanagedEnvFileError,
    );
    expect(await readFile(unmanagedPath, "utf8")).toBe(userContent);

    // `cleanupEnvFile` skips deletion, preserves file, and emits clear warning.
    const cleanupUnmanaged = await cleanupEnvFile(dir, unmanagedCfg);
    expect(cleanupUnmanaged.cleaned).toBe(false);
    expect(cleanupUnmanaged.warnings).toHaveLength(1);
    expect(cleanupUnmanaged.warnings[0]).toContain("unmanaged");
    expect(await readFile(unmanagedPath, "utf8")).toBe(userContent);

    // Managed `.env.wtlane` with `# Generated by wtlane` header can be created, updated, and deleted.
    const managedCfg = parseWtlaneConfig(`
version = 1
[project]
name = "managed-ok"
[ports.services]
web = 0
[env]
output_mode = "file"
target = ".env.wtlane"
[env.vars]
PORT = "{{ports.web}}"
`);
    const firstDeliver = await deliverEnvFile(dir, managedCfg, rendered);
    expect(firstDeliver.written).toBe(true);
    const writtenText = await readFile(path.join(dir, ".env.wtlane"), "utf8");
    expect(writtenText.startsWith(MANAGED_FILE_HEADER)).toBe(true);

    // Second update succeeds cleanly.
    const secondDeliver = await deliverEnvFile(dir, managedCfg, rendered);
    expect(secondDeliver.written).toBe(true);

    // Cleanup removes managed file cleanly with no warnings.
    const cleanupManaged = await cleanupEnvFile(dir, managedCfg);
    expect(cleanupManaged.cleaned).toBe(true);
    expect(cleanupManaged.warnings).toEqual([]);
  });
});
