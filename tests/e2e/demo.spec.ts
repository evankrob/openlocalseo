// Demo data, from an empty workspace: load it, see it labeled everywhere, and
// remove it. Runs against its own server and database, emptied before each test,
// because the button only shows while the workspace has no business.
import { expect, test, type Browser, type Page } from "@playwright/test";

const BASE = "http://localhost:5198";
test.use({ baseURL: BASE });
// All tests share the one workspace.
test.describe.configure({ mode: "serial" });

/** A page of the emptied workspace. */
async function emptyWorkspace(browser: Browser, viewport = { width: 1280, height: 900 }): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE, viewport });
  // Nothing outside this machine, map tiles included.
  await context.route((url) => url.hostname !== "localhost", (route) => route.abort());
  const page = await context.newPage();
  await page.request.delete("/api/demo");
  for (const { id } of await (await page.request.get("/api/businesses")).json()) await page.request.delete(`/api/businesses/${id}`);
  await page.goto("/");
  await expect(page.getByText("No grid scans yet")).toBeVisible();
  return page;
}

const loadButton = (page: Page) => page.getByRole("button", { name: "Load demo data" });
const removeButton = (page: Page) => page.getByRole("button", { name: "Remove demo data" });
const label = (page: Page) => page.getByRole("note", { name: "Demo data" });
const gridRows = (page: Page) => page.locator("main tbody tr");

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
  test(`loads, labels and removes demo data at ${viewport.width}px`, async ({ browser }) => {
    const page = await emptyWorkspace(browser, viewport);
    await loadButton(page).click();
    await expect(removeButton(page)).toBeVisible();
    await expect(label(page)).toBeFocused();
    await expect(loadButton(page)).toHaveCount(0);
    // Every grid says so, offers nothing that scans, changes or deletes it, and the page still fits the screen.
    const rows = gridRows(page);
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: "Demo data" })).toHaveCount(3);
    await expect(rows.getByRole("checkbox")).toHaveCount(0);
    await rows.first().getByRole("button", { name: /^Actions for/ }).click();
    await expect(page.getByRole("menuitem", { name: "Open grid" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Run scan|Schedule|Delete/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect(await page.locator("main").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    // A demo grid: labeled, and with nothing on it that could start a scan.
    await rows.filter({ hasText: "coffee shop" }).getByRole("link").first().click();
    await expect(label(page)).toBeVisible();
    await expect(page.locator(".rank-pin").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Run scan/ })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Schedule" })).toHaveCount(0);

    // The client report keeps the label on screen, on paper and in the PDF's name.
    await page.getByRole("tab", { name: "Client report" }).click();
    await page.getByRole("button", { name: "Create link" }).click();
    const url = await page.getByLabel("Report link").inputValue();
    const report = await page.context().newPage();
    await report.goto(url);
    await expect(label(report)).toBeVisible();
    await expect(report).toHaveTitle(/^Demo data: /);
    await report.emulateMedia({ media: "print" });
    await expect(label(report)).toBeVisible();
    await expect(report.getByText("Demo report.")).toBeVisible();

    // A demo business can't be picked for a new grid.
    await page.goto("/trackers/new");
    await expect(page.getByText("Add a business first")).toBeVisible();

    await page.goto("/businesses");
    page.once("dialog", (dialog) => dialog.dismiss());
    await removeButton(page).click();
    await expect(page.getByRole("row").filter({ hasText: "Demo data" })).toHaveCount(3);
    let question = "";
    page.once("dialog", (dialog) => { question = dialog.message(); return dialog.accept(); });
    await removeButton(page).click();
    await expect(page.getByText("No businesses yet")).toBeVisible();
    expect(question).toContain("client report links");
    await expect(loadButton(page)).toBeVisible();
    await report.reload();
    await expect(report.getByText("This report is not available")).toBeVisible();
    await page.context().close();
  });
}

test("keeps a real business when the demo is removed", async ({ browser }) => {
  const page = await emptyWorkspace(browser);
  await page.goto("/businesses");
  await loadButton(page).click();
  await expect(removeButton(page)).toBeVisible();
  await page.getByLabel("Business name", { exact: true }).fill("Example Bakery");
  await page.getByLabel("Google place ID", { exact: true }).fill("ChIJexamplebakery0001");
  await page.getByRole("button", { name: "Add business" }).click();
  const real = page.getByRole("row").filter({ hasText: "Example Bakery" });
  await expect(real).toBeVisible();
  await expect(real).not.toContainText("Demo data");
  page.once("dialog", (dialog) => dialog.accept());
  await removeButton(page).click();
  await expect(removeButton(page)).toHaveCount(0);
  await expect(real).toBeVisible();
  // With a real business there, the demo is no longer offered.
  await expect(loadButton(page)).toHaveCount(0);
  await page.context().close();
});

// That another workspace's user cannot reach it is checked in tests/demo.test.ts: the app itself has one workspace.
test("loads once for a double click, and offers members no way to remove it", async ({ browser }) => {
  const owner = await emptyWorkspace(browser);
  // Two loads at once, as from a double click on a slow line, still give one set.
  const loads = await owner.evaluate(() => Promise.all([1, 2, 3].map(async () => (await fetch("/api/demo", { method: "POST" })).json())));
  expect(loads.filter((r) => (r as { loaded: boolean }).loaded)).toHaveLength(1);
  await owner.reload();
  await expect(gridRows(owner)).toHaveCount(3);
  await expect(removeButton(owner)).toBeVisible();

  // A member sees the label but no way to remove it (the server refuses them too: tests/demo.test.ts).
  await owner.route("**/api/me", async (route) => {
    const me = await (await route.fetch()).json();
    await route.fulfill({ json: { ...me, workspace: { ...me.workspace, role: "member" } } });
  });
  await owner.reload();
  await expect(label(owner)).toBeVisible();
  await expect(removeButton(owner)).toHaveCount(0);
  await owner.context().close();
});
