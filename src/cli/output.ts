import {
  EnvPathSecurityError,
  EnvTemplateError,
  EnvVarNameError,
  ManagedBlockError,
  UnmanagedEnvFileError,
} from "../config/env-renderer.js";
import { LockTimeoutError } from "../core/lock.js";
import { PortAllocationError } from "../core/ports.js";
import { PrimaryFuseError, sanitizeDiagnosticText } from "../core/primary-fuse.js";
import { GitWorktreeError } from "../core/worktree.js";
import { DriverError } from "../drivers/errors.js";
import { ProxyError } from "../proxy/errors.js";
import { XdgPathSecurityError } from "../utils/xdg.js";

export interface JsonWorkspaceInfo {
  readonly workspace_id?: string;
  readonly slug?: string;
  readonly path?: string;
  readonly is_primary?: boolean;
  readonly branch?: string;
}

export interface JsonErrorInfo {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export interface JsonEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly command: string;
  readonly workspace: JsonWorkspaceInfo | null;
  readonly data: T | null;
  readonly warnings: readonly string[];
  readonly error: JsonErrorInfo | null;
}

export class CliError extends Error {
  readonly code: string;
  readonly details?: unknown;
  readonly exitCode: number;

  constructor(code: string, message: string, options?: { details?: unknown; exitCode?: number }) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.details = options?.details;
    this.exitCode = options?.exitCode ?? 1;
  }
}

export function classifyCliError(error: unknown): {
  code: string;
  message: string;
  details?: unknown;
  exitCode: number;
} {
  if (error instanceof CliError) {
    return {
      code: error.code,
      message: sanitizeDiagnosticText(error.message),
      details: error.details,
      exitCode: error.exitCode,
    };
  }
  if (error instanceof DriverError) {
    return {
      code: error.code,
      message: sanitizeDiagnosticText(error.message),
      details: {
        driver: error.driver,
        ...(error.stateName ? { state: error.stateName } : {}),
        ...(typeof error.details === "object" && error.details !== null ? error.details : {}),
      },
      exitCode: 1,
    };
  }
  if (error instanceof ProxyError) {
    return {
      code: error.code,
      message: sanitizeDiagnosticText(error.message),
      details: {
        ...(error.backend ? { backend: error.backend } : {}),
        ...(typeof error.details === "object" && error.details !== null ? error.details : {}),
      },
      exitCode: 1,
    };
  }
  if (error instanceof PrimaryFuseError) {
    return {
      code: "PRIMARY_DB_FUSE",
      message: error.message,
      details: {
        violations: error.violations,
        ...(error.nextSteps.length > 0 ? { next_steps: error.nextSteps } : {}),
      },
      exitCode: 1,
    };
  }
  if (
    error instanceof Error &&
    error.name === "ConfigValidationError" &&
    "issues" in error &&
    Array.isArray((error as { issues?: unknown }).issues)
  ) {
    const cfgErr = error as Error & { issues: unknown[]; sourcePath?: string };
    return {
      code: "CONFIG_INVALID",
      message: cfgErr.message,
      details: { issues: cfgErr.issues, source_path: cfgErr.sourcePath },
      exitCode: 1,
    };
  }
  if (error instanceof GitWorktreeError) {
    return {
      code: error.code,
      message: error.message,
      exitCode: 1,
    };
  }
  if (error instanceof PortAllocationError) {
    return {
      code: "PORT_ALLOCATION_FAILED",
      message: error.message,
      exitCode: 1,
    };
  }
  if (error instanceof EnvVarNameError) {
    return {
      code: "INVALID_ENV_VAR_NAME",
      message: error.message,
      details: { variable: error.variableName },
      exitCode: 1,
    };
  }
  if (error instanceof EnvPathSecurityError) {
    return {
      code: "ENV_PATH_SECURITY_ERROR",
      message: error.message,
      details: { target_path: error.targetPath },
      exitCode: 1,
    };
  }
  if (error instanceof XdgPathSecurityError) {
    return {
      code: "PATH_SECURITY_ERROR",
      message: error.message,
      details: { target: error.target },
      exitCode: 1,
    };
  }
  if (error instanceof UnmanagedEnvFileError) {
    return {
      code: "UNMANAGED_ENV_FILE",
      message: error.message,
      details: { target_path: error.targetPath },
      exitCode: 1,
    };
  }
  if (error instanceof EnvTemplateError) {
    return {
      code: "ENV_TEMPLATE_ERROR",
      message: error.message,
      details: {
        variable: error.variableName,
        template_key: error.templateKey,
      },
      exitCode: 1,
    };
  }
  if (error instanceof ManagedBlockError) {
    return {
      code: "MANAGED_BLOCK_ERROR",
      message: error.message,
      details: { target_path: error.targetPath },
      exitCode: 1,
    };
  }
  if (
    error instanceof Error &&
    error.name === "RegistrySecurityError" &&
    "path" in error &&
    typeof (error as { path?: unknown }).path === "string"
  ) {
    const regErr = error as Error & { path: string };
    return {
      code: "REGISTRY_SECURITY_VIOLATION",
      message: regErr.message,
      details: { path: regErr.path },
      exitCode: 1,
    };
  }
  if (error instanceof LockTimeoutError) {
    return {
      code: "LOCK_TIMEOUT",
      message: error.message,
      details: { lock_path: error.lockPath, timeout_ms: error.timeoutMs },
      exitCode: 1,
    };
  }
  if (error instanceof Error) {
    return {
      code: "INTERNAL_ERROR",
      message: sanitizeDiagnosticText(error.message),
      exitCode: 1,
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: sanitizeDiagnosticText(String(error)),
    exitCode: 1,
  };
}

export function createSuccessEnvelope<T>(
  command: string,
  workspace: JsonWorkspaceInfo | null,
  data: T,
  warnings: readonly string[] = [],
): JsonEnvelope<T> {
  return {
    ok: true,
    command,
    workspace,
    data,
    warnings: [...warnings],
    error: null,
  };
}

export function createErrorEnvelope<T = null>(
  command: string,
  workspace: JsonWorkspaceInfo | null,
  error: JsonErrorInfo,
  warnings: readonly string[] = [],
  data: T | null = null,
): JsonEnvelope<T | null> {
  return {
    ok: false,
    command,
    workspace,
    data,
    warnings: [...warnings],
    error,
  };
}

export function formatJsonEnvelope<T>(envelope: JsonEnvelope<T>): string {
  return `${JSON.stringify(envelope, null, 2)}\n`;
}
