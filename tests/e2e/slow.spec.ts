// Slow, late and lost answers. A real scan costs money, so a lost answer or a
// second press must never start another one, and the page must say what happened.
import { expect, test, type Page, type Route } from "@playwright/test";

const run = Date.now().toString(36);
let count = 0;

test.beforeEach(async ({ page }) => {
  await page.route((url) => url.hostname !== "localhost", (route) => route.abort());
});

/** A business with one small grid, made over the API. */
async function grid(page: Page) {
  const name = `Slow Bakery ${run} ${++count}`;
  const biz = await (await page.request.post("/api/businesses", { data: { name, placeId: `ChIJslow${run}${count}`, lat: 35.7796, lng: -78.6382 } })).json();
  const tracker = await (await page.request.post("/api/trackers", { data: { businessId: biz.id, keyword: "bakery", gridSize: 3, radius: { value: 1, unit: "km" }, autoSkipWater: false } })).json();
  const scans = async () => ((await (await page.request.get(`/api/trackers/${tracker.id}/scans`)).json()) as unknown[]).length;
  return { name, biz, tracker, scans, path: `/trackers/${tracker.id}` };
}
/** Holds matching requests until released. */
async function hold(page: Page, url: RegExp, method: string) {
  let release = () => {};
  const open = new Promise<void>((resolve) => { release = resolve; });
  let seen = 0;
  await page.route(url, async (route: Route) => {
    if (route.request().method() !== method) return route.fallback();
    seen++;
    await open;
    await route.continue().catch(() => {});
  });
  return { release, seen: () => seen };
}
const runButton = (page: Page) => page.getByTestId("run-scan").getByRole("button");
const SCANS = /\/api\/trackers\/[^/]+\/scans$/;

test("shows the running scan when the answer to Run scan is lost, and starts no second one", async ({ page }) => {
  const g = await grid(page);
  let presses = 0;
  await page.route(SCANS, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    presses++;
    await route.fetch();
    await route.abort();
  });
  await page.goto(g.path);
  await runButton(page).click();
  await expect(page.getByText(/Scan in progress|Scan running/).first()).toBeVisible();
  await expect(page.getByText("Could not reach the app")).toHaveCount(0);
  await expect(page.getByText("SoLV").first()).toBeVisible();
  expect(presses).toBe(1);
  expect(await g.scans()).toBe(1);
});

test("keeps Run scan off until the page knows about the scan it started", async ({ page }) => {
  const g = await grid(page);
  await page.goto(g.path);
  await expect(runButton(page)).toBeEnabled();
  const list = await hold(page, SCANS, "GET");
  await runButton(page).click();
  await expect.poll(list.seen).toBe(1);
  await expect(runButton(page)).toBeDisabled();
  list.release();
  await expect(page.getByText("Scan in progress")).toBeVisible();
  expect(await g.scans()).toBe(1);
});

test("does not start a scan pressed while offline once the connection returns", async ({ page, context }) => {
  const g = await grid(page);
  await page.goto(g.path);
  await expect(runButton(page)).toBeEnabled();
  await context.setOffline(true);
  await runButton(page).click();
  await expect(page.getByText("Could not reach the app").first()).toBeVisible();
  await context.setOffline(false);
  await page.waitForTimeout(1500);
  expect(await g.scans()).toBe(0);
});

test("waits for the price of the grid on screen before Save & run", async ({ page }) => {
  const g = await grid(page);
  await page.goto(`/trackers/new?business=${g.biz.id}`);
  await page.getByLabel("Keyword").fill("bread");
  const save = page.getByRole("button", { name: "Save & run scan" });
  await expect(save).toBeEnabled();
  const preview = await hold(page, /\/api\/skip-preview$/, "POST");
  await page.getByRole("slider", { name: "Grid size" }).fill("13");
  await expect.poll(preview.seen).toBe(1);
  await expect(save).toBeDisabled();
  preview.release();
  await expect(page.getByText(/169 searches/)).toBeVisible();
  await expect(save).toBeEnabled();
});

test("shows what a retry costs before starting it", async ({ page }) => {
  const g = await grid(page);
  const job = { kind: "scan", id: "scan-x", trackerId: g.tracker.id, superseded: false, businessName: g.name, keyword: "bakery", createdAt: new Date().toISOString(), completedAt: null, error: "Provider was down", failedPoints: 9, totalPoints: 9, costUsd: 0 };
  await page.route("**/api/ops/failed-jobs", (route) => route.fulfill({ json: { since: new Date().toISOString(), more: true, jobs: [job, { ...job, id: "scan-y", superseded: true }] } }));
  const sent: unknown[] = [];
  await page.route("**/api/scans/*/retry", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 202, json: { scanId: "new" } }); });
  await page.goto("/settings");
  await expect(page.getByText("Scanned again since.")).toBeVisible();
  await expect(page.getByText(/Showing the newest 2/)).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  const start = page.getByRole("button", { name: /Start new scan · ~\$0\.0\d+/ });
  await expect(start).toBeVisible();
  expect(sent).toEqual([]);
  await start.click();
  await expect.poll(() => sent.length).toBe(1);
  expect((sent[0] as { maxCostUsd: number }).maxCostUsd).toBeGreaterThan(0);
});

test("keeps what is typed while a save is on its way", async ({ page }) => {
  await page.goto("/settings");
  const brand = page.getByLabel("Brand name");
  await brand.fill("First");
  const put = await hold(page, /\/api\/branding$/, "PUT");
  await page.getByRole("button", { name: "Save branding" }).click();
  await expect.poll(put.seen).toBe(1);
  await brand.fill("Second");
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/branding") && r.request().method() === "GET");
  put.release();
  await saved;
  await page.waitForTimeout(300);
  await expect(brand).toHaveValue("Second");
  await expect(page.getByRole("button", { name: "Save branding" })).toBeVisible();
  await page.getByRole("button", { name: "Save branding" }).click();
  await expect(page.getByRole("button", { name: "Saved" })).toBeVisible();
  await page.reload();
  await expect(brand).toHaveValue("Second");
  await brand.fill("");
  await page.getByRole("button", { name: "Save branding" }).click();
  await expect(page.getByRole("button", { name: "Saved" })).toBeVisible();
});

test("drops an address answer that arrives after the address was changed", async ({ page }) => {
  let release = () => {};
  const open = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/nominatim/, async (route) => { await open; await route.fulfill({ json: [{ display_name: "1 Old St", lat: "1", lon: "1" }] }); });
  await page.goto("/businesses");
  const address = page.getByLabel("Address", { exact: true });
  await address.fill("1 Old St");
  await page.getByRole("button", { name: "Find" }).click();
  await address.fill("2 New St");
  const answered = page.waitForResponse(/nominatim/);
  release();
  await answered;
  await page.waitForTimeout(300);
  await expect(page.getByRole("button", { name: "1 Old St" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Find" })).toBeEnabled();
});

test("offers another try when the account or a scan does not load", async ({ page }) => {
  let down = true;
  await page.route(/\/api\/(me|scans\/[^/]+)$/, (route) => (down ? route.fulfill({ status: 503, body: "busy" }) : route.fallback()));
  await page.goto("/");
  await expect(page.getByText("Could not load your account")).toBeVisible({ timeout: 20_000 });
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("link", { name: "Settings" }).first()).toBeVisible();
});

test("the webhook card keeps what is typed while an earlier save is still running", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  // The webhook stays off, so nothing is ever sent.
  await page.route(/\/api\/webhook-settings$/, async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });
  await page.goto("/settings");
  const url = page.getByPlaceholder("https://example.com/hooks/openlocalseo");
  await url.fill("https://hooks.example.com/first");
  await page.getByRole("button", { name: "Save webhook" }).click();
  await url.fill("https://hooks.example.com/second");
  const reloaded = page.waitForResponse((r) => r.url().endsWith("/api/webhook-settings") && r.request().method() === "GET");
  release();
  await reloaded;
  await expect(page.getByRole("button", { name: "Save webhook" })).toBeEnabled();
  await expect(url).toHaveValue("https://hooks.example.com/second");
});
