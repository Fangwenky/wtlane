import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  RESERVED_CONTROL_TOWER_HOSTNAME,
  RESERVED_CONTROL_TOWER_SUBDOMAIN,
} from "../config/constants.js";

export { RESERVED_CONTROL_TOWER_HOSTNAME, RESERVED_CONTROL_TOWER_SUBDOMAIN };
export const CSRF_TOKEN_HEADER = "x-wtlane-token" as const;
export const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KiB

export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
});

export interface HostValidationSuccess {
  readonly ok: true;
  readonly hostname: string;
  readonly port: number | null;
  readonly normalizedHost: string;
}

export interface ValidationFailure {
  readonly ok: false;
  readonly reason: string;
}

export type HostValidationResult = HostValidationSuccess | ValidationFailure;
export type SecurityCheckResult = { readonly ok: true } | ValidationFailure;

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Request body exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export class InvalidJsonBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidJsonBodyError";
  }
}

/**
 * Generates a 256-bit cryptographically random CSRF token kept strictly in
 * process memory (never written to disk, logs, PID files, or URL query strings).
 */
export function generateCsrfToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Generates a fresh per-request 128-bit base64 nonce for HTML CSP script tags.
 */
export function generateCspNonce(): string {
  return randomBytes(16).toString("base64");
}

/**
 * Builds the strict Content-Security-Policy header for Control Tower HTML responses.
 */
export function buildHtmlCsp(nonce: string): string {
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'`;
}

/**
 * Constant-time comparison of the 256-bit CSRF token. Rejects empty values or
 * mismatched byte lengths before invoking `crypto.timingSafeEqual`.
 */
export function verifyCsrfToken(expected: string, actual: string | string[] | undefined): boolean {
  if (typeof actual !== "string" || actual.length === 0 || expected.length === 0) {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.byteLength !== actualBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function hasWhitespaceOrControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) {
      return true;
    }
  }
  return false;
}

function toPortSet(allowedPorts: ReadonlySet<number> | readonly number[]): ReadonlySet<number> {
  if (allowedPorts instanceof Set) {
    return allowedPorts;
  }
  return new Set(allowedPorts);
}

const IPV6_LOOPBACK_HOST_REGEX = /^(\[::1\])(?::([1-9]\d{0,4}))?$/;
const ALLOWED_NAMED_HOST_REGEX = /^(wtlane\.localhost|127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/;

/**
 * Strict Host header whitelist preventing DNS Rebinding attacks.
 * Only permits:
 * - `wtlane.localhost`
 * - `wtlane.localhost:<allowedPort|80|443>`
 * - `127.0.0.1:<allowedPort|80|443>`
 * - `localhost:<allowedPort|80|443>`
 * - `[::1]:<allowedPort|80|443>`
 */
export function validateHostHeader(
  rawHost: string | string[] | undefined,
  allowedPorts: ReadonlySet<number> | readonly number[],
): HostValidationResult {
  if (typeof rawHost !== "string" || rawHost.length === 0) {
    return { ok: false, reason: "Missing or invalid Host header" };
  }
  if (hasWhitespaceOrControlChars(rawHost)) {
    return { ok: false, reason: "Malformed Host header containing whitespace or control chars" };
  }

  const lower = rawHost.toLowerCase();
  const match = IPV6_LOOPBACK_HOST_REGEX.exec(lower) ?? ALLOWED_NAMED_HOST_REGEX.exec(lower);
  if (!match) {
    return { ok: false, reason: "Host header is not in the Control Tower whitelist" };
  }

  const hostname = match[1] ?? "";
  const portStr = match[2];
  const portSet = toPortSet(allowedPorts);

  if (portStr !== undefined) {
    const port = Number.parseInt(portStr, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: "Host header contains an out-of-range port" };
    }
    if (!portSet.has(port) && port !== 80 && port !== 443) {
      return { ok: false, reason: `Host port ${port} is not an allowed Control Tower port` };
    }
    return {
      ok: true,
      hostname,
      port,
      normalizedHost: `${hostname}:${port}`,
    };
  }

  // Omitted port: always permitted for `wtlane.localhost` (standard 80/443 behind proxy),
  // and for loopback literals only when listening on standard port 80 or 443.
  if (hostname === RESERVED_CONTROL_TOWER_HOSTNAME || portSet.has(80) || portSet.has(443)) {
    return {
      ok: true,
      hostname,
      port: null,
      normalizedHost: hostname,
    };
  }

  return { ok: false, reason: "Host header is missing required listening port" };
}

/**
 * Rejects cross-site GET requests (e.g. cross-site navigation/embed attempting
 * to load `GET /` with the embedded CSRF meta tag or `GET /api/events`).
 */
export function validateGetFetchMetadata(
  req: Pick<IncomingMessage, "headers">,
): SecurityCheckResult {
  const raw = req.headers["sec-fetch-site"];
  if (raw === undefined) {
    return { ok: true };
  }
  if (typeof raw !== "string") {
    return { ok: false, reason: "Invalid Sec-Fetch-Site header" };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "cross-site") {
    return { ok: false, reason: "Cross-site requests are forbidden" };
  }
  return { ok: true };
}

function validateJsonContentType(contentType: string | string[] | undefined): SecurityCheckResult {
  if (typeof contentType !== "string" || contentType.trim().length === 0) {
    return { ok: false, reason: "Missing Content-Type header (expected application/json)" };
  }
  for (let i = 0; i < contentType.length; i += 1) {
    const code = contentType.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return { ok: false, reason: "Malformed Content-Type header" };
    }
  }
  const [mediaType = ""] = contentType.split(";");
  if (mediaType.trim().toLowerCase() !== "application/json") {
    return { ok: false, reason: "Content-Type must be application/json" };
  }
  return { ok: true };
}

function validateSameOriginHeader(
  rawOrigin: string | string[] | undefined,
  hostValidation: HostValidationSuccess,
  allowedPorts: ReadonlySet<number> | readonly number[],
): SecurityCheckResult {
  if (rawOrigin === undefined) {
    return { ok: true };
  }
  if (typeof rawOrigin !== "string" || rawOrigin.length === 0 || rawOrigin === "null") {
    return { ok: false, reason: "Invalid or null Origin header" };
  }
  if (hasWhitespaceOrControlChars(rawOrigin)) {
    return { ok: false, reason: "Malformed Origin header" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return { ok: false, reason: "Unparseable Origin header" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Origin scheme must be http or https" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "Origin must not contain credentials" };
  }
  if (rawOrigin !== `${parsed.protocol}//${parsed.host}`) {
    return { ok: false, reason: "Origin header must not contain path, query, or fragment" };
  }

  const originHost = parsed.host.toLowerCase();
  const originHostCheck = validateHostHeader(originHost, allowedPorts);
  if (!originHostCheck.ok) {
    return { ok: false, reason: "Origin host is not in the Control Tower whitelist" };
  }

  let expectedHostForOrigin: string;
  if (
    hostValidation.port === null ||
    (parsed.protocol === "http:" && hostValidation.port === 80) ||
    (parsed.protocol === "https:" && hostValidation.port === 443)
  ) {
    expectedHostForOrigin = hostValidation.hostname;
  } else {
    expectedHostForOrigin = `${hostValidation.hostname}:${hostValidation.port}`;
  }

  if (originHost !== expectedHostForOrigin) {
    return { ok: false, reason: "Origin header does not match request Host" };
  }

  return { ok: true };
}

/**
 * Enforces all four mutation guardrails for `POST` endpoints:
 * 1. `Content-Type: application/json` (optional `; charset=utf-8`)
 * 2. `Sec-Fetch-Site: same-origin` (whenever header is present)
 * 3. Same-origin `Origin` matching whitelisted `Host` (whenever header is present)
 * 4. Constant-time `X-Wtlane-Token` CSRF token check
 */
export function validateMutationRequest(
  req: Pick<IncomingMessage, "headers">,
  hostValidation: HostValidationSuccess,
  allowedPorts: ReadonlySet<number> | readonly number[],
  expectedCsrfToken: string,
): SecurityCheckResult {
  const ctCheck = validateJsonContentType(req.headers["content-type"]);
  if (!ctCheck.ok) {
    return ctCheck;
  }

  const rawFetchSite = req.headers["sec-fetch-site"];
  if (rawFetchSite !== undefined) {
    if (typeof rawFetchSite !== "string" || rawFetchSite.trim().toLowerCase() !== "same-origin") {
      return { ok: false, reason: "Sec-Fetch-Site must be same-origin for write requests" };
    }
  }

  const originCheck = validateSameOriginHeader(req.headers.origin, hostValidation, allowedPorts);
  if (!originCheck.ok) {
    return originCheck;
  }

  if (!verifyCsrfToken(expectedCsrfToken, req.headers[CSRF_TOKEN_HEADER])) {
    return { ok: false, reason: "Missing or invalid X-Wtlane-Token header" };
  }

  return { ok: true };
}

/**
 * Reads and parses a bounded JSON object body from an HTTP request stream.
 * Empty bodies resolve to `{}` so parameter-free POST calls work cleanly.
 */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string" && contentLengthHeader.trim().length > 0) {
    const declaredLength = Number.parseInt(contentLengthHeader.trim(), 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.pause();
        finish(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => finish();
    const onError = (err: Error): void => finish(err);
    const onAborted = (): void =>
      finish(new InvalidJsonBodyError("Request aborted while reading body"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InvalidJsonBodyError("Request body is not valid JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvalidJsonBodyError("Request body must be a JSON object");
  }

  return parsed as Record<string, unknown>;
}
