import type { Geocoder } from "../geocode";
// Scan pipeline, run by the queue consumer. A scan moves
//   queued -> posting -> polling -> completed | failed
// "post" submits every grid point (or fans out live searches), "collect" /
// "live" jobs fetch results for a chunk of points, and whichever job
// finishes the last point finalizes the scan (metrics, credit settlement).
// Every step is idempotent: queue messages can be delivered twice. Work that
// costs money is claimed before the paid call and its result is saved together
// with its cost, so a repeated or half-finished job never pays again.
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { computeMetrics, normalizeRank } from "@/shared/metrics";
import type { BatchItem } from "drizzle-orm/batch";
import { creditsForProviderUsd, roundUsd } from "@/shared/pricing";
import { chargeOverage, refundCredits } from "../billing/credits";
import { billedProviderFor, providerScope } from "../billing/spend";
import { createAlertsSafely } from "../alerts";
import type { Db } from "../db";
import { batchRaw, execBatch } from "../db/raw";
import { apiCalls, businesses, scanPoints, scanResults, scans, trackers } from "../db/schema";
import type { DataForSeoProvider, LiveSearchInput, MapResult, ProviderScope } from "../dataforseo/types";
import { MAX_TASKS_PER_POST } from "../dataforseo/types";
import { handleGbpJob } from "../gbp/process";
import { chunk, newId, nowIso } from "../lib";
import type { WebhookSender } from "../notify";
import type { RateLimiter } from "../ratelimit";
import { ABANDONED_AFTER_SECONDS, ABANDONED_MESSAGE, COLLECT_CHUNK, LIVE_CHUNK, type ScanJob } from "./jobs";
import { businessKey, isTargetBusiness } from "./match";
import { pointCoordinate, type ScanDeps } from "./service";
import { insertResultsSql, updatePoints, updatePointsSql, type PointUpdate, type ResultInsert } from "./sql";

export interface RawStore {
  put(key: string, body: string): Promise<void>;
  /** Deletes up to `limit` objects under the prefix; resolves to how many it deleted. */
  deletePrefix?(prefix: string, limit: number): Promise<number>;
}

export type ProcessDeps = ScanDeps & {
  provider: DataForSeoProvider;
  /** Builds a provider for one business (the local simulated market); unset = `provider` for all. */
  scopeProvider?: (scope: ProviderScope) => DataForSeoProvider;
  raw?: RawStore;
  now?: () => Date;
  /** Address geocoder for new businesses; defaults to Nominatim. */
  geocode?: Geocoder;
  /** Alert webhook sender. Unset (tests, local dev) = no outbound notifications. */
  notify?: WebhookSender;
  /** Workers ExecutionContext.waitUntil, to let a notification outlive the job. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Request throttling for the HTTP API and MCP. Unset (tests, queue consumer) = no limits. */
  rateLimiter?: RateLimiter;
};

type ScanRow = typeof scans.$inferSelect;
type PointRow = typeof scanPoints.$inferSelect;
type BusinessRow = typeof businesses.$inferSelect;

export async function handleScanJob(deps: ProcessDeps, job: ScanJob): Promise<void> {
  switch (job.type) {
    case "post":
      return handlePost(deps, job.scanId, job.check);
    case "collect":
      return handleCollect(deps, job.scanId, job.pointIds);
    case "live":
      return handleLive(deps, job.scanId, job.pointIds, job.check);
    case "gbp_snapshot":
    case "gbp_reviews_collect":
      return handleGbpJob(deps, job);
  }
}

async function loadScan(db: Db, scanId: string) {
  const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
  return scan;
}

// A job can run just before the post step flips the scan to "polling".
const isActive = (scan: ScanRow) => scan.status === "posting" || scan.status === "polling";

async function loadTarget(db: Db, trackerId: string): Promise<BusinessRow | undefined> {
  const [row] = await db
    .select({ business: businesses })
    .from(trackers)
    .innerJoin(businesses, eq(businesses.id, trackers.businessId))
    .where(eq(trackers.id, trackerId));
  return row?.business;
}

/** Usage row plus the scan's running cost, for the same batch as what the money bought. */
function apiCallStatements(
  deps: ProcessDeps,
  scan: ScanRow,
  path: string[],
  costUsd: number,
  taskCount: number,
): BatchItem<"sqlite">[] {
  if (costUsd <= 0 && taskCount === 0) return [];
  return [
    deps.db.insert(apiCalls).values({
      id: newId(),
      workspaceId: scan.workspaceId,
      scanId: scan.id,
      provider: "dataforseo",
      mode: deps.provider.mode,
      path: path.join("/"),
      taskCount,
      costUsd,
    }),
    deps.db
      .update(scans)
      .set({ costUsd: sql`round(${scans.costUsd} + ${costUsd}, 6)` })
      .where(eq(scans.id, scan.id)),
  ];
}

/**
 * Saves what a paid call returned, all or nothing. The call cannot be repeated,
 * so a brief database error gets one more try before the result is given up.
 * If the first try did land and only its answer was lost, the usage row's id
 * is taken and the second try changes nothing.
 */
async function savePaid(db: Db, statements: BatchItem<"sqlite">[]) {
  if (statements.length === 0) return;
  try {
    await execBatch(db, statements);
  } catch (error) {
    console.warn("scan.save-paid-retry", { message: error instanceof Error ? error.message : "unknown error" });
    await execBatch(db, statements);
  }
}

type ChargedError = { billing?: { path: string[]; costUsd: number } };

// ---- post ------------------------------------------------------------------

async function handlePost(deps: ProcessDeps, scanId: string, check = false) {
  const { db } = deps;
  // Claim the scan; a redelivered message finds it already claimed.
  const claimed = await db
    .update(scans)
    .set({ status: "posting" })
    .where(and(eq(scans.id, scanId), eq(scans.status, "queued")))
    .returning({ id: scans.id });
  if (claimed.length === 0) {
    // Redelivered while posting: finish the free steps. Never re-post (it would bill twice).
    const existing = await loadScan(db, scanId);
    if (existing?.status === "posting") await resumeAfterPost(deps, existing, check);
    return;
  }

  const scan = (await loadScan(db, scanId))!;
  // Skipped points (water, outside area, user) stay "skipped": they are never posted, searched or charged.
  const points = await db
    .select()
    .from(scanPoints)
    .where(and(eq(scanPoints.scanId, scanId), eq(scanPoints.status, "pending")))
    .orderBy(scanPoints.row, scanPoints.col);

  if (scan.queueMode === "live") {
    await startLive(deps, scanId, points);
    return;
  }

  const business = await loadTarget(db, scan.trackerId);
  const posted: PointUpdate[] = [];

  for (const group of chunk(points, MAX_TASKS_PER_POST)) {
    let result;
    try {
      result = await billedProviderFor(deps, scan, business && providerScope(business)).postTasks({
        keyword: scan.keyword,
        searchType: scan.searchType,
        coordinates: group.map((p) => pointCoordinate(p, scan.zoom)),
        languageCode: scan.languageCode,
        device: scan.device,
        depth: scan.depth,
        queue: scan.queueMode as "standard" | "priority",
      });
    } catch (error) {
      // Never replayed: a failed post may still have been billed upstream.
      const message = error instanceof Error ? error.message : "Submitting tasks failed";
      console.warn("scan.post-failed", { scanId, message });
      const charged = (error as ChargedError).billing;
      await savePaid(db, [
        batchRaw(db, updatePointsSql(group.map((p) => ({ id: p.id, status: "failed" as const, error: message })))),
        ...(charged ? apiCallStatements(deps, scan, charged.path, charged.costUsd, group.length) : []),
      ]);
      continue;
    }
    // Saved before the next group is posted, so stopping there cannot lose tasks already paid for.
    const { taskIds, billing } = result;
    const updates = group.map((point, i): PointUpdate => {
      const taskId = taskIds[i];
      return taskId ? { id: point.id, status: "posted", taskId } : { id: point.id, status: "failed", error: "Rejected by DataForSEO" };
    });
    await savePaid(db, [
      batchRaw(db, updatePointsSql(updates)),
      ...apiCallStatements(deps, scan, billing.path, billing.costUsd, group.length),
    ]);
    posted.push(...updates.filter((u) => u.status === "posted"));
  }

  await startCollecting(deps, scan, posted.map((p) => p.id));
}

async function startCollecting(deps: ProcessDeps, scan: ScanRow, postedIds: string[]) {
  const { db, queue, config } = deps;
  if (postedIds.length > 0) {
    const delay = config.pollDelaySeconds[scan.queueMode as "standard" | "priority"];
    await queue.sendBatch(
      chunk(postedIds, COLLECT_CHUNK).map((ids) => ({
        body: { type: "collect" as const, scanId: scan.id, pointIds: ids },
        delaySeconds: delay,
      })),
    );
  }
  // Only from "posting": a scan that finished or was stopped meanwhile stays that way.
  await db.update(scans).set({ status: "polling" }).where(and(eq(scans.id, scan.id), eq(scans.status, "posting")));
  await finalizeIfDone(deps, scan.id);
}

/** Queues the live searches. Safe to repeat: each search is claimed before it is paid for. */
async function startLive(deps: ProcessDeps, scanId: string, points: PointRow[]) {
  if (points.length > 0) {
    await deps.queue.sendBatch(
      chunk(points, LIVE_CHUNK).map((c) => ({
        body: { type: "live" as const, scanId, pointIds: c.map((p) => p.id) },
      })),
    );
  }
  await deps.db.update(scans).set({ status: "polling" }).where(and(eq(scans.id, scanId), eq(scans.status, "posting")));
  await finalizeIfDone(deps, scanId);
}

async function resumeAfterPost(deps: ProcessDeps, scan: ScanRow, check: boolean) {
  const points = await deps.db.select().from(scanPoints).where(eq(scanPoints.scanId, scan.id));
  const pending = points.filter((p) => p.status === "pending");
  if (scan.queueMode === "live") return startLive(deps, scan.id, pending);
  if (pending.length > 0) {
    // The post itself is unfinished: either the first delivery is still working on it, or it stopped.
    if (!check) {
      await deps.queue.send({ type: "post", scanId: scan.id, check: true }, { delaySeconds: ABANDONED_AFTER_SECONDS });
      return;
    }
    await updatePoints(deps.db, pending.map((p) => ({ id: p.id, status: "failed" as const, error: ABANDONED_MESSAGE })));
  }
  await startCollecting(deps, scan, points.filter((p) => p.status === "posted").map((p) => p.id));
}

// ---- collect ----------------------------------------------------------------

async function handleCollect(deps: ProcessDeps, scanId: string, pointIds: string[]) {
  const { db, queue, provider, config } = deps;
  const scan = await loadScan(db, scanId);
  if (!scan || !isActive(scan)) return;

  const points = await db
    .select()
    .from(scanPoints)
    .where(and(eq(scanPoints.scanId, scanId), inArray(scanPoints.id, pointIds), eq(scanPoints.status, "posted")));
  // Already collected by an earlier delivery, which may have stopped before finishing the scan.
  if (points.length === 0) return finalizeIfDone(deps, scanId);
  const business = (await loadTarget(db, scan.trackerId))!;

  const outcomes = await Promise.all(
    points.map(async (point) => {
      try {
        return { point, outcome: await provider.getTask(scan.searchType, point.taskId!) };
      } catch (error) {
        // Transient (rate limit, upstream 5xx): leave pending, try next round.
        console.warn("scan.collect-error", { scanId, message: (error as Error).message });
        return { point, outcome: { status: "pending" as const } };
      }
    }),
  );

  const updates: PointUpdate[] = [];
  const results: ResultInsert[] = [];
  const rawPoints: unknown[] = [];
  const pending: PointRow[] = [];
  for (const { point, outcome } of outcomes) {
    if (outcome.status === "pending") pending.push(point);
    else if (outcome.status === "failed") updates.push({ id: point.id, status: "failed", error: outcome.message });
    else {
      const { rank, rows } = interpretResults(point, outcome.items, business);
      updates.push({ id: point.id, status: "completed", rank });
      results.push(...rows);
      rawPoints.push({ pointId: point.id, lat: point.lat, lng: point.lng, result: outcome.raw ?? null });
    }
  }

  await execPointResults(deps, scan, updates, results);
  await archiveRaw(deps, scan, rawPoints);

  if (pending.length > 0) {
    const waitedSeconds = ((deps.now?.() ?? new Date()).getTime() - new Date(scan.createdAt).getTime()) / 1000;
    if (waitedSeconds > config.maxScanSeconds[scan.queueMode]) {
      await updatePoints(
        db,
        pending.map((p) => ({ id: p.id, status: "failed" as const, error: "Timed out waiting for DataForSEO" })),
      );
    } else {
      await queue.send(
        { type: "collect", scanId, pointIds: pending.map((p) => p.id) },
        { delaySeconds: config.pollDelaySeconds[scan.queueMode as "standard" | "priority"] },
      );
    }
  }
  await finalizeIfDone(deps, scanId);
}

// ---- live -------------------------------------------------------------------

async function handleLive(deps: ProcessDeps, scanId: string, pointIds: string[], check = false) {
  const { db } = deps;
  const scan = await loadScan(db, scanId);
  if (!scan || !isActive(scan)) return;
  const business = (await loadTarget(db, scan.trackerId))!;
  // Claim the points before paying: the same job delivered twice finds them taken.
  const points = check
    ? []
    : await db
        .update(scanPoints)
        .set({ status: "posted" })
        .where(and(eq(scanPoints.scanId, scanId), inArray(scanPoints.id, pointIds), eq(scanPoints.status, "pending")))
        .returning();
  if (points.length === 0) return closeLive(deps, scanId, pointIds, check);

  let costUsd = 0;
  let billed = 0;
  const updates: PointUpdate[] = [];
  const results: ResultInsert[] = [];
  await Promise.all(
    points.map(async (point) => {
      const input: LiveSearchInput = {
        keyword: scan.keyword,
        searchType: scan.searchType,
        coordinate: pointCoordinate(point, scan.zoom),
        languageCode: scan.languageCode,
        device: scan.device,
        depth: scan.depth,
      };
      try {
        const result = await billedProviderFor(deps, scan, providerScope(business)).liveSearch(input);
        costUsd += result.billing.costUsd;
        billed++;
        const { rank, rows } = interpretResults(point, result.items, business);
        updates.push({ id: point.id, status: "completed", rank });
        results.push(...rows);
      } catch (error) {
        // A charged-but-failed task still carries its cost.
        const charged = (error as ChargedError).billing;
        if (charged) costUsd += charged.costUsd;
        updates.push({ id: point.id, status: "failed", error: error instanceof Error ? error.message : "Search failed" });
      }
    }),
  );
  const path = ["v3", "serp", "google", scan.searchType, "live", "advanced"];
  await savePaid(db, [
    ...pointResultStatements(db, scan, updates, results),
    ...apiCallStatements(deps, scan, path, roundUsd(costUsd), billed),
  ]);
  await finalizeIfDone(deps, scanId);
}

/** A live job whose points are all claimed or done: finish the scan, or look again once the claimer must be over. */
async function closeLive(deps: ProcessDeps, scanId: string, pointIds: string[], check: boolean) {
  const claimed = await deps.db
    .select({ id: scanPoints.id })
    .from(scanPoints)
    .where(and(eq(scanPoints.scanId, scanId), inArray(scanPoints.id, pointIds), eq(scanPoints.status, "posted")));
  if (claimed.length > 0 && !check) {
    await deps.queue.send({ type: "live", scanId, pointIds, check: true }, { delaySeconds: ABANDONED_AFTER_SECONDS });
    return;
  }
  await updatePoints(deps.db, claimed.map((p) => ({ id: p.id, status: "failed" as const, error: ABANDONED_MESSAGE })));
  await finalizeIfDone(deps, scanId);
}

// ---- shared -----------------------------------------------------------------

/** Turns one point's search results into rows, and finds the tracked business's rank in them. */
export function interpretResults(
  point: Pick<PointRow, "id">,
  items: MapResult[],
  business: Pick<BusinessRow, "placeId" | "cid" | "domain" | "name">,
  nextId: () => string = newId,
) {
  const rows: ResultInsert[] = [];
  let rank: number | null = null;
  for (const item of items) {
    const isTarget = isTargetBusiness(item, business);
    if (isTarget && (rank === null || item.rank < rank)) rank = item.rank;
    const id = nextId();
    rows.push({
      id,
      pointId: point.id,
      rank: item.rank,
      businessKey: businessKey(item, id),
      name: item.name,
      placeId: item.placeId,
      cid: item.cid,
      domain: item.domain,
      rating: item.rating,
      ratingCount: item.ratingCount,
      category: item.category,
      address: item.address,
      phone: item.phone,
      isTarget,
    });
  }
  return { rank: normalizeRank(rank), rows };
}

/**
 * One batch: the points' results and their new status. Old rows for the same
 * points go first, so two jobs collecting the same point leave one set of rows.
 */
function pointResultStatements(db: Db, scan: ScanRow, updates: PointUpdate[], results: ResultInsert[]): BatchItem<"sqlite">[] {
  if (updates.length === 0) return [];
  const touched = [...new Set(results.map((r) => r.pointId))];
  return [
    ...chunk(touched, 50).map((ids) => db.delete(scanResults).where(inArray(scanResults.pointId, ids))),
    ...chunk(results, 200).map((group) => batchRaw(db, insertResultsSql(scan.id, group))),
    batchRaw(db, updatePointsSql(updates)),
  ];
}

async function execPointResults(deps: ProcessDeps, scan: ScanRow, updates: PointUpdate[], results: ResultInsert[]) {
  const statements = pointResultStatements(deps.db, scan, updates, results);
  if (statements.length > 0) await execBatch(deps.db, statements);
}

async function archiveRaw(deps: ProcessDeps, scan: ScanRow, rawPoints: unknown[]) {
  if (rawPoints.length > 0 && deps.raw) {
    const key = `raw/${scan.workspaceId}/${scan.id}/${newId()}.json`;
    try {
      await deps.raw.put(key, JSON.stringify({ scanId: scan.id, keyword: scan.keyword, points: rawPoints }));
      await deps.db.update(scans).set({ rawR2Key: `raw/${scan.workspaceId}/${scan.id}/` }).where(eq(scans.id, scan.id));
    } catch (error) {
      // The archive is best-effort; the scan's data is already in D1.
      console.warn("scan.raw-archive-failed", { scanId: scan.id, message: (error as Error).message });
    }
  }
}

/** Finishes the scan once no point is still waiting. Safe to call repeatedly. */
async function finalizeIfDone(deps: ProcessDeps, scanId: string) {
  const { db } = deps;
  // Skipped points are final from the start: they are not counted as completed or failed.
  const points = (await db.select().from(scanPoints).where(eq(scanPoints.scanId, scanId))).filter((p) => p.status !== "skipped");
  if (points.some((p) => p.status === "pending" || p.status === "posted")) return;

  const completed = points.filter((p) => p.status === "completed");
  const failedCount = points.length - completed.length;
  const firstError = points.find((p) => p.status === "failed")?.error ?? null;
  const metrics = computeMetrics(completed.map((p) => p.rank));

  const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
  if (!scan) return;
  const succeeded = completed.length > 0;
  const error = !succeeded
    ? (firstError ?? "No points completed")
    : failedCount > 0
      ? `${failedCount} of ${points.length} points failed (${firstError ?? "unknown error"}); metrics cover the ${completed.length} that completed`
      : null;

  // Only one finalizer wins this transition and settles the credits.
  const won = await db
    .update(scans)
    .set({
      status: succeeded ? "completed" : "failed",
      completedAt: nowIso(deps.now?.()),
      error,
      arp: metrics.arp,
      atrp: metrics.atrp,
      solv: metrics.solv,
      foundPoints: metrics.foundPoints,
      top3Points: metrics.top3Points,
    })
    .where(and(eq(scans.id, scanId), inArray(scans.status, ["posting", "polling"])))
    .returning({ id: scans.id, costUsd: scans.costUsd });
  const [winner] = won;
  if (!winner) return;
  await settleCredits(deps, scan, winner.costUsd);
  // Inside the same once-only step as settlement; never fails the scan.
  if (succeeded) await createAlertsSafely(deps, scanId, failedCount);
}

/** Bills the real cost against the hold: refund the unused part, or charge the overage. */
export async function settleCredits(deps: ProcessDeps, scan: ScanRow, costUsd: number) {
  if (deps.config.billingMode !== "hosted" || scan.reservedCredits === 0) return;
  const billed = creditsForProviderUsd(costUsd, deps.config.markup);
  await deps.db.update(scans).set({ billedCredits: billed }).where(eq(scans.id, scan.id));
  if (billed < scan.reservedCredits) await refundCredits(deps.db, scan.workspaceId, scan.reservedCredits - billed, scan.id);
  else if (billed > scan.reservedCredits) await chargeOverage(deps.db, scan.workspaceId, billed - scan.reservedCredits, scan.id);
}

/**
 * Cron safety net: fails scans stuck in an active state (a crashed consumer,
 * a message that exhausted its retries) and returns unspent credits.
 */
export async function reapStaleScans(deps: ProcessDeps, olderThanSeconds = 6 * 3600): Promise<number> {
  const cutoff = new Date((deps.now?.() ?? new Date()).getTime() - olderThanSeconds * 1000).toISOString();
  const stale = await deps.db
    .select()
    .from(scans)
    .where(and(inArray(scans.status, ["queued", "posting", "polling"]), lt(scans.createdAt, cutoff)));
  let reaped = 0;
  for (const scan of stale) {
    const won = await deps.db
      .update(scans)
      .set({ status: "failed", error: "Scan timed out and was stopped", completedAt: nowIso(deps.now?.()) })
      .where(and(eq(scans.id, scan.id), inArray(scans.status, ["queued", "posting", "polling"])))
      .returning({ costUsd: scans.costUsd });
    const [winner] = won;
    if (!winner) continue;
    await deps.db
      .update(scanPoints)
      .set({ status: "failed", error: "Scan timed out" })
      .where(and(eq(scanPoints.scanId, scan.id), inArray(scanPoints.status, ["pending", "posted"])));
    await settleCredits(deps, scan, winner.costUsd);
    reaped++;
  }
  return reaped;
}

