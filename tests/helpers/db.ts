import { getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";

import { db } from "../../src/db";
import * as schema from "../../src/db/schema";

/**
 * Truncates every table defined in `src/db/schema.ts`, for test isolation
 * between specs. Discovers tables generically off the schema module so it
 * needs no changes as later tasks add tables.
 */
export async function resetTestDb(): Promise<void> {
  // Cast to `unknown[]` rather than using a `value is PgTable` type predicate:
  // once the schema module exports a concrete table (e.g. `users`), its
  // inferred element type is that table's specific `PgTableWithColumns<...>`
  // type, which the generic `PgTable` predicate type is not assignable to —
  // a predicate must narrow to a subtype of the parameter type, not a
  // sibling of it.
  const tableNames = (Object.values(schema) as unknown[])
    .filter((value) => is(value, PgTable))
    .map((table) => getTableName(table as PgTable));

  if (tableNames.length === 0) {
    return;
  }

  const identifiers = tableNames.map((name) => sql.identifier(name));
  await db.execute(
    sql`truncate table ${sql.join(identifiers, sql`, `)} restart identity cascade`,
  );
}

/**
 * Records the SQL of every non-transactional statement `run` issues — the
 * device plan 2's Tasks 2 to 4 used to *count* statements and Task 6 used to
 * *read* them.
 *
 * Statements inside a `db.transaction` do not pass through
 * `db.$client.query` and are therefore invisible here; nothing that uses this
 * helper runs in one.
 *
 * Shared rather than copied: it lives here because plan 2 Task 7 made it the
 * third caller, and two spellings of a monkey-patch that restores a global is
 * how one of them stops restoring it.
 */
export async function recordSql<T>(
  run: () => Promise<T>,
): Promise<{ result: T; statements: { text: string; values: unknown[] }[] }> {
  const client = db.$client as unknown as {
    query: (...args: never[]) => unknown;
  };
  const owned = Object.prototype.hasOwnProperty.call(client, "query");
  const original = client.query;
  const statements: { text: string; values: unknown[] }[] = [];
  client.query = function recorded(this: unknown, ...args: never[]) {
    const first = args[0] as unknown;
    // The values are read from the **second argument first**, for both call
    // shapes. drizzle's node-postgres session calls
    // `client.query(this.rawQueryConfig, params)` — a config object carrying
    // only the text, with the parameters passed *beside* it — so reading
    // `config.values` alone records every statement with an empty parameter
    // list. That silently cost an `EXPLAIN` of a recorded statement, which
    // failed with `there is no parameter $1` because nothing had been
    // substituted.
    const beside = Array.isArray(args[1]) ? (args[1] as unknown[]) : undefined;
    if (typeof first === "string") {
      statements.push({ text: first, values: beside ?? [] });
    } else if (
      typeof first === "object" &&
      first !== null &&
      "text" in first &&
      typeof (first as { text: unknown }).text === "string"
    ) {
      const config = first as { text: string; values?: unknown[] };
      statements.push({ text: config.text, values: beside ?? config.values ?? [] });
    }
    return original.apply(this, args);
  };
  try {
    return { result: await run(), statements };
  } finally {
    if (owned) {
      client.query = original;
    } else {
      delete (client as Partial<typeof client>).query;
    }
  }
}
