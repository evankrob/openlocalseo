// An installation that already has data must keep all of it when it is updated.
import { createClient, type Client } from "@libsql/client";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(process.cwd(), "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const journal = JSON.parse(readFileSync(join(dir, "meta/_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string; when: number }> };

async function apply(client: Client, names: string[]) {
  for (const name of names) {
    for (const statement of readFileSync(join(dir, name), "utf8").split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) await client.execute(statement);
  }
}
const schemaOf = async (client: Client) => (await client.execute("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")).rows.map((r) => ({ ...r }));

describe("migrations", () => {
  it("are numbered without gaps or repeats, and the journal lists exactly these files in order", () => {
    expect(files.map((f) => Number(f.slice(0, 4)))).toEqual(files.map((_, i) => i));
    expect(journal.entries.map((e) => `${e.tag}.sql`)).toEqual(files);
    expect(journal.entries.map((e) => e.idx)).toEqual(files.map((_, i) => i));
    const times = journal.entries.map((e) => e.when);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it("the demo column is added to a database at 0009 without changing any row", async () => {
    const at9 = files.filter((f) => f < "0010");
    expect(at9).toHaveLength(10);
    const client = createClient({ url: ":memory:" });
    await apply(client, at9);
    await client.execute("PRAGMA foreign_keys = ON");
    const now = "2026-10-01T00:00:00.000Z";
    const insert = (table: string, row: Record<string, string | number | null>) =>
      client.execute({ sql: `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, args: Object.values(row) });
    await insert("workspaces", { id: "w", name: "Example Agency", slug: "example" });
    await insert("businesses", { id: "b1", workspace_id: "w", name: "Example Cafe", place_id: "ChIJexample1", lat: 35.7, lng: -78.6, gbp_tracking: 1 });
    await insert("businesses", { id: "b2", workspace_id: "w", name: "Example Bakery", lat: 35.7, lng: -78.6, archived_at: now });
    await insert("trackers", { id: "t", workspace_id: "w", business_id: "b1", keyword: "cafe", center_lat: 35.7, center_lng: -78.6, grid_size: 3, radius_km: 1, zoom: 15 });
    await insert("scans", { id: "s", workspace_id: "w", tracker_id: "t", status: "completed", trigger: "manual", keyword: "cafe", center_lat: 35.7, center_lng: -78.6, grid_size: 3, radius_km: 1, zoom: 15, search_type: "maps", queue_mode: "standard", device: "mobile", language_code: "en", depth: 20, total_points: 9, estimated_cost_usd: 0.0054 });
    await insert("webhook_settings", { workspace_id: "w", enabled: 1, url: "https://hooks.example.com/x", secret: "whsec_made_up", updated_at: now });
    await insert("webhook_deliveries", { id: "d", workspace_id: "w", scan_id: "s", event: "scan.completed", payload: "{}", status: "delivered", created_at: now, updated_at: now });
    const tables = ["workspaces", "businesses", "trackers", "scans", "webhook_settings", "webhook_deliveries"];
    const read = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await client.execute(`SELECT * FROM ${t}`)).rows.map((r) => ({ ...r }))] as const)));
    const before = await read();

    await apply(client, files.filter((f) => f >= "0010"));

    // Every existing business is a real one.
    expect(await read()).toEqual({ ...before, businesses: before.businesses!.map((b) => ({ ...b, is_demo: 0 })) });
    expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);
    const fresh = createClient({ url: ":memory:" });
    await apply(fresh, files);
    expect(await schemaOf(client)).toEqual(await schemaOf(fresh));
  });
});
