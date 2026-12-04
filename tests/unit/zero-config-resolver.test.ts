import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildZeroConfig,
  ConfigValidationError,
  detectProject,
  getDefaultGlobalConfig,
  loadWtlaneConfig,
  resolveEffectiveConfig,
} from "../../src/config/index.js";
import { detectWorktree, runInit } from "../../src/core/index.js";
import {
  buildRepoKey,
  ensureRepoConfigsDir,
  resolveRepoSidecarConfigPath,
} from "../../src/utils/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

describe("Zero-Config auto-detection & 4-layer config resolver", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return realpath(dir);
  }

  async function initRepo(repoDir: string, files: Record<string, string>): Promise<string> {
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(repoDir, relPath);
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, "utf8");
    }
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "initial commit"]);
    return realpath(repoDir);
  }

  it("detects project name precedence (package.json > pyproject.toml > basename), dual-service signals, conditional env vars, and ignores symlink escapes", async () => {
    const root = await makeTempDir("wtlane-detect-");

    // 1. Bare repo -> single `web = 0` only, dir basename, no spurious CORS/NEXT_PUBLIC/VITE vars.
    const bareDir = path.join(root, "plain-repo");
    await mkdir(bareDir, { recursive: true });
    const bare = await detectProject(bareDir);
    expect(bare.projectName).toBe("plain-repo");
    expect(bare.detectedServices).toEqual(["web"]);
    expect(bare.hasApiService).toBe(false);
    const bareCfg = (await buildZeroConfig(bareDir)).config;
    expect(bareCfg.ports.services).toEqual({ web: 0 });
    expect(bareCfg.env.output_mode).toBe("none");
    expect(bareCfg.env.protect_main_db).toBe(true);
    expect(bareCfg.env.vars).toEqual({
      PORT: "{{ports.web}}",
      APP_URL: "{{routes.web.url}}",
    });
    expect(Object.keys(bareCfg.routes)).toEqual(["web"]);

    // 2. Python-only pyproject.toml -> project name from pyproject.toml, single `web = 0` (no dual signal).
    const pyOnlyDir = path.join(root, "py-only");
    await mkdir(pyOnlyDir, { recursive: true });
    await writeFile(
      path.join(pyOnlyDir, "pyproject.toml"),
      '[project]\nname = "fastapi-service"\ndependencies = ["fastapi>=0.115", "uvicorn"]\n',
      "utf8",
    );
    const pyOnly = await detectProject(pyOnlyDir);
    expect(pyOnly.projectName).toBe("fastapi-service");
    expect(pyOnly.detectedServices).toEqual(["web"]);

    // 3. Fullstack package.json + pyproject.toml + .env.example with VITE_PORT, BACKEND_PORT, VITE_API_URL, CORS_ORIGINS, docker-compose.yml
    const fullDir = path.join(root, "fullstack");
    await mkdir(fullDir, { recursive: true });
    await writeFile(
      path.join(fullDir, "package.json"),
      JSON.stringify({ name: "@org/shop-ui", dependencies: { vite: "^6.0.0" } }),
      "utf8",
    );
    await writeFile(
      path.join(fullDir, "pyproject.toml"),
      '[project]\nname = "shop-api"\ndependencies = ["fastapi"]\n',
      "utf8",
    );
    await writeFile(
      path.join(fullDir, ".env.example"),
      "VITE_PORT=5173\nBACKEND_PORT=8000\nVITE_API_URL=http://localhost:8000\nCORS_ORIGINS=http://localhost:5173\n",
      "utf8",
    );
    await writeFile(
      path.join(fullDir, "compose.yml"),
      "services:\n  redis:\n    image: redis:7\n",
      "utf8",
    );

    const fullZero = await buildZeroConfig(fullDir);
    expect(fullZero.detection.projectName).toBe("org-shop-ui");
    expect(fullZero.detection.detectedServices).toEqual(["web", "api"]);
    expect(fullZero.config.ports.services).toEqual({ web: 0, api: 1 });
    expect(fullZero.config.env.vars).toMatchObject({
      VITE_PORT: "{{ports.web}}",
      BACKEND_PORT: "{{ports.api}}",
      APP_URL: "{{routes.web.url}}",
      VITE_API_URL: "{{routes.api.url}}",
      CORS_ORIGINS: "{{routes.web.url}}",
      COMPOSE_PROJECT_NAME: "wtlane_org_shop_ui_{{worktree.slug}}",
    });
    expect(fullZero.config.env.vars.NEXT_PUBLIC_API_URL).toBeUndefined();
    // Conservative default: NEVER auto-enable docker-compose state driver when auto_compose = false!
    expect(fullZero.config.state).toEqual({});

    // With globalConfig.zero_config.auto_compose = true -> enables [state.infra] docker-compose driver
    const autoComposeGlobal = {
      ...getDefaultGlobalConfig(),
      zero_config: { enabled: true, auto_compose: true },
    };
    const autoComposeCfg = (await buildZeroConfig(fullDir, autoComposeGlobal)).config;
    expect(autoComposeCfg.state.infra).toMatchObject({
      driver: "docker-compose",
      compose_files: ["compose.yml"],
      project_name_prefix: "wtlane_org_shop_ui_",
    });
    expect(autoComposeCfg.env.vars.COMPOSE_PROJECT_NAME).toBeUndefined();

    // 4. Symlink escape inside repo (package.json pointing outside root) must be ignored safely
    const outsidePkg = path.join(root, "outside-secret-pkg.json");
    await writeFile(outsidePkg, JSON.stringify({ name: "leaked-outside-name" }), "utf8");
    const escapeRepo = path.join(root, "escape-repo");
    await mkdir(escapeRepo, { recursive: true });
    await symlink(outsidePkg, path.join(escapeRepo, "package.json"));
    const escapeDetect = await detectProject(escapeRepo);
    expect(escapeDetect.projectName).toBe("escape-repo");
    expect(escapeDetect.hasPackageJson).toBe(false);
  });

  it("enforces strict 4-layer precedence (explicit > repo > sidecar > zero-config), merges global defaults without overwriting explicit fields, and honors zero_config.enabled = false", async () => {
    const root = await makeTempDir("wtlane-resolver-");
    const configDir = path.join(root, "xdg-config");
    const repoDir = await initRepo(path.join(root, "demo-repo"), {
      "README.md": "# demo\n",
    });
    const wt = await detectWorktree(repoDir);
    const repoKey = buildRepoKey(wt.gitCommonDir);
    const env = { WTLANE_CONFIG_DIR: configDir };

    // Write global config.toml customizing ports & proxy
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, "config.toml"),
      `
version = 1

[ports]
pool = [31000, 31999]
slot_size = 20

[proxy]
mode = "builtin"
port = 2455
domain = "local.test"
`,
      "utf8",
    );

    // Layer 5: Zero-Config fallback inherits global defaults
    const zeroRes = await resolveEffectiveConfig(wt, { env });
    expect(zeroRes.configSource).toBe("zero-config");
    expect(zeroRes.configPath).toBeNull();
    expect(zeroRes.artifactStorage).toBe("state-dir");
    expect(zeroRes.repoKey).toBe(repoKey);
    expect(zeroRes.config.ports.pool).toEqual([31000, 31999]);
    expect(zeroRes.config.ports.slot_size).toBe(20);
    expect(zeroRes.config.proxy).toEqual({ mode: "builtin", port: 2455, domain: "local.test" });

    // Layer 3: Sidecar overrides Zero-Config and inherits undeclared global defaults without overwriting explicit fields
    await ensureRepoConfigsDir({ configDir });
    const sidecarPath = resolveRepoSidecarConfigPath(repoKey, { configDir });
    await writeFile(
      sidecarPath,
      `
version = 1
[project]
name = "sidecar-demo"
[ports.services]
web = 0
[proxy]
mode = "off"
`,
      "utf8",
    );

    const sidecarRes = await resolveEffectiveConfig(wt, { env });
    expect(sidecarRes.configSource).toBe("sidecar");
    expect(sidecarRes.configPath).toBe(sidecarPath);
    expect(sidecarRes.artifactStorage).toBe("state-dir");
    expect(sidecarRes.config.project.name).toBe("sidecar-demo");
    // Explicit proxy.mode = "off" preserved; undeclared proxy.port & domain + ports.pool inherited from global!
    expect(sidecarRes.config.proxy).toEqual({ mode: "off", port: 2455, domain: "local.test" });
    expect(sidecarRes.config.ports.pool).toEqual([31000, 31999]);
    expect(sidecarRes.config.ports.slot_size).toBe(20);

    // Layer 2: Repo wtlane.toml overrides sidecar, uses artifactStorage = "worktree", and preserves explicit fields
    const repoTomlPath = path.join(repoDir, "wtlane.toml");
    await writeFile(
      repoTomlPath,
      `
version = 1
[project]
name = "repo-demo"
[ports]
pool = [42000, 42999]
[ports.services]
web = 0
`,
      "utf8",
    );

    const repoRes = await resolveEffectiveConfig(wt, { env });
    expect(repoRes.configSource).toBe("repo");
    expect(repoRes.configPath).toBe(repoTomlPath);
    expect(repoRes.artifactStorage).toBe("worktree");
    expect(repoRes.config.project.name).toBe("repo-demo");
    expect(repoRes.config.ports.pool).toEqual([42000, 42999]); // explicit NOT overwritten
    expect(repoRes.config.ports.slot_size).toBe(20); // undeclared inherited from global
    expect(repoRes.config.proxy.port).toBe(2455); // undeclared inherited from global

    // Layer 1: Explicit --config <path> overrides repo, and missing explicit --config throws CONFIG_NOT_FOUND
    const customPath = path.join(root, "custom-override.toml");
    await writeFile(
      customPath,
      `
version = 1
[project]
name = "explicit-demo"
`,
      "utf8",
    );
    const explicitRes = await resolveEffectiveConfig(wt, { configPath: customPath, env });
    expect(explicitRes.configPath).toBe(customPath);
    expect(explicitRes.config.project.name).toBe("explicit-demo");

    await expect(
      resolveEffectiveConfig(wt, { configPath: path.join(root, "does-not-exist.toml"), env }),
    ).rejects.toMatchObject({ code: "CONFIG_NOT_FOUND" });

    // Disabled zero-config throws clear guidance error when neither repo nor sidecar exists
    await rm(repoTomlPath);
    await rm(sidecarPath);
    await writeFile(
      path.join(configDir, "config.toml"),
      `
version = 1
[zero_config]
enabled = false
`,
      "utf8",
    );
    await expect(resolveEffectiveConfig(wt, { env })).rejects.toMatchObject({
      code: "CONFIG_NOT_FOUND",
      message: expect.stringContaining("zero_config.enabled = false"),
    });
  });

  it("conservatively allocates only web = 0 when global ports.slot_size = 1 even with dual-service API signals, and wraps schema errors as ConfigValidationError", async () => {
    const root = await makeTempDir("wtlane-slot-size-1-");
    const configDir = path.join(root, "xdg-config");
    await mkdir(configDir, { recursive: true });

    // Repo with explicit dual-service signals (Express + API_PORT + NEXT_PUBLIC_API_URL)
    const repoDir = await initRepo(path.join(root, "dual-signal-app"), {
      "package.json": JSON.stringify({
        name: "dual-signal-app",
        dependencies: { express: "^5.0.0", next: "^15.0.0" },
        scripts: { dev: "next dev", "dev:api": "node api.js" },
      }),
      ".env.example": "PORT=3000\nAPI_PORT=3001\nNEXT_PUBLIC_API_URL=http://localhost:3001\n",
    });

    await writeFile(
      path.join(configDir, "config.toml"),
      `
version = 1

[ports]
pool = [35000, 35999]
slot_size = 1
`,
      "utf8",
    );

    const slotOneGlobal = {
      ...getDefaultGlobalConfig(),
      ports: { pool: [35000, 35999] as [number, number], slot_size: 1 },
    };

    // 1. buildZeroConfig() succeeds without ZodError and allocates only web = 0
    const zeroBuilt = await buildZeroConfig(repoDir, slotOneGlobal);
    expect(zeroBuilt.config.ports.slot_size).toBe(1);
    expect(zeroBuilt.config.ports.services).toEqual({ web: 0 });
    expect(Object.keys(zeroBuilt.config.routes)).toEqual(["web"]);
    expect(zeroBuilt.config.env.vars.API_PORT).toBeUndefined();
    expect(zeroBuilt.config.env.vars.PORT).toBe("{{ports.web}}");
    expect(zeroBuilt.config.env.vars.NEXT_PUBLIC_API_URL).toBe("{{routes.web.url}}");

    // 2. resolveEffectiveConfig() succeeds in zero-config mode with global slot_size = 1
    const wt = await detectWorktree(repoDir);
    const resolved = await resolveEffectiveConfig(wt, {
      env: { WTLANE_CONFIG_DIR: configDir },
    });
    expect(resolved.configSource).toBe("zero-config");
    expect(resolved.config.ports.slot_size).toBe(1);
    expect(resolved.config.ports.services).toEqual({ web: 0 });
    expect(Object.keys(resolved.config.routes)).toEqual(["web"]);

    // 3. wtlane init --global succeeds cleanly and writes schema-valid sidecar TOML with only web = 0
    const initRes = await runInit({
      cwd: repoDir,
      global: true,
      configDir,
      env: { WTLANE_CONFIG_DIR: configDir },
    });
    expect(initRes.configSource).toBe("sidecar");
    expect(initRes.detected.detectedServices).toEqual(["web"]);
    const loadedSidecar = await loadWtlaneConfig(initRes.configPath);
    expect(loadedSidecar.ports.slot_size).toBe(1);
    expect(loadedSidecar.ports.services).toEqual({ web: 0 });
    expect(Object.keys(loadedSidecar.routes)).toEqual(["web"]);
    expect(loadedSidecar.env.vars.API_PORT).toBeUndefined();

    // 4. buildZeroConfig() wraps any invalid schema input as ConfigValidationError (never raw ZodError)
    const invalidGlobal = {
      ...getDefaultGlobalConfig(),
      ports: { pool: [20000, 19000] as [number, number], slot_size: 10 },
    };
    await expect(buildZeroConfig(repoDir, invalidGlobal)).rejects.toBeInstanceOf(
      ConfigValidationError,
    );
  });
});
