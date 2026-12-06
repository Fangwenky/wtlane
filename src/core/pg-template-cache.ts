import { createHash } from "node:crypto";
import { WTLANE_DB_PREFIX } from "../config/constants.js";
import { DriverError } from "../drivers/errors.js";
import {
  PG_MAX_IDENTIFIER_BYTES,
  type PostgresClientLike,
  PROTECTED_PG_DATABASES,
  quotePgIdentifier,
} from "../drivers/postgres.js";

export const WTLANE_HIDDEN_TEMPLATE_PREFIX = "wtlane_tpl_" as const;
const HIDDEN_TEMPLATE_IDENT_PATTERN = /^wtlane_tpl_[a-f0-9]{8}_[a-f0-9]{8}$/;

/**
 * Computes a deterministic, PostgreSQL-safe hidden template cache database name
 * of the form `wtlane_tpl_<repoHash8>_<tplHash8>` (strictly 28 bytes <= 63 bytes).
 *
 * Isolation guarantees:
 * - Strictly scoped to `wtlane_tpl_` prefix.
 * - Never equals or alters the user's primary/source database or system databases.
 */
export function buildHiddenTemplateDbName(params: {
  readonly repoCommonDir: string;
  readonly templateDb: string;
  readonly host?: string;
  readonly port?: number;
}): string {
  const repoHash8 = createHash("sha256").update(params.repoCommonDir).digest("hex").slice(0, 8);
  const tplHash8 = createHash("sha256")
    .update(`${params.host ?? "127.0.0.1"}:${params.port ?? 5432}\0${params.templateDb}`)
    .digest("hex")
    .slice(0, 8);
  const name = `${WTLANE_HIDDEN_TEMPLATE_PREFIX}${repoHash8}_${tplHash8}`;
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

export interface EnsureHiddenTemplateResult {
  readonly hiddenTemplateDb: string;
  readonly hit: boolean;
  readonly created: boolean;
}

/**
 * Ensures a zero-connection hidden template database (`ALLOW_CONNECTIONS = false`)
 * exists for `sourceTemplateDb`.
 *
 * - Never modifies or runs `ALTER DATABASE` on `sourceTemplateDb`.
 * - On cache hit (`datallowconn = false` already exists), avoids touching
 *   `sourceTemplateDb` altogether (eliminating `55006 object_in_use` collisions!).
 * - On cache miss, clones `sourceTemplateDb` into `wtlane_tpl_<repo8>_<tpl8>`
 *   and immediately sets `ALLOW_CONNECTIONS = false` ONLY on the hidden cache DB.
 *   Rolls back any partially created cache DB on failure.
 */
export async function ensureHiddenTemplateDb(
  client: PostgresClientLike,
  params: {
    readonly sourceTemplateDb: string;
    readonly hiddenTemplateDb: string;
    readonly stateName?: string;
  },
): Promise<EnsureHiddenTemplateResult> {
  const { sourceTemplateDb, hiddenTemplateDb, stateName } = params;
  assertHiddenTemplateDbAllowed(hiddenTemplateDb, sourceTemplateDb, stateName);

  const quotedHidden = quotePgIdentifier(hiddenTemplateDb, "hidden template database");
  const quotedSource = quotePgIdentifier(sourceTemplateDb, "template database");

  const existing = await client.query("SELECT datallowconn FROM pg_database WHERE datname = $1", [
    hiddenTemplateDb,
  ]);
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

  // Cache miss: create isolated clone from sourceTemplateDb and lock connections.
  await client.query(`CREATE DATABASE ${quotedHidden} WITH TEMPLATE ${quotedSource}`);
  try {
    await client.query(`ALTER DATABASE ${quotedHidden} WITH ALLOW_CONNECTIONS = false`);
  } catch (error) {
    await client.query(`DROP DATABASE IF EXISTS ${quotedHidden}`).catch(() => {});
    throw error;
  }

  return {
    hiddenTemplateDb,
    hit: false,
    created: true,
  };
}

/**
 * Safely drops an isolated hidden template cache database (`wtlane_tpl_*`).
 * Strictly enforces `assertHiddenTemplateDbAllowed` before any DDL executes.
 */
export async function dropHiddenTemplateDb(
  client: PostgresClientLike,
  hiddenTemplateDb: string,
  stateName?: string,
): Promise<void> {
  assertHiddenTemplateDbAllowed(hiddenTemplateDb, undefined, stateName);
  const quotedHidden = quotePgIdentifier(hiddenTemplateDb, "hidden template database");
  await client.query(`DROP DATABASE IF EXISTS ${quotedHidden} WITH (FORCE)`);
}
