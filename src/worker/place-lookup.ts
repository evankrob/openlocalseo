// Looking a business up by its Google place ID is a paid call, and the same
// "add business" request can arrive twice at once (a repeated assistant call, a
// double tap), each time in another Worker. So a lookup is claimed in the
// database before it is paid for: one caller looks up and saves the business, and
// the others wait and get that business.
//
// The claim is the lookup's own `api_calls` row, written before the call under an
// id that only one caller can take. When the work ends it gets a normal id, which
// lets the next caller in. A Worker that dies halfway leaves the row behind as
// "cost not confirmed", so a payment never goes unseen.
import { and, eq, gt, lt } from "drizzle-orm";
import { AppError } from "@/shared/errors";
import type { WorkspaceId } from "@/shared/ids";
import type { Db } from "./db";
import { apiCalls } from "./db/schema";
import { ChargedTaskError } from "./dataforseo/envelope";
import type { CallBilling, DataForSeoProvider } from "./dataforseo/types";
import { newId } from "./lib";

/** Longer than a lookup (60s), a geocode (10s) and the save can take: the claim's owner is gone. */
export const CLAIM_EXPIRES_MS = 90_000;
const POLL_MS = 500;
/** 40 seconds: assistants give up on a call after about a minute. */
const MAX_POLLS = 80;

const PATH = "v3/business_data/google/my_business_info/live";
export const COST_NOT_CONFIRMED = `${PATH} (cost not confirmed)`;

/** Answered, but certainly not billed. */
const NOT_BILLED = new Set(["DATAFORSEO_AUTH_FAILED", "RATE_LIMITED"]);

export type LookupDeps = {
  db: Db;
  provider: DataForSeoProvider;
  now?: () => Date;
  /** Pause between looks while another request holds the claim (tests replace it). */
  wait?: (ms: number) => Promise<void>;
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `work` (the paid lookup and the save) for one caller at a time per place
 * ID. `findDone` returns what an earlier caller saved, if anything. `work` reports
 * the bill through `billed` as soon as it knows it.
 */
export async function lookUpOnce<T>(
  deps: LookupDeps,
  workspaceId: WorkspaceId,
  placeId: string,
  findDone: () => Promise<T | undefined>,
  work: (billed: (billing: CallBilling) => Promise<void>) => Promise<T>,
): Promise<T> {
  const { db, provider, wait = pause } = deps;
  const now = () => deps.now?.() ?? new Date();
  const claimId = `lookup:${workspaceId}:${encodeURIComponent(placeId)}`;
  const claimMadeAt = (createdAt: string) => and(eq(apiCalls.id, claimId), eq(apiCalls.workspaceId, workspaceId), eq(apiCalls.createdAt, createdAt));
  const newRow = (createdAt: string) => ({ workspaceId, scanId: null, provider: "dataforseo", mode: provider.mode, taskCount: 1, costUsd: 0, path: COST_NOT_CONFIRMED, createdAt });
  /** Ids of lookups that ended without a business: the claim id, then ":" and something random. */
  const failedId = () => `${claimId}:${newId()}`;

  let waitedFor: string | null = null;
  let claimedAt: string | null = null;
  for (let poll = 0; claimedAt === null; poll++) {
    const at = now().toISOString();
    const [claimed] = await db.insert(apiCalls).values({ id: claimId, ...newRow(at) }).onConflictDoNothing().returning({ id: apiCalls.id });
    if (claimed) {
      claimedAt = at;
      break;
    }
    const [other] = await db.select({ createdAt: apiCalls.createdAt }).from(apiCalls).where(and(eq(apiCalls.id, claimId), eq(apiCalls.workspaceId, workspaceId)));
    if (!other) continue; // It ended just now.
    if (now().getTime() - Date.parse(other.createdAt) > CLAIM_EXPIRES_MS) {
      await db.update(apiCalls).set({ id: failedId() }).where(claimMadeAt(other.createdAt));
      continue;
    }
    waitedFor = other.createdAt;
    if (poll >= MAX_POLLS) {
      throw new AppError("RATE_LIMITED", "This business is already being added by another request that has not finished. Look for it in your businesses in a minute, and only add it again if it is not there.", { retryAfterSeconds: "60" });
    }
    await wait(POLL_MS);
  }
  const mine = claimMadeAt(claimedAt);

  let bill: CallBilling | null = null;
  const billed = async (billing: CallBilling) => {
    bill = billing;
    const paid = { path: billing.path.join("/"), costUsd: billing.costUsd };
    const saved = await db.update(apiCalls).set(paid).where(mine).returning({ id: apiCalls.id });
    // Taken over as expired: the cost still counts.
    if (saved.length === 0) await db.insert(apiCalls).values({ ...newRow(now().toISOString()), ...paid, id: failedId() });
  };
  let calling = false;
  try {
    const done = await findDone();
    if (done) {
      await db.delete(apiCalls).where(mine);
      return done;
    }
    if (waitedFor) {
      const [charged] = await db
        .select({ id: apiCalls.id })
        .from(apiCalls)
        .where(and(eq(apiCalls.workspaceId, workspaceId), gt(apiCalls.id, `${claimId}:`), lt(apiCalls.id, `${claimId};`), eq(apiCalls.createdAt, waitedFor)));
      if (charged) {
        throw new AppError("UPSTREAM_UNAVAILABLE", "Another request just looked up this place ID and could not add the business. That lookup may have been charged, so it was not repeated. Check the place ID, then try again.");
      }
    }
    calling = true;
    const result = await work(billed);
    await db.update(apiCalls).set({ id: newId() }).where(mine);
    return result;
  } catch (error) {
    if (!bill && error instanceof ChargedTaskError) await billed(error.billing);
    const cost = (bill as CallBilling | null)?.costUsd;
    const free = !calling || cost === 0 || (cost === undefined && error instanceof AppError && NOT_BILLED.has(error.code));
    // Let the next caller in. A row that cost something, or may have, stays.
    if (free) await db.delete(apiCalls).where(mine);
    else await db.update(apiCalls).set({ id: failedId() }).where(mine);
    if (!free && cost === undefined) {
      if (!(error instanceof AppError)) console.error("business.place-lookup-failed", { message: error instanceof Error ? error.message : "unknown error" });
      const [code, what] = error instanceof AppError ? [error.code, error.message] : ["UPSTREAM_UNAVAILABLE" as const, "The lookup got no answer from DataForSEO"];
      throw new AppError(code, `${what}. It may still have been charged: check your DataForSEO account before trying again.`);
    }
    throw error;
  }
}
