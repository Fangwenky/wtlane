import { appendFile, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRotatingLogWriter,
  followRotatingLog,
  readTailLines,
} from "../../src/core/log-rotator.js";
import {
  createRedactingLineSplitter,
  REDACTED_PLACEHOLDER,
  redactCommandDisplay,
  redactText,
  redactTextLine,
} from "../../src/utils/redact.js";

describe("log-rotator & red-team credential redaction", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "wtlane-log-rotator-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rotates at maxBytes, atomically replaces .log.1, enforces 0o600, and stitches tail across files", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "proc-1.log");
    const writer = createRotatingLogWriter({ logPath, maxBytes: 120 });

    // Write 12 lines (~30 bytes each = ~360 bytes -> multiple rotations).
    for (let i = 1; i <= 12; i += 1) {
      writer.write(`line-${String(i).padStart(2, "0")} hello world payload!\n`);
    }
    await writer.close();

    const activeStat = await stat(logPath);
    const rotatedStat = await stat(`${logPath}.1`);
    expect(activeStat.mode & 0o777).toBe(0o600);
    expect(rotatedStat.mode & 0o777).toBe(0o600);
    expect(activeStat.size).toBeLessThanOrEqual(120);
    expect(rotatedStat.size).toBeLessThanOrEqual(120);

    // Total bounded across two files, and tail stitches .log.1 + .log cleanly.
    const tail = await readTailLines(logPath, 6);
    expect(tail.exists).toBe(true);
    expect(tail.rotatedExists).toBe(true);
    expect(tail.lines).toHaveLength(6);
    expect(tail.lines[tail.lines.length - 1]).toBe("line-12 hello world payload!");
    expect(tail.lines[0]).toBe("line-07 hello world payload!");
  });

  it("rejects symlink log targets on write and read", async () => {
    const dir = await makeTempDir();
    const realFile = path.join(dir, "real.txt");
    const linkFile = path.join(dir, "evil.log");
    await symlink(realFile, linkFile);

    expect(() => createRotatingLogWriter({ logPath: linkFile })).toThrow(/symbolic link/i);
    await expect(readTailLines(linkFile, 10)).rejects.toThrow(/symbolic link/i);
  });

  it("follows rotating logs seamlessly across inode rotation and stops cleanly on close/abort", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "follow.log");
    const writer = createRotatingLogWriter({ logPath, maxBytes: 120 });
    writer.write("initial-1\n");
    writer.write("initial-2\n");

    const received: string[] = [];
    const ac = new AbortController();
    const handle = await followRotatingLog({
      logPath,
      tailLines: 10,
      pollIntervalMs: 30,
      signal: ac.signal,
      onLine: (line) => received.push(line),
    });

    expect(received).toEqual(["initial-1", "initial-2"]);

    // Write lines into current inode, then exceed maxBytes (100) to trigger rotation
    // to a new inode so follower must drain `.log.1` AND switch cleanly to new `.log`.
    writer.write("streamed-line-1-before-rotation-aaaaaaaaaaaaaa\n");
    writer.write("streamed-line-2-triggers-rotation-bbbbbbbbbbbbbbbbbbbbbbbbbbbb\n");
    writer.write("streamed-line-3-in-new-inode-cccccccc\n");

    // Wait briefly for watcher/poll to drain both pre-rotation and post-rotation lines.
    await new Promise((r) => setTimeout(r, 150));

    expect(received).toContain("streamed-line-1-before-rotation-aaaaaaaaaaaaaa");
    expect(received).toContain("streamed-line-2-triggers-rotation-bbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(received).toContain("streamed-line-3-in-new-inode-cccccccc");

    // Abort must close follower cleanly and emit zero subsequent lines.
    ac.abort();
    expect(handle.isClosed()).toBe(true);
    const countAfterAbort = received.length;
    writer.write("after-abort-should-not-emit\n");
    await new Promise((r) => setTimeout(r, 100));
    expect(received.length).toBe(countAfterAbort);

    await writer.close();
  });

  it("redacts red-team secrets on write (Postgres/Redis/HTTPS URLs, Bearer/JWT, API keys, sensitive env KV)", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "redacted.log");
    const writer = createRotatingLogWriter({ logPath, maxBytes: 64 * 1024 });

    // Build synthetic red-team tokens dynamically so secret scanners don't flag test fixtures.
    const jwtSample = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ].join(".");
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const googleKey = ["AIza", "SyDummyKeyValue1234567890abcdef"].join("");
    const openAiKey = ["sk-proj-", "secretOpenAiToken123456789"].join("");
    const ghPat = ["ghp_", "1234567890abcdef1234567890abcdef"].join("");
    const ghFinePat = ["github_pat_", "11AAABBBCCC1234567890_secret"].join("");
    const slackBot = ["xoxb", "123456789012", "123456789012", "AbCdEfGhIjKlMnOp"].join("-");

    const lines = [
      `Connecting to postgres://admin:PgS3cr3t!@db.internal:5432/prod?sslmode=require`,
      `Cache redis://:R3d1sPass!@127.0.0.1:6379/2`,
      `Git fetch https://alice:${ghPat}@github.com/org/private.git`,
      `Authorization: Bearer super_secret_bearer_token_999`,
      `Token JWT=${jwtSample}`,
      `\x1b[31mError with ${openAiKey} and ${ghFinePat}\x1b[0m`,
      `Slack=${slackBot} AWS=${awsKey} GCP=${googleKey}`,
      `PASSWORD=hunter2 SECRET="myTopSecret" API_KEY='k123456' PGPASSWORD=pgpass`,
      `DATABASE_URL=postgres://dev:DevPass99@localhost:5432/app PORT=3000 COMPASS=north`,
    ];

    for (const line of lines) {
      writer.write(`${line}\n`);
    }
    await writer.close();

    const diskContent = await readFile(logPath, "utf8");

    // Zero plaintext secret leakage on disk!
    for (const forbidden of [
      "PgS3cr3t!",
      "R3d1sPass!",
      ghPat,
      ghFinePat,
      "super_secret_bearer_token_999",
      jwtSample,
      openAiKey,
      slackBot,
      awsKey,
      googleKey,
      "hunter2",
      "myTopSecret",
      "k123456",
      "pgpass",
      "DevPass99",
    ]) {
      expect(diskContent).not.toContain(forbidden);
    }

    // Preserves non-sensitive operational context and ANSI color codes.
    expect(diskContent).toContain("postgres://***:***@db.internal:5432/prod");
    expect(diskContent).toContain("redis://***:***@127.0.0.1:6379/2");
    expect(diskContent).toContain("PORT=3000 COMPASS=north");
    expect(diskContent).toContain("\x1b[31mError with [REDACTED] and [REDACTED]\x1b[0m");
    expect(diskContent).toContain(REDACTED_PLACEHOLDER);

    // Command display redactor scrubs sensitive CLI flags & inline secrets.
    const safeCmd = redactCommandDisplay("psql", [
      "postgres://user:TopSecret@localhost:5432/db",
      "--password",
      "flagSecret",
      "--token=tok_123456",
    ]);
    expect(safeCmd).not.toContain("TopSecret");
    expect(safeCmd).not.toContain("flagSecret");
    expect(safeCmd).not.toContain("tok_123456");
    expect(safeCmd).toContain("--password [REDACTED]");
    expect(safeCmd).toContain("--token=[REDACTED]");
    expect(redactTextLine("Normal log line PORT=4000")).toBe("Normal log line PORT=4000");
  });

  it("redacts multi-line PEM private key bodies across streaming chunks and redactText, recovering after END or maxPemLines", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "pem-stream.log");
    const writer = createRotatingLogWriter({ logPath, maxBytes: 64 * 1024 });

    const pemBegin = ["-----BEGIN", " RSA PRIVATE KEY-----"].join("");
    const pemEnd = ["-----END", " RSA PRIVATE KEY-----"].join("");
    const secretBody1 = "MIIEowIBAAKCAQEAsyntheticSecretPemBodyLineOne1234567890";
    const secretBody2 = "syntheticSecretPemBodyLineTwoABCDEFGHIJKLMNOPQRSTUVWXYZ";

    const fullPemBlock = [
      "before-pem-normal-line",
      pemBegin,
      secretBody1,
      secretBody2,
      pemEnd,
      "after-pem-recovered-line",
      "",
    ].join("\n");

    // Split across arbitrary Buffer chunk boundaries mid-line and mid-PEM.
    const rawBuf = Buffer.from(fullPemBlock, "utf8");
    for (let offset = 0; offset < rawBuf.byteLength; offset += 17) {
      writer.write(rawBuf.subarray(offset, offset + 17));
    }
    await writer.close();

    const diskContent = await readFile(logPath, "utf8");
    expect(diskContent).toContain("before-pem-normal-line");
    expect(diskContent).toContain("after-pem-recovered-line");
    expect(diskContent).not.toContain(secretBody1);
    expect(diskContent).not.toContain(secretBody2);
    expect(diskContent).not.toContain(pemBegin);
    expect(diskContent).not.toContain(pemEnd);

    // Non-streaming redactText must also redact multi-line PEM bodies completely.
    const redactedWhole = redactText(fullPemBlock);
    expect(redactedWhole).toContain("before-pem-normal-line");
    expect(redactedWhole).toContain("after-pem-recovered-line");
    expect(redactedWhole).not.toContain(secretBody1);
    expect(redactedWhole).not.toContain(secretBody2);

    // Bounded unclosed PEM: after `maxPemLines` lines, normal log output resumes!
    const emitted: string[] = [];
    const splitter = createRedactingLineSplitter((line) => emitted.push(line), { maxPemLines: 3 });
    splitter.push(`${pemBegin}\n${secretBody1}\n${secretBody2}\nrecovered-after-bound\n`);
    splitter.flush();
    const joined = emitted.join("");
    expect(joined).not.toContain(secretBody1);
    expect(joined).not.toContain(secretBody2);
    expect(joined).toContain("recovered-after-bound");
  });

  it("preserves multi-byte UTF-8 characters split across Buffer chunks without U+FFFD corruption", () => {
    const emitted: string[] = [];
    const splitter = createRedactingLineSplitter((line) => emitted.push(line));
    const original = "服务启动成功 🚀 端口=3000 日本語テスト\n第二行测试 ✨";
    const fullBuf = Buffer.from(original, "utf8");

    // Feed 1 byte at a time so every multi-byte UTF-8 sequence is split across chunks!
    for (let i = 0; i < fullBuf.byteLength; i += 1) {
      splitter.push(fullBuf.subarray(i, i + 1));
    }
    splitter.flush();

    const result = emitted.join("");
    expect(result).toBe(original);
    expect(result).not.toContain("\uFFFD");
  });

  it("redacts unredacted multi-line PEM private keys appended externally while followRotatingLog is tailing", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "external.log");
    await writeFile(logPath, "initial-line\n", "utf8");

    const received: string[] = [];
    const handle = await followRotatingLog({
      logPath,
      tailLines: 10,
      pollIntervalMs: 30,
      onLine: (line) => received.push(line),
    });

    try {
      const secretBody1 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjSecretLineOne";
      const secretBody2 = "AgEAAoIBAQC7ExternalAppendedPrivateKeyBodyLineTwo";
      const pemPayload = [
        "before-external-pem",
        "-----BEGIN PRIVATE KEY-----",
        secretBody1,
        secretBody2,
        "-----END PRIVATE KEY-----",
        "after-external-pem",
        "",
      ].join("\n");

      await appendFile(logPath, pemPayload, "utf8");

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !received.includes("after-external-pem")) {
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(received).toContain("before-external-pem");
      expect(received).toContain("after-external-pem");
      const allOutput = received.join("\n");
      expect(allOutput).not.toContain(secretBody1);
      expect(allOutput).not.toContain(secretBody2);
      expect(allOutput).not.toContain("BEGIN PRIVATE KEY");
      expect(allOutput).toContain(REDACTED_PLACEHOLDER);
    } finally {
      handle.close();
    }
  });

  it("redacts Authorization Bearer/Basic headers cleanly and idempotently without extra ']' or double [REDACTED]", () => {
    const jwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");
    const bearerSecret = "secret_token_123";
    const basicSecret = "dXNlcjpwYXNz";
    const skSecret = ["sk-", "123456"].join("");

    const cases: ReadonlyArray<{
      readonly input: string;
      readonly expected: string;
      readonly forbidden: string;
    }> = [
      {
        input: `Authorization: Bearer ${jwt}`,
        expected: "Authorization: Bearer [REDACTED]",
        forbidden: jwt,
      },
      {
        input: `authorization: bearer ${bearerSecret}`,
        expected: "authorization: bearer [REDACTED]",
        forbidden: bearerSecret,
      },
      {
        input: `Authorization: Basic ${basicSecret}`,
        expected: "Authorization: Basic [REDACTED]",
        forbidden: basicSecret,
      },
      {
        input: `(Authorization: Bearer ${jwt})`,
        expected: "(Authorization: Bearer [REDACTED])",
        forbidden: jwt,
      },
      {
        input: `[Authorization: Bearer ${skSecret}]`,
        expected: "[Authorization: Bearer [REDACTED]]",
        forbidden: skSecret,
      },
      {
        input: `API_KEY=${["sk-proj-", "1234567890abcdef"].join("")}`,
        expected: "API_KEY=[REDACTED]",
        forbidden: "1234567890abcdef",
      },
    ];

    for (const c of cases) {
      const pass1 = redactTextLine(c.input);
      const pass2 = redactTextLine(pass1);

      expect(pass1).toBe(c.expected);
      // Must be 100% idempotent (e.g. write-time redaction followed by read/SSE redaction).
      expect(pass2).toBe(c.expected);
      expect(pass1).not.toContain(c.forbidden);
      expect(pass1).not.toContain("[REDACTED] [REDACTED]");
      expect(pass1).not.toContain("[REDACTED]]]");
      if (!c.expected.endsWith("]]")) {
        expect(pass1).not.toContain("[REDACTED]]");
      }
    }
  });
});
