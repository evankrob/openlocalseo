// The list of grids can start many paid scans at once: each must be asked for
// once, with the price shown and the newest scan known, whatever the network does.
import { expect, test, type Page } from "@playwright/test";

const run = crypto.randomUUID().slice(0, 8);
let count = 0;
const SCANS = /\/api\/trackers\/[^/]+\/scans$/;

test.beforeEach(async ({ page }) => {
  await page.route((url) => url.hostname !== "localhost", (route) => route.abort());
});

/** Businesses with one small grid each, found by searching for the returned name. */
async function grids(page: Page, n: number) {
  const name = `List Bakery ${run} ${++count}`;
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const biz = await (await page.request.post("/api/businesses", { data: { name: `${name} no${i}`, placeId: `ChIJlist${run}${count}x${i}`, lat: 35.7796, lng: -78.6382 } })).json();
    const tracker = await (await page.request.post("/api/trackers", { data: { businessId: biz.id, keyword: "bakery", gridSize: 3, radius: { value: 1, unit: "km" }, autoSkipWater: false } })).json();
    ids.push(tracker.id);
  }
  const scans = async () => {
    const out: number[] = [];
    for (const id of ids) out.push(((await (await page.request.get(`/api/trackers/${id}/scans`)).json()) as unknown[]).length);
    return out;
  };
  const open = async () => {
    await page.goto(`/?tab=one_time&q=${encodeURIComponent(name)}`);
    await expect(page.locator("main tbody tr")).toHaveCount(n);
  };
  return { ids, scans, open };
}
/** Records what each start asked for. */
function starts(page: Page) {
  const bodies: Array<{ maxCostUsd?: number; lastSeenScanId?: string | null }> = [];
  page.on("request", (r) => { if (r.method() === "POST" && SCANS.test(r.url())) bodies.push(r.postDataJSON()); });
  return bodies;
}
/** The message about the last action (a spinner is a status too). */
const notice = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });
const rows = (page: Page) => page.locator("main tbody tr");
const rowMenu = (page: Page) => rows(page).first().getByRole("button", { name: /^Actions for/ }).click();
const item = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
const openActions = (page: Page) => page.getByRole("button", { name: /^Actions\s*\d*$/ }).click();

test("starts each picked grid once, with its price and the newest scan, also when pressed twice", async ({ page }) => {
  const g = await grids(page, 2);
  const asked = starts(page);
  const questions: string[] = [];
  page.on("dialog", (d) => { questions.push(d.message()); return d.accept(); });
  await g.open();
  await page.getByLabel("Select all rows on this page").check();
  await openActions(page);
  // Two presses in the same moment, before the page can redraw.
  await item(page, "Run scan now").evaluate((el: HTMLElement) => { el.click(); el.click(); });
  await expect(notice(page, "Started scans for 2 grids")).toBeVisible();
  expect(questions).toHaveLength(1);
  expect(asked).toHaveLength(2);
  for (const body of asked) {
    expect(body.lastSeenScanId).toBeNull();
    expect(body.maxCostUsd).toBeGreaterThan(0);
  }
  expect(await g.scans()).toEqual([1, 1]);

  // Once they finish, the next one names the scan now on the list.
  await expect(rows(page).getByText("Scanning")).toHaveCount(0, { timeout: 30_000 });
  await rowMenu(page);
  await item(page, "Run scan now").click();
  await expect(notice(page, "Started scans for 1 grid.")).toBeVisible();
  expect(asked).toHaveLength(3);
  expect(asked[2]!.lastSeenScanId).toMatch(/./);
  expect((await g.scans()).sort()).toEqual([1, 2]);
});

test("starts nothing from an old list when someone else scanned meanwhile", async ({ page }) => {
  const g = await grids(page, 1);
  page.on("dialog", (d) => d.accept());
  await g.open();
  // Keep the list old: it refreshes by itself while any grid is scanning, also one of another test.
  await page.route(/\/api\/trackers$/, () => {});
  await page.request.post(`/api/trackers/${g.ids[0]}/scans`, { data: { lastSeenScanId: null } });
  await expect.poll(async () => (await (await page.request.get(`/api/trackers/${g.ids[0]}/scans`)).json())[0].status, { timeout: 30_000 }).toBe("completed");
  await rowMenu(page);
  await item(page, "Run scan now").click();
  await expect(notice(page, "scanned since this page last updated")).toBeVisible();
  await page.unrouteAll();
  expect(await g.scans()).toEqual([1]);
});

test("stops at a lost answer, says the scan may have started, and does not repeat it", async ({ page }) => {
  const g = await grids(page, 3);
  page.on("dialog", (d) => d.accept());
  let posts = 0;
  await page.route(SCANS, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    posts++;
    await route.fetch();
    await route.abort();
  });
  await g.open();
  await page.getByLabel("Select all rows on this page").check();
  await openActions(page);
  await item(page, "Run scan now").click();
  await expect(notice(page, "it may have gone through")).toBeVisible();
  await expect(notice(page, "2 more not tried")).toBeVisible();
  expect(posts).toBe(1);
  expect((await g.scans()).sort()).toEqual([0, 0, 1]);
});

test("starts nothing when the price is declined", async ({ page }) => {
  const g = await grids(page, 1);
  const asked = starts(page);
  page.once("dialog", (d) => d.dismiss());
  await g.open();
  await rowMenu(page);
  await item(page, "Run scan now").click();
  await page.waitForTimeout(500);
  expect(asked).toEqual([]);
  expect(await g.scans()).toEqual([0]);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("fits the screen, with controls a finger can hit", async ({ page }) => {
    const g = await grids(page, 2);
    await g.open();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const menu = rows(page).first().getByRole("button", { name: /^Actions for/ });
    const box = (await menu.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await page.getByLabel("Select all", { exact: true }).check();
    await expect(rows(page).getByRole("checkbox", { checked: true })).toHaveCount(2);
    await page.getByLabel("Sort by").selectOption({ label: "Business Z to A" });
    await expect(rows(page).first()).toContainText("no1");
    await page.getByLabel("Sort by").selectOption({ label: "Business A to Z" });
    await expect(rows(page).first()).toContainText("no0");
  });
});
