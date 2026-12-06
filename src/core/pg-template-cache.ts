import { createHash } from "node:crypto";
import { WTLANE_DB_PREFIX } from "../config/constants.js";
import { DriverError } from "../drivers/errors.js";
import {
  PG_FORCE_DROP_MIN_VERSION,
  PG_MAX_IDENTIFIER_BYTES,
  type PostgresClientLike,
  PROTECTED_PG_DATABASES,
  quotePgIdentifier,
} from "../drivers/postgres.js";

export const WTLANE_HIDDEN_TEMPLATE_PREFIX = "wtlane_tpl_" as const;
const HIDDEN_TEMPLATE_IDENT_PATTERN = /^wtlane_tpl_[a-f0-9]{8}_[a-f0-9]{8}$/;
const PG_ERROR_DUPLICATE_DATABASE = "42P04";

function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function buildHiddenTemplateRepoPrefix(repoCommonDir: string): string {
  const repoHash8 = createHash("sha256").update(repoCommonDir).digest("hex").slice(0, 8);
  return `${WTLANE_HIDDEN_TEMPLATE_PREFIX}${repoHash8}_`;
}

/**
 * Computes a deterministic, PostgreSQL-safe hidden template cache database name
 * of the form `wtlane_tpl_<repoHash8>_<tplHash8>` (strictly 28 bytes <= 63 bytes).
 */
export function buildHiddenTemplateDbName(params: {
  readonly repoCommonDir: string;
  readonly templateDb: string;
  readonly host?: string;
  readonly port?: number;
}): string {
  const repoPrefix = buildHiddenTemplateRepoPrefix(params.repoCommonDir);
  const tplHash8 = createHash("sha256")
    .update(`${params.host ?? "127.0.0.1"}:${params.port ?? 5432}\0${params.templateDb}`)
    .digest("hex")
    .slice(0, 8);
  const name = `${repoPrefix}${tplHash8}`;
  assertHiddenTemplateDbAllowed(name, params.templateDb);
  return name;
}

/**
 * Enforces strict guardrails before creating, locking (`ALLOW_CONNECTIONS=false`),
 * or dropping a hidden template cache database:
 * 1. Must strictly start with `wtlane_tpl_` (and `wtlane_`) and match
 *    `/^wtlane_tpl_[a-f0-9]{8}_[a-f0-9]{8}$/` (<= 63 bytes).
 * 2. Must NEVER be a system DB (`postgres`, `template0`, `template1`).
 * 3. Must NEVER equal the user's source/primary database (`sourceTemplateDb`).
 */
export function assertHiddenTemplateDbAllowed(
  hiddenTemplateDb: string,
  sourceTemplateDb?: string,
  stateName?: string,
): void {
  if (
    !hiddenTemplateDb.startsWith(WTLANE_DB_PREFIX) ||
    !hiddenTemplateDb.startsWith(WTLANE_HIDDEN_TEMPLATE_PREFIX) ||
    !HIDDEN_TEMPLATE_IDENT_PATTERN.test(hiddenTemplateDb) ||
    Buffer.byteLength(hiddenTemplateDb, "utf8") > PG_MAX_IDENTIFIER_BYTES
  ) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to manage PostgreSQL hidden template "${hiddenTemplateDb}": identifier must match ${HIDDEN_TEMPLATE_IDENT_PATTERN.toString()}`,
      { stateName },
    );
  }

  if (PROTECTED_PG_DATABASES.has(hiddenTemplateDb.toLowerCase())) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to manage protected PostgreSQL system database "${hiddenTemplateDb}"`,
      { stateName },
    );
  }

  if (sourceTemplateDb && hiddenTemplateDb === sourceTemplateDb) {
    throw new DriverError(
      "DRIVER_GUARDRAIL_BLOCKED",
      "postgres",
      `Refusing to modify source PostgreSQL database "${sourceTemplateDb}" as a hidden template cache`,
      { stateName },
    );
  }
}

export async function detectPgServerVersionNum(client: PostgresClientLike): Promise<number | null> {
  try {
    const res = await client.query("SHOW server_version_num");
    const row = res.rows[0];
    const raw =
      row && typeof row.server_version_num === "string"
        ? row.server_version_num
        : row && typeof row.server_version_num === "number"
          ? String(row.server_version_num)
          : undefined;
    if (!raw) {
      return null;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface EnsureHiddenTemplateResult {
  readonly hiddenTemplateDb: string;
  readonly hit: boolean;
  readonly created: boolean;
}

/**
 * Ensures a zero-connection hidden template database (`ALLOW_CONNECTIONS = false`)
 * exists for `sourceTemplateDb`.
 *
 * Concurrency & safety guarantees:
 * - Serialized with `pg_advisory_lock(hashtext(hiddenTemplateDb))` (unlocked in `finally`).
 * - Single atomic DDL `CREATE DATABASE ... WITH TEMPLATE ... ALLOW_CONNECTIONS false`
 *   so there is zero window where external clients can connect to the hidden template.
 * - Handles concurrent `42P04` (duplicate_database) cleanly as a cache hit.
 * - When `rebuild === true` (`--reset-state`), drops and recreates ONLY `wtlane_tpl_*`.
 * - NEVER alters or terminates connections on `sourceTemplateDb`.
 */
export async function ensureHiddenTemplateDb(
  client: PostgresClientLike,
  params: {
    readonly sourceTemplateDb: string;
    readonly hiddenTemplateDb: string;
    readonly rebuild?: boolean;
    readonly stateName?: string;
    readonly serverVersionNum?: number | null;
  },
): Promise<EnsureHiddenTemplateResult> {
  const { sourceTemplateDb, hiddenTemplateDb, rebuild = false, stateName } = params;
  assertHiddenTemplateDbAllowed(hiddenTemplateDb, sourceTemplateDb, stateName);

  const quotedHidden = quotePgIdentifier(hiddenTemplateDb, "hidden template database");
  const quotedSource = quotePgIdentifier(sourceTemplateDb, "template database");

  await client.query("SELECT pg_advisory_lock(hashtext($1))", [hiddenTemplateDb]);
  try {
    if (rebuild) {
      await dropHiddenTemplateDb(client, hiddenTemplateDb, stateName, params.serverVersionNum);
    } else {
      const existing = await client.query(
        "SELECT datallowconn FROM pg_database WHERE datname = $1",
        [hiddenTemplateDb],
      );
      if ((existing.rowCount ?? existing.rows.length) > 0) {
        const row = existing.rows[0];
        if (row && row.datallowconn !== false) {
          await client.query(`ALTER DATABASE ${quotedHidden} WITH ALLOW_CONNECTIONS = false`);
        }
        return {
          hiddenTemplateDb,
          hit: true,
          created: false,
        };
      }
    }

    try {
      await client.query(
        `CREATE DATABASE ${quotedHidden} WITH TEMPLATE ${quotedSource} ALLOW_CONNECTIONS false`,
      );
    } catch (error) {
      if (getPgErrorCode(error) === PG_ERROR_DUPLICATE_DATABASE) {
        return {
          hiddenTemplateDb,
          hit: true,
          created: false,
        };
      }
      throw error;
    }

    return {
      hiddenTemplateDb,
      hit: false,
      created: true,
    };
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(hashtext($1))", [hiddenTemplateDb])
      .catch(() => {});
  }
}

/**
 * Safely drops an isolated hidden template cache database (`wtlane_tpl_*`),
 * supporting both PostgreSQL >= 13 (`WITH (FORCE)`) and PostgreSQL < 13
 * (terminate backends ONLY on `hiddenTemplateDb` + plain `DROP DATABASE IF EXISTS`).
 * Strictly enforces `assertHiddenTemplateDbAllowed` before any DDL executes.
 */
export async function dropHiddenTemplateDb(
  client: PostgresClientLike,
  hiddenTemplateDb: string,
  stateName?: string,
  serverVersionNum?: number | null,
): Promise<void> {
  assertHiddenTemplateDbAllowed(hiddenTemplateDb, undefined, stateName);
  const quotedHidden = quotePgIdentifier(hiddenTemplateDb, "hidden template database");
  const versionNum =
    serverVersionNum !== undefined ? serverVersionNum : await detectPgServerVersionNum(client);

  if (versionNum !== null && versionNum < PG_FORCE_DROP_MIN_VERSION) {
    await client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [hiddenTemplateDb],
    );
    await client.query(`DROP DATABASE IF EXISTS ${quotedHidden}`);
    return;
  }

  await client.query(`DROP DATABASE IF EXISTS ${quotedHidden} WITH (FORCE)`);
}

/**
 * Lists and safely drops orphan hidden template cache databases (`wtlane_tpl_<repoHash8>_*`)
 * belonging to `repoCommonDir`.
 */
export async function cleanupRepoHiddenTemplateDbs(
  client: PostgresClientLike,
  repoCommonDir: string,
  stateName?: string,
  serverVersionNum?: number | null,
): Promise<string[]> {
  const repoPrefix = buildHiddenTemplateRepoPrefix(repoCommonDir);
  const res = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [
    `${repoPrefix}%`,
  ]);
  const dropped: string[] = [];
  const versionNum =
    serverVersionNum !== undefined ? serverVersionNum : await detectPgServerVersionNum(client);

  for (const row of res.rows) {
    const dbName = typeof row.datname === "string" ? row.datname : "";
    if (!dbName.startsWith(repoPrefix) || !HIDDEN_TEMPLATE_IDENT_PATTERN.test(dbName)) {
      continue;
    }
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [dbName]);
    try {
      await dropHiddenTemplateDb(client, dbName, stateName, versionNum);
      dropped.push(dbName);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [dbName]).catch(() => {});
    }
  }

  return dropped;
}
