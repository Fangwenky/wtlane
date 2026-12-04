import type { StateDriverKind } from "../config/constants.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";

export type DriverErrorCode =
  | "DRIVER_NOT_IMPLEMENTED"
  | "DRIVER_NOT_FOUND"
  | "DRIVER_CONFIG_INVALID"
  | "DRIVER_GUARDRAIL_BLOCKED"
  | "PG_URL_MISSING"
  | "PG_URL_INVALID"
  | "PG_IDENTIFIER_INVALID"
  | "PG_TEMPLATE_IN_USE"
  | "PG_DROP_FAILED"
  | "PG_LIFECYCLE_CMD_FAILED"
  | "PG_OPERATION_FAILED"
  | "SQLITE_PATH_SECURITY"
  | "SQLITE_SOURCE_MISSING"
  | "SQLITE_WAL_UNSAFE_COPY"
  | "SQLITE_LIFECYCLE_CMD_FAILED"
  | "SQLITE_OPERATION_FAILED"
  | "REDIS_URL_INVALID"
  | "REDIS_DB_EXHAUSTED"
  | "REDIS_INVALID_DB_RANGE"
  | "REDIS_FLUSHALL_FORBIDDEN"
  | "REDIS_PROTOCOL_ERROR"
  | "REDIS_OPERATION_FAILED"
  | "COMPOSE_VERSION_UNSUPPORTED"
  | "COMPOSE_PATH_SECURITY"
  | "COMPOSE_FILE_MISSING"
  | "COMPOSE_YAML_INVALID"
  | "COMPOSE_STATIC_ANALYSIS_BLOCKED"
  | "COMPOSE_OVERRIDE_UNMANAGED"
  | "COMPOSE_ARG_INVALID"
  | "COMPOSE_PROJECT_NAME_INVALID"
  | "COMPOSE_OPERATION_FAILED";

export class DriverError extends Error {
  readonly code: DriverErrorCode;
  readonly driver: StateDriverKind;
  readonly stateName?: string;
  readonly details?: unknown;

  constructor(
    code: DriverErrorCode,
    driver: StateDriverKind,
    message: string,
    options?: { stateName?: string; details?: unknown; cause?: unknown },
  ) {
    super(sanitizeDiagnosticText(message), options?.cause ? { cause: options.cause } : undefined);
    this.name = "DriverError";
    this.code = code;
    this.driver = driver;
    this.stateName = options?.stateName;
    this.details = options?.details;
  }
}

export function formatSanitizedError(error: unknown): string {
  if (error instanceof Error) {
    return sanitizeDiagnosticText(error.message);
  }
  return sanitizeDiagnosticText(String(error));
}
