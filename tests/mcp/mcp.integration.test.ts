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
  MAX_MCP_MESSAGE_BYTES,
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

  it("strictly redacts concatenated sensitive keys, webhook URLs, libpq/ODBC passwords, and signed URLs without false positives", () => {
    const { env, redactedKeys } = redactEnvMap({
      // Concatenated sensitive keys & short PASS prefixes
      PGPASSWORD: "pg-secret-value",
      DBPASSWORD: "db-secret-value",
      CLIENTSECRET: "oauth-client-secret",
      APPTOKEN: "app-token-secret",
      STRIPE_APIKEY: "stripe-api-key-val",
      PGPASS: "pg-short-pass",
      // Sensitive key with webhook URL (must NOT be exempted as a URI)
      SLACK_WEBHOOK_SECRET: "https://hooks.slack.com/services/T00/B00/SECRET123",
      // libpq / ODBC key-value connection string passwords
      PG_DSN: "host=127.0.0.1 user=admin password=hunter2 dbname=app",
      ODBC_CONN: 'Server=127.0.0.1;Uid=sa;Pwd="quoted secret";Database=app',
      // Signed URLs (X-Amz-Signature, signature, sig)
      S3_DOWNLOAD_URL:
        "https://bucket.s3.amazonaws.com/file.tar.gz?X-Amz-Signature=deadbeef9876&X-Amz-Expires=60",
      SIGNED_LINK: "https://cdn.example.com/a?sig=sigval123&signature=sigfull456&v=1",
      // Benign non-sensitive keys (must NOT be false-positived)
      PASSPORT: "passport-local",
      COMPASS: "north-east",
      BYPASS: "false",
      AUTHOR: "Ada Lovelace",
      TOKENIZER: "cl100k_base",
      DATABASE_URL: "postgres://127.0.0.1:5432/wtlane_app",
    });

    expect(env.PGPASSWORD).toBe(REDACTED_PLACEHOLDER);
    expect(env.DBPASSWORD).toBe(REDACTED_PLACEHOLDER);
    expect(env.CLIENTSECRET).toBe(REDACTED_PLACEHOLDER);
    expect(env.APPTOKEN).toBe(REDACTED_PLACEHOLDER);
    expect(env.STRIPE_APIKEY).toBe(REDACTED_PLACEHOLDER);
    expect(env.PGPASS).toBe(REDACTED_PLACEHOLDER);
    expect(env.SLACK_WEBHOOK_SECRET).toBe(REDACTED_PLACEHOLDER);

    expect(env.PG_DSN).toBe("host=127.0.0.1 user=admin password=*** dbname=app");
    expect(env.ODBC_CONN).toBe("Server=127.0.0.1;Uid=sa;Pwd=***;Database=app");
    expect(env.S3_DOWNLOAD_URL).toContain("X-Amz-Signature=***");
    expect(env.SIGNED_LINK).toContain("sig=***");
    expect(env.SIGNED_LINK).toContain("signature=***");

    // Benign values preserved verbatim
    expect(env.PASSPORT).toBe("passport-local");
    expect(env.COMPASS).toBe("north-east");
    expect(env.BYPASS).toBe("false");
    expect(env.AUTHOR).toBe("Ada Lovelace");
    expect(env.TOKENIZER).toBe("cl100k_base");
    expect(env.DATABASE_URL).toBe("postgres://127.0.0.1:5432/wtlane_app");

    const serialized = JSON.stringify(env);
    for (const leaked of [
      "pg-secret-value",
      "db-secret-value",
      "oauth-client-secret",
      "app-token-secret",
      "stripe-api-key-val",
      "pg-short-pass",
      "SECRET123",
      "hooks.slack.com",
      "hunter2",
      "quoted secret",
      "deadbeef9876",
      "sigval123",
      "sigfull456",
    ]) {
      expect(serialized).not.toContain(leaked);
    }

    expect(redactedKeys).toContain("PGPASSWORD");
    expect(redactedKeys).toContain("SLACK_WEBHOOK_SECRET");
    expect(redactedKeys).toContain("PG_DSN");
    expect(redactedKeys).not.toContain("PASSPORT");
    expect(redactedKeys).not.toContain("COMPASS");
    expect(redactedKeys).not.toContain("AUTHOR");
    expect(redactedKeys).not.toContain("TOKENIZER");
    expect(redactedKeys).not.toContain("DATABASE_URL");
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
        "PGPASSWORD=top-secret-pgpassword",
        "SLACK_WEBHOOK_SECRET=https://hooks.slack.com/services/T00/B00/SECRET123",
        'PG_DSN="host=127.0.0.1 user=admin password=hunter2 dbname=app"',
        "PRESIGNED_URL=https://bucket.example.com/obj?X-Amz-Signature=deadbeef777&sig=sigabc888",
        "PASSPORT=passport-ok",
        "AUTHOR=Ada",
        "TOKENIZER=bpe",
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
      expect(envRawText).not.toContain("top-secret-pgpassword");
      expect(envRawText).not.toContain("SECRET123");
      expect(envRawText).not.toContain("hunter2");
      expect(envRawText).not.toContain("deadbeef777");
      expect(envRawText).not.toContain("sigabc888");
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
      expect(envPayload.env.PGPASSWORD).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.SLACK_WEBHOOK_SECRET).toBe(REDACTED_PLACEHOLDER);
      expect(envPayload.env.PG_DSN).toBe("host=127.0.0.1 user=admin password=*** dbname=app");
      expect(envPayload.env.PRESIGNED_URL).toBe(
        "https://bucket.example.com/obj?X-Amz-Signature=***&sig=***",
      );
      expect(envPayload.env.PASSPORT).toBe("passport-ok");
      expect(envPayload.env.AUTHOR).toBe("Ada");
      expect(envPayload.env.TOKENIZER).toBe("bpe");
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

      // 10. Oversized (> 1 MiB) single-line frame must return -32600 without crashing the loop.
      const oversizedPadding = "a".repeat(MAX_MCP_MESSAGE_BYTES + 256);
      client.sendRaw(
        `{"jsonrpc":"2.0","id":12,"method":"ping","params":{"pad":"${oversizedPadding}"}}`,
      );
      const oversizedErr = await client.nextResponse();
      expect(oversizedErr).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: JSONRPC_INVALID_REQUEST,
          message: "Invalid Request: message exceeds maximum size",
        },
      });

      // Subsequent normal requests after oversized line must still succeed cleanly!
      client.sendJson({ jsonrpc: "2.0", id: 13, method: "ping" });
      const afterOversizedPing = await client.nextResponse();
      expect(afterOversizedPing).toEqual({ jsonrpc: "2.0", id: 13, result: {} });

      client.sendJson({ jsonrpc: "2.0", id: 14, method: "tools/list", params: {} });
      const afterOversizedList = await client.nextResponse();
      expect(afterOversizedList.id).toBe(14);
      expect(
        ((afterOversizedList.result as { tools: Array<{ name: string }> }).tools ?? []).map(
          (t) => t.name,
        ),
      ).toEqual(["wtlane_status", "wtlane_env", "wtlane_routes", "wtlane_doctor"]);
    } finally {
      const closed = await client.close();
      expect(closed.code).toBe(0);
    }

    // Confirm nothing was written in repoDir during the entire read-only MCP session.
    expect(await fileExists(path.join(repoDir, ".gitignore"))).toBe(false);
    expect(await readFile(path.join(repoDir, "README.md"), "utf8")).toBe("# mcp-test\n");
  });
});
