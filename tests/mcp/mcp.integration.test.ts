import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  REDACTED_PLACEHOLDER,
  redactEnvMap,
  redactUriCredentials,
} from "../../src/mcp/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const canonical = await realpath(dir);
  tempDirs.push(canonical);
  return canonical;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

class McpTestClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: readline.Interface;
  private readonly pendingLines: Array<(line: string) => void> = [];
  private readonly bufferedLines: string[] = [];
  private stderrBuf = "";

  constructor(cliPath: string, cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [cliPath, "mcp"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf += chunk.toString("utf8");
    });
    this.rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    this.rl.on("line", (line) => {
      const resolver = this.pendingLines.shift();
      if (resolver) {
        resolver(line);
      } else {
        this.bufferedLines.push(line);
      }
    });
  }

  sendRaw(line: string): void {
    this.child.stdin.write(`${line}\n`);
  }

  sendJson(payload: unknown): void {
    this.sendRaw(JSON.stringify(payload));
  }

  async nextResponse(timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const raw = await new Promise<string>((resolve, reject) => {
      const existing = this.bufferedLines.shift();
      if (existing !== undefined) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for MCP response. stderr=${this.stderrBuf}`));
      }, timeoutMs);
      this.pendingLines.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.jsonrpc).toBe("2.0");
    return parsed;
  }

  async close(): Promise<{ code: number | null; stderr: string }> {
    this.child.stdin.end();
    const code = await new Promise<number | null>((resolve) => {
      if (this.child.exitCode !== null) {
        resolve(this.child.exitCode);
        return;
      }
      this.child.once("close", (exitCode) => resolve(exitCode));
    });
    this.rl.close();
    return { code, stderr: this.stderrBuf };
  }
}

describe("wtlane mcp redaction & stdio integration", () => {
  let bundleDir = "";
  let cliBundlePath = "";

  beforeAll(async () => {
    bundleDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-mcp-bundle-"));
    await build({
      entry: { cli: path.resolve("src/cli/index.ts") },
      outDir: bundleDir,
      format: ["esm"],
      target: "node22",
      platform: "node",
      noExternal: ["commander", "smol-toml", "yaml", "zod"],
      outExtension: () => ({ js: ".mjs" }),
      config: false,
      clean: false,
      dts: false,
      sourcemap: false,
      splitting: false,
      silent: true,
      banner: {
        js: '#!/usr/bin/env node\nimport { createRequire as __wtlaneCreateRequire } from "node:module";\nconst require = __wtlaneCreateRequire(import.meta.url);',
      },
    });
    cliBundlePath = path.join(bundleDir, "cli.mjs");
  });

  afterAll(async () => {
    if (bundleDir) {
      await rm(bundleDir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("strictly redacts sensitive keys, credential URIs, Basic/Bearer auth, PEM, and API tokens", () => {
    expect(redactUriCredentials("postgres://user:supersecret@localhost:5432/app")).toBe(
      "postgres://***:***@localhost:5432/app",
    );
    expect(redactUriCredentials("https://api.example.com/v1?token=tok123&mode=dev")).toBe(
      "https://api.example.com/v1?token=***&mode=dev",
    );

    const { env, redactedKeys } = redactEnvMap({
      PORT: "40000",
      APP_URL: "http://main.localhost:1355",
      API_KEY: "plain-api-key-value",
      DB_PASSWORD: "hunter2-password",
      DATABASE_URL: "postgres://user:supersecret@localhost:5432/app",
      REDIS_URL: "redis://:redispass@127.0.0.1:6379/2",
      CUSTOM_OPENAI: "sk-proj-1234567890abcdef",
      CUSTOM_GH: "ghp_1234567890abcdef123456",
      CUSTOM_SLACK: "xoxb-1234567890-abcdef1234",
      CUSTOM_BASIC: "Basic dXNlcjpwYXNz",
      CUSTOM_PEM: "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQE\n-----END RSA PRIVATE KEY-----",
    });

    expect(env.PORT).toBe("40000");
    expect(env.APP_URL).toBe("http://main.localhost:1355");
    expect(env.API_KEY).toBe(REDACTED_PLACEHOLDER);
    expect(env.DB_PASSWORD).toBe(REDACTED_PLACEHOLDER);
    expect(env.DATABASE_URL).toBe("postgres://***:***@localhost:5432/app");
    expect(env.REDIS_URL).toBe("redis://***:***@127.0.0.1:6379/2");
    expect(env.CUSTOM_OPENAI).toBe(REDACTED_PLACEHOLDER);
    expect(env.CUSTOM_GH).toBe(REDACTED_PLACEHOLDER);
    expect(env.CUSTOM_SLACK).toBe(REDACTED_PLACEHOLDER);
    expect(env.CUSTOM_BASIC).toBe(REDACTED_PLACEHOLDER);
    expect(env.CUSTOM_PEM).toBe(REDACTED_PLACEHOLDER);

    const serialized = JSON.stringify(env);
    expect(serialized).not.toContain("supersecret");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("redispass");
    expect(serialized).not.toContain("plain-api-key-value");
    expect(serialized).not.toContain("dXNlcjpwYXNz");
    expect(redactedKeys).toContain("API_KEY");
    expect(redactedKeys).toContain("DATABASE_URL");
  });

  it("handles full MCP lifecycle over stdio with strict read-only guarantees and error resilience", async () => {
    const repoDir = await makeTempDir("wtlane-mcp-repo-");
    const stateDir = await makeTempDir("wtlane-mcp-state-");

    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(path.join(repoDir, "README.md"), "# mcp-test\n", "utf8");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "init"]);

    // Intentionally leave `.gitignore` absent so we can prove `wtlane_doctor` never writes it!
    await writeFile(
      path.join(repoDir, ".env"),
      [
        "API_KEY=top-secret-api-key",
        "DB_PASSWORD=top-secret-db-pass",
        "DATABASE_URL=postgres://user:supersecret@localhost:5432/app",
        "OPENAI_RAW=sk-1234567890abcdef1234",
        "GITHUB_RAW=ghp_1234567890abcdef1234",
        "SLACK_RAW=xoxb-1234567890-abcdef1234",
        "BASIC_RAW=Basic dXNlcjpwYXNz",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1

[project]
name = "mcp-demo"

[ports]
pool = [45000, 45999]
slot_size = 10

[ports.services]
web = 0

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"

[env.vars]
PORT = "{{ports.web}}"
APP_URL = "{{routes.web.url}}"

[proxy]
mode = "builtin"
port = 1355

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"
`,
      "utf8",
    );

    const client = new McpTestClient(cliBundlePath, repoDir, {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
    });

    try {
      // 1. initialize
      client.sendJson({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        },
      });
      const initRes = await client.nextResponse();
      expect(initRes.id).toBe(1);
      expect(initRes.result).toEqual({
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "wtlane", version: pkg.version },
      });

      // 2. notifications/initialized (MUST produce no response)
      client.sendJson({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });

      // 3. ping (proves notifications/initialized produced no response ahead of ping)
      client.sendJson({ jsonrpc: "2.0", id: 2, method: "ping" });
      const pingRes = await client.nextResponse();
      expect(pingRes).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

      // 4. tools/list
      client.sendJson({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
      const listRes = await client.nextResponse();
      const tools = (listRes.result as { tools: Array<{ name: string; annotations: unknown }> })
        .tools;
      expect(tools.map((t) => t.name)).toEqual([
        "wtlane_status",
        "wtlane_env",
        "wtlane_routes",
        "wtlane_doctor",
      ]);
      for (const tool of tools) {
        expect(tool.annotations).toEqual({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        });
      }

      // 5. wtlane_status
      client.sendJson({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: {} },
      });
      const statusRes = await client.nextResponse();
      const statusPayload = JSON.parse(
        (statusRes.result as { content: [{ text: string }]; isError: boolean }).content[0].text,
      ) as { ok: boolean; scope: string; workspaces: unknown[] };
      expect(statusPayload.ok).toBe(true);
      expect(statusPayload.scope).toBe("repo");
      expect(statusPayload.workspaces).toEqual([]);

      // 6. wtlane_env (verify strict secret redaction!)
      client.sendJson({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "wtlane_env", arguments: {} },
      });
      const envRes = await client.nextResponse();
      const envRawText = (envRes.result as { content: [{ text: string }] }).content[0].text;
      expect(envRawText).not.toContain("supersecret");
      expect(envRawText).not.toContain("top-secret-api-key");
      expect(envRawText).not.toContain("top-secret-db-pass");
      expect(envRawText).not.toContain("sk-1234567890");
      expect(envRawText).not.toContain("ghp_1234567890");
      expect(envRawText).not.toContain("xoxb-1234567890");
      expect(envRawText).not.toContain("dXNlcjpwYXNz");

      const envPayload = JSON.parse(envRawText) as {
        ok: boolean;
        env: Record<string, string>;
        redacted_keys: string[];
      };
      expect(envPayload.ok).toBe(true);
      expect(envPayload.env.API_KEY).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.DB_PASSWORD).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.DATABASE_URL).toBe("postgres://***:***@localhost:5432/app");
      expect(envPayload.env.OPENAI_RAW).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.GITHUB_RAW).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.SLACK_RAW).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.BASIC_RAW).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.PORT).toMatch(/^\d+$/);

      // 7. wtlane_routes (read-only; must NOT start proxy daemon!)
      client.sendJson({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "wtlane_routes", arguments: { all: false } },
      });
      const routesRes = await client.nextResponse();
      const routesPayload = JSON.parse(
        (routesRes.result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; proxy: { running: boolean }; routes: unknown[] };
      expect(routesPayload.ok).toBe(true);
      expect(routesPayload.proxy.running).toBe(false);
      expect(await fileExists(path.join(stateDir, "proxy.pid"))).toBe(false);
      expect(await fileExists(path.join(stateDir, "proxy.sock"))).toBe(false);

      // 8. wtlane_doctor — even if caller passes `{ fix: true }`, MUST strictly ignore it!
      client.sendJson({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "wtlane_doctor", arguments: { fix: true } },
      });
      const docRes = await client.nextResponse();
      const docPayload = JSON.parse(
        (docRes.result as { content: [{ text: string }] }).content[0].text,
      ) as { summary: { fixed: number }; checks: Array<{ id: string; severity: string }> };
      expect(docPayload.summary.fixed).toBe(0);
      expect(docPayload.checks.find((c) => c.id === "git.ignore.wtlane")?.severity).toBe("error");
      expect(await fileExists(path.join(repoDir, ".gitignore"))).toBe(false);
      expect(await fileExists(path.join(repoDir, ".env.wtlane"))).toBe(false);
      expect(await fileExists(path.join(stateDir, "registry.json"))).toBe(false);

      // 9. Error resilience: malformed JSON, invalid request, unknown method, unknown tool
      client.sendRaw("{not-valid-json");
      const parseErr = await client.nextResponse();
      expect((parseErr.error as { code: number }).code).toBe(JSONRPC_PARSE_ERROR);

      client.sendJson({ jsonrpc: "1.0", id: 8, method: "ping" });
      const invalidReq = await client.nextResponse();
      expect((invalidReq.error as { code: number }).code).toBe(JSONRPC_INVALID_REQUEST);

      client.sendJson({ jsonrpc: "2.0", id: 9, method: "nonexistent/method" });
      const methodNotFound = await client.nextResponse();
      expect((methodNotFound.error as { code: number }).code).toBe(JSONRPC_METHOD_NOT_FOUND);

      client.sendJson({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "wtlane_unknown_tool", arguments: {} },
      });
      const unknownTool = await client.nextResponse();
      expect((unknownTool.error as { code: number }).code).toBe(JSONRPC_INVALID_PARAMS);

      // Loop must still be alive after all error cases!
      client.sendJson({ jsonrpc: "2.0", id: 11, method: "ping" });
      const finalPing = await client.nextResponse();
      expect(finalPing).toEqual({ jsonrpc: "2.0", id: 11, result: {} });
    } finally {
      const closed = await client.close();
      expect(closed.code).toBe(0);
    }

    // Confirm nothing was written in repoDir during the entire read-only MCP session.
    expect(await fileExists(path.join(repoDir, ".gitignore"))).toBe(false);
    expect(await readFile(path.join(repoDir, "README.md"), "utf8")).toBe("# mcp-test\n");
  });
});
