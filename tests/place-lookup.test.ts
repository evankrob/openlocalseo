// Adding a business by place ID pays for one lookup, however many requests ask at
// once. The lookup is held open here so that the requests really overlap.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/shared/errors";
import { ChargedTaskError } from "@/worker/dataforseo/envelope";
import { MockDataForSeo } from "@/worker/dataforseo/mock";
import type { PlaceLookupResult } from "@/worker/dataforseo/types";
import { apiCalls, businesses } from "@/worker/db/schema";
import { COST_NOT_CONFIRMED } from "@/worker/place-lookup";
import { createHarness } from "./helpers/harness";
import { mcpCall, workspaceClient } from "./helpers/http";

const PATH = ["v3", "business_data", "google", "my_business_info", "live"];
const input = { name: "Example Cafe", placeId: "ChIJexample1" };

type Answer = (result: "found" | "unknown" | Error) => void;

/** Every paid lookup waits in `open` until the test answers it. */
async function setup() {
  const open: Array<{ placeId: string; answer: Answer }> = [];
  const h = await createHarness({
    provider: (clock, target) => {
      const mock = new MockDataForSeo({ now: () => clock.now, target });
      const lookup = mock.lookupPlace.bind(mock);
      mock.lookupPlace = (placeId) =>
        new Promise<PlaceLookupResult>((resolve, reject) => {
          const answer: Answer = (result) => {
            if (result instanceof Error) return reject(result);
            void lookup(placeId).then((found) => resolve({ place: result === "found" ? found.place : null, billing: { path: PATH, costUsd: 0.0054 } }));
          };
          open.push({ placeId, answer });
        });
      return mock;
    },
  });
  let polls = 0;
  /** Set to make waiting take time on the test's clock. */
  let stepMs = 0;
  Object.assign(h.deps, {
    wait: async () => {
      polls++;
      h.clock.now += stepMs;
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
  });
  const a = await workspaceClient(h, { name: "One" });
  const b = await workspaceClient(h, { name: "Two" });
  const add = async (args: Record<string, unknown> = input, key = a.key) => {
    const { result } = (await mcpCall(h, key, "tools/call", { name: "create_business", arguments: args })).json;
    return { failed: Boolean(result.isError), text: result.content[0].text as string, data: result.structuredContent };
  };
  const lookups = (n: number) => vi.waitFor(() => expect(open.length).toBeGreaterThanOrEqual(n));
  /** Long enough for a second request to reach the point where it would pay. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const costs = async () => (await h.db.select().from(apiCalls)).map((c) => c.costUsd);
  return { h, open, a, b, add, lookups, settle, costs, polls: () => polls, step: (ms: number) => { stepMs = ms; } };
}

beforeEach(() => {
  for (const method of ["warn", "error", "log"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

describe("add business requests that overlap", () => {
  it("pay for one lookup and all get the one business", async () => {
    const { h, open, a, add, lookups, settle } = await setup();
    const first = add();
    await lookups(1);
    const others = [add(), add({ ...input, name: "Example Cafe LLC" }), add({ name: "Example Cafe", mapsUrl: `https://www.google.com/maps/place/?q=place_id:${input.placeId}` }), a.call("POST", "/api/businesses", input)];
    await settle();
    expect(open).toHaveLength(1);
    open[0]!.answer("found");
    const answers = await Promise.all([first, ...others.slice(0, 3)]) as Array<Awaited<typeof first>>;
    const viaRest = await others[3] as { status: number; json: { id: string } };
    expect(open).toHaveLength(1);
    expect(answers.map((x) => x.data.created)).toEqual([true, false, false, false]);
    expect(new Set([...answers.map((x) => x.data.business.businessId), viaRest.json.id]).size).toBe(1);
    expect(viaRest.status).toBe(201);
    expect(await h.db.$count(businesses)).toBe(1);
    expect(await h.db.select().from(apiCalls)).toMatchObject([{ costUsd: 0.0054, path: PATH.join("/"), scanId: null }]);
  });

  it("do not wait for another place or another workspace", async () => {
    const { h, open, b, add, lookups } = await setup();
    const answers = [add(), add({ ...input, placeId: "ChIJexample2" }), add(input, b.key)];
    await lookups(3);
    for (const lookup of open) lookup.answer("found");
    expect((await Promise.all(answers)).every((x) => x.data.created)).toBe(true);
    expect(await h.db.$count(businesses)).toBe(3);
  });

  it("do not pay again for an answer that was charged but no use; a later try can", async () => {
    const { h, open, add, lookups, settle, costs } = await setup();
    const first = add();
    await lookups(1);
    const second = add();
    await settle();
    open[0]!.answer("unknown");
    expect((await first).text).toContain("couldn't confirm that place ID");
    expect(await second).toMatchObject({ failed: true, text: expect.stringContaining("was not repeated") });
    expect(open).toHaveLength(1);
    expect(await costs()).toEqual([0.0054]);

    h.clock.now += 1000;
    const later = add();
    await lookups(2);
    open[1]!.answer("found");
    expect((await later).data.created).toBe(true);
    expect(await costs()).toEqual([0.0054, 0.0054]);
  });

  it("let the waiting one look it up when the first failed without being charged", async () => {
    const { open, add, lookups, settle, costs } = await setup();
    const first = add();
    await lookups(1);
    const second = add();
    await settle();
    open[0]!.answer(new AppError("RATE_LIMITED", "DataForSEO HTTP 429"));
    expect((await first).failed).toBe(true);
    await lookups(2);
    open[1]!.answer("found");
    expect((await second).data.created).toBe(true);
    expect(await costs()).toEqual([0.0054]);
  });
});

describe("a lookup that failed", () => {
  it.each<[string, Error, number, RegExp]>([
    ["after it was charged", new ChargedTaskError("Task failed", { path: PATH, costUsd: 0.0054 }), 0.0054, /Task failed$/],
    ["without an answer", new AppError("UPSTREAM_UNAVAILABLE", "DataForSEO request timed out"), 0, /may still have been charged/],
    ["with a dropped connection", new TypeError("fetch failed"), 0, /may still have been charged/],
  ])("%s stays on record and does not block the next try", async (_, error, costUsd, text) => {
    const { h, open, add, lookups } = await setup();
    const first = add();
    await lookups(1);
    open[0]!.answer(error);
    expect(await first).toMatchObject({ failed: true, text: expect.stringMatching(text) });
    expect(await h.db.select().from(apiCalls)).toMatchObject([{ costUsd, path: costUsd ? PATH.join("/") : COST_NOT_CONFIRMED }]);
    h.clock.now += 1000;
    const again = add();
    await lookups(2);
    open[1]!.answer("found");
    expect((await again).data.created).toBe(true);
    expect(await h.db.$count(apiCalls)).toBe(2);
  });

  it("because its Worker died is taken over after a while, and stays on record", async () => {
    const { h, open, add, lookups, step, polls } = await setup();
    const dead = add();
    await lookups(1);
    // The next request soon after waits, then says so rather than paying.
    step(500);
    expect(await add()).toMatchObject({ failed: true, text: expect.stringContaining("already being added") });
    expect(polls()).toBe(80);
    expect(open).toHaveLength(1);
    h.clock.now += 60_000;
    const next = add();
    await lookups(2);
    open[1]!.answer("found");
    expect((await next).data.created).toBe(true);
    expect((await h.db.select().from(apiCalls)).map((c) => c.path).sort()).toEqual([PATH.join("/"), COST_NOT_CONFIRMED].sort());

    // It was only slow after all: its cost is added, its business is the same one.
    open[0]!.answer("found");
    expect((await dead).data).toMatchObject({ created: false, business: (await next).data.business });
    expect(await h.db.$count(businesses)).toBe(1);
    expect((await h.db.select().from(apiCalls)).filter((c) => c.costUsd === 0.0054)).toHaveLength(2);
  });
});
