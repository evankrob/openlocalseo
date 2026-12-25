// Generates .wrangler/seed.sql: the same demo data as the app's "Load demo
// data" button (src/worker/demo), plus agency branding and one client report
// with a fixed link the README can point to. Run via `npm run db:seed:local`.
import { mkdirSync, writeFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { must } from "@/shared/assert";
import { asTrackerId } from "@/shared/ids";
import { ensureSharedWorkspaceMember } from "@/worker/auth/accounts";
import { queryRows } from "@/worker/db/raw";
import { reportShares, trackers } from "@/worker/db/schema";
import { loadDemoData } from "@/worker/demo/service";
import { sha256Hex } from "@/worker/lib";
import { createShare, saveBranding } from "@/worker/reports";
import { createTestDb } from "../tests/helpers/db";

export const DEMO_SHARE_TOKEN = "olrep_demo_maple_ember_fictional";

// No users or memberships: the app creates the local owner itself on the first request.
const TABLES = ["workspaces", "businesses", "business_service_areas", "trackers", "scans", "scan_points", "scan_results", "tracker_competitors", "workspace_branding", "report_shares"];

function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "bigint") return value.toString();
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function main() {
  const db = await createTestDb();
  const { workspaceId } = await ensureSharedWorkspaceMember(db, "admin@localhost");
  let row = 0;
  await loadDemoData(db, workspaceId, { nextId: () => `demo-${++row}` });

  await saveBranding(db, workspaceId, {
    brandName: "Harbor Lane Marketing",
    primaryColor: "#0f766e",
    footerText: "Prepared by Harbor Lane Marketing. Questions? hello@harborlane.example",
    contactUrl: "https://harborlane.example",
    hideAttribution: false,
  });
  const [firstTracker] = await db.select({ id: trackers.id }).from(trackers).orderBy(trackers.createdAt).limit(1);
  const share = await createShare(db, workspaceId, asTrackerId(must(firstTracker, "demo tracker").id), { label: "Demo client report", showCompetitors: true });
  // Swap the random token for a fixed, documented one so the README can link to it.
  await db.update(reportShares).set({ tokenHash: await sha256Hex(DEMO_SHARE_TOKEN) }).where(eq(reportShares.id, share.id));

  // Seeding again replaces the demo rows (and only those) instead of adding a second set.
  const lines: string[] = ["PRAGMA defer_foreign_keys = ON;", `DELETE FROM businesses WHERE is_demo = 1 AND workspace_id = ${literal(workspaceId)};`];
  for (const table of TABLES) {
    const rows = await queryRows(db, sql.raw(`SELECT * FROM ${table}`), z.record(z.string(), z.unknown()));
    if (rows.length === 0) continue;
    const cols = Object.keys(must(rows[0], "non-empty table"));
    for (let i = 0; i < rows.length; i += 40) {
      const values = rows.slice(i, i + 40).map((r) => `(${cols.map((c) => literal(r[c])).join(",")})`);
      lines.push(`INSERT OR IGNORE INTO ${table} (${cols.map((c) => `"${c}"`).join(",")}) VALUES\n${values.join(",\n")};`);
    }
  }
  mkdirSync(".wrangler", { recursive: true });
  writeFileSync(".wrangler/seed.sql", lines.join("\n") + "\n");
  console.log(`Wrote .wrangler/seed.sql (${lines.length - 1} statements). Demo report token: ${DEMO_SHARE_TOKEN}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
