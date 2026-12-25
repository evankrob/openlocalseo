// The four jobs people do on a phone: add a business, run a scan, read the
// heatmap, send a report. Checks the failure messages as well as the happy path.
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);
const businessName = `Phone Bakery ${run}`;
let trackerUrl = "";

test.beforeEach(async ({ page }) => {
  // Map tiles and address lookups are the only outside requests: keep the run offline.
  await page.route(/openstreetmap\.org/, (route) => route.abort());
});

const field = (page: Page, caption: string) => page.getByLabel(caption, { exact: true });
const insideScreen = async (page: Page, name: string, role: "link" | "button") => {
  const box = await page.getByRole("row").filter({ hasText: businessName }).getByRole(role, { name }).boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(box!.height).toBeGreaterThanOrEqual(44);
};

test("explains a missing address, a failed search and an address with no match", async ({ page }) => {
  await page.goto("/businesses");
  await field(page, "Business name").fill(businessName);
  await page.getByRole("button", { name: "Add business" }).click();
  await expect(page.getByRole("alert")).toContainText("Add a Google place ID or an address");

  await field(page, "Address").fill("1 Nowhere Rd");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Find" }).click();
  await expect(page.getByText(/Address search is not answering/)).toBeVisible();

  await page.route(/nominatim\.openstreetmap\.org/, (route) => route.fulfill({ json: [] }));
  await page.getByRole("button", { name: "Find" }).click();
  await expect(page.getByText(/No match for that address/)).toBeVisible();
});

test("forgets the picked location when the address is edited", async ({ page }) => {
  await page.route(/nominatim\.openstreetmap\.org/, (route) => route.fulfill({ json: [{ display_name: "5 Sample St, Raleigh", lat: "35.78", lon: "-78.64" }] }));
  await page.goto("/businesses");
  await page.getByRole("button", { name: /Advanced/ }).click();
  await field(page, "Address").fill("5 Sample St");
  await page.getByRole("button", { name: "Find" }).click();
  await page.getByRole("button", { name: "5 Sample St, Raleigh" }).click();
  await expect(field(page, "Latitude (optional)")).toHaveValue("35.780000");
  await field(page, "Address").fill("9 Other Ave, Durham");
  await expect(field(page, "Latitude (optional)")).toHaveValue("");
});

test("adds a business and keeps its actions on screen", async ({ page }) => {
  await page.goto("/businesses");
  await field(page, "Business name").fill(businessName);
  await field(page, "Google place ID").fill(`ChIJphone${run}`);
  await page.getByRole("button", { name: "Add business" }).click();
  await expect(page.getByText(`${businessName} added.`)).toBeVisible();
  await insideScreen(page, "Profile & reviews", "link");
  await insideScreen(page, "New grid", "link");
  await insideScreen(page, "Remove", "button");
});

test("saves one grid when the first scan cannot start, and says so", async ({ page }) => {
  let saved = 0;
  page.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith("/api/trackers")) saved += 1; });
  await page.route(/\/api\/trackers\/[^/]+\/scans$/, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 502, json: { error: { code: "UPSTREAM_UNAVAILABLE", message: "The data provider is not answering." } } })
    : route.fallback());
  await page.goto("/businesses");
  await page.getByRole("row").filter({ hasText: businessName }).getByRole("link", { name: "New grid" }).click();
  await field(page, "Keyword").fill("birthday cakes");
  await page.getByLabel("Grid size").fill("5");
  await page.getByRole("button", { name: "Save & run scan" }).click();
  await expect(page).toHaveURL(/\/trackers\/(?!new)[^/]+$/);
  await expect(page.getByRole("alert")).toContainText("Your grid is saved, but its first scan did not start. The data provider is not answering.");
  expect(saved).toBe(1);
  trackerUrl = page.url();
});

test("shows the grid's map above its settings on a phone, and beside them on a computer", async ({ page }) => {
  await page.goto("/businesses");
  await page.getByRole("row").filter({ hasText: businessName }).getByRole("link", { name: "New grid" }).click();
  const map = page.locator("main .leaflet-container");
  const settings = page.getByRole("heading", { name: "Grid settings" });
  const mapFirstInPage = async () => (await map.elementHandle())!.evaluate(
    (el, other) => Boolean(el.compareDocumentPosition(other!) & Node.DOCUMENT_POSITION_FOLLOWING), await settings.elementHandle());
  const top = async (l: typeof map) => (await l.boundingBox())!.y;
  await expect(map).toBeVisible();
  expect(await top(map)).toBeLessThan(await top(settings));
  // Reading and Tab order match what is on screen.
  expect(await mapFirstInPage()).toBe(true);

  // The map stays in view while a setting further down changes it.
  const dots = map.locator("path.leaflet-interactive, .leaflet-marker-icon");
  await page.getByLabel("Grid size").fill("3");
  const before = await dots.count();
  await page.getByLabel("Grid size").focus();
  await page.keyboard.press("ArrowRight");
  await expect(map).toBeInViewport({ ratio: 0.9 });
  await expect(page.getByLabel("Grid size")).toBeInViewport();
  expect(await dots.count()).toBeGreaterThan(before);
  // The control in use is never underneath the map.
  const mapBox = (await map.boundingBox())!;
  expect((await page.getByLabel("Grid size").boundingBox())!.y).toBeGreaterThanOrEqual(mapBox.y + mapBox.height);

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(mapFirstInPage).toBe(false);
  expect((await map.boundingBox())!.x).toBeGreaterThan((await settings.boundingBox())!.x + 200);
});

test("shows the ranking on screen when a pin is tapped, and works from the keyboard", async ({ page }) => {
  await page.goto(trackerUrl);
  await expect(page.getByText(/5 mi radius/)).toBeVisible();
  await page.getByRole("button", { name: /Run scan now/ }).click();
  await expect(page.getByText(/Scan in progress/)).toBeVisible();
  const map = page.locator(".rank-map").first();
  await expect(map.locator(".rank-pin")).toHaveCount(25, { timeout: 60_000 });

  await map.getByRole("button", { name: /^Row 3, column 3:/ }).tap();
  const detail = page.getByText(/^Point 3,3/);
  await expect(detail).toBeInViewport();

  await map.getByRole("button", { name: /^Row 3, column 3:/ }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(map.getByRole("button", { name: /^Row 3, column 4:/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/^Point 3,4/)).toBeVisible();
  await expect(map.getByRole("button", { name: /^Row 3, column 4:/ })).toBeFocused();
});

test("does not claim there are no scans when the list fails to load", async ({ page }) => {
  await page.route(/\/api\/trackers\/[^/]+\/scans$/, (route) => route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR", message: "Database is busy" } } }));
  await page.goto(trackerUrl);
  await expect(page.getByText("Could not load this grid's scans")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("No completed scan yet")).toHaveCount(0);
});

test("sends a report: copy feedback, full expiry day, title and print colours", async ({ page, browser }) => {
  await page.addInitScript(() => {
    let blocked = true;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { if (blocked) { blocked = false; throw new Error("denied"); } } } });
  });
  await page.goto(trackerUrl);
  await page.getByRole("tab", { name: "Client report" }).click();
  await field(page, "Expires (optional)").fill("2099-01-31");
  const request = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/shares"));
  await page.getByRole("button", { name: "Create link" }).click();
  const { expiresAt } = (await request).postDataJSON() as { expiresAt: string };
  expect(await page.evaluate((iso) => new Date(iso).toLocaleString("en-US"), expiresAt)).toContain("1/31/2099, 11:59:59");

  await page.getByRole("button", { name: "Copy" }).click();
  await expect(page.getByText(/Your browser blocked copying/)).toBeVisible();
  await page.getByRole("button", { name: "Copy" }).click();
  await expect(page.getByText(/^Copied\./)).toBeVisible();

  const url = await page.getByLabel("Report link").inputValue();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
  const report = await context.newPage();
  await report.route(/openstreetmap\.org/, (route) => route.abort());
  await report.goto(url);
  await expect(report.locator(".rank-pin")).toHaveCount(25);
  await expect(report).toHaveTitle(new RegExp(`Local rank report: ${businessName}`));
  await report.emulateMedia({ media: "print", colorScheme: "dark" });
  const printed = await report.locator(".rank-pin").first().evaluate((pin) => ({
    keepsColour: getComputedStyle(pin).getPropertyValue("print-color-adjust"),
    text: getComputedStyle(document.querySelector("h1")!).color,
  }));
  expect(printed.keepsColour).toBe("exact");
  // The whole heatmap has to fit under the figures on page one.
  const printedMap = await report.locator(".rank-map").evaluate((map) => {
    window.dispatchEvent(new Event("beforeprint"));
    const box = map.getBoundingClientRect();
    const pins = [...map.querySelectorAll(".rank-pin")].map((pin) => pin.getBoundingClientRect());
    window.dispatchEvent(new Event("afterprint"));
    return { height: box.height, cropped: pins.filter((p) => p.top < box.top || p.bottom > box.bottom || p.left < box.left || p.right > box.right).length };
  });
  expect(printedMap.height).toBeLessThanOrEqual(425);
  expect(printedMap.cropped).toBe(0);
  expect(printed.text).not.toMatch(/oklch\((0?\.9|9\d%)/);
  await context.close();
});

test("shows a changed point when it is tapped", async ({ page }) => {
  await page.goto(trackerUrl);
  await expect(page.locator(".rank-map").first().locator(".rank-pin")).toHaveCount(25);
  await page.getByRole("button", { name: /Run scan now/ }).click();
  await expect(page.getByText(/Scan in progress/)).toBeVisible();
  await expect(page.getByText(/Scan in progress/)).toHaveCount(0, { timeout: 60_000 });
  await page.getByRole("tab", { name: "Compare" }).click();
  await page.getByTestId("compare-toggle-change").click();
  await page.getByTestId("compare-delta-cell").first().tap();
  await expect(page.getByText(/^Row 1, column 1:/)).toBeVisible();
});

test("shows all six pages in the phone menu", async ({ page }) => {
  await page.goto("/");
  for (const name of ["Dashboard", "New grid", "Alerts", "Businesses", "Usage", "Settings"]) {
    const box = await page.getByRole("navigation").getByRole("link", { name }).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
});

test("tells an expired report apart from one that failed to load", async ({ page }) => {
  await page.goto("/r/olrep_not_a_real_link");
  await expect(page.getByText("This report is not available")).toBeVisible();
  await page.route(/\/api\/public\/reports\//, (route) => route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR", message: "Database is busy" } } }));
  await page.goto("/r/olrep_not_a_real_link");
  await expect(page.getByText("Could not load this report")).toBeVisible();
  await expect(page.getByText("This report is not available")).toHaveCount(0);
});
