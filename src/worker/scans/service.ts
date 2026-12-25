import { and, desc, eq, gt, gte, isNull, ne } from "drizzle-orm";
import { formatLocationCoordinate } from "@/shared/grid";
import { estimateScanCostUsd, type QueueMode } from "@/shared/pricing";
import { AppError } from "@/shared/errors";
import { asScanId, type ScanId, type TrackerId, type WorkspaceId } from "@/shared/ids";
import type { AppConfig } from "../config";
import type { Db } from "../db";
import { businesses, scans, trackers } from "../db/schema";
import { assertNotDemo } from "../demo/guard";
import { errorForLog, newId, nowIso } from "../lib";
import type { ScanQueue } from "./jobs";
import { planTrackerGrid, rulesOf } from "./skip";
import { insertPoints } from "./sql";

export type ScanDeps = {
  db: Db;
  queue: ScanQueue;
  config: AppConfig;
  /** Injectable clock (tests); defaults to the real time. */
  now?: () => Date;
};

export type ScanQuote = {
  /**
   * Points that will actually be sent to the provider (and charged). Skipped
   * points (water, outside area, user) are not included: any cost estimate
   * must use this number, never gridSize squared.
   */
  points: number;
  /** All points in the grid, scanned or not. */
  gridPoints: number;
  skippedPoints: number;
  queueMode: QueueMode;
  /** What DataForSEO will charge (upper bound), in USD. */
  providerCostUsd: number;
  /** What the scan will cost on your DataForSEO account (upper bound); same as providerCostUsd. */
  chargedUsd: number;
};

export function quoteScan(gridSize: number, queueMode: QueueMode): ScanQuote {
  return quoteScanPoints(gridSize * gridSize, 0, queueMode);
}

/** The quote for a grid after skipping: `scannablePoints` are charged, `skippedPoints` are free. */
export function quoteScanPoints(
  scannablePoints: number,
  skippedPoints: number,
  queueMode: QueueMode,
): ScanQuote {
  const providerCostUsd = estimateScanCostUsd(scannablePoints, queueMode);
  return {
    points: scannablePoints,
    gridPoints: scannablePoints + skippedPoints,
    skippedPoints,
    queueMode,
    providerCostUsd,
    chargedUsd: providerCostUsd,
  };
}

export type CreateScanOptions = {
  trigger: "manual" | "schedule" | "mcp";
  /** Refuse to start if the estimated charge (USD) is above this. */
  maxCostUsd?: number;
  /**
   * The tracker's newest scan as the caller last saw it (null = none). When a
   * newer one exists, nothing starts: the caller was about to pay again for a
   * scan someone just ran (a lost answer, a second tab, another person).
   */
  lastSeenScanId?: ScanId | null;
  /**
   * For callers that did not say what they last saw (MCP): refuse when the
   * tracker already has a scan newer than this, unless `lastSeenScanId` is given.
   */
  noScanSince?: Date;
};

const ACTIVE = ["queued", "posting", "polling"] as const;

/** Creates a scan for a tracker and queues it. */
export async function createScan(
  deps: ScanDeps,
  workspaceId: WorkspaceId,
  trackerId: TrackerId,
  options: CreateScanOptions,
): Promise<{ scanId: ScanId; quote: ScanQuote }> {
  const { db, queue } = deps;
  const [tracker] = await db
    .select()
    .from(trackers)
    .where(and(eq(trackers.id, trackerId), eq(trackers.workspaceId, workspaceId), isNull(trackers.archivedAt)));
  if (!tracker) throw new AppError("NOT_FOUND", "Tracker not found");

  const [business] = await db
    .select({ id: businesses.id, businessType: businesses.businessType, isDemo: businesses.isDemo })
    .from(businesses)
    .where(and(eq(businesses.id, tracker.businessId), eq(businesses.workspaceId, workspaceId)));
  if (!business) throw new AppError("NOT_FOUND", "Business not found");
  assertNotDemo(business);

  // Skipped points are decided here, once, and stored on the scan: history never changes
  // when a rule or an override changes later, and they are never sent to the provider.
  const { points: planned, summary } = await planTrackerGrid(
    db,
    workspaceId,
    business,
    { centerLat: tracker.centerLat, centerLng: tracker.centerLng, size: tracker.gridSize, radiusKm: tracker.radiusKm },
    rulesOf(tracker),
  );
  if (summary.scannablePoints === 0) {
    throw new AppError("VALIDATION_ERROR", "Every point in this grid would be skipped, so there is nothing to scan. Include some points or change the grid.");
  }

  const quote = quoteScanPoints(summary.scannablePoints, summary.skippedPoints, tracker.queueMode);
  if (options.maxCostUsd !== undefined && quote.chargedUsd > options.maxCostUsd) {
    throw new AppError(
      "COST_CEILING_EXCEEDED",
      `Estimated cost $${quote.chargedUsd} is above the approved maximum of $${options.maxCostUsd}`,
    );
  }

  const scanId = asScanId(newId());
  try {
    await db.insert(scans).values({
      id: scanId,
      workspaceId,
      trackerId,
      status: "queued",
      trigger: options.trigger,
      keyword: tracker.keyword,
      centerLat: tracker.centerLat,
      centerLng: tracker.centerLng,
      gridSize: tracker.gridSize,
      radiusKm: tracker.radiusKm,
      zoom: tracker.zoom,
      searchType: tracker.searchType,
      queueMode: tracker.queueMode,
      device: tracker.device,
      languageCode: tracker.languageCode,
      depth: tracker.depth,
      totalPoints: summary.scannablePoints,
      skippedPoints: summary.skippedPoints,
      estimatedCostUsd: quote.providerCostUsd,
      createdAt: nowIso(deps.now?.()),
    });
  } catch (error) {
    // The partial unique index allows one active scan per tracker.
    if (String(error).includes("UNIQUE") || String((error as Error).cause).includes("UNIQUE")) {
      throw new AppError("SCAN_IN_PROGRESS", "A scan is already running for this tracker");
    }
    throw error;
  }

  let sending = false;
  try {
    // Checked after the insert: this row now blocks other starts, so none can slip in between.
    if (options.lastSeenScanId !== undefined) await assertNoUnseenScan(db, trackerId, scanId, options.lastSeenScanId);
    else if (options.noScanSince) await assertNoScanSince(db, trackerId, scanId, options.noScanSince);
    await insertPoints(
      db,
      scanId,
      planned.map((p) => ({ id: newId(), row: p.row, col: p.col, lat: p.lat, lng: p.lng, skipReason: p.skip })),
    );
    sending = true;
    await queue.send({ type: "post", scanId });
  } catch (error) {
    // Nothing was paid yet: remove the scan, so it does not block the tracker until it times out.
    if (!sending) {
      await db.delete(scans).where(eq(scans.id, scanId));
      throw error;
    }
    const removed = await db.delete(scans).where(and(eq(scans.id, scanId), eq(scans.status, "queued"))).returning({ id: scans.id });
    // The message got through after all and is being worked on: the scan did start.
    if (removed.length === 0) return { scanId, quote };
    console.error("scan.queue-failed", { scanId, error: errorForLog(error) });
    throw new AppError("UPSTREAM_UNAVAILABLE", "The scan could not be started, and nothing was charged. Try again in a moment.");
  }
  return { scanId, quote };
}

async function assertNoUnseenScan(db: Db, trackerId: TrackerId, ownScanId: ScanId, lastSeen: ScanId | null) {
  const others = and(eq(scans.trackerId, trackerId), ne(scans.id, ownScanId));
  const [seen] = lastSeen ? await db.select({ createdAt: scans.createdAt }).from(scans).where(and(others, eq(scans.id, lastSeen))) : [];
  const [unseen] = await db
    .select({ id: scans.id })
    .from(scans)
    .where(seen ? and(others, gt(scans.createdAt, seen.createdAt)) : others)
    .limit(1);
  if (unseen) {
    throw new AppError("SCAN_IN_PROGRESS", "This tracker was scanned since this page last updated, so no new scan was started. Check the latest scan first.");
  }
}

async function assertNoScanSince(db: Db, trackerId: TrackerId, ownScanId: ScanId, since: Date) {
  const [recent] = await db
    .select({ id: scans.id, status: scans.status, createdAt: scans.createdAt })
    .from(scans)
    .where(and(eq(scans.trackerId, trackerId), ne(scans.id, ownScanId), gte(scans.createdAt, since.toISOString())))
    .orderBy(desc(scans.createdAt))
    .limit(1);
  if (recent) {
    throw new AppError(
      "SCAN_IN_PROGRESS",
      `This tracker already has a recent scan (${recent.id}, ${recent.status}, started ${recent.createdAt}), so no new one was started and nothing was charged. Read it with get_scan. Only if the user wants to pay for another one, call again with lastSeenScanId "${recent.id}".`,
    );
  }
}

/** Coordinate string for a grid point at the scan's fixed zoom. */
export function pointCoordinate(point: { lat: number; lng: number }, zoom: number) {
  return formatLocationCoordinate(point, zoom);
}

export { ACTIVE as ACTIVE_SCAN_STATUSES };
