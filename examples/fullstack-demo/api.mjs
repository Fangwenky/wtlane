import http from "node:http";
import net from "node:net";
import path from "node:path";

const host = process.env.API_HOST || "127.0.0.1";
const port = Number.parseInt(process.env.API_PORT || process.env.PORT || "3001", 10);
const corsOrigins = process.env.CORS_ORIGINS || "*";
const worktree = process.env.WORKTREE_SLUG || path.basename(process.cwd());

function parseRedisConfig() {
  const rawUrl = process.env.REDIS_URL;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      return {
        host: parsed.hostname || "127.0.0.1",
        port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
      };
    } catch {
      // Fall back to REDIS_HOST / REDIS_PORT below.
    }
  }
  return {
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: Number.parseInt(process.env.REDIS_PORT || "6379", 10),
  };
}

const redisConfig = parseRedisConfig();

function encodeResp(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`, "utf8")];
  for (const arg of args) {
    const payload = Buffer.from(String(arg), "utf8");
    parts.push(Buffer.from(`$${payload.length}\r\n`, "utf8"), payload, Buffer.from("\r\n", "utf8"));
  }
  return Buffer.concat(parts);
}

function findCrlf(buf, start) {
  for (let i = start; i + 1 < buf.length; i += 1) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) {
      return i;
    }
  }
  return -1;
}

function parseRespReply(buf) {
  if (buf.length === 0) {
    return null;
  }
  const prefix = buf[0];
  const lineEnd = findCrlf(buf, 1);
  if (lineEnd === -1) {
    return null;
  }
  const line = buf.toString("utf8", 1, lineEnd);
  const afterLine = lineEnd + 2;

  if (prefix === 0x2b) {
    return { ok: true, value: line };
  }
  if (prefix === 0x2d) {
    return { ok: false, error: line };
  }
  if (prefix === 0x3a) {
    return { ok: true, value: Number.parseInt(line, 10) };
  }
  if (prefix === 0x24) {
    const len = Number.parseInt(line, 10);
    if (len === -1) {
      return { ok: true, value: null };
    }
    const payloadEnd = afterLine + len;
    if (payloadEnd + 2 > buf.length) {
      return null;
    }
    return { ok: true, value: buf.toString("utf8", afterLine, payloadEnd) };
  }
  return { ok: false, error: `Unsupported RESP prefix byte: ${prefix}` };
}

function redisCommand(args, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    const socket = net.createConnection({ host: redisConfig.host, port: redisConfig.port });

    const done = (err, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };

    const timer = setTimeout(() => {
      done(new Error(`Redis ${args[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on("error", (err) => done(err));
    socket.on("connect", () => {
      socket.write(encodeResp(args));
    });
    socket.on("data", (chunk) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      const parsed = parseRespReply(buffer);
      if (!parsed) {
        return;
      }
      if (!parsed.ok) {
        done(new Error(`Redis error: ${parsed.error}`));
      } else {
        done(null, parsed.value);
      }
    });
    socket.on("close", () => {
      if (!settled) {
        done(new Error("Redis connection closed before reply"));
      }
    });
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 64 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": corsOrigins,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": corsOrigins,
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    });
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${host}:${port}`);
  const pathname = url.pathname.startsWith("/api/") ? url.pathname.slice(4) : url.pathname;

  try {
    if (pathname === "/health" || pathname === "/") {
      const pong = await redisCommand(["PING"]);
      sendJson(res, 200, {
        ok: true,
        service: "api",
        worktree,
        port,
        corsOrigins,
        redis: {
          host: redisConfig.host,
          port: redisConfig.port,
          ping: pong,
        },
      });
      return;
    }

    if (pathname === "/kv" || pathname.startsWith("/kv/")) {
      const pathKey = pathname.startsWith("/kv/") ? decodeURIComponent(pathname.slice(4)) : "";

      if (req.method === "GET") {
        const key = pathKey || url.searchParams.get("key") || "";
        if (!key) {
          sendJson(res, 400, { ok: false, error: "missing_key" });
          return;
        }
        const value = await redisCommand(["GET", key]);
        sendJson(res, 200, { ok: true, key, value, worktree });
        return;
      }

      if (req.method === "POST" || req.method === "PUT") {
        const body = await readJsonBody(req);
        const key =
          pathKey || (typeof body.key === "string" ? body.key : url.searchParams.get("key") || "");
        const value =
          body.value !== undefined
            ? String(body.value)
            : (url.searchParams.get("value") ?? undefined);
        if (!key || value === undefined) {
          sendJson(res, 400, { ok: false, error: "missing_key_or_value" });
          return;
        }
        await redisCommand(["SET", key, value]);
        sendJson(res, 200, { ok: true, key, value, worktree });
        return;
      }

      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found", path: url.pathname });
  } catch (error) {
    sendJson(res, 500, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

server.listen(port, host, () => {
  process.stderr.write(
    `[api] worktree=${worktree} listening on http://${host}:${port} (CORS=${corsOrigins}, redis=${redisConfig.host}:${redisConfig.port})\n`,
  );
});

const shutdown = () => {
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2_000).unref();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
