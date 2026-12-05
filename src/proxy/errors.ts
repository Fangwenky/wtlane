export type ProxyErrorCode =
  | "PROXY_INVALID_SUBDOMAIN"
  | "PROXY_PORT_IN_USE"
  | "PROXY_PORT_MISMATCH"
  | "PROXY_SOCK_PATH_TOO_LONG"
  | "PROXY_DAEMON_START_FAILED"
  | "PROXY_DAEMON_UNREACHABLE"
  | "PROXY_MODE_DISABLED"
  | "PROXY_TLS_MKCERT_MISSING"
  | "PROXY_TLS_INVALID_CERT"
  | "PROXY_TLS_ERROR"
  | "PORTLESS_NOT_AVAILABLE"
  | "PORTLESS_START_FAILED"
  | "PORTLESS_COMMAND_FAILED"
  | "PROXY_INTERNAL_ERROR";

export class ProxyError extends Error {
  readonly code: ProxyErrorCode;
  readonly backend?: "portless" | "builtin" | "off";
  readonly details?: unknown;

  constructor(
    code: ProxyErrorCode,
    message: string,
    options?: {
      backend?: "portless" | "builtin" | "off";
      details?: unknown;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProxyError";
    this.code = code;
    this.backend = options?.backend;
    this.details = options?.details;
  }
}
