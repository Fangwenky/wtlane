import net from "node:net";
import tls from "node:tls";
import { safeDecodeURIComponent } from "../core/primary-fuse.js";
import { DriverError, formatSanitizedError } from "./errors.js";

export type RespValue = string | number | null | RespValue[];

interface RespErrorPayload {
  readonly __respError: string;
}

type ParsedRespItem = RespValue | RespErrorPayload;

interface ParseResult {
  readonly value: ParsedRespItem;
  readonly nextOffset: number;
}

export interface RedisClientLike {
  connect(): Promise<void>;
  ping(): Promise<string>;
  select(db: number): Promise<string>;
  flushdb(): Promise<string>;
  close(): Promise<void>;
}

export interface RedisConnectionOptions {
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly username?: string;
  readonly password?: string;
  readonly timeoutMs?: number;
}

function isRespError(value: ParsedRespItem): value is RespErrorPayload {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && "__respError" in value
  );
}

const RESP_INTEGER_PATTERN = /^-?\d+$/;

function parseStrictRespInt(line: string, label: string): number {
  if (!RESP_INTEGER_PATTERN.test(line)) {
    throw new DriverError("REDIS_PROTOCOL_ERROR", "redis", `Invalid RESP2 ${label}: "${line}"`);
  }
  const num = Number.parseInt(line, 10);
  if (!Number.isSafeInteger(num)) {
    throw new DriverError(
      "REDIS_PROTOCOL_ERROR",
      "redis",
      `Out-of-range RESP2 ${label}: "${line}"`,
    );
  }
  return num;
}

function findCrlf(buf: Buffer, start: number): number {
  for (let i = start; i + 1 < buf.length; i += 1) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) {
      return i;
    }
  }
  return -1;
}

/**
 * Pure-JS incremental RESP2 parser. Returns `null` when the buffer does not
 * yet hold a complete RESP2 frame.
 */
export function parseRespFrame(buf: Buffer, offset = 0): ParseResult | null {
  if (offset >= buf.length) {
    return null;
  }

  const prefix = buf[offset];
  const lineEnd = findCrlf(buf, offset + 1);
  if (lineEnd === -1) {
    return null;
  }

  const line = buf.toString("utf8", offset + 1, lineEnd);
  const afterLine = lineEnd + 2;

  // `+` Simple String
  if (prefix === 0x2b) {
    return { value: line, nextOffset: afterLine };
  }

  // `-` Error
  if (prefix === 0x2d) {
    return { value: { __respError: line }, nextOffset: afterLine };
  }

  // `:` Integer
  if (prefix === 0x3a) {
    const num = parseStrictRespInt(line, "integer response");
    return { value: num, nextOffset: afterLine };
  }

  // `$` Bulk String
  if (prefix === 0x24) {
    const byteLen = parseStrictRespInt(line, "bulk string length");
    if (byteLen === -1) {
      return { value: null, nextOffset: afterLine };
    }
    if (byteLen < 0) {
      throw new DriverError(
        "REDIS_PROTOCOL_ERROR",
        "redis",
        `Unexpected negative RESP2 bulk string length: ${byteLen}`,
      );
    }
    const payloadEnd = afterLine + byteLen;
    if (payloadEnd + 2 > buf.length) {
      return null;
    }
    if (buf[payloadEnd] !== 0x0d || buf[payloadEnd + 1] !== 0x0a) {
      throw new DriverError(
        "REDIS_PROTOCOL_ERROR",
        "redis",
        "Malformed RESP2 bulk string terminator (expected CRLF)",
      );
    }
    return {
      value: buf.toString("utf8", afterLine, payloadEnd),
      nextOffset: payloadEnd + 2,
    };
  }

  // `*` Array
  if (prefix === 0x2a) {
    const count = parseStrictRespInt(line, "array length");
    if (count === -1) {
      return { value: null, nextOffset: afterLine };
    }
    if (count < 0) {
      throw new DriverError(
        "REDIS_PROTOCOL_ERROR",
        "redis",
        `Unexpected negative RESP2 array length: ${count}`,
      );
    }
    const items: RespValue[] = [];
    let cursor = afterLine;
    for (let i = 0; i < count; i += 1) {
      const parsed = parseRespFrame(buf, cursor);
      if (!parsed) {
        return null;
      }
      if (isRespError(parsed.value)) {
        throw new DriverError("REDIS_OPERATION_FAILED", "redis", parsed.value.__respError);
      }
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }

  throw new DriverError(
    "REDIS_PROTOCOL_ERROR",
    "redis",
    `Unsupported RESP2 response prefix byte: 0x${(prefix ?? 0).toString(16)}`,
  );
}

/**
 * Encodes a Redis command array into RESP2 wire format, strictly rejecting
 * `FLUSHALL` to prevent global cross-DB data destruction.
 */
export function encodeRespCommand(args: readonly string[]): Buffer {
  const commandName = (args[0] ?? "").trim().toUpperCase();
  if (commandName.length === 0) {
    throw new DriverError("REDIS_PROTOCOL_ERROR", "redis", "Redis command must not be empty");
  }
  if (commandName === "FLUSHALL") {
    throw new DriverError(
      "REDIS_FLUSHALL_FORBIDDEN",
      "redis",
      "FLUSHALL is strictly forbidden in wtlane; use SELECT <db> + FLUSHDB on an isolated logical database",
    );
  }

  const chunks: Buffer[] = [Buffer.from(`*${args.length}\r\n`, "utf8")];
  for (const arg of args) {
    const payload = Buffer.from(arg, "utf8");
    chunks.push(
      Buffer.from(`$${payload.length}\r\n`, "utf8"),
      payload,
      Buffer.from("\r\n", "utf8"),
    );
  }
  return Buffer.concat(chunks);
}

export function parseRedisConnectionOptions(url: URL, timeoutMs = 5_000): RedisConnectionOptions {
  const isTls = url.protocol === "rediss:";
  const rawHost = url.hostname || "127.0.0.1";
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const parsedPort = url.port ? Number.parseInt(url.port, 10) : 6379;
  const port = Number.isNaN(parsedPort) ? 6379 : parsedPort;

  const username = url.username ? safeDecodeURIComponent(url.username) : undefined;
  const password = url.password ? safeDecodeURIComponent(url.password) : undefined;

  return {
    host,
    port,
    tls: isTls,
    username,
    password,
    timeoutMs,
  };
}

interface PendingRequest {
  readonly resolve: (value: RespValue) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Lightweight pure-JS RESP2 Redis client built strictly on `node:net` / `node:tls`
 * with zero native addon dependencies.
 */
export class RespRedisClient implements RedisClientLike {
  private readonly options: RedisConnectionOptions;
  private readonly timeoutMs: number;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private readBuffer: Buffer = Buffer.alloc(0);
  private readonly queue: PendingRequest[] = [];
  private closed = false;

  constructor(options: RedisConnectionOptions) {
    this.options = options;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async connect(): Promise<void> {
    if (this.socket) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(
            new DriverError(
              "REDIS_OPERATION_FAILED",
              "redis",
              `Timed out connecting to Redis at ${this.options.host}:${this.options.port} after ${this.timeoutMs}ms`,
            ),
          );
        }
      }, this.timeoutMs);

      const onConnect = (): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          socket.off("error", onConnectError);
          this.attachSocketListeners(socket);
          this.socket = socket;
          resolve();
        }
      };

      const onConnectError = (err: Error): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(
            new DriverError(
              "REDIS_OPERATION_FAILED",
              "redis",
              `Failed to connect to Redis at ${this.options.host}:${this.options.port}: ${formatSanitizedError(err)}`,
              { cause: err },
            ),
          );
        }
      };

      const socket = this.options.tls
        ? tls.connect(
            {
              host: this.options.host,
              port: this.options.port,
              servername: net.isIP(this.options.host) === 0 ? this.options.host : undefined,
            },
            onConnect,
          )
        : net.createConnection({ host: this.options.host, port: this.options.port }, onConnect);

      socket.once("error", onConnectError);
    });

    try {
      await this.authenticateIfNeeded();
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  private async authenticateIfNeeded(): Promise<void> {
    const { username, password } = this.options;
    if (!password && !username) {
      return;
    }

    if (username && password) {
      try {
        await this.command(["AUTH", username, password]);
        return;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (username === "default" && /wrong number of arguments/i.test(msg)) {
          await this.command(["AUTH", password]);
          return;
        }
        throw new DriverError(
          "REDIS_OPERATION_FAILED",
          "redis",
          `Redis AUTH failed at ${this.options.host}:${this.options.port}`,
        );
      }
    }

    if (password) {
      try {
        await this.command(["AUTH", password]);
      } catch {
        throw new DriverError(
          "REDIS_OPERATION_FAILED",
          "redis",
          `Redis AUTH failed at ${this.options.host}:${this.options.port}`,
        );
      }
    }
  }

  private attachSocketListeners(socket: net.Socket | tls.TLSSocket): void {
    socket.on("data", (chunk: Buffer) => {
      this.readBuffer =
        this.readBuffer.length === 0 ? chunk : Buffer.concat([this.readBuffer, chunk]);
      this.drainBuffer();
    });

    socket.on("error", (err: Error) => {
      this.failAllPending(
        new DriverError(
          "REDIS_OPERATION_FAILED",
          "redis",
          `Redis socket error at ${this.options.host}:${this.options.port}: ${formatSanitizedError(err)}`,
          { cause: err },
        ),
      );
    });

    socket.on("close", () => {
      this.closed = true;
      this.socket = null;
      this.failAllPending(
        new DriverError(
          "REDIS_OPERATION_FAILED",
          "redis",
          `Redis connection closed unexpectedly at ${this.options.host}:${this.options.port}`,
        ),
      );
    });
  }

  private drainBuffer(): void {
    while (this.queue.length > 0) {
      let parsed: ParseResult | null;
      try {
        parsed = parseRespFrame(this.readBuffer, 0);
      } catch (error) {
        const err =
          error instanceof Error
            ? error
            : new DriverError("REDIS_PROTOCOL_ERROR", "redis", formatSanitizedError(error));
        this.failAllPending(err);
        this.socket?.destroy();
        return;
      }

      if (!parsed) {
        return;
      }

      this.readBuffer =
        parsed.nextOffset >= this.readBuffer.length
          ? Buffer.alloc(0)
          : this.readBuffer.subarray(parsed.nextOffset);

      const pending = this.queue.shift();
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);

      if (isRespError(parsed.value)) {
        pending.reject(
          new DriverError(
            "REDIS_OPERATION_FAILED",
            "redis",
            `Redis server error: ${parsed.value.__respError}`,
          ),
        );
      } else {
        pending.resolve(parsed.value);
      }
    }
  }

  private failAllPending(error: Error): void {
    while (this.queue.length > 0) {
      const pending = this.queue.shift();
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
    }
  }

  async command(args: readonly string[]): Promise<RespValue> {
    const encoded = encodeRespCommand(args);

    if (!this.socket || this.closed) {
      throw new DriverError("REDIS_OPERATION_FAILED", "redis", "Redis client is not connected");
    }

    const cmdLabel = (args[0] ?? "CMD").toUpperCase();
    const socket = this.socket;

    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
        }
        socket.destroy();
        reject(
          new DriverError(
            "REDIS_OPERATION_FAILED",
            "redis",
            `Redis command ${cmdLabel} timed out after ${this.timeoutMs}ms`,
          ),
        );
      }, this.timeoutMs);

      const entry: PendingRequest = { resolve, reject, timer };
      this.queue.push(entry);

      socket.write(encoded, (writeErr) => {
        if (writeErr) {
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
          }
          clearTimeout(timer);
          reject(
            new DriverError(
              "REDIS_OPERATION_FAILED",
              "redis",
              `Failed to send Redis command ${cmdLabel}: ${formatSanitizedError(writeErr)}`,
              { cause: writeErr },
            ),
          );
        }
      });
    });
  }

  async ping(): Promise<string> {
    const res = await this.command(["PING"]);
    return String(res ?? "");
  }

  async select(db: number): Promise<string> {
    if (!Number.isInteger(db) || db < 0 || db > 15) {
      throw new DriverError("REDIS_INVALID_DB_RANGE", "redis", `Invalid Redis DB index: ${db}`);
    }
    const res = await this.command(["SELECT", String(db)]);
    return String(res ?? "");
  }

  async flushdb(): Promise<string> {
    const res = await this.command(["FLUSHDB"]);
    return String(res ?? "");
  }

  async close(): Promise<void> {
    if (!this.socket) {
      this.closed = true;
      return;
    }
    this.closed = true;
    const socket = this.socket;
    this.socket = null;
    this.failAllPending(
      new DriverError("REDIS_OPERATION_FAILED", "redis", "Redis connection closed"),
    );
    await new Promise<void>((resolve) => {
      if (socket.destroyed || socket.closed) {
        resolve();
        return;
      }
      socket.once("close", () => resolve());
      socket.end();
      socket.destroy();
    });
  }
}
