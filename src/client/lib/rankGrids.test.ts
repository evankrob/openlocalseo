import { describe, expect, it } from "vitest";
import {
  DATE_RANGES,
  DEFAULT_STATE,
  gridSizeLabel,
  inRange,
  listGrids,
  mapsUrl,
  matchesSearch,
  paramsFromState,
  rescanConfirmText,
  searchSync,
  sortTrackers,
  stateFromParams,
  toggleSort,
  type GridListState,
} from "./rankGrids";
import type { ScanListItem, TrackerSummary } from "./types";

const NOW = new Date("2026-12-09T12:00:00Z");

function scan(createdAt: string, status: ScanListItem["status"] = "completed", atrp: number | null = 5): ScanListItem {
  return {
    id: `scan_${createdAt}`, status, trigger: "manual", createdAt, completedAt: createdAt, arp: atrp, atrp, solv: 40,
    foundPoints: 49, top3Points: 20, totalPoints: 49, skippedPoints: 0, gridSize: 7, queueMode: "standard", searchType: "maps", costUsd: 0, error: null,
  };
}

let n = 0;
function tracker(name: string, keyword: string, lastScan: string | null, extra: Partial<TrackerSummary> = {}): TrackerSummary {
  n += 1;
  const s = lastScan ? scan(lastScan) : null;
  return {
    id: `trk_${String(n).padStart(3, "0")}`, keyword,
    business: { id: `biz_${n}`, name, businessType: "storefront", address: "1 Main St, Raleigh, NC", placeId: null, isDemo: false },
    gridSize: 7, radiusKm: 2, autoSkipWater: true, skipOverrides: { include: [], exclude: [] }, exclusion: { enabled: false, shapes: [] },
    radiusUnit: "km", zoom: 13, searchType: "maps", queueMode: "standard", device: "desktop", languageCode: "en",
    centerLat: 35.78, centerLng: -78.64, depth: 20, scheduleFrequency: "none", scheduleDay: 1, nextRunAt: null,
    latestScan: s, lastCompleted: s, ...extra,
  };
}

// Most cases below use one-time trackers, so the helper starts on that tab (the page default is Scheduled).
const state = (over: Partial<GridListState> = {}): GridListState => ({ ...DEFAULT_STATE, tab: "one_time", range: "all", ...over });

describe("sort", () => {
  const a = tracker("Bravo Plumbing", "plumber", "2026-11-01T10:00:00Z");
  const b = tracker("alpha Dental", "dentist", "2026-12-01T10:00:00Z");
  const c = tracker("Charlie Cafe", "coffee", null);
  const d = tracker("Delta Roofing", "roofer", "2026-06-15T10:00:00Z");

  it("defaults to most recent scan first, never-scanned last", () => {
    expect(listGrids([a, b, c, d], state(), NOW).rows.map((t) => t.business.name)).toEqual(["alpha Dental", "Bravo Plumbing", "Delta Roofing", "Charlie Cafe"]);
  });
  it("oldest scan first still keeps never-scanned last", () => {
    expect(sortTrackers([a, b, c, d], "last_scan", "asc").map((t) => t.business.name)).toEqual(["Delta Roofing", "Bravo Plumbing", "alpha Dental", "Charlie Cafe"]);
  });
  it("sorts alphabetically by business, case-insensitive, both directions", () => {
    expect(sortTrackers([a, b, c, d], "business", "asc").map((t) => t.business.name)).toEqual(["alpha Dental", "Bravo Plumbing", "Charlie Cafe", "Delta Roofing"]);
    expect(sortTrackers([a, b, c, d], "business", "desc").map((t) => t.business.name)).toEqual(["Delta Roofing", "Charlie Cafe", "Bravo Plumbing", "alpha Dental"]);
  });
  it("same business sorts by keyword", () => {
    const x = tracker("Same Co", "zebra", null), y = tracker("Same Co", "apple", null);
    expect(sortTrackers([x, y], "business", "asc").map((t) => t.keyword)).toEqual(["apple", "zebra"]);
  });
  it("header clicks flip the direction; a new column starts at its natural direction and resets the page", () => {
    const s1 = toggleSort(state({ page: 3 }), "business");
    expect(s1).toMatchObject({ sort: "business", dir: "asc", page: 1 });
    expect(toggleSort(s1, "business")).toMatchObject({ sort: "business", dir: "desc" });
    expect(toggleSort(s1, "last_scan")).toMatchObject({ sort: "last_scan", dir: "desc" });
    expect(toggleSort(state(), "last_scan")).toMatchObject({ dir: "asc" });
  });
  it("does not mutate the input", () => {
    const input = [a, b];
    sortTrackers(input, "business", "asc");
    expect(input).toEqual([a, b]);
  });
});

describe("search", () => {
  const t = tracker("Café Olé Roasters", "espresso bar", null);
  it("matches business or keyword, case- and accent-insensitive, trimmed", () => {
    expect(matchesSearch(t, "cafe ole")).toBe(true);
    expect(matchesSearch(t, "  ESPRESSO ")).toBe(true);
    expect(matchesSearch(t, "")).toBe(true);
    expect(matchesSearch(t, "plumber")).toBe(false);
  });
  it("does not match the address", () => {
    expect(matchesSearch(t, "Main St")).toBe(false);
  });
  it("filters the list and the tab counts", () => {
    const rows = [tracker("Acme Dental", "dentist", null), tracker("Bright Smiles", "dentist near me", null, { scheduleFrequency: "monthly" }), tracker("Acme Plumbing", "plumber", null)];
    const r = listGrids(rows, state({ search: "dent" }), NOW);
    expect(r.rows.map((x) => x.business.name)).toEqual(["Acme Dental"]);
    expect(r.counts).toEqual({ one_time: 1, scheduled: 1 });
    expect(listGrids(rows, state({ search: "acme" }), NOW).total).toBe(2);
  });
});

describe("tabs, range and status filter", () => {
  const oneTime = tracker("One", "k", "2026-03-01T00:00:00Z");
  const scheduled = tracker("Two", "k", "2026-12-01T00:00:00Z", { scheduleFrequency: "monthly", nextRunAt: "2027-01-01T06:00:00Z" });
  const lastYear = tracker("Three", "k", "2025-11-20T00:00:00Z");
  const fresh = tracker("Four", "k", null);
  const failed = tracker("Five", "k", null, { latestScan: scan("2026-12-08T00:00:00Z", "failed", null), lastCompleted: null });
  const running = tracker("Six", "k", null, { latestScan: scan("2026-12-09T11:00:00Z", "polling", null), lastCompleted: scan("2026-11-09T11:00:00Z") });
  const all = [oneTime, scheduled, lastYear, fresh, failed, running];

  it("opens on the Scheduled tab, where new (monthly by default) grids land", () => {
    expect(DEFAULT_STATE.tab).toBe("scheduled");
    expect(listGrids(all, { ...DEFAULT_STATE }, NOW).rows).toEqual([scheduled]);
  });
  it("splits one-time and scheduled trackers with counts", () => {
    const r = listGrids(all, state(), NOW);
    expect(r.counts).toEqual({ one_time: 5, scheduled: 1 });
    expect(listGrids(all, state({ tab: "scheduled" }), NOW).rows).toEqual([scheduled]);
  });
  it("'This year' (the default) hides trackers last scanned before Jan 1 but keeps never-scanned ones", () => {
    const r = listGrids(all, { ...DEFAULT_STATE, tab: "one_time" }, NOW);
    expect(r.rows.map((t) => t.business.name)).not.toContain("Three");
    expect(r.rows.map((t) => t.business.name)).toContain("Four");
    expect(inRange(lastYear, "all", NOW)).toBe(true);
    expect(inRange(oneTime, "last_30", NOW)).toBe(false);
    expect(inRange(scheduled, "last_30", NOW)).toBe(true);
  });
  it("filters by status", () => {
    const names = (status: GridListState["status"]) => listGrids(all, state({ status }), NOW).rows.map((t) => t.business.name).sort();
    expect(names("failed")).toEqual(["Five"]);
    expect(names("scanning")).toEqual(["Six"]);
    expect(names("never")).toEqual(["Four"]);
    expect(names("has_results")).toEqual(["One", "Six", "Three"]);
  });
});

describe("grids the date range leaves out", () => {
  const at = (iso: string | null, name = "Grid") => tracker(name, "k", iso, { scheduleFrequency: "monthly" });
  const list = (rows: TrackerSummary[], now: string, over: Partial<GridListState> = {}) => listGrids(rows, { ...DEFAULT_STATE, ...over }, new Date(now));

  it("on January 1 it says how many there are, and the shortest range that shows them all", () => {
    const december = [at("2026-12-05T12:00:00Z"), at("2026-12-20T12:00:00Z")];
    const r = list(december, "2027-01-01T18:00:00Z");
    expect(r).toMatchObject({ total: 0, older: { count: 2, range: "last_30" } });
    expect(list(december, "2027-01-01T18:00:00Z", { range: r.older!.range }).total).toBe(2);
    expect(list([...december, at("2026-10-20T12:00:00Z")], "2027-01-01T18:00:00Z").older).toMatchObject({ count: 3, range: "last_90" });
    expect(list([...december, at("2026-02-01T12:00:00Z")], "2027-01-01T18:00:00Z").older).toMatchObject({ count: 3, range: "last_365" });
    expect(list([...december, at("2024-02-01T12:00:00Z")], "2027-01-01T18:00:00Z").older).toMatchObject({ count: 3, range: "all" });
  });
  it("switches at midnight where the user is", () => {
    const zone = process.env.TZ;
    try {
      // Midnight on January 1 in each place, in UTC.
      for (const [tz, midnight] of [["America/New_York", "2027-01-01T05:00:00Z"], ["Pacific/Kiritimati", "2026-12-31T10:00:00Z"], ["Pacific/Pago_Pago", "2027-01-01T11:00:00Z"], ["UTC", "2027-01-01T00:00:00Z"]] as const) {
        process.env.TZ = tz;
        const ms = Date.parse(midnight);
        const last = at(new Date(ms - 1).toISOString()), first = at(midnight);
        expect(list([last], new Date(ms - 1).toISOString()), tz).toMatchObject({ total: 1, older: null });
        expect(list([last, first], midnight), tz).toMatchObject({ total: 1, older: { count: 1, before: ms, range: "last_30" } });
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
  it("counts only grids in this tab that match the search and status", () => {
    const rows = [at("2026-12-05T12:00:00Z", "Acme Dental"), at("2026-12-05T12:00:00Z", "Bright Cafe"), tracker("Acme One", "k", "2026-12-05T12:00:00Z")];
    expect(list(rows, "2027-01-02T12:00:00Z", { search: "acme" }).older?.count).toBe(1);
    expect(list(rows, "2027-01-02T12:00:00Z", { search: "nobody" }).older).toBeNull();
    expect(list(rows, "2027-01-02T12:00:00Z", { status: "failed" }).older).toBeNull();
  });
  it("says nothing when none are left out: no grids, never scanned, or all time", () => {
    expect(list([], "2027-01-01T18:00:00Z").older).toBeNull();
    expect(list([at(null)], "2027-01-01T18:00:00Z")).toMatchObject({ total: 1, older: null });
    expect(list([at("2020-01-01T00:00:00Z")], "2027-01-01T18:00:00Z", { range: "all" })).toMatchObject({ total: 1, older: null });
  });
});

describe("pagination", () => {
  const many = Array.from({ length: 148 }, (_, i) => tracker(`Biz ${String(i).padStart(3, "0")}`, "k", new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()));

  it("pages 25 at a time with a '1–25 of 148' label", () => {
    const p1 = listGrids(many, state(), NOW);
    expect(p1.rows).toHaveLength(25);
    expect(p1.rangeLabel).toBe("1–25 of 148");
    expect(p1.pageCount).toBe(6);
    expect(p1.rows[0]?.business.name).toBe("Biz 147");
    const p6 = listGrids(many, state({ page: 6 }), NOW);
    expect(p6.rows).toHaveLength(23);
    expect(p6.rangeLabel).toBe("126–148 of 148");
  });
  it("clamps an out-of-range page to the last page, and bad input to page 1", () => {
    expect(listGrids(many, state({ page: 99 }), NOW).page).toBe(6);
    expect(listGrids(many, state({ page: 0 }), NOW).page).toBe(1);
    expect(listGrids(many, state({ page: Number.NaN }), NOW).page).toBe(1);
  });
  it("an empty result is '0 of 0' on page 1", () => {
    const r = listGrids(many, state({ search: "nothing matches" }), NOW);
    expect(r).toMatchObject({ rows: [], total: 0, page: 1, pageCount: 1, rangeLabel: "0 of 0" });
  });
  it("sorts across the whole list before paging", () => {
    const r = listGrids(many, state({ sort: "business", dir: "asc", page: 2 }), NOW);
    expect(r.rows[0]?.business.name).toBe("Biz 025");
  });
});

describe("URL state", () => {
  it("round-trips and keeps defaults out of the URL", () => {
    expect(paramsFromState(DEFAULT_STATE).toString()).toBe("");
    const s: GridListState = { tab: "scheduled", range: "last_90", status: "failed", search: "dentist", sort: "business", dir: "desc", page: 3 };
    expect(stateFromParams(paramsFromState(s))).toEqual(s);
  });
  it("ignores junk values", () => {
    expect(stateFromParams(new URLSearchParams("tab=x&range=y&status=z&sort=w&dir=up&page=-4"))).toEqual(DEFAULT_STATE);
  });
  it("defaults the direction per column", () => {
    expect(stateFromParams(new URLSearchParams("sort=business")).dir).toBe("asc");
    expect(paramsFromState({ ...DEFAULT_STATE, sort: "business", dir: "asc" }).toString()).toBe("sort=business");
  });
});

describe("labels", () => {
  it("grid size names pins, shape and radius in the tracker's unit", () => {
    expect(gridSizeLabel({ gridSize: 7, radiusKm: 2, radiusUnit: "km" })).toBe("49 pins | 7x7 · 2 km");
    expect(gridSizeLabel({ gridSize: 9, radiusKm: 4.828032, radiusUnit: "mi" })).toBe("81 pins | 9x9 · 3 mi");
    expect(gridSizeLabel({ gridSize: 5, radiusKm: 1.5, radiusUnit: "km" })).toBe("25 pins | 5x5 · 1.5 km");
  });
  it("maps link prefers the place ID", () => {
    expect(mapsUrl({ name: "A & B", address: "1 Main St", placeId: "ChIJabc" })).toBe("https://www.google.com/maps/search/?api=1&query=A%20%26%20B%2C%201%20Main%20St&query_place_id=ChIJabc");
    expect(mapsUrl({ name: "A", address: null, placeId: null })).toBe("https://www.google.com/maps/search/?api=1&query=A");
  });
});

describe("rescan confirm text", () => {
  const base = { what: "3 grids", estimate: "$0.40", alreadyScanning: 0 } as const;
  it("only mock data says nothing is charged", () => {
    expect(rescanConfirmText({ ...base, dataMode: "mock" })).toBe("Run a new scan for 3 grids? Estimated $0.40. Mock data: nothing is charged.");
    expect(rescanConfirmText({ ...base, dataMode: "live" })).toBe("Run a new scan for 3 grids? Estimated $0.40. Upper-bound DataForSEO estimate.");
  });
  it("mentions grids left alone because they are already scanning", () => {
    expect(rescanConfirmText({ ...base, dataMode: "live", alreadyScanning: 2 })).toMatch(/2 already scanning will be left alone\.$/);
  });
});

describe("search box / URL sync", () => {
  const typing = ["d", "de", "den", "dent"];
  it("keeps the typed text while the URL catches up", () => {
    expect(searchSync("dent", "dent", typing)).toEqual({ action: "keep", pending: [] });
    // A lagging transition commits an earlier keystroke: keep the typed text, spend that write.
    expect(searchSync("de", "dent", typing)).toEqual({ action: "keep", pending: ["den", "dent"] });
  });
  it("adopts a URL change it did not write (e.g. the Dashboard nav link clearing ?q=)", () => {
    expect(searchSync("", "dent", typing)).toEqual({ action: "adopt", pending: [] });
    expect(searchSync("plumb", "dent", ["dent"])).toEqual({ action: "adopt", pending: [] });
  });
  it("an earlier cleared box does not mask a later external clear", () => {
    // Typed "a", cleared it, typed "dent"; the URL landed on "den", then the nav cleared it.
    const after = searchSync("den", "dent", ["a", "", "d", "de", "den", "dent"]);
    expect(after.pending).toEqual(["dent"]);
    expect(searchSync("", "dent", after.pending).action).toBe("adopt");
  });
});

describe("date ranges", () => {
  it("the rolling range is labelled by its real length", () => {
    expect(DATE_RANGES.find((r) => r.value === "last_365")?.label).toBe("Last 365 days");
    expect(DATE_RANGES.some((r) => /12 months/.test(r.label))).toBe(false);
  });
});
