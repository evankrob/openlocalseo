// Empty screens that must not look like lost data: January 1 with "This year".
import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.route((url) => url.hostname !== "localhost", (route) => route.abort());
});

async function grid(page: Page, schedule: { frequency: "monthly" | "none"; day: number } = { frequency: "none", day: 1 }) {
  const id = crypto.randomUUID();
  const biz = await (await page.request.post("/api/businesses", { data: { name: `Quiet Cafe ${id}`, placeId: `ChIJ${id}`, lat: 35.7796, lng: -78.6382 } })).json();
  const tracker = await (await page.request.post("/api/trackers", { data: { businessId: biz.id, keyword: "cafe", gridSize: 3, radius: { value: 1, unit: "km" }, schedule } })).json();
  return { tracker };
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
