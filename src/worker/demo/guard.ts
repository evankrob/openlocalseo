// Demo businesses are read-only: no scans, schedules, profile refreshes or
// edits. That keeps made-up data from ever costing money or reaching outside,
// and means nobody can build real work on it that "Remove demo data" would
// then delete. Report links and competitor pins are allowed: they only show
// the demo data, and the removal prompt says they go with it.
import { eq } from "drizzle-orm";
import { AppError } from "@/shared/errors";
import type { Db } from "../db";
import { businesses } from "../db/schema";

export function assertNotDemo(business: { isDemo: boolean }): void {
  if (business.isDemo) {
    throw new AppError("VALIDATION_ERROR", "This is demo data, so it can't be scanned, scheduled or changed. Add your own business to do that.");
  }
}

/** The same rule for a tracker the caller has already loaded for its own workspace. */
export async function assertTrackerNotDemo(db: Db, tracker: { businessId: string }): Promise<void> {
  const [business] = await db.select({ isDemo: businesses.isDemo }).from(businesses).where(eq(businesses.id, tracker.businessId));
  if (business) assertNotDemo(business);
}

/** Ids of every demo business, for cron queries that must leave them out. */
export const demoBusinessIds = (db: Db) => db.select({ id: businesses.id }).from(businesses).where(eq(businesses.isDemo, true));
