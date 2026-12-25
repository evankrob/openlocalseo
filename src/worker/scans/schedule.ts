// Monthly scheduled scans. A daily Cron tick calls runDueSchedules; each
// tracker with schedule_frequency=monthly carries its own next_run_at.
import { and, asc, eq, isNull, lte, notInArray } from "drizzle-orm";
import { AppError } from "@/shared/errors";
import { asTrackerId, asWorkspaceId } from "@/shared/ids";
import { scans, trackers } from "../db/schema";
import { demoBusinessIds } from "../demo/guard";
import { newId } from "../lib";
import type { ProcessDeps } from "./process";
import { createScan } from "./service";

export const MAX_SCHEDULE_DAY = 28;
/**
 * Most grids started by one daily tick. Each takes about 6 database calls and a Worker gets 1000 per run,
 * so going on would fail halfway through a grid and lose its month. The rest stay due for the next tick.
 */
export const SCANS_PER_TICK = 100;

/** First `day` of a month at 00:00 UTC strictly after `after`. Day is 1-28 so every month has it. */
export function nextMonthlyRun(after: Date, day: number): Date {
  const d = Math.min(Math.max(Math.floor(day), 1), MAX_SCHEDULE_DAY);
  const thisMonth = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), d));
  return thisMonth.getTime() > after.getTime()
    ? thisMonth
    : new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth() + 1, d));
}

export type ScheduleRunSummary = { started: number; failed: number };

export async function runDueSchedules(deps: ProcessDeps): Promise<ScheduleRunSummary> {
  const now = deps.now?.() ?? new Date();
  const due = await deps.db
    .select()
    .from(trackers)
    .where(
      and(
        eq(trackers.scheduleFrequency, "monthly"),
        isNull(trackers.archivedAt),
        notInArray(trackers.businessId, demoBusinessIds(deps.db)),
        lte(trackers.nextRunAt, now.toISOString()),
      ),
    )
    .orderBy(asc(trackers.nextRunAt), asc(trackers.id))
    .limit(SCANS_PER_TICK);

  let started = 0;
  let failed = 0;
  for (const tracker of due) {
    let advanced;
    try {
      // Advance first, conditioned on the value we read: an overlapping cron
      // invocation that lost the race gets no rows and skips this tracker.
      advanced = await deps.db
        .update(trackers)
        .set({ nextRunAt: nextMonthlyRun(now, tracker.scheduleDay).toISOString() })
        .where(and(eq(trackers.id, tracker.id), eq(trackers.nextRunAt, tracker.nextRunAt!)))
        .returning({ id: trackers.id });
    } catch (error) {
      // Still due, so tomorrow's tick picks it up. The other trackers go on.
      console.error("schedule.advance-failed", { trackerId: tracker.id, error: error instanceof Error ? error.message : "unknown error" });
      continue;
    }
    if (advanced.length === 0) continue;

    try {
      await createScan(deps, asWorkspaceId(tracker.workspaceId), asTrackerId(tracker.id), { trigger: "schedule" });
      started++;
    } catch (error) {
      // Someone's scan of this tracker is running right now: it is this month's scan, not a failure to retry.
      if (error instanceof AppError && error.code === "SCAN_IN_PROGRESS") {
        console.log("schedule.already-running", { trackerId: tracker.id });
        continue;
      }
      failed++;
      const reason = error instanceof AppError ? `${error.code}: ${error.message}` : "Could not start scheduled scan";
      console.warn("schedule.scan-not-started", { trackerId: tracker.id, reason });
      // Leave a visible failed scan in the history instead of skipping silently.
      await recordFailedScheduledScan(deps, tracker, reason);
    }
  }

  return { started, failed };
}

async function recordFailedScheduledScan(
  deps: ProcessDeps,
  tracker: typeof trackers.$inferSelect,
  reason: string,
) {
  try {
    await deps.db.insert(scans).values({
      id: newId(),
      workspaceId: tracker.workspaceId,
      trackerId: tracker.id,
      status: "failed",
      trigger: "schedule",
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
      totalPoints: tracker.gridSize * tracker.gridSize,
      estimatedCostUsd: 0,
      error: reason,
      createdAt: (deps.now?.() ?? new Date()).toISOString(),
      completedAt: (deps.now?.() ?? new Date()).toISOString(),
    });
  } catch (error) {
    console.error("schedule.record-failed-scan", error);
  }
}
