import { TomlError } from "smol-toml";
import { ZodError } from "zod";

export interface ConfigIssue {
  path: string;
  message: string;
  line?: number;
  column?: number;
}

export class ConfigValidationError extends Error {
  readonly issues: readonly ConfigIssue[];
  readonly sourcePath?: string;

  constructor(message: string, issues: readonly ConfigIssue[], sourcePath?: string) {
    super(message);
    this.name = "ConfigValidationError";
    this.issues = issues;
    this.sourcePath = sourcePath;
  }
}

export function formatFieldPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return "<root>";
  }

  let formatted = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      formatted += `[${segment}]`;
    } else {
      const key = String(segment);
      const needsQuotes = /[^a-zA-Z0-9_-]/.test(key);
      const rendered = needsQuotes ? `"${key}"` : key;
      formatted = formatted.length === 0 ? rendered : `${formatted}.${rendered}`;
    }
  }
  return formatted;
}

export function extractZodIssues(error: ZodError): ConfigIssue[] {
  const issues: ConfigIssue[] = [];

  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys" && Array.isArray(issue.keys) && issue.keys.length > 0) {
      for (const key of issue.keys) {
        const fullPath = formatFieldPath([...issue.path, key]);
        issues.push({
          path: fullPath,
          message: `Unknown field "${key}"`,
        });
      }
      continue;
    }

    issues.push({
      path: formatFieldPath(issue.path),
      message: issue.message,
    });
  }

  return issues;
}

export function formatTomlError(error: TomlError, sourcePath?: string): string {
  const location = sourcePath
    ? `${sourcePath}:${error.line}:${error.column}`
    : `line ${error.line}, column ${error.column}`;
  const header = `Invalid TOML syntax at ${location}: ${error.message}`;
  return error.codeblock ? `${header}\n${error.codeblock}` : header;
}

export function formatZodError(error: ZodError, sourcePath?: string): string {
  const issues = extractZodIssues(error);
  const header = sourcePath
    ? `Invalid configuration in ${sourcePath}:`
    : "Invalid wtlane configuration:";
  const lines = issues.map((issue) => `  - ${issue.path}: ${issue.message}`);
  return [header, ...lines].join("\n");
}

export function formatConfigError(error: unknown, sourcePath?: string): string {
  if (error instanceof ConfigValidationError) {
    return error.message;
  }
  if (error instanceof TomlError) {
    return formatTomlError(error, sourcePath);
  }
  if (error instanceof ZodError) {
    return formatZodError(error, sourcePath);
  }
  if (error instanceof Error) {
    return sourcePath ? `Configuration error in ${sourcePath}: ${error.message}` : error.message;
  }
  return String(error);
}
