// Empty screens that must not look like lost data: January 1 with "This year", and trends with nothing to draw.
import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.route((url) => url.hostname !== "localhost", (route) => route.abort());
});

async function grid(page: Page, schedule: { frequency: "monthly" | "none"; day: number } = { frequency: "none", day: 1 }) {
  const id = crypto.randomUUID();
  const biz = await (await page.request.post("/api/businesses", { data: { name: `Quiet Cafe ${id}`, placeId: `ChIJ${id}`, lat: 35.7796, lng: -78.6382 } })).json();
  const tracker = await (await page.request.post("/api/trackers", { data: { businessId: biz.id, keyword: "cafe", gridSize: 3, radius: { value: 1, unit: "km" }, schedule } })).json();
  return { biz, tracker, path: `/trackers/${tracker.id}?tab=history` };
}

/** Puts the page at `now`, with one monthly grid per date in `lastScans`. */
async function dashboardAt(page: Page, now: string, lastScans: string[]) {
  await page.clock.setFixedTime(new Date(now));
  const { tracker } = await grid(page, { frequency: "monthly", day: 5 });
  await page.route((url) => url.pathname === "/api/trackers", async (route) => {
    const rows = (await (await route.fetch()).json()) as Array<{ id: string }>;
    const mine = rows.find((t) => t.id === tracker.id);
    const scan = (createdAt: string) => ({ id: createdAt, status: "completed", createdAt, completedAt: createdAt, atrp: 4, solv: 50, arp: 4 });
    await route.fulfill({ json: lastScans.map((at, i) => ({ ...mine, id: `grid-${i}`, latestScan: scan(at), lastCompleted: scan(at) })) });
  });
}

const rows = (page: Page) => page.getByRole("row").filter({ hasText: "Quiet Cafe" });

test.describe("the grid list on January 1", () => {
  test.use({ timezoneId: "America/New_York" });

  test("says December's grids are still there, and shows them with one tap", async ({ page }) => {
    await dashboardAt(page, "2027-01-01T05:05:00Z", ["2026-12-05T12:00:00Z", "2026-12-20T12:00:00Z"]);
    await page.goto("/");
    await expect(page.getByText("No grids scanned yet this year")).toBeVisible();
    await expect(page.getByText("2 grids were last scanned before Jan 1, 2027. Your data is still here.")).toBeVisible();
    await page.getByRole("button", { name: "Show last 30 days" }).click();
    await expect(rows(page)).toHaveCount(2);
    await expect(page.getByTitle("Filter by last scan date")).toHaveValue("last_30");
  });

  test("still shows them five minutes before midnight", async ({ page }) => {
    await dashboardAt(page, "2027-01-01T04:55:00Z", ["2026-12-05T12:00:00Z"]);
    await page.goto("/");
    await expect(rows(page)).toHaveCount(1);
    await expect(page.getByText("last scanned before")).toHaveCount(0);
  });

  test("says so when only some grids are left out, and when a search is on", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await dashboardAt(page, "2027-01-02T15:00:00Z", ["2026-02-05T12:00:00Z", "2027-01-01T12:00:00Z"]);
    await page.goto("/");
    await expect(rows(page)).toHaveCount(1);
    await expect(page.getByText("1 grid was last scanned before Jan 1, 2027.")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.getByRole("button", { name: "Show last 365 days" }).click();
    await expect(rows(page)).toHaveCount(2);
    await page.getByLabel("Search business or keyword").fill("nothing like this");
    await expect(page.getByText("No grids match")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Show/ })).toHaveCount(0);
  });
});

test.describe("a trend without data", () => {
  // Behind UTC, where a schedule date shown in local time would be a day early.
  test.use({ timezoneId: "America/Los_Angeles" });

  test("names the next scheduled scan, then the running one, then the one still missing", async ({ page }) => {
    const { tracker, path } = await grid(page, { frequency: "monthly", day: 5 });
    const next = new Date(tracker.nextRunAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
    await page.goto(path);
    await expect(page.getByText("No trend data yet")).toBeVisible();
    await expect(page.getByText(`A trend needs two completed scans. The next scan is scheduled for ${next}.`)).toBeVisible();
    await page.getByRole("button", { name: /^Run scan now/ }).click();
    await expect(page.getByText("The scan running now will be the first.")).toBeVisible();
    // One scan: its values are drawn, and the note says that it is not a trend yet.
    await expect(page.getByText("No trend data yet. There is one scan so far, and a trend needs two.")).toBeVisible({ timeout: 40_000 });
    await expect(page.getByRole("img", { name: /^ATRP over time/ }).first()).toBeVisible();
  });

  test("says what to do when nothing is scheduled; a client report only says what is missing", async ({ page }) => {
    const { tracker, path } = await grid(page);
    await page.goto(path);
    await expect(page.getByText("Nothing is scheduled, so it appears after you run two scans.")).toBeVisible();
    const share = await (await page.request.post(`/api/trackers/${tracker.id}/shares`, { data: { label: "client", showCompetitors: false } })).json();
    await page.goto(new URL(share.url).pathname);
    await expect(page.getByText("No trend data yet")).toBeVisible();
    await expect(page.getByText("A trend needs two completed scans.", { exact: true })).toBeVisible();
    await expect(page.getByText(/you run|scheduled for/)).toHaveCount(0);
  });

  test("does not draw empty axes when completed scans have no values", async ({ page }) => {
    const { tracker, path } = await grid(page);
    let first: number | null = null;
    await page.route((url) => url.pathname === `/api/trackers/${tracker.id}/scans`, (route) =>
      route.fulfill({ json: ["2026-10-05", "2026-11-05"].map((d, i) => ({ id: d, status: "completed", trigger: "manual", createdAt: `${d}T12:00:00Z`, atrp: i ? null : first, arp: null, solv: i ? null : first, costUsd: 0, error: null })) }));
    await page.goto(path);
    await expect(page.getByText("No trend data yet: no completed scan has this number.").filter({ visible: true })).toHaveCount(2);
    await expect(page.getByRole("img", { name: /over time/ })).toHaveCount(0);
    first = 5;
    await page.reload();
    await expect(page.getByText("No trend data yet: only one completed scan has this number.").filter({ visible: true })).toHaveCount(2);
  });

  test("on the Google profile names the next snapshot", async ({ page }) => {
    const { biz } = await grid(page);
    await page.request.patch(`/api/businesses/${biz.id}`, { data: { gbpTracking: true } });
    await page.route((url) => url.pathname === `/api/businesses/${biz.id}/gbp`, async (route) => {
      const body = await (await route.fetch()).json();
      body.business.gbpNextRunAt = "2027-02-01T00:00:00.000Z";
      const snap = { id: "s1", takenAt: "2027-01-01T12:00:00Z", rating: 4.5, reviewCount: 10, velocity30d: null, unansweredLast20: 0, isClaimed: true, primaryCategory: null, additionalCategories: [], totalPhotos: null, phone: null };
      await route.fulfill({ json: { ...body, latest: snap, change: null, attempt: null, history: [snap] } });
    });
    await page.clock.setFixedTime(new Date("2027-01-10T12:00:00Z"));
    await page.goto(`/businesses/${biz.id}`);
    await expect(page.getByText("No trend data yet. There is one snapshot so far, and a trend needs two. The next snapshot is scheduled for Feb 1, 2027.")).toBeVisible();
    await expect(page.getByText("Next snapshot Feb 1, 2027.")).toBeVisible();
  });
});
