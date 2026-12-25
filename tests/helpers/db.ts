import { createClient, type Client, type InStatement } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/worker/db/schema";
import type { Db } from "@/worker/db";

/** D1's limits per statement (https://developers.cloudflare.com/d1/platform/limits/). SQLite alone allows far more. */
const D1_MAX_PARAMS = 100;
const D1_MAX_SQL_BYTES = 100_000;
const D1_MAX_VALUE_BYTES = 2_000_000;

function assertFitsD1(statement: InStatement | [string, unknown?]) {
  const [text, args] = typeof statement === "string" ? [statement, []] : Array.isArray(statement) ? statement : [statement.sql, statement.args];
  const values = Object.values((args ?? []) as unknown[]);
  if (values.length > D1_MAX_PARAMS) throw new Error(`D1 allows ${D1_MAX_PARAMS} parameters, got ${values.length}: ${text.slice(0, 200)}`);
  if (Buffer.byteLength(text) > D1_MAX_SQL_BYTES) throw new Error(`D1 allows ${D1_MAX_SQL_BYTES} bytes of SQL: ${text.slice(0, 200)}`);
  for (const value of values) {
    if (typeof value === "string" && Buffer.byteLength(value) > D1_MAX_VALUE_BYTES) throw new Error(`D1 allows ${D1_MAX_VALUE_BYTES} bytes per value: ${text.slice(0, 200)}`);
  }
}

/** Statements sent since the last reset: a Worker may send D1 only so many per run. */
export const sent = { statements: 0 };

/** Makes the in-memory database refuse what D1 would refuse. */
function likeD1(client: Client) {
  const execute = client.execute.bind(client) as (s: InStatement) => ReturnType<Client["execute"]>;
  const batch = client.batch.bind(client);
  client.execute = ((statement: InStatement) => {
    assertFitsD1(statement);
    sent.statements++;
    return execute(statement);
  }) as Client["execute"];
  client.batch = (statements, mode) => {
    statements.forEach((s) => assertFitsD1(s as InStatement));
    sent.statements += statements.length;
    return batch(statements, mode);
  };
}

/** Fresh in-memory SQLite with the real migrations applied. */
export async function createTestDb(): Promise<Db> {
  const client = createClient({ url: ":memory:" });
  const dir = join(process.cwd(), "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const statements = readFileSync(join(dir, file), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) await client.execute(statement);
  }
  await client.execute("PRAGMA foreign_keys = ON");
  likeD1(client);
  return drizzle(client, { schema });
}
