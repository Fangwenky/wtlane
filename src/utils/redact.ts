import { StringDecoder } from "node:string_decoder";

export const REDACTED_PLACEHOLDER = "[REDACTED]" as const;
export const DEFAULT_MAX_PEM_REDACTION_LINES = 200;

/**
 * Matches sensitive environment variable key names across UPPER_SNAKE_CASE,
 * concatenated prefixes (`PGPASSWORD`, `DBPASSWORD`, `CLIENTSECRET`, `APPTOKEN`,
 * `PGPASS`), and camelCase boundaries while avoiding false positives on benign
 * identifiers such as `COMPASS`, `BYPASS`, `PASSPORT`, `AUTHOR`, `TOKENIZER`,
 * `DATABASE_URL`, `PORT`, and `APP_URL`.
 */
export const SENSITIVE_KEY_PATTERN =
  /(?:(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|SECRETS|TOKEN|TOKENS|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGNING_?KEY|MASTER_?KEY|ENCRYPTION_?KEY|SESSION_?KEY|CLIENT_?KEY|CREDENTIAL|CREDENTIALS|HMAC_?KEY|CERT(?:IFICATE)?_?KEY)(?:$|_)|(?:^|_)(?:(?:PG|DB|REDIS|MYSQL|MONGO|SMTP|MAIL|FTP|SSH|ADMIN|USER|APP|ROOT|CLIENT)PASS|PASS)(?:$|_)|(?:^|_)AUTH(?:ORIZATION)?(?:$|_))/i;

const SENSITIVE_QUERY_KEYS = new Set([
  "password",
  "passwd",
  "pwd",
  "token",
  "secret",
  "auth",
  "api_key",
  "apikey",
  "access_token",
  "x-amz-signature",
  "signature",
  "sig",
]);

const PRIMARY_FUSE_QUERY_KEYS = new Set([
  "password",
  "passwd",
  "pwd",
  "token",
  "secret",
  "auth",
  "api_key",
  "apikey",
  "access_token",
]);

const URI_WITH_SCHEME_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/gi;
const CREDENTIAL_URI_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const SENSITIVE_QUERY_PARAM_PATTERN =
  /[?&](?:password|passwd|pwd|token|secret|auth|api[_-]?key|access[_-]?token|x-amz-signature|signature|sig)=[^&#\s]+/i;
const SENSITIVE_QUERY_PARAM_REPLACE_PATTERN =
  /([?&](?:password|passwd|pwd|token|secret|auth|api[_-]?key|access[_-]?token|x-amz-signature|signature|sig)=)[^&#\s"'`]+/gi;
const KV_PASSWORD_PATTERN = /(^|[\s;])(password|passwd|pwd)(\s*=\s*)(?:'[^']*'|"[^"]*"|[^\s;]+)/gi;
const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/i;
const PEM_PRIVATE_KEY_END_PATTERN = /-----END\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/i;
const PEM_PRIVATE_KEY_REPLACE_PATTERN =
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----[\s\S]*?(?:-----END\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----|$)/gi;
const ESC = String.fromCharCode(0x1b);

const BEARER_TOKEN_PATTERN = /\bbearer\s+[a-z0-9._~+/=-]{8,}/i;
const BEARER_TOKEN_REPLACE_PATTERN = /(\bbearer\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi;
const AUTH_HEADER_BASIC_PATTERN = /\bauthorization\s*[:=]\s*basic\s+[a-z0-9+/=]{4,}/i;
const AUTH_HEADER_PREFIX_PATTERN =
  /(\bauthorization\s*[:=]\s*)(["']?)([A-Za-z][A-Za-z0-9._-]{1,31})([ \t]+)/gi;
const BASIC_TOKEN_CANDIDATE_PATTERN = /\bbasic\s+([A-Za-z0-9+/]+={0,2})(?=$|[\s"'`,;)\]}])/gi;
const ALREADY_REDACTED_AUTH_SCHEME_PATTERN = /^(?:[A-Za-z][A-Za-z0-9._-]{1,31})\s+\[REDACTED\]$/i;

const KNOWN_SECRET_TOKEN_PREFIX_PATTERN =
  /(?:^|[\s"'`=:,;([{/<])(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})(?=$|[\s"'`,;)\]}/>?&#])/i;

const KNOWN_SECRET_TOKEN_REPLACE_PATTERN = new RegExp(
  `(^|[\\s"'\`=:,;([{|/<]|${ESC}\\[[0-9;]*m)(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,})(?=$|[\\s"'\`,;)\\]}|/>?&#]|${ESC}\\[)`,
  "g",
);

// Matches `KEY=VALUE`, `KEY="VALUE"`, `KEY='VALUE'`, `"KEY": "VALUE"`, `KEY: VALUE`
// for sensitive env/log key names while leaving non-sensitive keys and already-redacted
// `[REDACTED]` / `<Scheme> [REDACTED]` values untouched.
const SENSITIVE_KV_LINE_PATTERN = new RegExp(
  `(^|[\\s,;{([|]|${ESC}\\[[0-9;]*m)(["']?)([A-Za-z_][A-Za-z0-9_-]{1,63})\\2(\\s*[:=]\\s*)(?:"([^"\\r\\n]*)"|'([^'\\r\\n]*)'|(\\[REDACTED\\]|(?:[A-Za-z][A-Za-z0-9._-]{1,31})\\s+\\[REDACTED\\]|[^\\s,;'"\`\\)\\]}|${ESC}]+))`,
  "g",
);

const SENSITIVE_CLI_FLAG_NAMES = new Set([
  "--password",
  "--passwd",
  "--pass",
  "--token",
  "--api-key",
  "--apikey",
  "--secret",
  "--client-secret",
  "--access-token",
  "--auth",
  "--authorization",
  "--bearer",
  "--private-key",
]);

/**
 * Checks whether a CLI flag (`--flag` or `-flag`, flag name length >= 2 so
 * single-letter flags like `-p` for port are never falsely blocked) refers to
 * a sensitive credential option using `isSensitiveEnvKey()`.
 */
export function isSensitiveCliFlagName(rawFlag: string): boolean {
  if (!rawFlag.startsWith("-") || rawFlag.includes("=")) {
    return false;
  }
  const lower = rawFlag.toLowerCase();
  if (SENSITIVE_CLI_FLAG_NAMES.has(lower)) {
    return true;
  }
  const stripped = rawFlag.startsWith("--") ? rawFlag.slice(2) : rawFlag.slice(1);
  // Explicitly exclude single-letter short flags (e.g. `-p`, `-u`, `-e`, `-v`)
  if (stripped.length < 2 || stripped.startsWith("-")) {
    return false;
  }
  return isSensitiveEnvKey(stripped);
}

/**
 * Redacts a `user:password` credential pair (e.g. `curl -u admin:secret` or
 * `--user=admin:secret`) into `user:[REDACTED]` while leaving non-colon values
 * (like `python3 -u script.py`) untouched.
 */
function redactColonUserPassPair(value: string): {
  readonly value: string;
  readonly redacted: boolean;
} {
  const colonIdx = value.indexOf(":");
  if (colonIdx === -1) {
    return { value, redacted: false };
  }
  const user = value.slice(0, colonIdx);
  const pass = value.slice(colonIdx + 1);
  if (pass.length === 0 || pass === REDACTED_PLACEHOLDER || pass === "***") {
    return { value, redacted: false };
  }
  return {
    value: `${user}:${REDACTED_PLACEHOLDER}`,
    redacted: true,
  };
}

// Matches only CLI flag tokens (`--flag` or `-flag`, name length >= 2) followed
// by whitespace or `=`. Values are consumed ONLY when `isSensitiveCliFlagName(flag)`
// is true so unknown boolean flags (e.g. `--verbose --db-password Secret`) never
// swallow the following sensitive flag.
const CLI_FLAG_TOKEN_PATTERN = new RegExp(
  `(^|[\\s"'\`;|&(\\[{]|${ESC}\\[[0-9;]*m)(--?[A-Za-z][A-Za-z0-9_-]{1,63})(?=[ \\t=])`,
  "g",
);
const CLI_VALUE_DELIM_PATTERN = new RegExp(`[\\s,;'"\`\\)\\]}|&${ESC}]`);

// Matches `curl -u user:pass`, `--user user:pass`, `--user=user:pass`, `-uuser:pass`
// in strictly linear time (pre-colon classes exclude `:` to prevent ReDoS) and
// preserves `[REDACTED]` intact across repeated redaction rounds.
const CURL_USER_FLAG_PATTERN = new RegExp(
  `(^|[\\s"'\`;|&(\\[{]|${ESC}\\[[0-9;]*m)(-u|--user)(\\s+|=)(?:"([^"\\r\\n:]*:[^"\\r\\n]*)"|'([^'\\r\\n:]*:[^'\\r\\n]*)'|([^\\s,;'"\`\\)\\]}|&:${ESC}]*:(?:\\[REDACTED\\]|[^\\s,;'"\`\\)\\]}|&${ESC}]+)))`,
  "gi",
);

const CURL_ATTACHED_SHORT_USER_PATTERN = new RegExp(
  `(^|[\\s"'\`;|&(\\[{]|${ESC}\\[[0-9;]*m)(-u)([^\\s,;'"\`\\)\\]}|&:${ESC}]*):(\\[REDACTED\\]|[^\\s,;'"\`\\)\\]}|&${ESC}]+)`,
  "g",
);

const AUTH_SINGLE_TOKEN_STOP_PATTERN = new RegExp(`[\\s,;'"\`\\)\\]}|${ESC}]`);
const AUTH_KV_FIRST_PARAM_PATTERN = new RegExp(
  `^[A-Za-z0-9._-]+\\s*=\\s*(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;'"\`\\)\\]}|${ESC}]+)`,
);
const AUTH_KV_CONT_PARAM_PATTERN = new RegExp(
  `^(?:[ \\t]*,[ \\t]*|[ \\t]+)[A-Za-z0-9._-]+\\s*=\\s*(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;'"\`\\)\\]}|${ESC}]+)`,
);

/**
 * Redacts `Authorization: <scheme> <credentials>` headers across Bearer, Basic,
 * Token, Digest, AWS4-HMAC-SHA256, and any custom scheme while staying 100%
 * idempotent across repeated passes and avoiding O(n²) backtracking.
 */
function redactAuthorizationHeadersInLine(input: string): string {
  AUTH_HEADER_PREFIX_PATTERN.lastIndex = 0;
  let match = AUTH_HEADER_PREFIX_PATTERN.exec(input);
  if (match === null) {
    return input;
  }

  let out = "";
  let cursor = 0;

  while (match !== null) {
    const matchStart = match.index;
    if (matchStart < cursor) {
      match = AUTH_HEADER_PREFIX_PATTERN.exec(input);
      continue;
    }

    const prefix = match[1] ?? "";
    const quote = match[2] ?? "";
    const scheme = match[3] ?? "";
    const spaces = match[4] ?? " ";
    const credStart = matchStart + match[0].length;

    if (quote.length > 0) {
      // Quoted header value: scan to the matching closing quote on the same line.
      let endIdx = credStart;
      while (endIdx < input.length && input[endIdx] !== "\r" && input[endIdx] !== "\n") {
        if (input[endIdx] === "\\" && endIdx + 1 < input.length) {
          endIdx += 2;
          continue;
        }
        if (input[endIdx] === quote) {
          break;
        }
        endIdx += 1;
      }
      const credVal = input.slice(credStart, endIdx);
      const hasClosingQuote = endIdx < input.length && input[endIdx] === quote;
      const nextPos = hasClosingQuote ? endIdx + 1 : endIdx;

      if (credVal.length > 0 && credVal !== REDACTED_PLACEHOLDER && credVal !== "***") {
        out += input.slice(cursor, matchStart);
        out += `${prefix}${quote}${scheme}${spaces}${REDACTED_PLACEHOLDER}${hasClosingQuote ? quote : ""}`;
        cursor = nextPos;
      }
      AUTH_HEADER_PREFIX_PATTERN.lastIndex = nextPos;
      match = AUTH_HEADER_PREFIX_PATTERN.exec(input);
      continue;
    }

    // Unquoted header value: skip already-redacted `[REDACTED]` cleanly.
    if (
      input.startsWith(REDACTED_PLACEHOLDER, credStart) &&
      (credStart + REDACTED_PLACEHOLDER.length === input.length ||
        AUTH_SINGLE_TOKEN_STOP_PATTERN.test(input[credStart + REDACTED_PLACEHOLDER.length] ?? ""))
    ) {
      AUTH_HEADER_PREFIX_PATTERN.lastIndex = credStart + REDACTED_PLACEHOLDER.length;
      match = AUTH_HEADER_PREFIX_PATTERN.exec(input);
      continue;
    }

    const schemeLower = scheme.toLowerCase();
    let credEnd = credStart;

    if (schemeLower === "bearer" || schemeLower === "basic") {
      while (credEnd < input.length && !AUTH_SINGLE_TOKEN_STOP_PATTERN.test(input[credEnd] ?? "")) {
        credEnd += 1;
      }
    } else {
      // Structured or generic schemes (`Token`, `Digest`, `AWS4-HMAC-SHA256`, etc.):
      // consume first `key=val` parameter or single token, then any contiguous
      // comma/space-separated `key=val` parameters (stopping before `;`, `)`, `}`, `]`, `|`, ESC, EOL).
      const rest = input.slice(credStart);
      const firstKv = AUTH_KV_FIRST_PARAM_PATTERN.exec(rest);
      if (firstKv) {
        credEnd = credStart + firstKv[0].length;
        while (credEnd < input.length) {
          const nextKv = AUTH_KV_CONT_PARAM_PATTERN.exec(input.slice(credEnd));
          if (!nextKv) {
            break;
          }
          credEnd += nextKv[0].length;
        }
      } else {
        while (
          credEnd < input.length &&
          !AUTH_SINGLE_TOKEN_STOP_PATTERN.test(input[credEnd] ?? "")
        ) {
          credEnd += 1;
        }
      }
    }

    if (credEnd > credStart) {
      const credVal = input.slice(credStart, credEnd);
      if (credVal !== REDACTED_PLACEHOLDER && credVal !== "***") {
        out += input.slice(cursor, credStart);
        out += REDACTED_PLACEHOLDER;
        cursor = credEnd;
      }
      AUTH_HEADER_PREFIX_PATTERN.lastIndex = credEnd;
    }

    match = AUTH_HEADER_PREFIX_PATTERN.exec(input);
  }

  if (cursor === 0) {
    return input;
  }
  return out + input.slice(cursor);
}

/**
 * Scans CLI flags linearly and consumes/redacts the following value ONLY when
 * `isSensitiveCliFlagName(flag)` is true, preventing boolean flags such as
 * `--verbose`, `--silent`, or `--dry-run` from swallowing adjacent secret flags.
 */
function redactSensitiveCliFlagsInLine(input: string): string {
  CLI_FLAG_TOKEN_PATTERN.lastIndex = 0;
  let match = CLI_FLAG_TOKEN_PATTERN.exec(input);
  if (match === null) {
    return input;
  }

  let out = "";
  let cursor = 0;

  while (match !== null) {
    const matchStart = match.index;
    const flag = match[2] ?? "";
    const afterFlag = matchStart + match[0].length;

    if (matchStart < cursor || !isSensitiveCliFlagName(flag)) {
      match = CLI_FLAG_TOKEN_PATTERN.exec(input);
      continue;
    }

    let valStart = afterFlag;
    if (input[valStart] === "=") {
      valStart += 1;
    } else {
      while (valStart < input.length && (input[valStart] === " " || input[valStart] === "\t")) {
        valStart += 1;
      }
    }

    if (valStart >= input.length || input[valStart] === "\r" || input[valStart] === "\n") {
      match = CLI_FLAG_TOKEN_PATTERN.exec(input);
      continue;
    }

    const firstChar = input[valStart];
    if (firstChar === '"' || firstChar === "'") {
      let endQuote = valStart + 1;
      while (endQuote < input.length && input[endQuote] !== "\r" && input[endQuote] !== "\n") {
        if (input[endQuote] === firstChar) {
          break;
        }
        endQuote += 1;
      }
      if (endQuote < input.length && input[endQuote] === firstChar) {
        const inner = input.slice(valStart + 1, endQuote);
        if (inner.length > 0 && inner !== REDACTED_PLACEHOLDER && inner !== "***") {
          out += input.slice(cursor, valStart + 1);
          out += REDACTED_PLACEHOLDER;
          cursor = endQuote;
        }
        CLI_FLAG_TOKEN_PATTERN.lastIndex = endQuote + 1;
      }
      match = CLI_FLAG_TOKEN_PATTERN.exec(input);
      continue;
    }

    // Bare token: skip already-redacted `[REDACTED]` or `***` so 2nd pass is 100% idempotent.
    if (
      input.startsWith(REDACTED_PLACEHOLDER, valStart) &&
      (valStart + REDACTED_PLACEHOLDER.length === input.length ||
        CLI_VALUE_DELIM_PATTERN.test(input[valStart + REDACTED_PLACEHOLDER.length] ?? ""))
    ) {
      CLI_FLAG_TOKEN_PATTERN.lastIndex = valStart + REDACTED_PLACEHOLDER.length;
      match = CLI_FLAG_TOKEN_PATTERN.exec(input);
      continue;
    }
    if (
      input.startsWith("***", valStart) &&
      (valStart + 3 === input.length || CLI_VALUE_DELIM_PATTERN.test(input[valStart + 3] ?? ""))
    ) {
      CLI_FLAG_TOKEN_PATTERN.lastIndex = valStart + 3;
      match = CLI_FLAG_TOKEN_PATTERN.exec(input);
      continue;
    }

    let valEnd = valStart;
    while (valEnd < input.length && !CLI_VALUE_DELIM_PATTERN.test(input[valEnd] ?? "")) {
      valEnd += 1;
    }

    if (valEnd > valStart) {
      out += input.slice(cursor, valStart);
      out += REDACTED_PLACEHOLDER;
      cursor = valEnd;
      CLI_FLAG_TOKEN_PATTERN.lastIndex = valEnd;
    }

    match = CLI_FLAG_TOKEN_PATTERN.exec(input);
  }

  if (cursor === 0) {
    return input;
  }
  return out + input.slice(cursor);
}

function normalizeKeyForSensitivityCheck(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function isSensitiveEnvKey(key: string): boolean {
  const normalized = normalizeKeyForSensitivityCheck(key);
  if (normalized.length === 0) {
    return false;
  }
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

function isCanonicalBase64BasicCredential(token: string): boolean {
  if (token.length < 4 || token.length % 4 === 1) {
    return false;
  }
  const normalized = token.replace(/=+$/, "");
  const padded =
    token.length % 4 === 0 ? token : token.padEnd(token.length + (4 - (token.length % 4)), "=");
  const decoded = Buffer.from(padded, "base64");
  if (decoded.length === 0) {
    return false;
  }
  if (decoded.toString("base64").replace(/=+$/, "") !== normalized) {
    return false;
  }
  const text = decoded.toString("utf8");
  if (!text.includes(":") || text.includes("\uFFFD")) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function containsBasicAuthSecret(value: string): boolean {
  if (AUTH_HEADER_BASIC_PATTERN.test(value)) {
    return true;
  }
  BASIC_TOKEN_CANDIDATE_PATTERN.lastIndex = 0;
  let match = BASIC_TOKEN_CANDIDATE_PATTERN.exec(value);
  while (match !== null) {
    const candidate = match[1];
    if (candidate && (isCanonicalBase64BasicCredential(candidate) || candidate.length >= 12)) {
      return true;
    }
    match = BASIC_TOKEN_CANDIDATE_PATTERN.exec(value);
  }
  return false;
}

/**
 * Redacts userinfo credentials in a URI to `scheme://***:***@host/...` and
 * masks sensitive query parameters (`password`, `token`, `secret`, `api_key`, etc.).
 */
export function redactUriCredentials(rawUri: string): string {
  try {
    const parsed = new URL(rawUri);
    let mutated = false;
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
      mutated = true;
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "***");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUri;
  } catch {
    return rawUri
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***:***@")
      .replace(SENSITIVE_QUERY_PARAM_REPLACE_PATTERN, "$1***");
  }
}

/**
 * Strips any userinfo (`user:pass@`) and masks sensitive query parameters from
 * a URL string so primary-fuse diagnostics never leak plaintext credentials.
 */
export function sanitizeUrlCredentials(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (PRIMARY_FUSE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "***");
      }
    }
    return parsed.toString();
  } catch {
    return raw.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***@");
  }
}

/**
 * Redacts credentials from any URIs, sensitive query parameters, bearer/basic
 * tokens, API keys, or sensitive KV pairs embedded inside arbitrary diagnostic
 * strings or error messages.
 */
function hasCredentialUri(value: string): boolean {
  return value.includes("://") && CREDENTIAL_URI_PATTERN.test(value);
}

export function sanitizeDiagnosticText(text: string): string {
  const scrubbedUrls = text.includes("://")
    ? text.replace(URI_WITH_SCHEME_PATTERN, (match) => sanitizeUrlCredentials(match))
    : text;
  const scrubbedQuery = scrubbedUrls.replace(
    /([?&](?:password|passwd|pwd|token|secret|auth|api[_-]?key|access[_-]?token|x-amz-signature|signature|sig)=)[^&#\s"'`]+/gi,
    "$1***",
  );
  return redactNonUriSecretsInLine(scrubbedQuery);
}

function redactNonUriSecretsInLine(input: string): string {
  let out = input;

  if (PEM_PRIVATE_KEY_PATTERN.test(out)) {
    out = out.replace(PEM_PRIVATE_KEY_REPLACE_PATTERN, REDACTED_PLACEHOLDER);
  }

  out = redactAuthorizationHeadersInLine(out);
  out = out.replace(BEARER_TOKEN_REPLACE_PATTERN, `$1${REDACTED_PLACEHOLDER}`);

  out = out.replace(BASIC_TOKEN_CANDIDATE_PATTERN, (full, candidate: string) => {
    if (
      candidate &&
      candidate !== REDACTED_PLACEHOLDER &&
      (isCanonicalBase64BasicCredential(candidate) || candidate.length >= 12)
    ) {
      const prefixLen = full.length - candidate.length;
      return `${full.slice(0, prefixLen)}${REDACTED_PLACEHOLDER}`;
    }
    return full;
  });

  out = out.replace(KNOWN_SECRET_TOKEN_REPLACE_PATTERN, `$1${REDACTED_PLACEHOLDER}`);

  out = out.replace(
    CURL_USER_FLAG_PATTERN,
    (
      full,
      lead: string,
      flag: string,
      sep: string,
      dblVal: string | undefined,
      sglVal: string | undefined,
      bareVal: string | undefined,
    ) => {
      const rawVal = dblVal ?? sglVal ?? bareVal ?? "";
      const res = redactColonUserPassPair(rawVal);
      if (!res.redacted) {
        return full;
      }
      if (dblVal !== undefined) {
        return `${lead}${flag}${sep}"${res.value}"`;
      }
      if (sglVal !== undefined) {
        return `${lead}${flag}${sep}'${res.value}'`;
      }
      return `${lead}${flag}${sep}${res.value}`;
    },
  );

  out = out.replace(
    CURL_ATTACHED_SHORT_USER_PATTERN,
    (full, lead: string, flag: string, user: string, pass: string) => {
      if (pass === REDACTED_PLACEHOLDER || pass === "***") {
        return full;
      }
      return `${lead}${flag}${user}:${REDACTED_PLACEHOLDER}`;
    },
  );

  out = redactSensitiveCliFlagsInLine(out);

  out = out.replace(
    SENSITIVE_KV_LINE_PATTERN,
    (
      full,
      lead: string,
      quote: string,
      key: string,
      sep: string,
      dblVal: string | undefined,
      sglVal: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (!isSensitiveEnvKey(key)) {
        return full;
      }
      const rawVal = dblVal ?? sglVal ?? bareVal ?? "";
      if (
        rawVal.length === 0 ||
        rawVal === REDACTED_PLACEHOLDER ||
        rawVal === "***" ||
        ALREADY_REDACTED_AUTH_SCHEME_PATTERN.test(rawVal)
      ) {
        return full;
      }
      if (dblVal !== undefined) {
        return `${lead}${quote}${key}${quote}${sep}"${REDACTED_PLACEHOLDER}"`;
      }
      if (sglVal !== undefined) {
        return `${lead}${quote}${key}${quote}${sep}'${REDACTED_PLACEHOLDER}'`;
      }
      return `${lead}${quote}${key}${quote}${sep}${REDACTED_PLACEHOLDER}`;
    },
  );

  KV_PASSWORD_PATTERN.lastIndex = 0;
  if (KV_PASSWORD_PATTERN.test(out)) {
    KV_PASSWORD_PATTERN.lastIndex = 0;
    out = out.replace(KV_PASSWORD_PATTERN, "$1$2$3***");
  }

  return out;
}

/**
 * Redacts all known credentials from a single log/text line while preserving
 * non-sensitive text and ANSI SGR color sequences for human readability.
 */
export function redactTextLine(line: string): string {
  if (line.length === 0) {
    return line;
  }

  let out = line;

  if (hasCredentialUri(out) || SENSITIVE_QUERY_PARAM_PATTERN.test(out)) {
    if (out.includes("://")) {
      out = out.replace(URI_WITH_SCHEME_PATTERN, (match) => redactUriCredentials(match));
    }
    out = out.replace(SENSITIVE_QUERY_PARAM_REPLACE_PATTERN, "$1***");
  }

  out = redactNonUriSecretsInLine(out);
  return out;
}

interface PemRedactionState {
  inPemPrivateKey: boolean;
  pemLinesRemaining: number;
}

function redactLineWithPemState(
  rawLine: string,
  state: PemRedactionState,
  maxPemLines: number,
): string {
  if (state.inPemPrivateKey) {
    state.pemLinesRemaining -= 1;
    if (PEM_PRIVATE_KEY_END_PATTERN.test(rawLine) || state.pemLinesRemaining <= 0) {
      state.inPemPrivateKey = false;
      state.pemLinesRemaining = 0;
    }
    return REDACTED_PLACEHOLDER;
  }

  if (PEM_PRIVATE_KEY_PATTERN.test(rawLine)) {
    if (!PEM_PRIVATE_KEY_END_PATTERN.test(rawLine)) {
      state.inPemPrivateKey = true;
      // The BEGIN line counts as line 1 of the bounded block.
      state.pemLinesRemaining = Math.max(0, maxPemLines - 1);
      if (state.pemLinesRemaining === 0) {
        state.inPemPrivateKey = false;
      }
    }
    return redactTextLine(rawLine);
  }

  return redactTextLine(rawLine);
}

/**
 * Redacts credentials across a multi-line string, preserving original newline
 * delimiters (`\n` / `\r\n`) and safely redacting multi-line PEM private key
 * bodies using a bounded state machine (default max 200 lines per unclosed block).
 */
export function redactText(text: string, options: { readonly maxPemLines?: number } = {}): string {
  if (text.length === 0) {
    return text;
  }
  const maxPemLines = Math.max(1, options.maxPemLines ?? DEFAULT_MAX_PEM_REDACTION_LINES);
  const state: PemRedactionState = { inPemPrivateKey: false, pemLinesRemaining: 0 };
  return text
    .split(/(\r?\n)/)
    .map((segment, index) =>
      index % 2 === 1 ? segment : redactLineWithPemState(segment, state, maxPemLines),
    )
    .join("");
}

/**
 * Streaming line-buffered redactor that splits incoming UTF-8 chunks on `\n`
 * (using `StringDecoder("utf8")` to preserve multi-byte characters split across
 * Buffer chunks), redacts every complete line and multi-line PEM private key
 * block (bounded to `maxPemLines`), and flushes any trailing bytes on `flush()`.
 */
export interface RedactingLineSplitter {
  push(chunk: string | Buffer): void;
  flush(): void;
}

export function createRedactingLineSplitter(
  onLine: (redactedLineWithNewline: string) => void,
  options: { readonly maxBufferedChars?: number; readonly maxPemLines?: number } = {},
): RedactingLineSplitter {
  const maxBufferedChars = Math.max(1024, options.maxBufferedChars ?? 64 * 1024);
  const maxPemLines = Math.max(1, options.maxPemLines ?? DEFAULT_MAX_PEM_REDACTION_LINES);
  const decoder = new StringDecoder("utf8");
  const pemState: PemRedactionState = { inPemPrivateKey: false, pemLinesRemaining: 0 };
  let buffer = "";

  const emitRawLine = (rawLine: string, suffix: string): void => {
    onLine(`${redactLineWithPemState(rawLine, pemState, maxPemLines)}${suffix}`);
  };

  const drainCompleteLines = (): void => {
    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const hasCr = newlineIdx > 0 && buffer.charCodeAt(newlineIdx - 1) === 0x0d;
      const rawLine = hasCr ? buffer.slice(0, newlineIdx - 1) : buffer.slice(0, newlineIdx);
      const suffix = hasCr ? "\r\n" : "\n";
      buffer = buffer.slice(newlineIdx + 1);
      emitRawLine(rawLine, suffix);
      newlineIdx = buffer.indexOf("\n");
    }

    if (buffer.length > maxBufferedChars) {
      const overflow = buffer;
      buffer = "";
      emitRawLine(overflow, "");
    }
  };

  return {
    push(chunk: string | Buffer): void {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (text.length === 0) {
        return;
      }
      buffer += text;
      drainCompleteLines();
    },
    flush(): void {
      const tail = decoder.end();
      if (tail.length > 0) {
        buffer += tail;
        drainCompleteLines();
      }
      if (buffer.length > 0) {
        const remaining = buffer;
        buffer = "";
        emitRawLine(remaining, "");
      }
    },
  };
}

/**
 * Strictly redacts a single environment variable value:
 * - Any non-empty value under a sensitive key name -> `"[REDACTED]"` (no URI exemption)
 * - PEM private keys, HTTP Basic/Bearer credentials, and known API token prefixes -> `"[REDACTED]"`
 * - Credential-bearing URIs & sensitive query params -> `scheme://***:***@host/...` / `param=***`
 * - libpq / ODBC key-value connection string passwords -> `password=***`
 */
export function redactEnvValue(
  key: string,
  value: string,
): { readonly value: string; readonly redacted: boolean } {
  if (isSensitiveEnvKey(key)) {
    if (value.length === 0) {
      return { value: "", redacted: false };
    }
    return { value: REDACTED_PLACEHOLDER, redacted: true };
  }

  if (
    PEM_PRIVATE_KEY_PATTERN.test(value) ||
    BEARER_TOKEN_PATTERN.test(value) ||
    containsBasicAuthSecret(value) ||
    KNOWN_SECRET_TOKEN_PREFIX_PATTERN.test(value)
  ) {
    return { value: REDACTED_PLACEHOLDER, redacted: true };
  }

  let scrubbed = value;

  if (hasCredentialUri(scrubbed) || SENSITIVE_QUERY_PARAM_PATTERN.test(scrubbed)) {
    if (scrubbed.includes("://")) {
      scrubbed = scrubbed.replace(URI_WITH_SCHEME_PATTERN, (match) => redactUriCredentials(match));
    }
    scrubbed = scrubbed.replace(SENSITIVE_QUERY_PARAM_REPLACE_PATTERN, "$1***");
  }

  KV_PASSWORD_PATTERN.lastIndex = 0;
  if (KV_PASSWORD_PATTERN.test(scrubbed)) {
    KV_PASSWORD_PATTERN.lastIndex = 0;
    scrubbed = scrubbed.replace(KV_PASSWORD_PATTERN, "$1$2$3***");
  }

  return { value: scrubbed, redacted: scrubbed !== value };
}

export function redactEnvMap(vars: Readonly<Record<string, string>>): {
  readonly env: Record<string, string>;
  readonly redactedKeys: readonly string[];
} {
  const env: Record<string, string> = {};
  const redactedKeys: string[] = [];

  for (const key of Object.keys(vars).sort((a, b) => a.localeCompare(b))) {
    const raw = vars[key] ?? "";
    const res = redactEnvValue(key, raw);
    env[key] = res.value;
    if (res.redacted) {
      redactedKeys.push(key);
    }
  }

  return { env, redactedKeys };
}

/**
 * Formats and redacts a command and argument list for safe storage in process
 * ledgers and CLI/UI display, scrubbing sensitive flag values, env assignments,
 * URL credentials, and API tokens.
 */
export function redactCommandDisplay(command: string, args: readonly string[]): string {
  const parts: string[] = [redactTextLine(command)];
  let redactNextArg: "secret" | "userpass" | null = null;

  for (const arg of args) {
    if (redactNextArg === "secret") {
      parts.push(REDACTED_PLACEHOLDER);
      redactNextArg = null;
      continue;
    }
    if (redactNextArg === "userpass") {
      const pair = redactColonUserPassPair(arg);
      parts.push(pair.redacted ? pair.value : redactTextLine(arg));
      redactNextArg = null;
      continue;
    }

    const lower = arg.toLowerCase();
    if (lower === "-u" || lower === "--user") {
      parts.push(arg);
      redactNextArg = "userpass";
      continue;
    }
    if (arg.startsWith("-u") && arg.length > 2 && arg.includes(":")) {
      const pair = redactColonUserPassPair(arg.slice(2));
      parts.push(pair.redacted ? `-u${pair.value}` : redactTextLine(arg));
      continue;
    }

    if (isSensitiveCliFlagName(arg)) {
      parts.push(arg);
      redactNextArg = "secret";
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const lhs = arg.slice(0, eqIdx);
      const rhs = arg.slice(eqIdx + 1);
      if (lhs.toLowerCase() === "--user" || lhs.toLowerCase() === "-u") {
        const pair = redactColonUserPassPair(rhs);
        if (pair.redacted) {
          parts.push(`${lhs}=${pair.value}`);
          continue;
        }
      }
      const strippedLhs = lhs.replace(/^-+/, "");
      if (isSensitiveEnvKey(strippedLhs) && rhs.length > 0) {
        parts.push(`${lhs}=${REDACTED_PLACEHOLDER}`);
        continue;
      }
    }

    parts.push(redactTextLine(arg));
  }

  return parts.join(" ");
}

/**
 * Detects whether a command + argument vector contains inline credentials,
 * sensitive CLI flags (`--password`, `-password`, `--db-password`, `--token`,
 * `-token`, `--api-key`, `--jwt-secret`, etc.), `curl -u`/`--user` `user:pass`
 * credentials, sensitive `KEY=VALUE` pairs, credential-bearing URIs,
 * Authorization headers, known API token prefixes, or PEM private keys.
 *
 * Used by process ledger persistence to ensure processes launched with inline
 * secrets are marked `restartable: false` and NEVER persist `restart_spec`
 * in plaintext on disk.
 */
export function hasInlineSecretInCommandArgs(command: string, args: readonly string[]): boolean {
  const tokens = [command, ...args];
  const rawJoined = tokens.join(" ");

  if (redactCommandDisplay(command, args) !== rawJoined) {
    return true;
  }

  if (redactTextLine(rawJoined) !== rawJoined) {
    return true;
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    const lower = arg.toLowerCase();

    if (lower === "-u" || lower === "--user") {
      const next = args[i + 1] ?? "";
      if (redactColonUserPassPair(next).redacted) {
        return true;
      }
      continue;
    }
    if (arg.startsWith("-u") && arg.length > 2 && redactColonUserPassPair(arg.slice(2)).redacted) {
      return true;
    }

    if (isSensitiveCliFlagName(arg)) {
      return true;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const lhs = arg.slice(0, eqIdx);
      const rhs = arg.slice(eqIdx + 1);
      if (
        (lhs.toLowerCase() === "--user" || lhs.toLowerCase() === "-u") &&
        redactColonUserPassPair(rhs).redacted
      ) {
        return true;
      }
      const strippedLhs = lhs.replace(/^-+/, "");
      if (isSensitiveEnvKey(strippedLhs) && rhs.length > 0) {
        return true;
      }
    }

    if (redactEnvValue("VALUE", arg).redacted) {
      return true;
    }
  }

  if (redactEnvValue("VALUE", command).redacted) {
    return true;
  }

  return false;
}
