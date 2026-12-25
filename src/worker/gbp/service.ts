// Google Business Profile snapshots: quoting, creation (queue the
// job), the opt-in monthly schedule and the tracking toggle.
import { and, asc, eq, gt, isNull, lte, ne } from "drizzle-orm";
import { AppError } from "@/shared/errors";
import { asBusinessId, asWorkspaceId, type BusinessId, type WorkspaceId } from "@/shared/ids";
import { GBP_REVIEWS_DEPTH, estimateGbpSnapshotCostUsd } from "@/shared/pricing";
import { getBusiness } from "../catalog";
import { assertNotDemo } from "../demo/guard";
import { businesses, gbpSnapshots } from "../db/schema";
import { errorForLog, newId, nowIso } from "../lib";
import type { ProcessDeps } from "../scans/process";
import { nextMonthlyRun } from "../scans/schedule";

export type GbpQuote = {
  reviewsDepth: number;
  /** What DataForSEO will charge (upper bound), in USD. */
  providerCostUsd: number;
  /** What the snapshot will cost on your DataForSEO account (upper bound); same as providerCostUsd. */
  chargedUsd: number;
};

export function quoteGbpSnapshot(): GbpQuote {
  const providerCostUsd = estimateGbpSnapshotCostUsd(GBP_REVIEWS_DEPTH);
  return { reviewsDepth: GBP_REVIEWS_DEPTH, providerCostUsd, chargedUsd: providerCostUsd };
}

export type CreateGbpSnapshotOptions = {
  trigger: "manual" | "schedule";
  /** Refuse to start if the estimated charge (USD) is above this. */
  maxCostUsd?: number;
  /** The newest snapshot the caller has seen (null = none); see `CreateScanOptions.lastSeenScanId`. */
  lastSeenSnapshotId?: string | null;
};

/** Day of the month monthly snapshots run on (same cadence as the default scan schedule). */
export const GBP_SCHEDULE_DAY = 1;

/** Creates a snapshot for a business and queues it. */
export async function createGbpSnapshot(
  deps: ProcessDeps,
  workspaceId: WorkspaceId,
  businessId: BusinessId,
  options: CreateGbpSnapshotOptions,
): Promise<{ snapshotId: string; quote: GbpQuote }> {
  const { db, queue } = deps;
  const business = await getBusiness(db, workspaceId, businessId);
  assertNotDemo(business);
  if (!business.placeId) {
    throw new AppError("VALIDATION_ERROR", "Profile tracking needs the business's Google place ID.");
  }
  const quote = quoteGbpSnapshot();
  if (options.maxCostUsd !== undefined && quote.chargedUsd > options.maxCostUsd) {
    throw new AppError(
      "COST_CEILING_EXCEEDED",
      `Estimated cost $${quote.chargedUsd} is above the approved maximum of $${options.maxCostUsd}`,
    );
  }

  const snapshotId = newId();
  try {
    await db.insert(gbpSnapshots).values({
      id: snapshotId,
      workspaceId,
      businessId,
      trigger: options.trigger,
      takenAt: nowIso(deps.now?.()),
      status: "queued",
    });
  } catch (error) {
    // The partial unique index allows one active snapshot per business.
    if (String(error).includes("UNIQUE") || String((error as Error).cause).includes("UNIQUE")) {
      throw new AppError("SCAN_IN_PROGRESS", "A profile refresh is already running for this business");
    }
    throw error;
  }

  let sending = false;
  try {
    // Checked after the insert: this row now blocks other starts, so none can slip in between.
    if (options.lastSeenSnapshotId !== undefined) await assertNoUnseenSnapshot(db, businessId, snapshotId, options.lastSeenSnapshotId);
    sending = true;
    await queue.send({ type: "gbp_snapshot", snapshotId });
  } catch (error) {
    // Nothing was paid yet: remove the snapshot, so it does not block the business until it times out.
    if (!sending) {
      await db.delete(gbpSnapshots).where(eq(gbpSnapshots.id, snapshotId));
      throw error;
    }
    const removed = await db
      .delete(gbpSnapshots)
      .where(and(eq(gbpSnapshots.id, snapshotId), eq(gbpSnapshots.status, "queued")))
      .returning({ id: gbpSnapshots.id });
    // The message got through after all and is being worked on: the snapshot did start.
    if (removed.length === 0) return { snapshotId, quote };
    console.error("gbp.queue-failed", { snapshotId, error: errorForLog(error) });
    throw new AppError("UPSTREAM_UNAVAILABLE", "The profile refresh could not be started, and nothing was charged. Try again in a moment.");
  }
  return { snapshotId, quote };
}

async function assertNoUnseenSnapshot(db: ProcessDeps["db"], businessId: BusinessId, ownId: string, lastSeen: string | null) {
  const others = and(eq(gbpSnapshots.businessId, businessId), ne(gbpSnapshots.id, ownId));
  const [seen] = lastSeen ? await db.select({ takenAt: gbpSnapshots.takenAt }).from(gbpSnapshots).where(and(others, eq(gbpSnapshots.id, lastSeen))) : [];
  const [unseen] = await db
    .select({ id: gbpSnapshots.id })
    .from(gbpSnapshots)
    .where(seen ? and(others, gt(gbpSnapshots.takenAt, seen.takenAt)) : others)
    .limit(1);
  if (unseen) {
    throw new AppError("SCAN_IN_PROGRESS", "This profile was refreshed since this page last updated, so nothing new was started. Check the latest numbers first.");
  }
}

/** Turns monthly tracking on or off. Enabling schedules the next run for the 1st; it does not spend anything now. */
export async function setGbpTracking(db: ProcessDeps["db"], workspaceId: WorkspaceId, businessId: BusinessId, enabled: boolean, now = new Date()) {
  const business = await getBusiness(db, workspaceId, businessId);
  assertNotDemo(business);
  if (enabled && !business.placeId) {
    throw new AppError("VALIDATION_ERROR", "Profile tracking needs the business's Google place ID.");
  }
  if (enabled === business.gbpTracking) return business;
  await db
    .update(businesses)
    .set({
      gbpTracking: enabled,
      gbpNextRunAt: enabled ? nextMonthlyRun(now, GBP_SCHEDULE_DAY).toISOString() : null,
    })
    .where(and(eq(businesses.id, businessId), eq(businesses.workspaceId, workspaceId)));
  return getBusiness(db, workspaceId, businessId);
}

export type GbpScheduleSummary = { started: number; failed: number };

/** Most profiles started by one daily tick; the rest stay due for the next one (see SCANS_PER_TICK). */
const SNAPSHOTS_PER_TICK = 40;

/** Cron: starts a snapshot for every opted-in business whose monthly run is due. */
export async function runDueGbpSnapshots(deps: ProcessDeps): Promise<GbpScheduleSummary> {
  const now = deps.now?.() ?? new Date();
  const due = await deps.db
    .select()
    .from(businesses)
    .where(
      and(
        eq(businesses.gbpTracking, true),
        eq(businesses.isDemo, false),
        isNull(businesses.archivedAt),
        lte(businesses.gbpNextRunAt, now.toISOString()),
      ),
    )
    .orderBy(asc(businesses.gbpNextRunAt), asc(businesses.id))
    .limit(SNAPSHOTS_PER_TICK);

  let started = 0;
  let failed = 0;
  for (const business of due) {
    let advanced;
    try {
      // Advance first, conditioned on the value we read: an overlapping cron
      // invocation that lost the race gets no rows and skips this business.
      advanced = await deps.db
        .update(businesses)
        .set({ gbpNextRunAt: nextMonthlyRun(now, GBP_SCHEDULE_DAY).toISOString() })
        .where(and(eq(businesses.id, business.id), eq(businesses.gbpNextRunAt, business.gbpNextRunAt!)))
        .returning({ id: businesses.id });
    } catch (error) {
      // Still due, so tomorrow's tick picks it up. The other businesses go on.
      console.error("gbp.advance-failed", { businessId: business.id, error: error instanceof Error ? error.message : "unknown error" });
      continue;
    }
    if (advanced.length === 0) continue;

    try {
      await createGbpSnapshot(deps, asWorkspaceId(business.workspaceId), asBusinessId(business.id), { trigger: "schedule" });
      started++;
    } catch (error) {
      // Someone's refresh is running right now: it is this month's snapshot, not a failure.
      if (error instanceof AppError && error.code === "SCAN_IN_PROGRESS") {
        console.log("gbp.schedule-already-running", { businessId: business.id });
        continue;
      }
      failed++;
      const reason = error instanceof AppError ? `${error.code}: ${error.message}` : "Could not start scheduled profile snapshot";
      console.warn("gbp.schedule-not-started", { businessId: business.id, reason });
      await recordFailedSnapshot(deps, business, reason);
    }
  }
  return { started, failed };
}

/** Leaves a visible failed snapshot in the history instead of skipping silently. */
async function recordFailedSnapshot(deps: ProcessDeps, business: typeof businesses.$inferSelect, reason: string) {
  const at = nowIso(deps.now?.());
  try {
    await deps.db.insert(gbpSnapshots).values({
      id: newId(),
      workspaceId: business.workspaceId,
      businessId: business.id,
      trigger: "schedule",
      takenAt: at,
      status: "failed",
      error: reason,
      completedAt: at,
    });
  } catch (error) {
    console.error("gbp.record-failed-snapshot", error);
  }
}
