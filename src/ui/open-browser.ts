import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CliError } from "../cli/output.js";
import { hasControlChars, stripDirectiveEnv } from "../utils/terminal.js";

const execFileAsync = promisify(execFile);

export const SAFE_CONTROL_TOWER_URL_PATTERN =
  /^https?:\/\/(wtlane\.localhost|127\.0\.0\.1|localhost)(:\d{1,5})?\/$/;

const SAFE_LOCAL_PATH_PATTERN = /^(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?$/;
const SAFE_DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface LocalLaneUrlValidationOptions {
  readonly allowedDomains?: readonly string[];
}

export type BrowserExecFileFn = (
  file: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly timeout: number },
) => Promise<void>;

export interface OpenBrowserOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly execFileFn?: BrowserExecFileFn;
}

export interface OpenBrowserResult {
  readonly opened: boolean;
  readonly command?: "open" | "xdg-open";
  readonly reason?: string;
}

export class UiUrlSecurityError extends CliError {
  readonly url: string;

  constructor(url: string, message?: string) {
    super(
      "INVALID_UI_URL",
      message ??
        `Refusing to open disallowed Control Tower URL ${JSON.stringify(url)}: must match ${SAFE_CONTROL_TOWER_URL_PATTERN.toString()} with a valid TCP port (1-65535)`,
      { details: { url } },
    );
    this.name = "UiUrlSecurityError";
    this.url = url;
  }
}

/**
 * Strictly validates that `url` is a local Control Tower root URL matching
 * `/^https?:\/\/(wtlane\.localhost|127\.0\.0\.1|localhost)(:\d{1,5})?\/$/`
 * with a valid TCP port (1..65535) when specified.
 */
export function isSafeControlTowerUrl(url: string): boolean {
  if (typeof url !== "string") {
    return false;
  }
  const match = SAFE_CONTROL_TOWER_URL_PATTERN.exec(url);
  if (!match) {
    return false;
  }
  const portSegment = match[2];
  if (portSegment !== undefined) {
    const rawPort = portSegment.slice(1);
    if (rawPort.startsWith("0")) {
      return false;
    }
    const port = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }
  return true;
}

export function assertSafeControlTowerUrl(url: string): string {
  if (!isSafeControlTowerUrl(url)) {
    throw new UiUrlSecurityError(url);
  }
  return url;
}

function isValidDnsHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) {
    return false;
  }
  return hostname.split(".").every((label) => SAFE_DNS_LABEL_PATTERN.test(label));
}

/**
 * Validates a local lane preview URL (`http(s)://*.localhost[:port][/path]`,
 * loopback `127.0.0.1`/`localhost`, or custom configured `[proxy].domain`)
 * before handing it to OS browser launchers via `execFile`.
 */
export function isSafeLocalLaneUrl(
  url: string,
  options: LocalLaneUrlValidationOptions = {},
): boolean {
  if (typeof url !== "string" || url.length === 0 || hasControlChars(url)) {
    return false;
  }
  if (/[\s"'`<>\\]/.test(url)) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  const domains = new Set<string>(["localhost"]);
  for (const d of options.allowedDomains ?? []) {
    const norm = d
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, "");
    if (norm.length > 0 && isValidDnsHostname(norm)) {
      domains.add(norm);
    }
  }

  let hostAllowed = hostname === "127.0.0.1" || hostname === "localhost";
  if (!hostAllowed && isValidDnsHostname(hostname)) {
    for (const domain of domains) {
      if (hostname === domain || hostname.endsWith(`.${domain}`)) {
        hostAllowed = true;
        break;
      }
    }
  }
  if (!hostAllowed) {
    return false;
  }

  if (parsed.port !== "") {
    if (!/^[1-9]\d{0,4}$/.test(parsed.port)) {
      return false;
    }
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }

  const pathPart = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  return SAFE_LOCAL_PATH_PATTERN.test(pathPart);
}

export function assertSafeLocalLaneUrl(
  url: string,
  options: LocalLaneUrlValidationOptions = {},
): string {
  if (!isSafeLocalLaneUrl(url, options)) {
    throw new UiUrlSecurityError(
      url,
      `Refusing to open disallowed local lane URL ${JSON.stringify(url)}: must be an http(s)://*.localhost (or configured proxy domain) or loopback URL with a valid TCP port`,
    );
  }
  return url;
}

async function defaultBrowserExecFile(
  file: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly timeout: number },
): Promise<void> {
  await execFileAsync(file, [...args], {
    env: stripDirectiveEnv(options.env),
    timeout: options.timeout,
    windowsHide: true,
  });
}

/**
 * Safely opens a strictly whitelisted Control Tower URL in the user's browser
 * using `execFile` directly (zero shell invocation):
 * - macOS (`darwin`): `open <url>`
 * - Linux (`linux`): `xdg-open <url>` ONLY when `DISPLAY` or `WAYLAND_DISPLAY`
 *   is set; headless / SSH environments skip cleanly and return `{ opened: false }`.
 */
export async function openBrowserSafely(
  url: string,
  options: OpenBrowserOptions = {},
): Promise<OpenBrowserResult> {
  const safeUrl = assertSafeControlTowerUrl(url);
  return openValidatedUrl(safeUrl, options);
}

export async function openLocalLaneUrlSafely(
  url: string,
  options: OpenBrowserOptions & LocalLaneUrlValidationOptions = {},
): Promise<OpenBrowserResult> {
  const safeUrl = assertSafeLocalLaneUrl(url, { allowedDomains: options.allowedDomains });
  return openValidatedUrl(safeUrl, options);
}

async function openValidatedUrl(
  safeUrl: string,
  options: OpenBrowserOptions = {},
): Promise<OpenBrowserResult> {
  const platform = options.platform ?? process.platform;
  const env = stripDirectiveEnv(options.env ?? process.env);
  const timeoutMs = options.timeoutMs ?? 3_000;
  const execFn = options.execFileFn ?? defaultBrowserExecFile;

  let command: "open" | "xdg-open";
  if (platform === "darwin") {
    command = "open";
  } else if (platform === "linux") {
    const hasDisplay = Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
    if (!hasDisplay) {
      return { opened: false, reason: "headless" };
    }
    command = "xdg-open";
  } else {
    return { opened: false, reason: "unsupported_platform" };
  }

  try {
    await execFn(command, [safeUrl], { env, timeout: timeoutMs });
    return { opened: true, command };
  } catch {
    return { opened: false, command, reason: "spawn_failed" };
  }
}
