import { expect, test } from "@playwright/test";

test("every stop on the new grid form shows where the keyboard is, in a way Safari draws too", async ({ page }) => {
  await page.goto("/trackers/new");
  const first = page.getByLabel("Business");
  await expect(first).toBeVisible();
  await expect(page.locator(".plan-pin").first()).toBeVisible();
  // A map repaint must not move focus in the middle.
  await page.waitForLoadState("networkidle");
  await first.focus();
  await page.keyboard.press("Shift+Tab");
  const unmarked: string[] = [];
  const seen: string[] = [];
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return null;
      // A map pin is drawn by its child. Box shadows do not count: Safari leaves them off a select.
      const marked = [e, e.firstElementChild].some((x) => x && getComputedStyle(x).outlineStyle !== "none");
      return { name: `${e.tagName} ${e.getAttribute("aria-label") ?? e.id}`, marked };
    });
    if (!stop) continue;
    seen.push(stop.name);
    if (!stop.marked) unmarked.push(stop.name);
  }
  expect(seen.filter((n) => n.startsWith("SELECT")).length).toBeGreaterThan(2);
  expect(unmarked).toEqual([]);
});
