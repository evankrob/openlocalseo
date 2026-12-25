import { and, desc, eq, gte, notInArray, sql } from "drizzle-orm";
import { first } from "@/shared/assert";
import { creditsToUsd } from "@/shared/pricing";
import type { Db } from "../db";
import { RECENT_CALLS_LIMIT } from "@/shared/limits";
import { apiCalls, creditLedger, scans, trackers } from "../db/schema";
import { demoBusinessIds } from "../demo/guard";
import { getBalance } from "./credits";

/** Cost tracking summary for the Usage page: provider spend, scans, balance. */
export async function getUsageSummary(db: Db, workspaceId: string, billingMode: "byok" | "hosted", now = new Date()) {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  // Aggregate selects (no GROUP BY) always return exactly one row.
  const month = first(await db
    .select({
      calls: sql<number>`count(*)`,
      tasks: sql<number>`coalesce(sum(${apiCalls.taskCount}), 0)`,
      costUsd: sql<number>`coalesce(sum(${apiCalls.costUsd}), 0)`,
    })
    .from(apiCalls)
    .where(and(eq(apiCalls.workspaceId, workspaceId), eq(apiCalls.mode, "live"), gte(apiCalls.createdAt, monthStart))), "usage month totals");
  const mock = first(await db
    .select({ costUsd: sql<number>`coalesce(sum(${apiCalls.costUsd}), 0)` })
    .from(apiCalls)
    .where(and(eq(apiCalls.workspaceId, workspaceId), eq(apiCalls.mode, "mock"), gte(apiCalls.createdAt, monthStart))), "usage mock totals");
  const scanCount = first(await db
    .select({ n: sql<number>`count(*)` })
    .from(scans)
    .innerJoin(trackers, eq(trackers.id, scans.trackerId))
    // Demo scans were never run, so they are not usage.
    .where(and(eq(scans.workspaceId, workspaceId), gte(scans.createdAt, monthStart), notInArray(trackers.businessId, demoBusinessIds(db)))), "usage scan count");

  const recentCalls = await db
    .select({
      id: apiCalls.id,
      scanId: apiCalls.scanId,
      mode: apiCalls.mode,
      path: apiCalls.path,
      taskCount: apiCalls.taskCount,
      costUsd: apiCalls.costUsd,
      createdAt: apiCalls.createdAt,
    })
    .from(apiCalls)
    .where(eq(apiCalls.workspaceId, workspaceId))
    .orderBy(desc(apiCalls.createdAt))
    .limit(RECENT_CALLS_LIMIT);

  const hosted = billingMode === "hosted";
  const ledger = hosted
    ? await db
        .select({ id: creditLedger.id, delta: creditLedger.delta, reason: creditLedger.reason, scanId: creditLedger.scanId, createdAt: creditLedger.createdAt })
        .from(creditLedger)
        .where(eq(creditLedger.workspaceId, workspaceId))
        .orderBy(desc(creditLedger.createdAt))
        .limit(25)
    : [];
  const balance = hosted ? await getBalance(db, workspaceId) : null;

  return {
    billingMode,
    monthStart,
    /** Real DataForSEO spend this month (live calls only). */
    providerCostUsd: Number(month.costUsd),
    providerCalls: Number(month.calls),
    providerTasks: Number(month.tasks),
    /** Simulated cost from the mock provider; never real money. */
    simulatedCostUsd: Number(mock.costUsd),
    scans: Number(scanCount.n),
    credits: hosted ? { balance, balanceUsd: creditsToUsd(balance ?? 0), ledger } : null,
    recentCalls,
  };
}
