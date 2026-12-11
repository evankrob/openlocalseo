export const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
export const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const fmtNum = (n: number | null | undefined, digits = 1) => (n == null ? "-" : n.toFixed(digits));
export const fmtUsd = (n: number, digits = 4) => `$${n.toFixed(digits)}`;
export const fmtPct = (n: number | null | undefined) => (n == null ? "-" : `${n.toFixed(1)}%`);

// `points` = points that will be scanned and charged; `gridPoints`/`skippedPoints` come from the
// skip-aware tracker quote (build 2). Skipped points are free, so they are never in `points`.
type ChargeQuote = { points: number; queueMode: string; chargedUsd: number; gridPoints?: number; skippedPoints?: number };

/** The upper-bound DataForSEO estimate in USD (your own key is billed). */
export const chargeLabel = (q: Pick<ChargeQuote, "chargedUsd">) => `~${fmtUsd(q.chargedUsd)}`;

/** Muted line under the run button: points x queue and what DataForSEO will charge. */
export function scanBreakdown(q: ChargeQuote, dataMode?: "mock" | "live"): string {
  const mock = dataMode === "mock" ? " Mock data: nothing is charged." : "";
  const grid = q.gridPoints ?? q.points;
  const side = Math.round(Math.sqrt(grid));
  const skipped = q.skippedPoints ?? 0;
  const base = skipped > 0
    ? `${q.points} of ${grid} points (${side}x${side}) on the ${q.queueMode} queue; ${skipped} skipped and not charged`
    : `${q.points} points (${side}x${side}) on the ${q.queueMode} queue`;
  return `${base}. Upper-bound DataForSEO estimate; the real cost is recorded per call.${mock}`;
}
