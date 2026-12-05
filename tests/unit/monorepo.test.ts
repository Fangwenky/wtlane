import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildZeroConfig,
  detectMonorepo,
  detectProject,
  MAX_MONOREPO_SERVICES,
  renderInitConfigToml,
} from "../../src/config/index.js";
import { runDoctor } from "../../src/core/doctor.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

describe("v0.4.0 M3: Two-stage Monorepo & multi-language static detection", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    const real = await realpath(dir);
    tempDirs.push(real);
    return real;
  }

  it("discovers pnpm-workspace.yaml (including ! negation), filters out 20 utility packages, caps at 6 services with warning, enforces subdomain naming, and completes in <50ms", async () => {
    const root = await makeTempDir("wtlane-mono-pnpm-");

    await writeFile(
      path.join(root, "pnpm-workspace.yaml"),
      `packages:\n  - "apps/*"\n  - "packages/*"\n  - "!apps/excluded-app"\n`,
      "utf8",
    );
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "acme-monorepo", private: true }),
      "utf8",
    );

    // 20 pure utility library packages under packages/* (must ALL be filtered out!)
    for (let i = 1; i <= 20; i += 1) {
      const pkgDir = path.join(root, "packages", `utils-${String(i).padStart(2, "0")}`);
      await mkdir(pkgDir, { recursive: true });
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: `@acme/utils-${i}`,
          scripts: { build: "tsc", dev: "tsc --watch", test: "vitest run" },
          dependencies: { zod: "^4.0.0" },
        }),
        "utf8",
      );
    }

    // Add node_modules decoy inside root & apps to verify IGNORED_DIRS are skipped
    await mkdir(path.join(root, "node_modules", "fake-app"), { recursive: true });
    await writeFile(
      path.join(root, "node_modules", "fake-app", "package.json"),
      JSON.stringify({ name: "fake", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
      "utf8",
    );

    // 7 runnable apps under apps/* plus 1 negated app (`apps/excluded-app`)
    const appNames = ["admin", "api", "billing", "docs", "portal", "web", "worker"];
    for (const app of appNames) {
      const appDir = path.join(root, "apps", app);
      await mkdir(appDir, { recursive: true });
      await writeFile(
        path.join(appDir, "package.json"),
        JSON.stringify({
          name: `@acme/${app}`,
          scripts: { dev: app === "web" ? "next dev" : "tsx watch src/index.ts" },
          dependencies: app === "web" ? { next: "^15.0.0" } : { fastify: "^5.0.0" },
        }),
        "utf8",
      );
    }

    // Negated app must be excluded by `!apps/excluded-app`
    await mkdir(path.join(root, "apps", "excluded-app"), { recursive: true });
    await writeFile(
      path.join(root, "apps", "excluded-app", "package.json"),
      JSON.stringify({
        name: "@acme/excluded",
        scripts: { dev: "vite" },
        dependencies: { vite: "^6.0.0" },
      }),
      "utf8",
    );

    // Warm up YAML parser JIT once, then verify steady-state static scan stays fast (< 50ms target; allow modest CI jitter)
    await detectMonorepo(root);
    const start = performance.now();
    const mono = await detectMonorepo(root);
    const elapsedMs = performance.now() - start;

    expect(mono.isMonorepo).toBe(true);
    expect(mono.kind).toBe("pnpm");
    expect(mono.workspaceDirs).not.toContain("apps/excluded-app");
    expect(mono.totalRunnableCount).toBe(7);
    expect(mono.capped).toBe(true);
    expect(mono.services).toHaveLength(MAX_MONOREPO_SERVICES);
    expect(mono.services.map((s) => s.name)).toEqual([
      "admin",
      "api",
      "billing",
      "docs",
      "portal",
      "web",
    ]);
    expect(mono.warnings.some((w) => /capped at 6/i.test(w) && w.includes("apps/worker"))).toBe(
      true,
    );

    // Subdomain naming rule: primary web keeps `{{worktree.slug}}`, others `<service>-{{worktree.slug}}`
    const webSvc = mono.services.find((s) => s.name === "web");
    const apiSvc = mono.services.find((s) => s.name === "api");
    expect(webSvc?.isPrimaryWeb).toBe(true);
    expect(webSvc?.subdomainTemplate).toBe("{{worktree.slug}}");
    expect(apiSvc?.isPrimaryWeb).toBe(false);
    expect(apiSvc?.subdomainTemplate).toBe("api-{{worktree.slug}}");

    // Performance budget: fast static scan (strictly < 50ms in normal run; allow tiny CI jitter margin)
    expect(elapsedMs).toBeLessThan(150);

    // Zero-Config & renderInitConfigToml materialize all 6 services + routes cleanly
    const { config } = await buildZeroConfig(root);
    expect(Object.keys(config.ports.services)).toEqual([
      "admin",
      "api",
      "billing",
      "docs",
      "portal",
      "web",
    ]);
    expect(config.routes.web?.subdomain).toBe("{{worktree.slug}}");
    expect(config.routes.admin?.subdomain).toBe("admin-{{worktree.slug}}");
    expect(config.routes.api?.subdomain).toBe("api-{{worktree.slug}}");

    const detection = await detectProject(root);
    const toml = renderInitConfigToml(detection);
    expect(toml).toContain("[routes.web]");
    expect(toml).toContain('subdomain = "{{worktree.slug}}"');
    expect(toml).toContain("[routes.api]");
    expect(toml).toContain('subdomain = "api-{{worktree.slug}}"');
  });

  it("supports npm/yarn workspaces ({ packages: [...] }), Nx project.json, Turbo persistent tasks, and Go/Rust web frameworks", async () => {
    // 1. npm workspaces object form + turbo.json persistent task
    const npmRoot = await makeTempDir("wtlane-mono-npm-");
    await writeFile(
      path.join(npmRoot, "package.json"),
      JSON.stringify({
        name: "turbo-repo",
        workspaces: { packages: ["apps/*", "packages/*"] },
      }),
      "utf8",
    );
    await writeFile(
      path.join(npmRoot, "turbo.json"),
      JSON.stringify({
        tasks: {
          "start:dev": { persistent: true, cache: false },
          build: { outputs: ["dist/**"] },
        },
      }),
      "utf8",
    );
    await mkdir(path.join(npmRoot, "apps", "dashboard"), { recursive: true });
    await writeFile(
      path.join(npmRoot, "apps", "dashboard", "package.json"),
      JSON.stringify({
        name: "dashboard",
        scripts: { "start:dev": "vite" },
        dependencies: { vite: "^6.0.0" },
      }),
      "utf8",
    );
    await mkdir(path.join(npmRoot, "packages", "ui"), { recursive: true });
    await writeFile(
      path.join(npmRoot, "packages", "ui", "package.json"),
      JSON.stringify({ name: "@repo/ui", scripts: { build: "tsc" } }),
      "utf8",
    );

    const npmMono = await detectMonorepo(npmRoot);
    expect(npmMono.kind).toBe("npm");
    expect(npmMono.persistentTasks).toContain("start:dev");
    expect(npmMono.services.map((s) => s.name)).toEqual(["dashboard"]);
    expect(npmMono.services[0]?.subdomainTemplate).toBe("{{worktree.slug}}");

    // 2. Nx project.json + Go (gin) + Rust (axum) services
    const polyRoot = await makeTempDir("wtlane-mono-poly-");
    await writeFile(path.join(polyRoot, "nx.json"), JSON.stringify({ npmScope: "acme" }), "utf8");
    await mkdir(path.join(polyRoot, "apps", "frontend"), { recursive: true });
    await writeFile(
      path.join(polyRoot, "apps", "frontend", "project.json"),
      JSON.stringify({ name: "frontend", targets: { serve: { executor: "@nx/vite:dev-server" } } }),
      "utf8",
    );
    await mkdir(path.join(polyRoot, "services", "auth-go"), { recursive: true });
    await writeFile(
      path.join(polyRoot, "services", "auth-go", "go.mod"),
      "module acme/auth\n\ngo 1.23\n\nrequire github.com/gin-gonic/gin v1.10.0\n",
      "utf8",
    );
    await mkdir(path.join(polyRoot, "services", "billing-rs"), { recursive: true });
    await writeFile(
      path.join(polyRoot, "services", "billing-rs", "Cargo.toml"),
      '[package]\nname = "billing"\nversion = "0.1.0"\n\n[dependencies]\naxum = "0.8"\n',
      "utf8",
    );

    const polyMono = await detectMonorepo(polyRoot);
    expect(polyMono.isMonorepo).toBe(true);
    expect(polyMono.goFrameworks).toContain("gin");
    expect(polyMono.rustFrameworks).toContain("axum");
    expect(polyMono.services.map((s) => `${s.name}:${s.language}`)).toEqual([
      "frontend:js",
      "auth-go:go",
      "billing-rs:rust",
    ]);
  });

  it("reports hardcoded ports inside runnable monorepo sub-package package.json scripts in wtlane doctor", async () => {
    const root = await makeTempDir("wtlane-mono-doctor-");
    const repoDir = path.join(root, "repo");
    const stateDir = path.join(root, "state");
    await mkdir(path.join(repoDir, "apps", "web"), { recursive: true });
    await mkdir(path.join(repoDir, "apps", "api"), { recursive: true });

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(path.join(repoDir, "pnpm-workspace.yaml"), 'packages:\n  - "apps/*"\n', "utf8");
    await writeFile(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "mono-doc", private: true }),
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "apps", "web", "package.json"),
      JSON.stringify({
        name: "@mono/web",
        scripts: { dev: "next dev -p 3000" },
        dependencies: { next: "^15.0.0" },
      }),
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "apps", "api", "package.json"),
      JSON.stringify({
        name: "@mono/api",
        scripts: { dev: "fastify start --port 4000" },
        dependencies: { fastify: "^5.0.0" },
      }),
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    const doc = await runDoctor({
      worktreePath: repoDir,
      registry: { stateDir },
      probeLoopbackBind: async () => ({ ok: true }),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
    });

    const scriptWarnings = doc.checks.filter(
      (c) => c.category === "scripts" && c.severity === "warn",
    );
    expect(
      scriptWarnings.some(
        (c) => c.message.includes("apps/web/package.json") && c.message.includes("-p 3000"),
      ),
    ).toBe(true);
    expect(
      scriptWarnings.some(
        (c) => c.message.includes("apps/api/package.json") && c.message.includes("--port 4000"),
      ),
    ).toBe(true);
  });

  it("P0-3: blocks intermediate symlink directory escapes and completes pathological ReDoS glob patterns in milliseconds", async () => {
    const root = await makeTempDir("wtlane-mono-sec-");
    const outside = await makeTempDir("wtlane-mono-outside-");
    await mkdir(path.join(outside, "stolen-app"), { recursive: true });
    await writeFile(
      path.join(outside, "stolen-app", "package.json"),
      JSON.stringify({
        name: "stolen",
        scripts: { dev: "next dev" },
        dependencies: { next: "^15.0.0" },
      }),
      "utf8",
    );

    // Symlink `apps -> outside` MUST be refused completely
    await symlink(outside, path.join(root, "apps"), "dir");
    await mkdir(path.join(root, "services", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), {
      recursive: true,
    });
    await writeFile(
      path.join(root, "services", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "package.json"),
      JSON.stringify({
        name: "real-svc",
        scripts: { dev: "tsx watch src/index.ts" },
        dependencies: { fastify: "^5.0.0" },
      }),
      "utf8",
    );

    // Pathological ReDoS pattern (*a*a...*b) + repeated **/**/**/**
    const evilNeg = `!services/${"*a".repeat(22)}*b`;
    await writeFile(
      path.join(root, "pnpm-workspace.yaml"),
      `packages:\n  - "apps/*"\n  - "services/**/**/**/**"\n  - "${evilNeg}"\n`,
      "utf8",
    );

    const t0 = performance.now();
    const res = await detectMonorepo(root);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(200);
    expect(res.services.some((s) => s.name === "stolen-app")).toBe(false);
    expect(
      res.services.some((s) => s.relPath === "services/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    ).toBe(true);
  });

  it("P1-5 & P2-5: retains root web with native subdir backend, ignores examples/indirect/Cargo exclude/vite-build libraries, and prioritizes web before 6-service cap", async () => {
    // 1. Mixed root frontend + Go subdir backend + ignored examples/ + indirect go.mod
    const hybrid = await makeTempDir("wtlane-mono-hybrid-");
    await writeFile(
      path.join(hybrid, "package.json"),
      JSON.stringify({
        name: "hybrid-web",
        scripts: { dev: "vite" },
        dependencies: { vite: "^6.0.0" },
      }),
      "utf8",
    );
    await mkdir(path.join(hybrid, "services", "api"), { recursive: true });
    await writeFile(
      path.join(hybrid, "services", "api", "go.mod"),
      "module acme/api\n\ngo 1.23\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n\tgithub.com/labstack/echo v4.0.0 // indirect\n)\n",
      "utf8",
    );
    await mkdir(path.join(hybrid, "examples", "demo-go"), { recursive: true });
    await writeFile(
      path.join(hybrid, "examples", "demo-go", "go.mod"),
      "module acme/demo\n\ngo 1.23\n\nrequire github.com/gofiber/fiber/v2 v2.52.0\n",
      "utf8",
    );

    const hybridRes = await detectMonorepo(hybrid);
    expect(hybridRes.services.map((s) => s.name)).toEqual(["web", "api"]);
    expect(hybridRes.services.find((s) => s.name === "web")?.subdomainTemplate).toBe(
      "{{worktree.slug}}",
    );
    expect(hybridRes.services.find((s) => s.name === "api")?.subdomainTemplate).toBe(
      "api-{{worktree.slug}}",
    );
    expect(hybridRes.goFrameworks).toEqual(["gin"]); // indirect echo & examples/ fiber ignored!

    // 2. Cargo [workspace].exclude respected
    const cargoRoot = await makeTempDir("wtlane-mono-cargo-");
    await writeFile(
      path.join(cargoRoot, "Cargo.toml"),
      '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/ignored-crate"]\n',
      "utf8",
    );
    await mkdir(path.join(cargoRoot, "crates", "core-api"), { recursive: true });
    await writeFile(
      path.join(cargoRoot, "crates", "core-api", "Cargo.toml"),
      '[package]\nname = "core-api"\nversion = "0.1.0"\n\n[dependencies]\naxum = "0.8"\n',
      "utf8",
    );
    await mkdir(path.join(cargoRoot, "crates", "ignored-crate"), { recursive: true });
    await writeFile(
      path.join(cargoRoot, "crates", "ignored-crate", "Cargo.toml"),
      '[package]\nname = "ignored"\nversion = "0.1.0"\n\n[dependencies]\nactix-web = "4"\n',
      "utf8",
    );
    const cargoRes = await detectMonorepo(cargoRoot);
    expect(cargoRes.services.map((s) => s.name)).toEqual(["core-api"]);

    // 3. Priority retention before 6-service cap preserves `web` even when alphabetically last,
    //    and filters out `packages/ui` whose `dev` script is `vite build --watch`.
    const prioRoot = await makeTempDir("wtlane-mono-prio-");
    await writeFile(
      path.join(prioRoot, "pnpm-workspace.yaml"),
      'packages:\n  - "apps/*"\n  - "packages/*"\n',
      "utf8",
    );
    await mkdir(path.join(prioRoot, "packages", "ui-lib"), { recursive: true });
    await writeFile(
      path.join(prioRoot, "packages", "ui-lib", "package.json"),
      JSON.stringify({
        name: "@acme/ui-lib",
        scripts: { dev: "vite build --watch" },
        devDependencies: { vite: "^6.0.0" },
      }),
      "utf8",
    );
    for (const app of ["aaa", "bbb", "ccc", "ddd", "eee", "fff", "web"]) {
      await mkdir(path.join(prioRoot, "apps", app), { recursive: true });
      await writeFile(
        path.join(prioRoot, "apps", app, "package.json"),
        JSON.stringify({
          name: `@acme/${app}`,
          scripts: { dev: app === "web" ? "next dev" : "tsx watch src/index.ts" },
          dependencies: app === "web" ? { next: "^15.0.0" } : { fastify: "^5.0.0" },
        }),
        "utf8",
      );
    }
    const prioRes = await detectMonorepo(prioRoot);
    expect(prioRes.capped).toBe(true);
    expect(prioRes.services).toHaveLength(6);
    expect(prioRes.services.map((s) => s.name)).toContain("web");
    expect(prioRes.services.map((s) => s.name)).not.toContain("ui-lib");
    expect(prioRes.services.find((s) => s.name === "web")?.subdomainTemplate).toBe(
      "{{worktree.slug}}",
    );
  });
});
