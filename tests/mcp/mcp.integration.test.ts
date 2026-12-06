import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { runInit, runUp } from "../../src/core/orchestrator.js";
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

  constructor(
    cliPath: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    extraArgs: readonly string[] = [],
  ) {
    this.child = spawn(process.execPath, [cliPath, "mcp", ...extraArgs], {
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
        "wtlane_ps",
        "wtlane_logs",
        "wtlane_traffic",
        "wtlane_recent_errors",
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
      ).toEqual([
        "wtlane_status",
        "wtlane_env",
        "wtlane_routes",
        "wtlane_doctor",
        "wtlane_ps",
        "wtlane_logs",
        "wtlane_traffic",
        "wtlane_recent_errors",
      ]);
    } finally {
      const closed = await client.close();
      expect(closed.code).toBe(0);
    }

    // Confirm nothing was written in repoDir during the entire read-only MCP session.
    expect(await fileExists(path.join(repoDir, ".gitignore"))).toBe(false);
    expect(await readFile(path.join(repoDir, "README.md"), "utf8")).toBe("# mcp-test\n");
  });

  it("serves multiple repos (repo, sidecar, zero-config linked worktree) from a non-Git dir with strict read-only and redaction guarantees", async () => {
    const nonGitDir = await makeTempDir("wtlane-mcp-nongit-");
    const stateDir = await makeTempDir("wtlane-mcp-global-state-");
    const configDir = await makeTempDir("wtlane-mcp-global-config-");

    const sharedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
    };

    // 1. Repo with local wtlane.toml (`config_source: "repo"`, `artifact_storage: "worktree"`)
    const repoWithToml = await makeTempDir("wtlane-mcp-repo-toml-");
    await git(repoWithToml, ["init", "-b", "main"]);
    await writeFile(path.join(repoWithToml, "README.md"), "# repo-toml\n", "utf8");
    await writeFile(
      path.join(repoWithToml, ".env"),
      [
        "PGPASSWORD=repo-secret-pgpass",
        "DBPASSWORD=repo-secret-dbpass",
        "CLIENTSECRET=repo-secret-client",
        "DATABASE_URL=postgres://repo_user:repo_db_secret@127.0.0.1:5432/repo_app",
        "REDIS_URL=redis://:repo_redis_secret@127.0.0.1:6379/1",
        "S3_URL=https://bucket.example.com/item?X-Amz-Signature=repo_sig_secret&X-Amz-Expires=60",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(repoWithToml, "wtlane.toml"),
      `version = 1

[project]
name = "repo-toml-app"

[ports]
pool = [46000, 46999]
slot_size = 10

[ports.services]
web = 0
api = 1

[env]
base_files = [".env"]
output_mode = "file"
target = ".env.wtlane"

[env.vars]
PORT = "{{ports.web}}"
API_PORT = "{{ports.api}}"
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
    await git(repoWithToml, ["add", "README.md", "wtlane.toml"]);
    await git(repoWithToml, ["commit", "-m", "init repo with toml"]);

    // 2. Repo configured via global sidecar (`config_source: "sidecar"`, `artifact_storage: "state-dir"`)
    const sidecarRepo = await makeTempDir("wtlane-mcp-sidecar-");
    await git(sidecarRepo, ["init", "-b", "main"]);
    await writeFile(
      path.join(sidecarRepo, "package.json"),
      JSON.stringify({ name: "sidecar-app", dependencies: { express: "^5.0.0" } }, null, 2),
      "utf8",
    );
    await writeFile(
      path.join(sidecarRepo, ".env"),
      [
        "PGPASSWORD=sidecar-secret-pg",
        "DATABASE_URL=postgres://sidecar_user:sidecar_pass@127.0.0.1:5432/sidecar_db",
        'PG_DSN="host=127.0.0.1 user=sidecar password=sidecar_kv_secret dbname=sidecar_db"',
      ].join("\n"),
      "utf8",
    );
    await git(sidecarRepo, ["add", "package.json"]);
    await git(sidecarRepo, ["commit", "-m", "init sidecar repo"]);
    await writeFile(path.join(sidecarRepo, ".gitignore"), ".env\n", "utf8");
    await git(sidecarRepo, ["add", ".gitignore"]);
    await git(sidecarRepo, ["commit", "-m", "ignore env"]);

    const sidecarInit = await runInit({
      cwd: sidecarRepo,
      global: true,
      env: sharedEnv,
    });
    expect(sidecarInit.configSource).toBe("sidecar");
    expect(sidecarInit.artifactStorage).toBe("state-dir");
    expect(await git(sidecarRepo, ["status", "--porcelain"])).toBe("");

    // 3. Bare Git repo with NO wtlane.toml and a linked worktree (`config_source: "zero-config"`, `artifact_storage: "state-dir"`)
    const zeroConfigMain = await makeTempDir("wtlane-mcp-zero-main-");
    const zeroConfigParent = await makeTempDir("wtlane-mcp-zero-wt-");
    const zeroConfigLinked = path.join(zeroConfigParent, "feat-zero");
    await git(zeroConfigMain, ["init", "-b", "main"]);
    await writeFile(
      path.join(zeroConfigMain, "package.json"),
      JSON.stringify({ name: "zero-app", scripts: { dev: "vite" } }, null, 2),
      "utf8",
    );
    await writeFile(path.join(zeroConfigMain, ".gitignore"), ".env\n", "utf8");
    await git(zeroConfigMain, ["add", "package.json", ".gitignore"]);
    await git(zeroConfigMain, ["commit", "-m", "init zero-config repo"]);
    await writeFile(
      path.join(zeroConfigMain, ".env"),
      [
        "CLIENTSECRET=zero-client-secret",
        "PGPASSWORD=zero-pg-secret",
        "SIGNED_DOWNLOAD=https://cdn.example.com/a?X-Amz-Signature=zero_amz_secret&v=1",
        "PUBLIC_FLAG=enabled",
      ].join("\n"),
      "utf8",
    );
    await git(zeroConfigMain, ["worktree", "add", "-b", "feat/zero", zeroConfigLinked]);
    expect(await git(zeroConfigMain, ["status", "--porcelain"])).toBe("");
    expect(await git(zeroConfigLinked, ["status", "--porcelain"])).toBe("");

    // Start ONE global `wtlane mcp` server inside the non-Git directory!
    const client = new McpTestClient(cliBundlePath, nonGitDir, sharedEnv);

    try {
      client.sendJson({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "vitest-multi-repo", version: "1.0.0" },
        },
      });
      const initRes = await client.nextResponse();
      expect(initRes.id).toBe(1);

      // Default tools/list exposes ONLY the 4 read-only tools, each accepting `cwd`
      client.sendJson({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const listRes = await client.nextResponse();
      const tools = (
        listRes.result as {
          tools: Array<{
            name: string;
            inputSchema: { properties: Record<string, unknown> };
            annotations: unknown;
          }>;
        }
      ).tools;
      expect(tools.map((t) => t.name)).toEqual([
        "wtlane_status",
        "wtlane_env",
        "wtlane_routes",
        "wtlane_doctor",
        "wtlane_ps",
        "wtlane_logs",
        "wtlane_traffic",
        "wtlane_recent_errors",
      ]);
      for (const tool of tools) {
        expect(tool.inputSchema.properties).toHaveProperty("cwd");
        expect(tool.annotations).toEqual({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        });
      }

      // Calling wtlane_ensure without --allow-up MUST be rejected with zero side effects
      client.sendJson({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "wtlane_ensure", arguments: { cwd: zeroConfigLinked, no_proxy: true } },
      });
      const ensureDenied = await client.nextResponse();
      expect((ensureDenied.error as { code: number; message: string }).code).toBe(
        JSONRPC_INVALID_PARAMS,
      );
      expect((ensureDenied.error as { message: string }).message).toContain(
        "Unknown tool: wtlane_ensure",
      );

      // Global `all: true` queries work directly from non-Git directory without passing `cwd`
      client.sendJson({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: { all: true } },
      });
      const allStatusRes = await client.nextResponse();
      const allStatusPayload = JSON.parse(
        (allStatusRes.result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; scope: string; current_workspace: unknown; workspaces: unknown[] };
      expect(allStatusPayload.ok).toBe(true);
      expect(allStatusPayload.scope).toBe("all");
      expect(allStatusPayload.current_workspace).toBeNull();
      expect(allStatusPayload.workspaces).toEqual([]);

      client.sendJson({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "wtlane_routes", arguments: { all: true } },
      });
      const allRoutesRes = await client.nextResponse();
      const allRoutesPayload = JSON.parse(
        (allRoutesRes.result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; scope: string; proxy: { running: boolean }; routes: unknown[] };
      expect(allRoutesPayload.ok).toBe(true);
      expect(allRoutesPayload.scope).toBe("all");
      expect(allRoutesPayload.proxy.running).toBe(false);
      expect(allRoutesPayload.routes).toEqual([]);

      // Query Repo 1 (wtlane.toml): status, env, routes, doctor
      client.sendJson({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: { cwd: repoWithToml } },
      });
      const repo1Status = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; config_source: string; artifact_storage: string };
      expect(repo1Status.ok).toBe(true);
      expect(repo1Status.config_source).toBe("repo");
      expect(repo1Status.artifact_storage).toBe("worktree");

      client.sendJson({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "wtlane_env", arguments: { cwd: repoWithToml } },
      });
      const repo1EnvRaw = ((await client.nextResponse()).result as { content: [{ text: string }] })
        .content[0].text;
      for (const secret of [
        "repo-secret-pgpass",
        "repo-secret-dbpass",
        "repo-secret-client",
        "repo_db_secret",
        "repo_redis_secret",
        "repo_sig_secret",
      ]) {
        expect(repo1EnvRaw).not.toContain(secret);
      }
      const repo1Env = JSON.parse(repo1EnvRaw) as {
        ok: boolean;
        config_source: string;
        artifact_storage: string;
        ports: Record<string, number>;
        routes: Record<string, { url: string }>;
        env: Record<string, string>;
      };
      expect(repo1Env.ok).toBe(true);
      expect(repo1Env.config_source).toBe("repo");
      expect(repo1Env.artifact_storage).toBe("worktree");
      const repo1WebPort = repo1Env.ports.web;
      expect(repo1WebPort).toBeDefined();
      expect(repo1WebPort ?? 0).toBeGreaterThanOrEqual(46000);
      expect(repo1Env.ports.api).toBe((repo1WebPort ?? 0) + 1);
      expect(repo1Env.routes.web?.url).toContain(".localhost");
      expect(repo1Env.env.PGPASSWORD).toBe(REDACTED_PLACEHOLDER);
      expect(repo1Env.env.DBPASSWORD).toBe(REDACTED_PLACEHOLDER);
      expect(repo1Env.env.CLIENTSECRET).toBe(REDACTED_PLACEHOLDER);
      expect(repo1Env.env.DATABASE_URL).toBe("postgres://***:***@127.0.0.1:5432/repo_app");
      expect(repo1Env.env.REDIS_URL).toBe("redis://***:***@127.0.0.1:6379/1");
      expect(repo1Env.env.S3_URL).toContain("X-Amz-Signature=***");

      client.sendJson({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "wtlane_routes", arguments: { cwd: repoWithToml } },
      });
      const repo1Routes = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; config_source: string; artifact_storage: string };
      expect(repo1Routes.ok).toBe(true);
      expect(repo1Routes.config_source).toBe("repo");
      expect(repo1Routes.artifact_storage).toBe("worktree");

      // Query Repo 2 (global sidecar): status, env, doctor
      client.sendJson({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: { cwd: sidecarRepo } },
      });
      const repo2Status = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; config_source: string; artifact_storage: string };
      expect(repo2Status.ok).toBe(true);
      expect(repo2Status.config_source).toBe("sidecar");
      expect(repo2Status.artifact_storage).toBe("state-dir");

      client.sendJson({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "wtlane_env", arguments: { cwd: sidecarRepo } },
      });
      const repo2EnvRaw = ((await client.nextResponse()).result as { content: [{ text: string }] })
        .content[0].text;
      for (const secret of ["sidecar-secret-pg", "sidecar_pass", "sidecar_kv_secret"]) {
        expect(repo2EnvRaw).not.toContain(secret);
      }
      const repo2Env = JSON.parse(repo2EnvRaw) as {
        ok: boolean;
        config_source: string;
        artifact_storage: string;
        ports: Record<string, number>;
        routes: Record<string, { url: string }>;
        env: Record<string, string>;
      };
      expect(repo2Env.ok).toBe(true);
      expect(repo2Env.config_source).toBe("sidecar");
      expect(repo2Env.artifact_storage).toBe("state-dir");
      expect(typeof repo2Env.ports.web).toBe("number");
      expect(typeof repo2Env.ports.api).toBe("number");
      expect(repo2Env.routes.web?.url).toBeTruthy();
      expect(repo2Env.env.PGPASSWORD).toBe(REDACTED_PLACEHOLDER);
      expect(repo2Env.env.DATABASE_URL).toBe("postgres://***:***@127.0.0.1:5432/sidecar_db");
      expect(repo2Env.env.PG_DSN).toBe(
        "host=127.0.0.1 user=sidecar password=*** dbname=sidecar_db",
      );

      client.sendJson({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "wtlane_doctor", arguments: { cwd: sidecarRepo } },
      });
      const repo2Doctor = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { config_source: string; artifact_storage: string; summary: { fixed: number } };
      expect(repo2Doctor.config_source).toBe("sidecar");
      expect(repo2Doctor.artifact_storage).toBe("state-dir");
      expect(repo2Doctor.summary.fixed).toBe(0);

      // Query Repo 3 (zero-config linked worktree): status, env, routes, doctor
      client.sendJson({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: { cwd: zeroConfigLinked } },
      });
      const repo3Status = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as {
        ok: boolean;
        config_source: string;
        artifact_storage: string;
        current_workspace: { is_primary: boolean; branch: string };
      };
      expect(repo3Status.ok).toBe(true);
      expect(repo3Status.config_source).toBe("zero-config");
      expect(repo3Status.artifact_storage).toBe("state-dir");
      expect(repo3Status.current_workspace.is_primary).toBe(false);
      expect(repo3Status.current_workspace.branch).toBe("feat/zero");

      client.sendJson({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "wtlane_env", arguments: { cwd: zeroConfigLinked } },
      });
      const repo3EnvRaw = ((await client.nextResponse()).result as { content: [{ text: string }] })
        .content[0].text;
      for (const secret of ["zero-client-secret", "zero-pg-secret", "zero_amz_secret"]) {
        expect(repo3EnvRaw).not.toContain(secret);
      }
      const repo3Env = JSON.parse(repo3EnvRaw) as {
        ok: boolean;
        config_source: string;
        artifact_storage: string;
        ports: Record<string, number>;
        routes: Record<string, { url: string }>;
        env: Record<string, string>;
      };
      expect(repo3Env.ok).toBe(true);
      expect(repo3Env.config_source).toBe("zero-config");
      expect(repo3Env.artifact_storage).toBe("state-dir");
      expect(typeof repo3Env.ports.web).toBe("number");
      expect(repo3Env.routes.web?.url).toBeTruthy();
      expect(repo3Env.env.CLIENTSECRET).toBe(REDACTED_PLACEHOLDER);
      expect(repo3Env.env.PGPASSWORD).toBe(REDACTED_PLACEHOLDER);
      expect(repo3Env.env.SIGNED_DOWNLOAD).toContain("X-Amz-Signature=***");
      expect(repo3Env.env.PUBLIC_FLAG).toBe("enabled");

      client.sendJson({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "wtlane_routes", arguments: { cwd: zeroConfigLinked } },
      });
      const repo3Routes = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; config_source: string; artifact_storage: string };
      expect(repo3Routes.ok).toBe(true);
      expect(repo3Routes.config_source).toBe("zero-config");
      expect(repo3Routes.artifact_storage).toBe("state-dir");

      client.sendJson({
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: { name: "wtlane_doctor", arguments: { cwd: zeroConfigLinked } },
      });
      const repo3Doctor = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { config_source: string; artifact_storage: string; summary: { fixed: number } };
      expect(repo3Doctor.config_source).toBe("zero-config");
      expect(repo3Doctor.artifact_storage).toBe("state-dir");
      expect(repo3Doctor.summary.fixed).toBe(0);

      // Zero write side effects across all 4 read-only tools!
      expect(await fileExists(path.join(stateDir, "registry.json"))).toBe(false);
      expect(await fileExists(path.join(stateDir, "proxy.pid"))).toBe(false);
      expect(await fileExists(path.join(repoWithToml, ".env.wtlane"))).toBe(false);

      // Now register Repo 1 & Repo 2 via runUp (noProxy) and confirm global `all: true` from non-Git dir sees both!
      await runUp({ worktreePath: repoWithToml, noProxy: true, env: sharedEnv });
      await runUp({ worktreePath: sidecarRepo, noProxy: true, env: sharedEnv });

      client.sendJson({
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: { all: true } },
      });
      const globalStatusAfterUp = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as {
        ok: boolean;
        workspaces: Array<{ path: string; config_source: string; artifact_storage: string }>;
      };
      expect(globalStatusAfterUp.ok).toBe(true);
      expect(globalStatusAfterUp.workspaces).toHaveLength(2);
      expect(
        globalStatusAfterUp.workspaces.find((w) => w.path === repoWithToml)?.config_source,
      ).toBe("repo");
      expect(
        globalStatusAfterUp.workspaces.find((w) => w.path === sidecarRepo)?.config_source,
      ).toBe("sidecar");

      client.sendJson({
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: { name: "wtlane_routes", arguments: { all: true } },
      });
      const globalRoutesAfterUp = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; routes: Array<{ worktree_path: string; url: string }> };
      expect(globalRoutesAfterUp.ok).toBe(true);
      expect(globalRoutesAfterUp.routes.some((r) => r.worktree_path === repoWithToml)).toBe(true);
      expect(globalRoutesAfterUp.routes.some((r) => r.worktree_path === sidecarRepo)).toBe(true);
    } finally {
      const closed = await client.close();
      expect(closed.code).toBe(0);
    }

    // Sidecar and zero-config repos must have zero untracked/modified files throughout!
    expect(await git(sidecarRepo, ["status", "--porcelain"])).toBe("");
    expect(await git(zeroConfigMain, ["status", "--porcelain"])).toBe("");
    expect(await git(zeroConfigLinked, ["status", "--porcelain"])).toBe("");
  });

  it("strictly validates cwd arguments and keeps the stdio loop alive on invalid inputs", async () => {
    const nonGitDir = await makeTempDir("wtlane-mcp-cwd-valid-");
    const stateDir = await makeTempDir("wtlane-mcp-cwd-state-");
    const plainFile = path.join(nonGitDir, "not-a-dir.txt");
    await writeFile(plainFile, "hello\n", "utf8");

    const validRepo = await makeTempDir("wtlane-mcp-cwd-repo-");
    await git(validRepo, ["init", "-b", "main"]);
    await writeFile(path.join(validRepo, "README.md"), "# ok\n", "utf8");
    await git(validRepo, ["add", "README.md"]);
    await git(validRepo, ["commit", "-m", "init"]);

    const client = new McpTestClient(cliBundlePath, nonGitDir, {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
    });

    try {
      const invalidCwds: Array<{ label: string; cwd: unknown }> = [
        { label: "empty string", cwd: "" },
        { label: "whitespace only", cwd: "   " },
        { label: "number", cwd: 12345 },
        { label: "null", cwd: null },
        { label: "array", cwd: ["/tmp"] },
        { label: "NUL byte", cwd: `${validRepo}\0extra` },
        { label: "newline control char", cwd: `${validRepo}\n` },
        { label: "DEL control char", cwd: `${validRepo}\x7f` },
        { label: "regular file", cwd: plainFile },
        { label: "nonexistent path", cwd: path.join(nonGitDir, "missing-dir-xyz") },
      ];

      let reqId = 100;
      for (const testCase of invalidCwds) {
        reqId += 1;
        client.sendJson({
          jsonrpc: "2.0",
          id: reqId,
          method: "tools/call",
          params: { name: "wtlane_status", arguments: { cwd: testCase.cwd } },
        });
        const res = await client.nextResponse();
        expect(res.id).toBe(reqId);
        expect(res.error, `Expected invalid params for ${testCase.label}`).toBeDefined();
        expect((res.error as { code: number }).code).toBe(JSONRPC_INVALID_PARAMS);
      }

      // Also verify invalid cwd is rejected on wtlane_env, wtlane_routes, and wtlane_doctor
      for (const toolName of ["wtlane_env", "wtlane_routes", "wtlane_doctor"]) {
        reqId += 1;
        client.sendJson({
          jsonrpc: "2.0",
          id: reqId,
          method: "tools/call",
          params: { name: toolName, arguments: { cwd: plainFile } },
        });
        const res = await client.nextResponse();
        expect((res.error as { code: number }).code).toBe(JSONRPC_INVALID_PARAMS);
      }

      // Stdio loop MUST remain healthy and serve subsequent valid requests!
      client.sendJson({
        jsonrpc: "2.0",
        id: 999,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: { cwd: validRepo } },
      });
      const okRes = await client.nextResponse();
      const okPayload = JSON.parse(
        (okRes.result as { content: [{ text: string }] }).content[0].text,
      ) as { ok: boolean; config_source: string; artifact_storage: string };
      expect(okPayload.ok).toBe(true);
      expect(okPayload.config_source).toBe("zero-config");
      expect(okPayload.artifact_storage).toBe("state-dir");
    } finally {
      const closed = await client.close();
      expect(closed.code).toBe(0);
    }
  });

  it("supports opt-in --allow-up with idempotent wtlane_ensure and unbypassable Primary-State Fuse", async () => {
    const nonGitDir = await makeTempDir("wtlane-mcp-allowup-nongit-");
    const stateDir = await makeTempDir("wtlane-mcp-allowup-state-");
    const configDir = await makeTempDir("wtlane-mcp-allowup-config-");

    const sharedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: configDir,
    };

    // Repo A: zero-config repo with a clean linked worktree (no primary DB conflict)
    const cleanMain = await makeTempDir("wtlane-mcp-allowup-clean-main-");
    const cleanWtParent = await makeTempDir("wtlane-mcp-allowup-clean-wt-");
    const cleanLinked = path.join(cleanWtParent, "feat-ensure");
    await git(cleanMain, ["init", "-b", "main"]);
    await writeFile(
      path.join(cleanMain, "package.json"),
      JSON.stringify({ name: "ensure-clean-app", scripts: { dev: "vite" } }, null, 2),
      "utf8",
    );
    await writeFile(path.join(cleanMain, ".gitignore"), ".env\n", "utf8");
    await git(cleanMain, ["add", "package.json", ".gitignore"]);
    await git(cleanMain, ["commit", "-m", "init clean repo"]);
    await writeFile(path.join(cleanMain, ".env"), "API_KEY=ensure-secret-token-123\n", "utf8");
    await git(cleanMain, ["worktree", "add", "-b", "feat/ensure", cleanLinked]);

    // Repo B: zero-config repo whose primary .env points at a local Postgres & Redis DB -> linked worktree MUST trip Primary-State Fuse!
    const dbMain = await makeTempDir("wtlane-mcp-allowup-db-main-");
    const dbWtParent = await makeTempDir("wtlane-mcp-allowup-db-wt-");
    const dbLinked = path.join(dbWtParent, "feat-db-conflict");
    await git(dbMain, ["init", "-b", "main"]);
    await writeFile(
      path.join(dbMain, "package.json"),
      JSON.stringify({ name: "ensure-db-app" }, null, 2),
      "utf8",
    );
    await writeFile(path.join(dbMain, ".gitignore"), ".env\n", "utf8");
    await git(dbMain, ["add", "package.json", ".gitignore"]);
    await git(dbMain, ["commit", "-m", "init db repo"]);
    await writeFile(
      path.join(dbMain, ".env"),
      [
        "DATABASE_URL=postgres://admin:super_secret_pg_99@127.0.0.1:5432/primary_app",
        "REDIS_URL=redis://:super_secret_redis_88@127.0.0.1:6379/0",
      ].join("\n"),
      "utf8",
    );
    await git(dbMain, ["worktree", "add", "-b", "feat/db-conflict", dbLinked]);

    const client = new McpTestClient(cliBundlePath, nonGitDir, sharedEnv, ["--allow-up"]);

    try {
      // 1. tools/list includes wtlane_ensure with exact annotations and restricted schema
      client.sendJson({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const listRes = await client.nextResponse();
      const tools = (
        listRes.result as {
          tools: Array<{
            name: string;
            inputSchema: { properties: Record<string, unknown>; additionalProperties: boolean };
            annotations: unknown;
          }>;
        }
      ).tools;
      expect(tools.map((t) => t.name)).toEqual([
        "wtlane_status",
        "wtlane_env",
        "wtlane_routes",
        "wtlane_doctor",
        "wtlane_ps",
        "wtlane_logs",
        "wtlane_traffic",
        "wtlane_recent_errors",
        "wtlane_ensure",
      ]);

      const ensureTool = tools.find((t) => t.name === "wtlane_ensure");
      expect(ensureTool?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      });
      expect(Object.keys(ensureTool?.inputSchema.properties ?? {}).sort()).toEqual([
        "cwd",
        "no_proxy",
      ]);
      expect(ensureTool?.inputSchema.additionalProperties).toBe(false);

      // 2. Reject any undeclared / bypass parameters on wtlane_ensure
      for (const badArgs of [
        { cwd: dbLinked, unsafe_allow_primary_state: true },
        { cwd: dbLinked, unsafeAllowPrimaryState: true },
        { cwd: cleanLinked, reset_state: true },
        { cwd: cleanLinked, force_terminate: true },
        { cwd: cleanLinked, no_proxy: "true" },
      ]) {
        client.sendJson({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "wtlane_ensure", arguments: badArgs },
        });
        const rejected = await client.nextResponse();
        expect((rejected.error as { code: number }).code).toBe(JSONRPC_INVALID_PARAMS);
      }

      // 3. Idempotent wtlane_ensure on clean linked worktree
      client.sendJson({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "wtlane_ensure", arguments: { cwd: cleanLinked, no_proxy: true } },
      });
      const firstRaw = ((await client.nextResponse()).result as { content: [{ text: string }] })
        .content[0].text;
      expect(firstRaw).not.toContain("ensure-secret-token-123");
      const firstEnsure = JSON.parse(firstRaw) as {
        ok: boolean;
        state: string;
        config_source: string;
        artifact_storage: string;
        slot: number;
        reused_slot: boolean;
        ports: Record<string, number>;
        routes: Record<string, { url: string }>;
        proxy_backend: string;
        warnings: string[];
      };
      expect(firstEnsure.ok).toBe(true);
      expect(firstEnsure.state).toBe("active");
      expect(firstEnsure.config_source).toBe("zero-config");
      expect(firstEnsure.artifact_storage).toBe("state-dir");
      expect(firstEnsure.reused_slot).toBe(false);
      expect(firstEnsure.proxy_backend).toBe("off");
      expect(typeof firstEnsure.ports.web).toBe("number");
      expect(firstEnsure.routes.web?.url).toContain(`127.0.0.1:${firstEnsure.ports.web}`);

      // Second call MUST be idempotent and reuse the exact same slot & ports
      client.sendJson({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "wtlane_ensure", arguments: { cwd: cleanLinked, no_proxy: true } },
      });
      const secondEnsure = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as {
        ok: boolean;
        slot: number;
        reused_slot: boolean;
        ports: Record<string, number>;
      };
      expect(secondEnsure.ok).toBe(true);
      expect(secondEnsure.reused_slot).toBe(true);
      expect(secondEnsure.slot).toBe(firstEnsure.slot);
      expect(secondEnsure.ports).toEqual(firstEnsure.ports);

      // Zero git status pollution in zero-config repo!
      expect(await git(cleanMain, ["status", "--porcelain"])).toBe("");
      expect(await git(cleanLinked, ["status", "--porcelain"])).toBe("");

      // 4. Primary-State Fuse MUST block linked worktree pointing to primary DB with sanitized guidance
      client.sendJson({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "wtlane_ensure", arguments: { cwd: dbLinked, no_proxy: true } },
      });
      const fuseRes = await client.nextResponse();
      const fuseResult = fuseRes.result as { content: [{ text: string }]; isError: boolean };
      expect(fuseResult.isError).toBe(true);
      const fuseRaw = fuseResult.content[0].text;
      expect(fuseRaw).not.toContain("super_secret_pg_99");
      expect(fuseRaw).not.toContain("super_secret_redis_88");
      const fusePayload = JSON.parse(fuseRaw) as {
        ok: boolean;
        error: { code: string; message: string; remediation?: string };
      };
      expect(fusePayload.ok).toBe(false);
      expect(fusePayload.error.code).toBe("PRIMARY_DB_FUSE");
      expect(fusePayload.error.message).toContain("wtlane init --global");
      expect(fusePayload.error.remediation).toContain("wtlane init --global");

      // Confirm blocked workspace was rolled back and only the clean workspace is registered
      client.sendJson({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "wtlane_status", arguments: { all: true } },
      });
      const finalStatus = JSON.parse(
        ((await client.nextResponse()).result as { content: [{ text: string }] }).content[0].text,
      ) as { workspaces: Array<{ path: string }> };
      expect(finalStatus.workspaces.map((w) => w.path)).toEqual([cleanLinked]);
    } finally {
      const closed = await client.close();
      expect(closed.code).toBe(0);
    }
  });
});
