import { fromKm, type DistanceUnit } from "@/shared/grid";

export const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
export const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
/** For dates the server keeps in UTC (schedules): local time would show the evening before in the Americas. */
export const fmtDateUtc = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
/** End of the chosen day where the user is, so a link that expires on the 31st still works on the 31st. */
export const endOfLocalDay = (date: string) => new Date(`${date}T23:59:59.999`).toISOString();
/** A radius in the unit it was entered in, e.g. "5 mi". Distances are stored in km. */
export const fmtRadius = (km: number, unit: DistanceUnit) => `${Number(fromKm(km, unit).toFixed(1))} ${unit}`;
export const fmtNum = (n: number | null | undefined, digits = 1) => (n == null ? "-" : n.toFixed(digits));
export const fmtUsd = (n: number, digits = 4) => `$${n.toFixed(digits)}`;
export const fmtPct = (n: number | null | undefined) => (n == null ? "-" : `${n.toFixed(1)}%`);

// `points` = points that will be scanned and charged; `gridPoints`/`skippedPoints` come from the
// skip-aware tracker quote (build 2). Skipped points are free, so they are never in `points`.
type ChargeQuote = { points: number; queueMode: string; chargedUsd: number; credits: number; gridPoints?: number; skippedPoints?: number };

/** Hosted: credits plus marked-up USD; BYOK: the upper-bound DataForSEO USD estimate. */
export const chargeLabel = (q: Pick<ChargeQuote, "chargedUsd" | "credits">, billingMode: "byok" | "hosted") =>
  billingMode === "hosted" ? `${q.credits} credits (${fmtUsd(q.chargedUsd)})` : `~${fmtUsd(q.chargedUsd)}`;

/** Muted line under the run button: points x queue, what is charged, and the hosted balance when known. */
export function scanBreakdown(q: ChargeQuote, billingMode: "byok" | "hosted", balance?: number | null, dataMode?: "mock" | "live"): string {
  const mock = billingMode === "byok" && dataMode === "mock" ? " Mock data: nothing is charged." : "";
  const grid = q.gridPoints ?? q.points;
  const side = Math.round(Math.sqrt(grid));
  const skipped = q.skippedPoints ?? 0;
  const base = skipped > 0
    ? `${q.points} of ${grid} points (${side}x${side}) on the ${q.queueMode} queue; ${skipped} skipped and not charged`
    : `${q.points} points (${side}x${side}) on the ${q.queueMode} queue`;
  if (billingMode === "hosted") {
    const bal = balance == null ? "" : ` Balance: ${balance.toLocaleString()} credits.`;
    return `${base}. Held now, settled at the real cost.${bal}${mock}`;
  }
  return `${base}. Upper-bound DataForSEO estimate; the real cost is recorded per call.${mock}`;
}
