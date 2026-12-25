// "Load demo data" / "Remove demo data". Loading works out every row in memory
// from the simulated market (no provider, queue, archive, alerts or call log
// is involved) and writes them in one database batch, so a workspace has all
// of the demo or none of it.
import { and, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { AppError } from "@/shared/errors";
import { buildGrid, formatLocationCoordinate, toKm } from "@/shared/grid";
import type { WorkspaceId } from "@/shared/ids";
import { computeMetrics } from "@/shared/metrics";
import { assignIdentities } from "@/shared/overlay";
import { DEFAULT_RULES, NO_EXCLUSION, planSkips, summarizePlan } from "@/shared/skip/plan";
import { providerScope } from "../billing/spend";
import { MockDataForSeo } from "../dataforseo/mock";
import type { Db } from "../db";
import { batchRaw, execBatch } from "../db/raw";
import { businesses, businessServiceAreas, scans, trackerCompetitors, trackers } from "../db/schema";
import { chunk, newId } from "../lib";
import { interpretResults } from "../scans/process";
import { insertPointsSql, insertResultsSql, type PointInsert, type ResultInsert } from "../scans/sql";
import { loadWaterIndex } from "../skip/water";
import { DEMO_BUSINESSES, type DemoBusiness, type DemoScan, type DemoTracker } from "./content";

/** Same search settings for every demo grid. */
const SEARCH = { zoom: 15, searchType: "maps", queueMode: "standard", device: "mobile", languageCode: "en", depth: 20 } as const;
const RESULTS_PER_STATEMENT = 1000;

export type DemoOptions = {
  now?: Date;
  /** Row ids; the terminal seed passes a counter so its file is reproducible. */
  nextId?: () => string;
};

/** 06:15 UTC on the 1st of the month, `monthsBack` before the most recent such time. */
function scanTime(now: Date, monthsBack: number): Date {
  const at = (month: number) => new Date(Date.UTC(now.getUTCFullYear(), month, 1, 6, 15));
  const latest = at(now.getUTCMonth()) <= now ? now.getUTCMonth() : now.getUTCMonth() - 1;
  return at(latest - monthsBack);
}

/** Loads the demo data. Loading it again changes nothing. */
export async function loadDemoData(db: Db, workspaceId: WorkspaceId, options: DemoOptions = {}): Promise<{ loaded: boolean }> {
  const active = await db
    .select({ isDemo: businesses.isDemo })
    .from(businesses)
    .where(and(eq(businesses.workspaceId, workspaceId), isNull(businesses.archivedAt)));
  if (active.some((b) => b.isDemo)) return { loaded: false };
  if (active.length > 0) {
    throw new AppError("VALIDATION_ERROR", "Demo data can only be loaded before you add a business, so it never mixes with real results.");
  }
  const statements = await buildStatements(db, workspaceId, options.now ?? new Date(), options.nextId ?? newId);
  try {
    await execBatch(db, statements);
  } catch (error) {
    // Business ids are fixed per workspace, so of two loads at once the second fails here as a whole.
    if (await hasDemoData(db, workspaceId)) return { loaded: false };
    throw error;
  }
  return { loaded: true };
}

/**
 * Deletes the demo businesses; their grids, scans, pins and report links go
 * with them by foreign key. One statement on flagged rows, so it cannot stop
 * halfway or reach a real business.
 */
export async function removeDemoData(db: Db, workspaceId: WorkspaceId): Promise<{ removed: number }> {
  const removed = await db
    .delete(businesses)
    .where(and(eq(businesses.workspaceId, workspaceId), eq(businesses.isDemo, true)))
    .returning({ id: businesses.id });
  return { removed: removed.length };
}

async function hasDemoData(db: Db, workspaceId: WorkspaceId): Promise<boolean> {
  const rows = await db
    .select({ id: businesses.id })
    .from(businesses)
    .where(and(eq(businesses.workspaceId, workspaceId), eq(businesses.isDemo, true)))
    .limit(1);
  return rows.length > 0;
}

type Built = {
  trackers: (typeof trackers.$inferInsert)[];
  scans: (typeof scans.$inferInsert)[];
  points: { scanId: string; rows: PointInsert[] }[];
  results: { scanId: string; rows: ResultInsert[] }[];
  pins: (typeof trackerCompetitors.$inferInsert)[];
};

async function buildStatements(db: Db, workspaceId: WorkspaceId, now: Date, nextId: () => string): Promise<BatchItem<"sqlite">[]> {
  const built: Built = { trackers: [], scans: [], points: [], results: [], pins: [] };
  const businessRows: (typeof businesses.$inferInsert)[] = [];
  const areaRows: (typeof businessServiceAreas.$inferInsert)[] = [];
  for (const [index, business] of DEMO_BUSINESSES.entries()) {
    const id = `demo-${workspaceId}-${business.key}`;
    const { key: _key, trackers: demoTrackers, serviceAreas, ...details } = business;
    // A millisecond apart keeps the list order the same as the definition's.
    const createdAt = new Date(scanTime(now, 3).getTime() - 1000 + index).toISOString();
    businessRows.push({ id, workspaceId, ...details, isDemo: true, createdAt });
    areaRows.push(...serviceAreas.map((a) => ({ id: nextId(), workspaceId, businessId: id, name: a.name, kind: a.kind, source: "manual" as const })));
    for (const tracker of demoTrackers) {
      await buildTracker(built, { workspaceId, businessId: id, business, tracker, createdAt: new Date(Date.parse(createdAt) + built.trackers.length).toISOString(), now, nextId });
    }
  }
  return [
    db.insert(businesses).values(businessRows),
    db.insert(businessServiceAreas).values(areaRows),
    db.insert(trackers).values(built.trackers),
    ...built.scans.map((s) => db.insert(scans).values(s)),
    ...built.points.map((p) => batchRaw(db, insertPointsSql(p.scanId, p.rows))),
    ...built.results.flatMap((r) => chunk(r.rows, RESULTS_PER_STATEMENT).map((rows) => batchRaw(db, insertResultsSql(r.scanId, rows)))),
    ...(built.pins.length > 0 ? [db.insert(trackerCompetitors).values(built.pins)] : []),
  ];
}

type TrackerContext = {
  workspaceId: WorkspaceId;
  businessId: string;
  business: DemoBusiness;
  tracker: DemoTracker;
  createdAt: string;
  now: Date;
  nextId: () => string;
};

async function buildTracker(built: Built, ctx: TrackerContext) {
  const { workspaceId, business, tracker, nextId } = ctx;
  const trackerId = nextId();
  const grid = { centerLat: business.lat, centerLng: business.lng, gridSize: tracker.gridSize, radiusKm: toKm(tracker.radius.value, tracker.radius.unit) };
  built.trackers.push({
    id: trackerId,
    workspaceId,
    businessId: ctx.businessId,
    keyword: tracker.keyword,
    ...grid,
    radiusUnit: tracker.radius.unit,
    ...SEARCH,
    autoSkipWater: true,
    skipOverrides: tracker.scans.at(-1)?.overrides,
    skipExclusion: NO_EXCLUSION,
    // Never "monthly": demo grids must not reach the scheduler.
    scheduleFrequency: "none",
    nextRunAt: null,
    createdAt: ctx.createdAt,
  });
  let latest: ResultInsert[] = [];
  for (const [index, demoScan] of tracker.scans.entries()) {
    const at = scanTime(ctx.now, tracker.scans.length - 1 - index);
    const scan = await simulateScan(business, tracker, grid, demoScan, nextId);
    const scanId = nextId();
    built.scans.push({
      id: scanId,
      workspaceId,
      trackerId,
      status: "completed",
      trigger: "manual",
      keyword: tracker.keyword,
      ...grid,
      ...SEARCH,
      arp: scan.metrics.arp,
      atrp: scan.metrics.atrp,
      solv: scan.metrics.solv,
      foundPoints: scan.metrics.foundPoints,
      top3Points: scan.metrics.top3Points,
      totalPoints: scan.summary.scannablePoints,
      skippedPoints: scan.summary.skippedPoints,
      // Nothing was searched, so nothing was spent.
      estimatedCostUsd: 0,
      createdAt: at.toISOString(),
      completedAt: new Date(at.getTime() + 60_000).toISOString(),
    });
    built.points.push({ scanId, rows: scan.points });
    built.results.push({ scanId, rows: scan.results });
    latest = scan.results;
  }
  built.pins.push(...duplicatePins(latest).map((pin) => ({ id: nextId(), workspaceId, trackerId, ...pin, status: "pinned" as const, createdAt: ctx.createdAt })));
}

/** What a real scan of this grid would have stored, from the simulated market. */
async function simulateScan(
  business: DemoBusiness,
  tracker: DemoTracker,
  grid: { centerLat: number; centerLng: number; gridSize: number; radiusKm: number },
  scan: DemoScan,
  nextId: () => string,
) {
  // Always the simulated market, whatever DATAFORSEO_MODE says: it has no network access.
  const market = new MockDataForSeo({ target: { ...providerScope(business), prominence: scan.prominence } });
  const plan = planSkips({
    points: buildGrid({ centerLat: grid.centerLat, centerLng: grid.centerLng, size: grid.gridSize, radiusKm: grid.radiusKm }),
    water: await loadWaterIndex(),
    businessType: business.businessType,
    serviceAreas: [],
    rules: { ...DEFAULT_RULES, skipWater: true, overrides: scan.overrides },
  });
  const points: PointInsert[] = [];
  const results: ResultInsert[] = [];
  const ranks: Array<number | null> = [];
  for (const p of plan) {
    const point = { id: nextId(), row: p.row, col: p.col, lat: p.lat, lng: p.lng };
    if (p.skip) {
      points.push({ ...point, skipReason: p.skip });
      continue;
    }
    const { items } = await market.liveSearch({
      keyword: tracker.keyword,
      coordinate: formatLocationCoordinate(p, SEARCH.zoom),
      searchType: SEARCH.searchType,
      languageCode: SEARCH.languageCode,
      device: SEARCH.device,
      depth: SEARCH.depth,
    });
    const { rank, rows } = interpretResults(point, items, { ...business, cid: null }, nextId);
    points.push({ ...point, status: "completed", rank });
    results.push(...rows);
    ranks.push(rank);
  }
  return { points, results, metrics: computeMetrics(ranks), summary: summarizePlan(plan) };
}

/** Pins the simulated market's duplicate-listing pair ("X" and "X LLC"), so the "possible duplicate" flag shows. */
function duplicatePins(rows: ResultInsert[]): { identity: string; name: string }[] {
  const others = rows.filter((r) => !r.isTarget);
  const twin = others.find((r) => r.name.endsWith(" LLC"));
  const original = twin && others.find((r) => r.name === twin.name.replace(/ LLC$/, ""));
  if (!twin || !original) return [];
  const identities = assignIdentities(rows);
  return [twin, original].map((r) => ({ identity: identities.get(r.id) ?? "", name: r.name }));
}
