// MCP write tools for the catalog: create_business, create_tracker,
// pause_tracker, resume_tracker, plus the read-only list_businesses. They reuse
// the REST create path, so the records must come out identical to the UI's.
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createApp } from "@/worker/app";
import { businesses, trackers } from "@/worker/db/schema";
import type { Env } from "@/worker/env";
import { parsePlaceLink } from "@/worker/mcp/place-link";
import { createHarness, type Harness } from "./helpers/harness";
import { business, client, mcpCall, origin } from "./helpers/http";

const call = async (h: Harness, key: string, name: string, args: Record<string, unknown>) => {
  const res = await mcpCall(h, key, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  // tool results are loosely typed JSON, like mcpCall's
  return res.json.result;
};

/** Two hosted-mode users (two workspaces), each with an API key. */
async function twoWorkspaces() {
  const h = await createHarness({ env: { AUTH_MODE: "hosted" } });
  h.deps.geocode = async () => ({ lat: 40.1, lng: -75.2, address: "x" });
  const a = client(h);
  const b = client(h);
  await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "correct horse battery" });
  await b.call("POST", "/api/auth/signup", { email: "b@example.com", password: "another long password" });
  const aKey = (await a.call("POST", "/api/api-keys", { name: "bot" })).json.key as string;
  const bKey = (await b.call("POST", "/api/api-keys", { name: "bot" })).json.key as string;
  return { h, a, b, aKey, bKey };
}

const strip = <T extends Record<string, unknown>>(row: T, keys: string[]) => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));

describe("MCP catalog tools", () => {
  it("lists the new tools next to the existing 8", async () => {
    const { h, aKey } = await twoWorkspaces();
    const list = await mcpCall(h, aKey, "tools/list");
    const names = list.json.result.tools.map((t: { name: string }) => t.name).toSorted();
    expect(names).toEqual([
      "create_business", "create_tracker", "get_gbp_profile", "get_scan", "list_alerts", "list_businesses",
      "list_reviews", "list_scans", "list_trackers", "pause_tracker", "quote_scan", "resume_tracker", "run_scan",
    ]);
    const createTracker = list.json.result.tools.find((t: { name: string }) => t.name === "create_tracker");
    expect(createTracker.inputSchema.required.toSorted()).toEqual(["businessId", "keyword"]);
  });

  it("requires an API key for the write tools", async () => {
    const { h } = await twoWorkspaces();
    const app = createApp({ resolveDeps: () => h.deps });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_business", arguments: business } });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await app.request(`${origin}/mcp`, { method: "POST", headers, body }, {} as Env)).status).toBe(401);
    expect((await mcpCall(h, "olseo_wrong", "tools/call", { name: "create_business", arguments: business })).status).toBe(401);
    expect(await h.db.select().from(businesses)).toHaveLength(0);
  });

  it("creates a business from a place ID with coordinates filled in, and returns it again on a retry", async () => {
    const { h, aKey } = await twoWorkspaces();
    const first = await call(h, aKey, "create_business", { name: "Maple", placeId: "ChIJabc123" });
    expect(first.isError).toBeUndefined();
    expect(first.structuredContent.created).toBe(true);
    expect(first.structuredContent.business).toMatchObject({ name: "Maple", placeId: "ChIJabc123", address: "101 Mock St, Raleigh, NC", businessType: "storefront" });
    expect(first.structuredContent.business.lat).toBeCloseTo(35.78, 1);

    const again = await call(h, aKey, "create_business", { name: "Maple Coffee", placeId: "ChIJabc123" });
    expect(again.structuredContent).toMatchObject({ created: false, business: { businessId: first.structuredContent.business.businessId } });
    expect(await h.db.select().from(businesses)).toHaveLength(1);
  });

  it("takes the place ID from a Google Maps link, or geocodes an address", async () => {
    const { h, aKey } = await twoWorkspaces();
    const fromLink = await call(h, aKey, "create_business", {
      name: "Linked",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Linked&query_place_id=ChIJlinked0001",
    });
    expect(fromLink.structuredContent.business.placeId).toBe("ChIJlinked0001");

    const fromAddress = await call(h, aKey, "create_business", { name: "Shop", address: "1 Main St, Doylestown, PA", businessType: "service_area" });
    expect(fromAddress.structuredContent.business).toMatchObject({ lat: 40.1, lng: -75.2, address: "1 Main St, Doylestown, PA", placeId: null, businessType: "service_area" });
    // same name + address (any case) is the same business
    const dup = await call(h, aKey, "create_business", { name: "shop", address: "1 main st, doylestown, pa" });
    expect(dup.structuredContent.created).toBe(false);
  });

  it("adds a service-area business with a hidden address from its place ID plus the town it serves", async () => {
    const { h, aKey } = await twoWorkspaces();
    const geocoded: string[] = [];
    h.deps.geocode = async (a) => { geocoded.push(a); return { lat: 35.584, lng: -78.8, address: a }; };
    // "unknown" makes the mock lookup return nothing, like a listing with no public location
    const res = await call(h, aKey, "create_business", { name: "Raleigh Digital", placeId: "ChIJunknownSab1", address: "Fuquay-Varina, NC 27526", businessType: "service_area" });
    expect(res.structuredContent).toMatchObject({
      created: true,
      business: { placeId: "ChIJunknownSab1", address: "Fuquay-Varina, NC 27526", lat: 35.584, lng: -78.8, businessType: "service_area" },
    });
    expect(geocoded).toEqual(["Fuquay-Varina, NC 27526"]);
    // without the town it explains what to add
    const bare = await call(h, aKey, "create_business", { name: "Other SAB", placeId: "ChIJunknownSab2" });
    expect(bare.content[0]?.text).toMatch(/town or ZIP it serves/);
  });

  it("rejects bad business input with the app's validation messages", async () => {
    const { h, aKey } = await twoWorkspaces();
    h.deps.geocode = async () => null;
    const expectError = async (args: Record<string, unknown>, text: string | RegExp) => {
      const res = await call(h, aKey, "create_business", args);
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(text);
    };
    await expectError({ name: "Nowhere" }, /VALIDATION_ERROR: Add a Google place ID or an address/);
    await expectError({ name: "", placeId: "ChIJabc123" }, /VALIDATION_ERROR: name/);
    // Google answered for a different listing: never silently track the wrong place
    await expectError({ name: "Wrong", placeId: "ChIJother123" }, /VALIDATION_ERROR: We couldn't confirm that place ID/);
    await expectError({ name: "Unknown", placeId: "ChIJunknown1" }, /VALIDATION_ERROR: We couldn't confirm that place ID/);
    await expectError({ name: "Bad link", mapsUrl: "https://maps.app.goo.gl/abc" }, /VALIDATION_ERROR: That link has no Google place ID/);
    await expectError({ name: "Two ids", placeId: "ChIJabc123", mapsUrl: "https://maps.google.com/?q=place_id:ChIJdifferent1" }, /differ/);
    await expectError({ name: "Lost", address: "Nowhere at all" }, /VALIDATION_ERROR: We couldn't find that address/);
    expect(await h.db.select().from(businesses)).toHaveLength(0);
  });

  it("MCP-created businesses and trackers match UI-created ones field for field", async () => {
    const { h, a, aKey, bKey } = await twoWorkspaces();
    // workspace A through the web app's API, workspace B through MCP, same input
    const uiBiz = (await a.call("POST", "/api/businesses", { name: "Maple", placeId: "ChIJabc123" })).json;
    const mcpBiz = (await call(h, bKey, "create_business", { name: "Maple", placeId: "ChIJabc123" })).structuredContent.business;
    const uiTracker = (await a.call("POST", "/api/trackers", { businessId: uiBiz.id, keyword: "coffee shop" })).json;
    const mcpTracker = (await call(h, bKey, "create_tracker", { businessId: mcpBiz.businessId, keyword: "coffee shop" })).structuredContent.tracker;
    void aKey;

    const [uiBizRow] = await h.db.select().from(businesses).where(eq(businesses.id, uiBiz.id));
    const [mcpBizRow] = await h.db.select().from(businesses).where(eq(businesses.id, mcpBiz.businessId));
    const bizIgnore = ["id", "workspaceId", "createdAt"];
    expect(strip(mcpBizRow!, bizIgnore)).toEqual(strip(uiBizRow!, bizIgnore));

    const [uiRow] = await h.db.select().from(trackers).where(eq(trackers.id, uiTracker.id));
    const [mcpRow] = await h.db.select().from(trackers).where(eq(trackers.id, mcpTracker.trackerId));
    const trackerIgnore = ["id", "workspaceId", "businessId", "createdAt"];
    expect(strip(mcpRow!, trackerIgnore)).toEqual(strip(uiRow!, trackerIgnore));
    // the app's defaults, spelled out
    expect(mcpTracker).toMatchObject({
      gridSize: 7, radius: { value: 5, unit: "km" }, zoom: 15, searchType: "maps", queueMode: "standard", device: "mobile",
      languageCode: "en", depth: 20, autoSkipWater: true, schedule: { frequency: "none", day: 1, nextRunAt: null }, autoScan: false,
      center: { lat: mcpBiz.lat, lng: mcpBiz.lng },
    });

    // non-default settings go through the same schema
    const custom = await call(h, bKey, "create_tracker", {
      businessId: mcpBiz.businessId, keyword: "espresso", gridSize: 9, radius: { value: 3, unit: "mi" }, queueMode: "priority", schedule: { frequency: "monthly", day: 15 },
    });
    expect(custom.structuredContent.tracker).toMatchObject({ gridSize: 9, radius: { value: 3, unit: "mi" }, queueMode: "priority", schedule: { frequency: "monthly", day: 15 }, autoScan: true });
    expect(custom.structuredContent.tracker.schedule.nextRunAt).toEqual(expect.any(String));
  });

  it("returns the existing tracker for the same business and keyword instead of adding a second", async () => {
    const { h, aKey } = await twoWorkspaces();
    const biz = (await call(h, aKey, "create_business", business)).structuredContent.business;
    const first = await call(h, aKey, "create_tracker", { businessId: biz.businessId, keyword: "coffee shop" });
    expect(first.structuredContent.created).toBe(true);
    const again = await call(h, aKey, "create_tracker", { businessId: biz.businessId, keyword: "  Coffee Shop ", gridSize: 11 });
    expect(again.structuredContent).toMatchObject({ created: false, tracker: { trackerId: first.structuredContent.tracker.trackerId, gridSize: 7 } });
    expect(again.content[0]?.text).toContain("already exists");
    // a different keyword is a new tracker
    expect((await call(h, aKey, "create_tracker", { businessId: biz.businessId, keyword: "cafe" })).structuredContent.created).toBe(true);
    expect(await h.db.select().from(trackers)).toHaveLength(2);
  });

  it("rejects bad tracker input and other workspaces' businesses", async () => {
    const { h, a, aKey, bKey } = await twoWorkspaces();
    const biz = (await a.call("POST", "/api/businesses", business)).json;
    const expectError = async (key: string, args: Record<string, unknown>, text: RegExp) => {
      const res = await call(h, key, "create_tracker", args);
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(text);
    };
    await expectError(aKey, { businessId: biz.id, keyword: "x", gridSize: 99 }, /gridSize|Too big|less than/i);
    await expectError(aKey, { businessId: biz.id, keyword: "x", radius: { value: 100, unit: "km" } }, /VALIDATION_ERROR: radius: Radius cannot exceed 80 km/);
    await expectError(aKey, { businessId: biz.id, keyword: "" }, /keyword/);
    await expectError(aKey, { businessId: "nope", keyword: "x" }, /NOT_FOUND/);
    await expectError(bKey, { businessId: biz.id, keyword: "x" }, /NOT_FOUND/);
    expect(await h.db.select().from(trackers)).toHaveLength(0);
  });

  it("pauses and resumes a tracker's monthly schedule, only in its own workspace", async () => {
    const { h, a, aKey, bKey } = await twoWorkspaces();
    const biz = (await a.call("POST", "/api/businesses", business)).json;
    const tracker = (await a.call("POST", "/api/trackers", { businessId: biz.id, keyword: "coffee shop", schedule: { frequency: "monthly", day: 9 } })).json;
    expect(tracker.nextRunAt).toEqual(expect.any(String));

    expect((await call(h, bKey, "pause_tracker", { trackerId: tracker.id })).content[0]?.text).toMatch(/NOT_FOUND/);
    expect((await call(h, bKey, "resume_tracker", { trackerId: tracker.id })).content[0]?.text).toMatch(/NOT_FOUND/);

    const paused = await call(h, aKey, "pause_tracker", { trackerId: tracker.id });
    expect(paused.structuredContent).toMatchObject({ changed: true, tracker: { autoScan: false, schedule: { frequency: "none", nextRunAt: null } } });
    expect((await call(h, aKey, "pause_tracker", { trackerId: tracker.id })).structuredContent.changed).toBe(false);

    // the REST PATCH sees the same state
    expect((await a.call("GET", `/api/trackers/${tracker.id}`)).json.scheduleFrequency).toBe("none");

    const resumed = await call(h, aKey, "resume_tracker", { trackerId: tracker.id });
    expect(resumed.structuredContent).toMatchObject({ changed: true, tracker: { autoScan: true, schedule: { frequency: "monthly", day: 9 } } });
    expect(resumed.structuredContent.tracker.schedule.nextRunAt).toEqual(expect.any(String));
    expect((await call(h, aKey, "resume_tracker", { trackerId: tracker.id })).structuredContent.changed).toBe(false);
    const moved = await call(h, aKey, "resume_tracker", { trackerId: tracker.id, day: 20 });
    expect(moved.structuredContent).toMatchObject({ changed: true, tracker: { schedule: { day: 20 } } });
    expect((await call(h, aKey, "resume_tracker", { trackerId: tracker.id, day: 40 })).isError).toBe(true);
  });

  it("list_businesses shows businesses without trackers, scoped to the key's workspace", async () => {
    const { h, aKey, bKey } = await twoWorkspaces();
    const biz = (await call(h, aKey, "create_business", business)).structuredContent.business;
    const mine = await call(h, aKey, "list_businesses", {});
    expect(mine.structuredContent.businesses).toEqual([expect.objectContaining({ businessId: biz.businessId, name: business.name, placeId: business.placeId })]);
    expect((await call(h, bKey, "list_businesses", {})).structuredContent.businesses).toEqual([]);
  });
});

describe("parsePlaceLink", () => {
  it("finds place IDs and CIDs in the usual Google link shapes", () => {
    expect(parsePlaceLink("https://www.google.com/maps/search/?api=1&query=A&query_place_id=ChIJabc123def")).toEqual({ placeId: "ChIJabc123def", cid: null });
    expect(parsePlaceLink("https://www.google.com/maps/place/?q=place_id:ChIJabc123def")).toEqual({ placeId: "ChIJabc123def", cid: null });
    expect(parsePlaceLink("https://maps.google.com/?cid=1234567890123456789")).toEqual({ placeId: null, cid: "1234567890123456789" });
    expect(parsePlaceLink("https://www.google.com/search?q=x&ludocid=98765432101&placeid=ChIJzzz9999999")).toEqual({ placeId: "ChIJzzz9999999", cid: "98765432101" });
    expect(parsePlaceLink("https://maps.app.goo.gl/AbCdEf")).toEqual({ placeId: null, cid: null });
  });
});
