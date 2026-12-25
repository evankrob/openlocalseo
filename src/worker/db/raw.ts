// The only place raw `db.run/all` runs. Anything that reads rows out of a raw
// statement goes through a zod row schema, so a column rename or a driver
// returning a different shape fails here with a clear error instead of
// surfacing as `undefined` three layers away. Writes whose result is ignored
// (bulk json_each statements) go through `execRaw`. Enforced by
// tests/raw-sql.test.ts.
import type { SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { z, type ZodType } from "zod";
import type { Db } from "./index";

/** Runs a raw statement whose result is not read. */
export async function execRaw(db: Db, query: SQL): Promise<void> {
  await db.run(query);
}

/** A raw write as a batch item: nothing runs until it is passed to `execBatch`. */
export function batchRaw(db: Db, query: SQL): BatchItem<"sqlite"> {
  const item = db.run(query) as BatchItem<"sqlite"> & { getQuery(): { sql: string }; stmt?: unknown };
  // Drizzle's D1 batch binds parameters on `stmt`, which it leaves unset on raw
  // statements, so they would fail there (libsql, in the unit tests, has no such step).
  const { $client } = db as Db & { $client?: { prepare?(sql: string): unknown } };
  if ($client?.prepare) item.stmt = $client.prepare(item.getQuery().sql);
  return item;
}

/**
 * Runs every statement in one transaction, in order: all of them apply or none
 * do. D1 has no interactive transactions, so `batch` is the way to get that.
 */
export async function execBatch(db: Db, statements: BatchItem<"sqlite">[]): Promise<void> {
  // Both drivers behind `Db` (D1, and libsql in tests) have `batch`; the shared base type does not.
  await (db as Db & { batch(items: BatchItem<"sqlite">[]): Promise<unknown> }).batch(statements);
}

/** Runs a raw read and validates every row against `row`. */
export async function queryRows<S extends ZodType>(db: Db, query: SQL, row: S): Promise<z.infer<S>[]> {
  const rows = await db.all<unknown>(query);
  return z.array(row).parse(rows);
}
