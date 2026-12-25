// Assistants repeat calls and make several at once. Over MCP, that must not pay
// for a second scan, add a second record, or touch the made-up demo data.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "@/shared/assert";
import { asWorkspaceId } from "@/shared/ids";
import { createTrackerOnce } from "@/worker/catalog";
import type { Db } from "@/worker/db";
import { MockDataForSeo } from "@/worker/dataforseo/mock";
import { apiCalls, businesses, scans, trackers } from "@/worker/db/schema";
import { createHarness } from "./helpers/harness";
import { mcpCall, workspaceClient } from "./helpers/http";

const HOUR = 3_600_000;

async function setup() {
  const h = await createHarness({
    provider: (clock, target) => {
      const inner = new MockDataForSeo({ now: () => clock.now, target });
      const lookup = inner.lookupPlace.bind(inner);
      inner.lookupPlace = async (id) => {
        const found = await lookup(id);
        return found && { ...found, billing: { ...found.billing, costUsd: 0.0054 } };
      };
      return inner;
    },
  });
  const { key, call } = await workspaceClient(h);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = (await mcpCall(h, key, "tools/call", { name, arguments: args })).json;
    return { failed: Boolean(result.isError), text: result.content[0].text as string, data: result.structuredContent };
  };
  return { h, call, tool };
}

async function withTracker() {
  const s = await setup();
  const biz = (await s.tool("create_business", { name: "Example Cafe", placeId: "ChIJexample1" })).data.business;
  const trackerId = (await s.tool("create_tracker", { businessId: biz.businessId, keyword: "cafe", gridSize: 3 })).data.tracker.trackerId as string;
  const run = (lastSeenScanId?: string) => s.tool("run_scan", { trackerId, maxCostUsd: 1, lastSeenScanId });
  const scanCount = () => s.h.db.$count(scans);
  return { ...s, biz, trackerId, run, scanCount };
}

beforeEach(() => {
  for (const method of ["warn", "error", "log"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

describe("run_scan", () => {
  it("does not pay again when the call is repeated after the scan finished, and says how to", async () => {
    const { h, run, scanCount } = await withTracker();
    const first = (await run()).data.scanId as string;
    await h.queue.drain(h.deps);
    const again = await run();
    expect(again).toMatchObject({ failed: true, text: expect.stringContaining("SCAN_IN_PROGRESS") });
    expect(again.text).toContain(`lastSeenScanId "${first}"`);
    expect(await scanCount()).toBe(1);

    // Naming the newest scan is a deliberate new one; naming it twice is a repeat again.
    h.clock.now += 1000;
    expect((await run(first)).failed).toBe(false);
    await h.queue.drain(h.deps);
    expect(await run(first)).toMatchObject({ failed: true, text: expect.stringContaining("SCAN_IN_PROGRESS") });
    expect((await run("not-a-scan")).failed).toBe(true);
    expect(await scanCount()).toBe(2);
  });

  it("needs no scan id once the last scan is a day old, or the grid was never scanned", async () => {
    const { h, run, scanCount } = await withTracker();
    expect((await run()).failed).toBe(false);
    const started = h.clock.now;
    await h.queue.drain(h.deps);
    h.clock.now = started + 24 * HOUR;
    expect((await run()).failed).toBe(true);
    h.clock.now = started + 24 * HOUR + 1000;
    expect((await run()).failed).toBe(false);
    expect(await scanCount()).toBe(2);
  });

  it("starts one scan for calls made at the same moment", async () => {
    const { run, scanCount } = await withTracker();
    const answers = await Promise.all([run(), run(), run()]);
    expect(answers.filter((a) => !a.failed)).toHaveLength(1);
    expect(await scanCount()).toBe(1);
  });
});

describe("create_business", () => {
  it("adds one business and records the paid lookup once when repeated", async () => {
    const { h, tool } = await setup();
    const input = { name: "Example Cafe", placeId: "ChIJexample1" };
    const first = await tool("create_business", input);
    h.clock.now += 48 * HOUR;
    const again = await tool("create_business", input);
    expect(again.data).toMatchObject({ created: false, business: { businessId: first.data.business.businessId } });
    expect(await h.db.select().from(apiCalls)).toMatchObject([{ costUsd: 0.0054, scanId: null }]);
  });

  it.each([
    ["a place ID", { name: "Example Cafe", placeId: "ChIJexample1" }],
    ["an address", { name: "Example Cafe", address: "1 Main St, Raleigh, NC" }],
  ])("leaves one business for calls with %s made at the same moment", async (_, input) => {
    const { h, tool } = await setup();
    h.deps.geocode = async (address) => ({ lat: 35.78, lng: -78.64, address });
    const answers = await Promise.all([1, 2, 3].map(() => tool("create_business", input)));
    const [row, ...more] = await h.db.select().from(businesses);
    expect(more).toEqual([]);
    expect(answers.map((a) => a.data.business.businessId)).toEqual(Array(3).fill(must(row, "business").id));
  });
});

describe("create_tracker", () => {
  it("leaves one grid for calls made at the same moment, also with other settings", async () => {
    const { h, tool, biz } = await withTracker();
    const input = { businessId: biz.businessId, keyword: "espresso" };
    const answers = await Promise.all([{ gridSize: 3 }, { gridSize: 5 }, {}].map((extra) => tool("create_tracker", { ...input, ...extra })));
    expect(new Set(answers.map((a) => a.data.tracker.trackerId)).size).toBe(1);
    expect(answers.filter((a) => a.data.created)).toHaveLength(1);
    expect((await h.db.select().from(trackers)).map((t) => t.keyword).sort()).toEqual(["cafe", "espresso"]);
  });
});

describe("two creates that both pass the first check before either has saved", () => {
  /** The db, except that saving to `table` waits until `count` callers are ready to save. */
  function meetBeforeSaving(db: Db, table: unknown, count: number): Db {
    let waiting = 0;
    let open = () => {};
    const everyone = new Promise<void>((resolve) => { open = resolve; });
    return new Proxy(db, {
      get(target, prop) {
        if (prop !== "insert") return Reflect.get(target, prop, target);
        return (into: typeof trackers) => into !== table ? target.insert(into) : {
          values: async (row: typeof trackers.$inferInsert) => {
            if (++waiting === count) open();
            await everyone;
            return target.insert(into).values(row);
          },
        };
      },
    });
  }

  it("leave one grid, also with different settings", async () => {
    const { h, biz } = await withTracker();
    const db = meetBeforeSaving(h.db, trackers, 2);
    const [row] = await h.db.select().from(businesses);
    const input = (gridSize: number) => ({
      businessId: biz.businessId as string, keyword: "espresso", gridSize, radius: { value: 1, unit: "km" as const }, zoom: 15, searchType: "maps" as const,
      queueMode: "standard" as const, device: "mobile" as const, languageCode: "en", depth: 20, schedule: { frequency: "none" as const, day: 1 },
    });
    const ws = asWorkspaceId(must(row, "business").workspaceId);
    const [a, b] = await Promise.all([3, 5].map((size) => createTrackerOnce(db, ws, input(size))));
    expect(a!.tracker.id).toBe(b!.tracker.id);
    expect([a!.created, b!.created].sort()).toEqual([false, true]);
    expect((await h.db.select().from(trackers)).filter((t) => t.keyword === "espresso")).toHaveLength(1);
  });

  it("leave one business", async () => {
    const { h, tool } = await setup();
    h.deps.db = meetBeforeSaving(h.db, businesses, 2);
    const input = { name: "Example Cafe", placeId: "ChIJexample1", lat: 35.78, lng: -78.64, address: "1 Main St" };
    const [a, b] = await Promise.all([tool("create_business", input), tool("create_business", input)]);
    expect(a!.data.business.businessId).toBe(b!.data.business.businessId);
    expect([a!.data.created, b!.data.created].sort()).toEqual([false, true]);
    expect(await h.db.$count(businesses)).toBe(1);
  });
});

describe("demo data", () => {
  it("cannot be scanned, scheduled or added to, is labeled, and is never taken for a real business", async () => {
    const { h, call, tool } = await setup();
    await call("POST", "/api/demo");
    const demo = await h.db.select().from(businesses);
    const [tracker] = await h.db.select().from(trackers);
    const trackerId = must(tracker, "demo grid").id;
    const scansBefore = await h.db.$count(scans);
    for (const [name, args] of [
      ["run_scan", { trackerId, maxCostUsd: 1 }],
      ["resume_tracker", { trackerId }],
      ["create_tracker", { businessId: must(demo[0], "demo business").id, keyword: "new keyword" }],
      ["create_tracker", { businessId: must(tracker, "demo grid").businessId, keyword: must(tracker, "demo grid").keyword }],
    ] as const) {
      expect(await tool(name, args), name).toMatchObject({ failed: true, text: expect.stringMatching(/demo/i) });
    }
    const listed = (await tool("list_businesses")).data.businesses as Array<{ name: string; demo: boolean }>;
    expect(listed.every((b) => b.demo && b.name.includes("made-up data"))).toBe(true);
    expect(await h.db.$count(scans)).toBe(scansBefore);
    expect(await h.db.$count(trackers, undefined)).toBe(3);

    // The same place ID as a demo business: still a real, new one.
    const placeId = must(demo.find((b) => b.placeId), "demo place ID").placeId;
    const real = await tool("create_business", { name: "Real Cafe", placeId, lat: 35.78, lng: -78.64 });
    expect(real.data).toMatchObject({ created: true, business: { demo: false } });
  });
});
