// Demo data, from an empty workspace: load it, see it labeled everywhere, and
// remove it. Runs against its own server and database, with a new test account
// per test, because the button only shows while a workspace has no business.
import { expect, test, type Browser, type Page } from "@playwright/test";

const BASE = "http://localhost:5198";
test.use({ baseURL: BASE });

let account = 0;
/** A signed-in page of a brand-new, empty workspace. */
async function newWorkspace(browser: Browser, viewport = { width: 1280, height: 900 }): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE, viewport });
  // Nothing outside this machine, map tiles included.
  await context.route((url) => url.hostname !== "localhost", (route) => route.abort());
  const page = await context.newPage();
  await page.goto("/signup");
  await page.getByLabel("Email").fill(`demo-${Date.now().toString(36)}-${++account}@example.com`);
  await page.getByLabel("Password").fill("only for local tests");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("No grid scans yet")).toBeVisible();
  return page;
}

const loadButton = (page: Page) => page.getByRole("button", { name: "Load demo data" });
const removeButton = (page: Page) => page.getByRole("button", { name: "Remove demo data" });
const label = (page: Page) => page.getByRole("note", { name: "Demo data" });

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
  test(`loads, labels and removes demo data at ${viewport.width}px`, async ({ browser }) => {
    const page = await newWorkspace(browser, viewport);
    await loadButton(page).click();
    await expect(removeButton(page)).toBeVisible();
    await expect(label(page)).toBeFocused();
    await expect(loadButton(page)).toHaveCount(0);
    // Every card says so, and the page still fits the screen.
    const cards = page.locator('main a[href^="/trackers/"]:not([href$="/new"])');
    await expect(cards).toHaveCount(3);
    await expect(cards.filter({ hasText: "Demo data" })).toHaveCount(3);
    expect(await page.locator("main").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    // A demo grid: labeled, and with nothing on it that could start a scan.
    await cards.filter({ hasText: "coffee shop" }).click();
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
  const page = await newWorkspace(browser);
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

test("is out of reach for another workspace's user and hidden from members", async ({ browser }) => {
  const owner = await newWorkspace(browser);
  const outsider = await newWorkspace(browser);
  const workspaceId = await owner.evaluate(async () => ((await (await fetch("/api/me")).json()) as { workspace: { id: string } }).workspace.id);
  const attempt = (method: string) => outsider.evaluate(
    async ([m, id]) => (await fetch("/api/demo", { method: m, headers: { "x-workspace-id": id! } })).status,
    [method, workspaceId],
  );
  expect([403, 404]).toContain(await attempt("POST"));
  await owner.reload();
  await expect(owner.getByText("No grid scans yet")).toBeVisible();

  // Two loads at once, as from a double click on a slow line, still give one set.
  const loads = await owner.evaluate(() => Promise.all([1, 2, 3].map(async () => (await fetch("/api/demo", { method: "POST" })).json())));
  expect(loads.filter((r) => (r as { loaded: boolean }).loaded)).toHaveLength(1);
  await owner.reload();
  await expect(owner.locator('main a[href^="/trackers/"]:not([href$="/new"])')).toHaveCount(3);
  expect([403, 404]).toContain(await attempt("DELETE"));
  await owner.reload();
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
  await outsider.context().close();
});
