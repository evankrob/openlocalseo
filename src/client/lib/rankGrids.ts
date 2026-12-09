// Pure list logic for the Rank grids table: tab, date range, search, filter, sort, pagination.
// Kept free of React so it is unit-tested (rankGrids.test.ts) and cheap to run on every keystroke.
import type { TrackerSummary } from "./types";

/** "One time" = trackers with no schedule (scanned on demand); "Scheduled" = monthly trackers. */
export type GridTab = "one_time" | "scheduled";
export type DateRange = "this_year" | "last_30" | "last_90" | "last_365" | "all";
export type StatusFilter = "all" | "has_results" | "scanning" | "failed" | "never";
export type SortKey = "last_scan" | "business";
export type SortDir = "asc" | "desc";

export type GridListState = {
  tab: GridTab;
  range: DateRange;
  status: StatusFilter;
  search: string;
  sort: SortKey;
  dir: SortDir;
  /** 1-based; clamped to the last page. */
  page: number;
};

export const PAGE_SIZE = 25;

// Opens on Scheduled: new grids are monthly by default (TrackerNew), so that is where most grids
// live and where a grid you just created shows up.
export const DEFAULT_STATE: GridListState = { tab: "scheduled", range: "this_year", status: "all", search: "", sort: "last_scan", dir: "desc", page: 1 };

export const DATE_RANGES: Array<{ value: DateRange; label: string }> = [
  { value: "this_year", label: "This year" },
  { value: "last_30", label: "Last 30 days" },
  { value: "last_90", label: "Last 90 days" },
  { value: "last_365", label: "Last 12 months" },
  { value: "all", label: "All time" },
];

export const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: "has_results", label: "Has results" },
  { value: "scanning", label: "Scanning now" },
  { value: "failed", label: "Last scan failed" },
  { value: "never", label: "Not scanned yet" },
];

const ACTIVE = new Set(["queued", "posting", "polling"]);

export const tabOf = (t: Pick<TrackerSummary, "scheduleFrequency">): GridTab => (t.scheduleFrequency === "monthly" ? "scheduled" : "one_time");

/** When the tracker was last scanned (any status), or null if it never was. */
export const lastScanAt = (t: Pick<TrackerSummary, "latestScan">): string | null => t.latestScan?.createdAt ?? null;

export const isScanning = (t: Pick<TrackerSummary, "latestScan">) => Boolean(t.latestScan && ACTIVE.has(t.latestScan.status));

/** Earliest last-scan time (ms) the range admits, or null for "all". */
export function rangeStart(range: DateRange, now: Date): number | null {
  const day = 86_400_000;
  switch (range) {
    case "this_year": return new Date(now.getFullYear(), 0, 1).getTime();
    case "last_30": return now.getTime() - 30 * day;
    case "last_90": return now.getTime() - 90 * day;
    case "last_365": return now.getTime() - 365 * day;
    case "all": return null;
  }
}

/** By last scan date. A tracker that was never scanned is always in range (it is new, not old). */
export function inRange(t: Pick<TrackerSummary, "latestScan">, range: DateRange, now: Date): boolean {
  const start = rangeStart(range, now);
  const at = lastScanAt(t);
  return start === null || at === null || Date.parse(at) >= start;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

/** Case- and accent-insensitive substring match on business name or keyword. */
export function matchesSearch(t: Pick<TrackerSummary, "keyword" | "business">, search: string): boolean {
  const q = fold(search.trim());
  return q === "" || fold(t.business.name).includes(q) || fold(t.keyword).includes(q);
}

export function matchesStatus(t: Pick<TrackerSummary, "latestScan" | "lastCompleted">, status: StatusFilter): boolean {
  switch (status) {
    case "all": return true;
    case "has_results": return t.lastCompleted !== null;
    case "scanning": return isScanning(t);
    case "failed": return t.latestScan?.status === "failed";
    case "never": return t.latestScan === null;
  }
}

const byName = (a: TrackerSummary, b: TrackerSummary) =>
  a.business.name.localeCompare(b.business.name, undefined, { sensitivity: "base" }) || a.keyword.localeCompare(b.keyword, undefined, { sensitivity: "base" });

/** Never-scanned trackers sort last in both directions; ties fall back to business name, then keyword. */
export function sortTrackers(rows: TrackerSummary[], sort: SortKey, dir: SortDir): TrackerSummary[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort === "business") return sign * byName(a, b) || a.id.localeCompare(b.id);
    const at = lastScanAt(a), bt = lastScanAt(b);
    if (at !== bt) {
      if (at === null) return 1;
      if (bt === null) return -1;
      return sign * (Date.parse(at) - Date.parse(bt));
    }
    return byName(a, b) || a.id.localeCompare(b.id);
  });
}

export type GridListResult = {
  rows: TrackerSummary[];
  /** Rows in the current tab after range, search and filter (before paging). */
  total: number;
  /** Per-tab counts after range, search and filter, so the tabs say how many each would show. */
  counts: Record<GridTab, number>;
  page: number;
  pageCount: number;
  /** "1–25 of 148", or "0 of 0". */
  rangeLabel: string;
};

export function listGrids(trackers: TrackerSummary[], state: GridListState, now: Date, pageSize = PAGE_SIZE): GridListResult {
  const counts: Record<GridTab, number> = { one_time: 0, scheduled: 0 };
  const inTab: TrackerSummary[] = [];
  for (const t of trackers) {
    if (!inRange(t, state.range, now) || !matchesStatus(t, state.status) || !matchesSearch(t, state.search)) continue;
    const tab = tabOf(t);
    counts[tab] += 1;
    if (tab === state.tab) inTab.push(t);
  }
  const total = inTab.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Math.floor(state.page) || 1), pageCount);
  const start = (page - 1) * pageSize;
  const rows = sortTrackers(inTab, state.sort, state.dir).slice(start, start + pageSize);
  return { rows, total, counts, page, pageCount, rangeLabel: pageRangeLabel(start, rows.length, total) };
}

export const pageRangeLabel = (start: number, shown: number, total: number) =>
  total === 0 ? "0 of 0" : `${(start + 1).toLocaleString()}–${(start + shown).toLocaleString()} of ${total.toLocaleString()}`;

/** "49 pins | 7x7 · 2 km": pins are the full grid (skipped points included); radius in the tracker's own unit. */
export function gridSizeLabel(t: Pick<TrackerSummary, "gridSize" | "radiusKm" | "radiusUnit">): string {
  const radius = t.radiusUnit === "mi" ? t.radiusKm / 1.609344 : t.radiusKm;
  const r = Number.isInteger(Math.round(radius * 10) / 10) ? radius.toFixed(0) : radius.toFixed(1);
  return `${t.gridSize * t.gridSize} pins | ${t.gridSize}x${t.gridSize} · ${r} ${t.radiusUnit}`;
}

/** Google Maps link for the business: by place ID when known, else a name + address search. */
export function mapsUrl(b: Pick<TrackerSummary["business"], "name" | "address" | "placeId">): string {
  const query = encodeURIComponent([b.name, b.address].filter(Boolean).join(", "));
  return b.placeId
    ? `https://www.google.com/maps/search/?api=1&query=${query}&query_place_id=${encodeURIComponent(b.placeId)}`
    : `https://www.google.com/maps/search/?api=1&query=${query}`;
}

// ---- URL <-> state (so Back from a tracker returns to the same view) -------------------------

const pick = <T extends string>(value: string | null, allowed: readonly T[], fallback: T): T =>
  value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;

export function stateFromParams(p: URLSearchParams): GridListState {
  const sort = pick(p.get("sort"), ["last_scan", "business"] as const, DEFAULT_STATE.sort);
  return {
    tab: pick(p.get("tab"), ["one_time", "scheduled"] as const, DEFAULT_STATE.tab),
    range: pick(p.get("range"), DATE_RANGES.map((r) => r.value), DEFAULT_STATE.range),
    status: pick(p.get("status"), STATUS_FILTERS.map((s) => s.value), DEFAULT_STATE.status),
    search: p.get("q") ?? "",
    sort,
    // Default direction per column: newest scan first, A to Z.
    dir: pick(p.get("dir"), ["asc", "desc"] as const, sort === "business" ? "asc" : "desc"),
    page: Math.max(1, Number.parseInt(p.get("page") ?? "1", 10) || 1),
  };
}

/** Only non-default values go in the URL. */
export function paramsFromState(s: GridListState): URLSearchParams {
  const p = new URLSearchParams();
  if (s.tab !== DEFAULT_STATE.tab) p.set("tab", s.tab);
  if (s.range !== DEFAULT_STATE.range) p.set("range", s.range);
  if (s.status !== DEFAULT_STATE.status) p.set("status", s.status);
  if (s.search) p.set("q", s.search);
  if (s.sort !== DEFAULT_STATE.sort) p.set("sort", s.sort);
  if (s.dir !== (s.sort === "business" ? "asc" : "desc")) p.set("dir", s.dir);
  if (s.page !== 1) p.set("page", String(s.page));
  return p;
}

/** Clicking a header: same column flips direction; a new column starts at its natural direction. */
export function toggleSort(s: GridListState, key: SortKey): GridListState {
  const dir: SortDir = s.sort === key ? (s.dir === "asc" ? "desc" : "asc") : key === "business" ? "asc" : "desc";
  return { ...s, sort: key, dir, page: 1 };
}
