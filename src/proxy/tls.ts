import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_PROXY_TLS_MODE, type ProxyTlsMode } from "../config/constants.js";
import type { ProxyConfig } from "../config/schema.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import { ensureProxyCertsDir } from "../utils/xdg.js";
import { ProxyError } from "./errors.js";

const execFileAsync = promisify(execFile);

export const MKCERT_CERT_FILENAME = "localhost.pem" as const;
export const MKCERT_KEY_FILENAME = "localhost-key.pem" as const;
export const MKCERT_HOSTS = ["localhost", "*.localhost", "wtlane.localhost"] as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control chars and NUL bytes
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export interface LoadedTlsCredentials {
  readonly mode: Exclude<ProxyTlsMode, "off">;
  readonly certPath: string;
  readonly keyPath: string;
  readonly cert: Buffer;
  readonly key: Buffer;
}

export interface MkcertExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type MkcertRunner = (
  binary: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number },
) => Promise<MkcertExecResult>;

export interface EnsureMkcertOptions {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mkcertRunner?: MkcertRunner;
  readonly locateMkcert?: (env?: NodeJS.ProcessEnv) => Promise<string | null>;
  readonly forceRegenerate?: boolean;
}

export interface LoadCustomTlsOptions {
  readonly tlsCert?: string;
  readonly tlsKey?: string;
  readonly cwd?: string;
}

export interface ResolveProxyTlsOptions {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly mkcertRunner?: MkcertRunner;
  readonly locateMkcert?: (env?: NodeJS.ProcessEnv) => Promise<string | null>;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function resolveProxyTlsMode(config?: Pick<ProxyConfig, "tls">): ProxyTlsMode {
  return config?.tls ?? DEFAULT_PROXY_TLS_MODE;
}

async function defaultMkcertRunner(
  binary: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): Promise<MkcertExecResult> {
  try {
    const res = await execFileAsync(binary, [...args], {
      ...(options.env ? { env: options.env } : {}),
      encoding: "utf8",
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { exitCode: 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  } catch (error) {
    const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : (err.message ?? String(error)),
    };
  }
}

export async function locateMkcertBinary(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue.trim()) {
    return null;
  }
  const dirs = pathValue.split(path.delimiter).filter((d) => d.length > 0);
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter((e) => e.length > 0)
      : [""];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `mkcert${ext}`);
      try {
        const info = await stat(candidate);
        if (!info.isFile()) {
          continue;
        }
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Keep searching PATH.
      }
    }
  }
  return null;
}

async function assertRegularFileInsideDir(
  filePath: string,
  parentRealDir: string,
  label: string,
): Promise<boolean> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new ProxyError(
        "PROXY_TLS_INVALID_CERT",
        `Refusing to use ${label} "${filePath}": path is a symbolic link`,
        { backend: "builtin" },
      );
    }
    if (!info.isFile()) {
      throw new ProxyError(
        "PROXY_TLS_INVALID_CERT",
        `Refusing to use ${label} "${filePath}": path is not a regular file`,
        { backend: "builtin" },
      );
    }
    const realFile = await realpath(filePath);
    if (path.dirname(realFile) !== parentRealDir) {
      throw new ProxyError(
        "PROXY_TLS_INVALID_CERT",
        `Refusing to use ${label} "${filePath}": resolved path escapes "${parentRealDir}"`,
        { backend: "builtin" },
      );
    }
    return true;
  } catch (error) {
    if (error instanceof ProxyError) {
      throw error;
    }
    if (isErrnoException(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function assertPemBuffer(buf: Buffer, label: string, filePath: string): void {
  const text = buf.toString("utf8");
  if (!text.includes("-----BEGIN ")) {
    throw new ProxyError(
      "PROXY_TLS_INVALID_CERT",
      `Invalid ${label} at "${filePath}": expected PEM-encoded content ("-----BEGIN ...")`,
      { backend: "builtin" },
    );
  }
}

/**
 * Generates (or reuses) local TLS credentials for `localhost`, `*.localhost`,
 * and `wtlane.localhost` inside `$WTLANE_STATE_DIR/certs/` (`0o700` dir,
 * `0o600` key) using the host's installed `mkcert` binary.
 * Strictly NEVER creates or installs a custom OS Root CA.
 */
export async function ensureMkcertCredentials(
  options: EnsureMkcertOptions,
): Promise<LoadedTlsCredentials> {
  const env = options.env ?? process.env;
  const certsDir = await ensureProxyCertsDir({ stateDir: options.stateDir, env });
  const certPath = path.join(certsDir, MKCERT_CERT_FILENAME);
  const keyPath = path.join(certsDir, MKCERT_KEY_FILENAME);

  const [certExists, keyExists] = await Promise.all([
    assertRegularFileInsideDir(certPath, certsDir, "TLS certificate"),
    assertRegularFileInsideDir(keyPath, certsDir, "TLS private key"),
  ]);

  if (!certExists || !keyExists || options.forceRegenerate) {
    const locateFn = options.locateMkcert ?? locateMkcertBinary;
    const mkcertBin = await locateFn(env);
    if (!mkcertBin) {
      throw new ProxyError(
        "PROXY_TLS_MKCERT_MISSING",
        'mkcert was not found in PATH. Install mkcert first (macOS: "brew install mkcert && mkcert -install"; Linux: see https://github.com/FiloSottile/mkcert) or switch to [proxy].tls = "custom" with tls_cert and tls_key.',
        { backend: "builtin" },
      );
    }

    const runner = options.mkcertRunner ?? defaultMkcertRunner;
    const args = ["-cert-file", certPath, "-key-file", keyPath, ...MKCERT_HOSTS];
    const result = await runner(mkcertBin, args, { env });
    if (result.exitCode !== 0) {
      const detail = sanitizeDiagnosticText((result.stderr || result.stdout).trim());
      throw new ProxyError(
        "PROXY_TLS_ERROR",
        `mkcert failed to generate local TLS certificate (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
        { backend: "builtin" },
      );
    }

    const [createdCert, createdKey] = await Promise.all([
      assertRegularFileInsideDir(certPath, certsDir, "TLS certificate"),
      assertRegularFileInsideDir(keyPath, certsDir, "TLS private key"),
    ]);
    if (!createdCert || !createdKey) {
      throw new ProxyError(
        "PROXY_TLS_ERROR",
        `mkcert exited cleanly but did not create expected certificate files in "${certsDir}"`,
        { backend: "builtin" },
      );
    }
  }

  await chmod(keyPath, 0o600);
  await chmod(certPath, 0o644);

  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  assertPemBuffer(cert, "TLS certificate", certPath);
  assertPemBuffer(key, "TLS private key", keyPath);

  return {
    mode: "mkcert",
    certPath,
    keyPath,
    cert,
    key,
  };
}

/**
 * Validates and loads user-provided custom TLS certificate & key files.
 */
export async function loadCustomTlsCredentials(
  options: LoadCustomTlsOptions,
): Promise<LoadedTlsCredentials> {
  const rawCert = options.tlsCert?.trim() ?? "";
  const rawKey = options.tlsKey?.trim() ?? "";
  if (!rawCert || !rawKey) {
    throw new ProxyError(
      "PROXY_TLS_INVALID_CERT",
      'Both [proxy].tls_cert and [proxy].tls_key are required when [proxy].tls = "custom".',
      { backend: "builtin" },
    );
  }
  if (CONTROL_CHAR_PATTERN.test(rawCert) || CONTROL_CHAR_PATTERN.test(rawKey)) {
    throw new ProxyError(
      "PROXY_TLS_INVALID_CERT",
      "TLS certificate or key path contains NUL or ASCII control characters.",
      { backend: "builtin" },
    );
  }

  const baseDir = path.resolve(options.cwd ?? process.cwd());
  const resolvedCert = path.resolve(baseDir, rawCert);
  const resolvedKey = path.resolve(baseDir, rawKey);

  const readValidatedFile = async (
    filePath: string,
    label: string,
  ): Promise<{ path: string; buf: Buffer }> => {
    try {
      const real = await realpath(filePath);
      const info = await stat(real);
      if (!info.isFile()) {
        throw new ProxyError(
          "PROXY_TLS_INVALID_CERT",
          `Custom ${label} "${filePath}" is not a regular file.`,
          { backend: "builtin" },
        );
      }
      await access(real, fsConstants.R_OK);
      const buf = await readFile(real);
      assertPemBuffer(buf, label, real);
      return { path: real, buf };
    } catch (error) {
      if (error instanceof ProxyError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new ProxyError(
        "PROXY_TLS_INVALID_CERT",
        `Failed to read custom ${label} "${filePath}": ${sanitizeDiagnosticText(msg)}`,
        { backend: "builtin", cause: error },
      );
    }
  };

  const [certFile, keyFile] = await Promise.all([
    readValidatedFile(resolvedCert, "TLS certificate"),
    readValidatedFile(resolvedKey, "TLS private key"),
  ]);

  return {
    mode: "custom",
    certPath: certFile.path,
    keyPath: keyFile.path,
    cert: certFile.buf,
    key: keyFile.buf,
  };
}

export async function resolveProxyTlsCredentials(
  config: Pick<ProxyConfig, "tls" | "tls_cert" | "tls_key">,
  options: ResolveProxyTlsOptions,
): Promise<LoadedTlsCredentials | null> {
  const mode = resolveProxyTlsMode(config);
  if (mode === "off") {
    return null;
  }
  if (mode === "mkcert") {
    return ensureMkcertCredentials({
      stateDir: options.stateDir,
      env: options.env,
      mkcertRunner: options.mkcertRunner,
      locateMkcert: options.locateMkcert,
    });
  }
  return loadCustomTlsCredentials({
    tlsCert: config.tls_cert,
    tlsKey: config.tls_key,
    cwd: options.cwd,
  });
}
