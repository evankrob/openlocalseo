// What an empty trend says. A trend needs two completed scans (or profile snapshots).
import { fmtDateUtc } from "./format";

export const NO_TREND = "No trend data yet";

type Coming = {
  /** One is being collected right now. */
  running?: boolean;
  /** Next scheduled date, or null when nothing is scheduled. */
  nextRunAt?: string | null;
  /** The user can start one. */
  canRun?: boolean;
};

/** When the trend can appear, as far as the app knows; undefined says only what it needs. */
export function trendNote(completed: number, coming: Coming | undefined, what: "scan" | "snapshot", now: Date): string {
  const parts = [completed === 0 ? `A trend needs two completed ${what}s.` : `There is one ${what} so far, and a trend needs two.`];
  if (coming?.running) {
    parts.push(completed === 0 ? `The ${what} running now will be the first.` : `It appears here when the ${what} running now completes.`);
  } else if (coming?.nextRunAt) {
    // The daily run starts whatever is due, so a date in the past means the next one.
    const due = Date.parse(coming.nextRunAt) <= now.getTime();
    parts.push(due ? `The next ${what} is due and starts with the next daily run.` : `The next ${what} is scheduled for ${fmtDateUtc(coming.nextRunAt)}.`);
  } else if (coming?.canRun) {
    parts.push(`Nothing is scheduled, so it appears after you run ${completed === 0 ? `two ${what}s` : `another ${what}`}.`);
  }
  return parts.join(" ");
}
