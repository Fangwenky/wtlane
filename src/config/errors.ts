import { TomlError } from "smol-toml";
import { ZodError, type z } from "zod";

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

type ZodIssueLike = z.core.$ZodIssue;

function collectZodIssues(
  rawIssues: readonly ZodIssueLike[],
  prefixPath: readonly PropertyKey[],
  out: ConfigIssue[],
  seen: Set<string>,
): void {
  const pushUnique = (path: string, message: string): void => {
    const key = `${path}\0${message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ path, message });
    }
  };

  for (const issue of rawIssues) {
    const fullIssuePath = [...prefixPath, ...issue.path];

    if (issue.code === "unrecognized_keys" && Array.isArray(issue.keys) && issue.keys.length > 0) {
      for (const key of issue.keys) {
        pushUnique(formatFieldPath([...fullIssuePath, key]), `Unknown field "${key}"`);
      }
      continue;
    }

    if (issue.code === "invalid_union" && Array.isArray(issue.errors) && issue.errors.length > 0) {
      const specificBranchIssues: ZodIssueLike[] = [];
      for (const branch of issue.errors) {
        for (const subIssue of branch) {
          if (
            subIssue.path.length > 0 ||
            subIssue.code === "unrecognized_keys" ||
            subIssue.code === "invalid_union"
          ) {
            specificBranchIssues.push(subIssue);
          }
        }
      }

      if (specificBranchIssues.length > 0) {
        collectZodIssues(specificBranchIssues, fullIssuePath, out, seen);
        continue;
      }

      const branchMessages = Array.from(
        new Set(issue.errors.flatMap((branch) => branch.map((sub) => sub.message))),
      );
      if (branchMessages.length > 0) {
        pushUnique(formatFieldPath(fullIssuePath), branchMessages.join("; "));
        continue;
      }
    }

    pushUnique(formatFieldPath(fullIssuePath), issue.message);
  }
}

export function extractZodIssues(error: ZodError): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  collectZodIssues(error.issues, [], issues, new Set<string>());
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
