// The client report on paper. Prints real PDFs and measures the page inside
// Chrome's own print layout, which differs from the screen: scripts that size
// things in pixels (charts, maps) have already run at the width of the window.
import { expect, test, type Browser, type Page } from "@playwright/test";

type Row = Record<string, unknown>;
type ReportJson = { business: Row; keyword: string; history: Array<Row & { id: string; createdAt: string }>; scan: Row | null; competitors: Array<Row & { name: string }>; branding: Row };
type Problems = { runsOff: string[]; overlaps: string[]; splits: string[]; charts: number; lostColours: string[]; colours: string[] };

let reportUrl = "";
let base: ReportJson;

test.beforeAll(async ({ request }) => {
  const make = async (path: string, data: Row) => {
    const response = await request.post(path, { data });
    expect(response.ok(), `${path} ${response.status()}`).toBe(true);
    return await response.json() as Row;
  };
  const business = await make("/api/businesses", { name: `Print Bakery ${Date.now().toString(36)}`, placeId: "ChIJexampleprint0001", lat: 35.78, lng: -78.64 });
  const tracker = await make("/api/trackers", { businessId: business.id, keyword: "birthday cakes", gridSize: 7, radiusKm: 5, zoom: 15, searchType: "maps", device: "mobile", queue: "priority" });
  await make(`/api/trackers/${String(tracker.id)}/scans`, {});
  const share = await make(`/api/trackers/${String(tracker.id)}/shares`, { showCompetitors: true });
  reportUrl = `/r/${String(share.token)}`;
  await expect.poll(async () => {
    base = await (await request.get(`/api/public/reports/${String(share.token)}`)).json() as ReportJson;
    return base.scan;
  }, { timeout: 60_000 }).not.toBeNull();
});

const LONG = "Bartholomew & Featherstonehaugh Family Celebration Cakes, Pastries and Wholesale Bakery Supplies of Greater Fictionville";
const UNBROKEN = "Supercalifragilisticbakeryandwholesalecakesuppliesoffictionvillenorthcarolina";
const history = (count: number, value: (i: number) => number | null = (i) => 14 - (i % 9)) =>
  Array.from({ length: count }, (_, i) => ({ id: `h${i}`, createdAt: new Date(Date.UTC(2022, i, 1)).toISOString(), arp: value(i), atrp: value(i), solv: value(i) }));
/** The same grid area with another number of points per side. */
const gridOf = (size: number) => (r: ReportJson): ReportJson => ({
  ...r,
  scan: {
    ...r.scan, gridSize: size,
    points: Array.from({ length: size * size }, (_, i) => {
      const row = Math.floor(i / size), col = i % size;
      return { id: `p${i}`, row, col, lat: 35.825 - (0.09 * row) / (size - 1), lng: -78.695 + (0.11 * col) / (size - 1), rank: i % 23 < 20 ? (i % 23) + 1 : null, status: "completed", skipReason: null };
    }),
  },
});

const VARIANTS: Record<string, (r: ReportJson) => ReportJson> = {
  "one scan": (r) => r,
  "five scans": (r) => ({ ...r, history: history(5) }),
  "sixty scans": (r) => ({ ...r, history: history(60) }),
  "no trend data": (r) => ({ ...r, history: history(3, () => null) }),
  "no scan yet": (r) => ({ ...r, history: [], scan: null, competitors: [] }),
  "long names": (r) => ({
    ...r, history: history(12), keyword: `${LONG} ${UNBROKEN}`,
    business: { ...r.business, name: `${LONG} ${UNBROKEN}`, address: `12345 ${LONG}` },
    branding: { ...r.branding, brandName: `${LONG} ${UNBROKEN}`, footerText: `${UNBROKEN}${UNBROKEN}${UNBROKEN}` },
    competitors: r.competitors.map((c, i) => ({ ...c, name: i % 2 ? `${LONG} ${i}` : `${UNBROKEN}${UNBROKEN}${i}` })),
  }),
  "3x3 grid": (r) => gridOf(3)({ ...r, history: history(5) }),
  "13x13 grid": (r) => gridOf(13)({ ...r, history: history(5) }),
};

async function openReport(browser: Browser, variant: string, width: number, colorScheme: "light" | "dark" = "light"): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
  await context.route(/openstreetmap\.org/, (route) => route.abort());
  await context.route(/\/api\/public\/reports\/[^/]+$/, (route) => route.fulfill({ json: VARIANTS[variant]!(base) }));
  const page = await context.newPage();
  await page.goto(reportUrl);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  if (variant !== "no scan yet") {
    await expect(page.locator(".rank-pin").first()).toBeVisible();
    // Scans without values get a message in place of each chart.
    await expect((variant === "no trend data" ? page.getByText("No trend data yet: ").filter({ visible: true }) : page.locator("svg.recharts-surface")).first()).toBeVisible();
  }
  return page;
}

/** Prints for real, and measures at the moment Chrome has laid the pages out. */
async function print(page: Page, format: "Letter" | "A4", margin: string, path?: string): Promise<Problems> {
  const [paperWidth, paperHeight] = format === "Letter" ? [8.5, 11] : [8.27, 11.69];
  const trim = 2 * Number.parseFloat(margin);
  await page.evaluate((shape) => {
    const w = window as unknown as { printed?: unknown };
    w.printed = undefined;
    const media = matchMedia("print");
    const measure = () => {
      if (!media.matches || w.printed) return;
      const name = (el: Element) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}"`;
      const shown = (el: Element) => el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0;
      const all = (selector: string) => [...document.querySelectorAll(selector)].filter(shown);
      const pageWidth = document.documentElement.clientWidth;
      // Map tiles and panes are cut off by the map's own frame, so the frame and the pins count instead.
      const loose = all("#root *").filter((el) => !el.closest(".leaflet-container") || el.matches(".leaflet-container"));
      const runsOff = loose.filter((el) => { const b = el.getBoundingClientRect(); return b.right > pageWidth + 1 || b.left < -1; }).map(name);
      for (const map of all(".rank-map")) {
        const frame = map.getBoundingClientRect();
        for (const pin of map.querySelectorAll(".rank-pin")) {
          const p = pin.getBoundingClientRect();
          if (p.left < frame.left || p.right > frame.right || p.top < frame.top || p.bottom > frame.bottom) runsOff.push(`pin ${pin.textContent}`);
        }
      }
      const overlaps: string[] = [];
      const apart = (els: Element[]) => els.forEach((a, i) => els.slice(i + 1).forEach((b) => {
        const x = a.getBoundingClientRect(), y = b.getBoundingClientRect();
        if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1) overlaps.push(`${name(a)} / ${name(b)}`);
      }));
      const charts = all("svg.recharts-surface");
      apart(charts);
      apart(all("header, h1, h1 + p, .shadow-sm, footer"));
      for (const svg of charts) {
        const s = svg.getBoundingClientRect(), box = svg.closest("[role=img]")!.getBoundingClientRect();
        if (s.right > box.right + 1 || s.bottom > box.bottom + 1) overlaps.push(`${name(svg)} is larger than its place`);
        if (s.width < box.width * 0.9) overlaps.push(`${name(svg)} fills ${Math.round((100 * s.width) / box.width)}% of its place`);
      }
      // An element cut by a page edge has one rectangle per page. (Column headings repeat on purpose.)
      const splits = all("h1, h2, h3, tbody tr, .rank-map, [role=img], header").filter((el) => el.getClientRects().length > 1).map(name);
      // Pages are laid out one below the other. A heading must share a page with the start of its content.
      const pageOf = (el: Element, edge: "top" | "bottom") => Math.floor((el.getClientRects()[0]![edge] + (edge === "top" ? 2 : -2)) / (pageWidth * shape));
      for (const card of all(".shadow-sm")) {
        const heading = card.querySelector("h2"), content = [...card.querySelectorAll("tbody tr, [role=img]")].find(shown);
        if (heading && content && pageOf(heading, "bottom") !== pageOf(content, "bottom")) splits.push(`${name(heading)} is on another page than its content`);
        const right = card.getBoundingClientRect().right;
        for (const el of card.querySelectorAll("table, td, th")) if (shown(el) && el.getBoundingClientRect().right > right + 1) runsOff.push(`${name(el)} sticks out of its card`);
      }
      const lostColours = all(".rank-pin, .legend-swatch").filter((el) => getComputedStyle(el).getPropertyValue("print-color-adjust") !== "exact").map(name);
      const style = (selector: string, property: string) => all(selector).slice(0, 1).map((el) => `${selector} ${getComputedStyle(el).getPropertyValue(property)}`);
      const colours = [style("h1", "color"), style("body", "background-color"), style(".shadow-sm", "background-color"), style("td", "color"), style(".recharts-line-curve", "stroke"), style(".rank-pin", "background-color")].flat();
      w.printed = { runsOff, overlaps, splits, charts: charts.length, lostColours, colours };
    };
    media.addEventListener("change", measure, { once: true });
  }, (paperHeight - trim) / (paperWidth - trim));
  await page.pdf({ path, format, margin: { top: margin, right: margin, bottom: margin, left: margin } });
  const printed = await page.evaluate(() => (window as unknown as { printed?: Problems }).printed);
  expect(printed, "measured while printing").toBeTruthy();
  return printed!;
}

const CLEAN = { runsOff: [], overlaps: [], splits: [], lostColours: [] };

for (const width of [390, 1280]) {
  test(`prints every kind of report cleanly from a ${width}px window`, async ({ browser }) => {
    test.setTimeout(180_000);
    for (const variant of Object.keys(VARIANTS)) {
      const page = await openReport(browser, variant, width);
      for (const format of ["Letter", "A4"] as const) for (const margin of ["0", "0.4in"]) {
        const { charts, colours: _, ...problems } = await print(page, format, margin);
        expect.soft(problems, `${variant}, ${format}, margin ${margin}`).toEqual(CLEAN);
        expect.soft(charts, `${variant}: charts`).toBe(["no scan yet", "no trend data"].includes(variant) ? 0 : 2);
      }
      if (variant === "no trend data") {
        await page.emulateMedia({ media: "print" });
        await expect(page.getByText("No trend data yet: ").filter({ visible: true }), "on paper, once per number").toHaveCount(2);
      }
      await page.context().close();
    }
  });
}

test("prints the same light colours from a phone in dark mode", async ({ browser }) => {
  const [light, dark] = await Promise.all((["light", "dark"] as const).map(async (scheme) => {
    const page = await openReport(browser, "five scans", 390, scheme);
    const printed = await print(page, "Letter", "0.4in");
    await page.context().close();
    return printed;
  }));
  expect(light!.colours.length).toBe(6);
  expect(dark).toEqual(light);
});

test("prints the table of past scans over several pages, and leaves the screen as it was", async ({ browser }) => {
  const page = await openReport(browser, "sixty scans", 1280);
  const chart = page.locator("svg.recharts-surface").first();
  const before = await chart.boundingBox();
  await print(page, "A4", "0.4in");
  await expect.poll(() => chart.boundingBox()).toEqual(before);
  await expect(page.locator("svg.recharts-surface:visible")).toHaveCount(2);

  await page.getByRole("button", { name: "Show table" }).click();
  const { charts, colours: _, ...problems } = await print(page, "A4", "0.4in");
  expect(problems).toEqual(CLEAN);
  expect(charts).toBe(0);
  await page.context().close();
});
