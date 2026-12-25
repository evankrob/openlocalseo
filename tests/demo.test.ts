import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "@/shared/assert";
import type { WorkspaceId } from "@/shared/ids";
import type { Db } from "@/worker/db";
import { alerts, apiCalls, businesses, businessServiceAreas, creditLedger, gbpSnapshots, memberships, reportShares, scanPoints, scanResults, scans, trackerCompetitors, trackers, workspaceBranding } from "@/worker/db/schema";
import { MockDataForSeo } from "@/worker/dataforseo/mock";
import type { DataForSeoProvider } from "@/worker/dataforseo/types";
import { loadDemoData, removeDemoData } from "@/worker/demo/service";
import { reapStaleGbpSnapshots } from "@/worker/gbp/process";
import { runDueGbpSnapshots } from "@/worker/gbp/service";
import { runDueSchedules } from "@/worker/scans/schedule";
import { wrapProvider } from "./helpers/gbp";
import { createHarness, seedTracker, seedWorkspace, type Harness } from "./helpers/harness";
import { business as realBusiness, client, mcpCall } from "./helpers/http";

const TABLES = { businesses, businessServiceAreas, trackers, scans, scanPoints, scanResults, trackerCompetitors, reportShares, workspaceBranding, apiCalls, creditLedger, gbpSnapshots, alerts };

async function counts(db: Db) {
  const out: Record<string, number> = {};
  for (const [name, table] of Object.entries(TABLES)) out[name] = await db.$count(table);
  return out;
}
const nothing = Object.fromEntries(Object.keys(TABLES).map((name) => [name, 0]));

/** A provider that records any use at all, billed or free, and refuses it. */
function untouchableProvider(used: string[]): DataForSeoProvider {
  const refuse = (name: string) => async () => { used.push(name); throw new Error(`${name} must not be called for demo data`); };
  return wrapProvider(new MockDataForSeo(), {
    postTasks: refuse("postTasks"), liveSearch: refuse("liveSearch"), getBusinessProfile: refuse("getBusinessProfile"),
    postReviewsTask: refuse("postReviewsTask"), getTask: refuse("getTask"), getReviewsTask: refuse("getReviewsTask"),
  });
}

describe("loading and removing demo data", () => {
  let h: Harness;
  let ws: WorkspaceId;
  beforeEach(async () => {
    h = await createHarness();
    ws = await seedWorkspace(h.db);
  });
  const now = () => new Date(h.clock.now);

  it("loads finished scans that are marked as demo, unscheduled and free", async () => {
    expect(await loadDemoData(h.db, ws, { now: now() })).toEqual({ loaded: true });
    expect(await counts(h.db)).toMatchObject({ businesses: 3, businessServiceAreas: 3, trackers: 3, scans: 10, reportShares: 0, workspaceBranding: 0, apiCalls: 0, creditLedger: 0, gbpSnapshots: 0, alerts: 0 });
    expect((await h.db.select().from(businesses)).every((b) => b.isDemo && !b.gbpTracking)).toBe(true);
    expect((await h.db.select().from(trackers)).every((t) => t.scheduleFrequency === "none" && t.nextRunAt === null)).toBe(true);
    const all = await h.db.select().from(scans);
    expect(all.every((s) => s.status === "completed" && s.costUsd === 0 && s.estimatedCostUsd === 0 && s.reservedCredits === 0 && s.createdAt <= now().toISOString())).toBe(true);
    // The numbers on each scan agree with its own points.
    for (const scan of all) {
      const points = await h.db.select().from(scanPoints).where(eq(scanPoints.scanId, scan.id));
      expect(points).toHaveLength(scan.gridSize ** 2);
      expect(points.filter((p) => p.status === "skipped")).toHaveLength(scan.skippedPoints);
      expect(points.filter((p) => p.rank !== null)).toHaveLength(scan.foundPoints ?? -1);
    }
  });

  it("changes nothing when loaded twice, one after the other or at once", async () => {
    await loadDemoData(h.db, ws, { now: now() });
    const once = await counts(h.db);
    expect(await loadDemoData(h.db, ws, { now: now() })).toEqual({ loaded: false });
    expect(await counts(h.db)).toEqual(once);

    await removeDemoData(h.db, ws);
    const both = await Promise.all([loadDemoData(h.db, ws, { now: now() }), loadDemoData(h.db, ws, { now: now() })]);
    expect(both.filter((r) => r.loaded)).toHaveLength(1);
    expect(await counts(h.db)).toEqual(once);
  });

  it("leaves nothing behind when the write fails partway, and can then be loaded", async () => {
    // Pins are the last rows written, so everything before them has to be undone.
    await h.db.run(sql`CREATE TRIGGER fail_late BEFORE INSERT ON tracker_competitors BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(loadDemoData(h.db, ws, { now: now() })).rejects.toThrow();
    expect(await counts(h.db)).toEqual(nothing);
    await h.db.run(sql`DROP TRIGGER fail_late`);
    expect(await loadDemoData(h.db, ws, { now: now() })).toEqual({ loaded: true });
  });

  it("refuses to load next to a real business", async () => {
    await seedTracker(h.db, ws);
    const before = await counts(h.db);
    await expect(loadDemoData(h.db, ws, { now: now() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await counts(h.db)).toEqual(before);
  });

  it("removes only the demo rows of its own workspace", async () => {
    const other = await seedWorkspace(h.db, 0, "ws-2");
    await loadDemoData(h.db, ws, { now: now() });
    await loadDemoData(h.db, other, { now: now() });
    // A real business that looks exactly like a demo one, added after the demo.
    const [demo] = await h.db.select().from(businesses).where(eq(businesses.workspaceId, ws));
    const { trackerId } = await seedTracker(h.db, ws, { business: { name: must(demo, "demo business").name, placeId: demo?.placeId } });
    await h.db.insert(workspaceBranding).values({ workspaceId: ws, brandName: "Example Agency" });

    expect(await removeDemoData(h.db, ws)).toEqual({ removed: 3 });
    expect((await h.db.select().from(trackers).where(eq(trackers.workspaceId, ws))).map((t) => t.id)).toEqual([trackerId]);
    expect(await h.db.select().from(businesses).where(eq(businesses.workspaceId, ws))).toMatchObject([{ isDemo: false }]);
    expect(await counts(h.db)).toMatchObject({ businesses: 4, trackers: 4, scans: 10, workspaceBranding: 1 });

    await removeDemoData(h.db, other);
    expect(await counts(h.db)).toEqual({ ...nothing, businesses: 1, trackers: 1, workspaceBranding: 1 });
    expect(await removeDemoData(h.db, other)).toEqual({ removed: 0 });
  });
});

describe("demo data stays inside the app", () => {
  let h: Harness;
  let used: string[];
  const fetchSpy = vi.fn(async () => { throw new Error("no outside requests"); });
  beforeEach(async () => {
    used = [];
    vi.stubGlobal("fetch", fetchSpy);
    h = await createHarness({ env: { AUTH_MODE: "local_noauth" }, provider: () => untouchableProvider(used) });
  });
  afterEach(() => {
    expect(used).toEqual([]);
    expect(h.queue.messages).toEqual([]);
    expect(h.queue.delivered).toEqual([]);
    expect(h.raw.objects.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("refuses every way to scan, schedule, refresh or change it", async () => {
    const { call } = client(h);
    expect(await call("POST", "/api/demo")).toMatchObject({ status: 200, json: { loaded: true } });
    const before = await counts(h.db);
    const [tracker] = (await call("GET", "/api/trackers")).json;
    const [scan] = (await call("GET", `/api/trackers/${tracker.id}/scans`)).json;
    const biz = tracker.business.id;
    // Only failed scans can be retried, so make this one look failed.
    await h.db.update(scans).set({ status: "failed" }).where(eq(scans.id, scan.id));
    const attempts: Array<[string, string, unknown?]> = [
      ["POST", `/api/trackers/${tracker.id}/scans`, {}],
      ["POST", `/api/scans/${scan.id}/retry`, {}],
      ["PATCH", `/api/trackers/${tracker.id}`, { schedule: { frequency: "monthly", day: 1 } }],
      ["PATCH", `/api/trackers/${tracker.id}`, { queueMode: "live" }],
      ["DELETE", `/api/trackers/${tracker.id}`],
      ["POST", "/api/trackers", { businessId: biz, keyword: "tea", gridSize: 3, radius: { value: 2, unit: "mi" } }],
      ["PATCH", `/api/businesses/${biz}`, { gbpTracking: true }],
      ["PATCH", `/api/businesses/${biz}`, { businessType: "service_area" }],
      ["PUT", `/api/businesses/${biz}/service-area`, { areas: [{ name: "Cary, NC", kind: "city" }] }],
      ["POST", `/api/businesses/${biz}/gbp/refresh`, {}],
      ["DELETE", `/api/businesses/${biz}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(method, path, body);
      expect([method, path, res.status, res.json.error?.message]).toEqual([method, path, 400, expect.stringContaining("This is demo data")]);
    }
    expect(await counts(h.db)).toEqual(before);
    expect((await call("GET", "/api/usage")).json.scans).toBe(0);
  });

  it("is passed over by the daily jobs, even if its rows were switched on by hand", async () => {
    const { call } = client(h);
    await call("POST", "/api/demo");
    const past = "2020-01-01T00:00:00.000Z";
    await h.db.update(trackers).set({ scheduleFrequency: "monthly", nextRunAt: past });
    await h.db.update(businesses).set({ gbpTracking: true, gbpNextRunAt: past });
    const before = await counts(h.db);
    await runDueSchedules(h.deps);
    await runDueGbpSnapshots(h.deps);
    await reapStaleGbpSnapshots(h.deps);
    expect(await counts(h.db)).toEqual(before);
    expect(before.alerts).toBe(0);
  });

  it("is labeled in the app, the client report and the assistant tools", async () => {
    const { call } = client(h);
    await call("POST", "/api/demo");
    expect((await call("GET", "/api/businesses")).json.every((b: { isDemo: boolean }) => b.isDemo)).toBe(true);
    const [tracker] = (await call("GET", "/api/trackers")).json;
    expect(tracker.business.isDemo).toBe(true);
    const scanId = tracker.lastCompleted.id;
    expect((await call("GET", `/api/scans/${scanId}`)).json.business.isDemo).toBe(true);

    const share = await call("POST", `/api/trackers/${tracker.id}/shares`, { label: null, showCompetitors: true });
    const token = share.json.url.split("/").pop();
    const report = await call("GET", `/api/public/reports/${token}`);
    expect(report.json.business.isDemo).toBe(true);
    expect(JSON.stringify(report.json)).not.toContain("demo-ws");

    const { key } = (await call("POST", "/api/api-keys", { name: "assistant" })).json;
    for (const [name, args] of [["list_trackers", {}], ["list_scans", {}], ["get_scan", { scanId }], ["get_gbp_profile", { businessId: tracker.business.id }]] as const) {
      const res = await mcpCall(h, key, "tools/call", { name, arguments: args });
      expect([name, res.json.result.isError ?? false, JSON.stringify(res.json.result)]).toEqual([name, false, expect.stringContaining("(demo, made-up data)")]);
    }
    const run = await mcpCall(h, key, "tools/call", { name: "run_scan", arguments: { trackerId: tracker.id, maxCostUsd: 1 } });
    expect(JSON.stringify(run.json)).toContain("This is demo data");

    // Removing the demo turns the report link off and leaves the workspace empty.
    expect((await call("DELETE", "/api/demo")).json).toEqual({ removed: 3 });
    expect((await call("GET", `/api/public/reports/${token}`)).status).toBe(404);
    expect(await counts(h.db)).toEqual(nothing);
  });
});

describe("who may load and remove demo data", () => {
  it("only an owner or admin, and only in their own workspace", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "hosted" } });
    const signUp = async (name: string) => {
      const c = client(h);
      await c.call("POST", "/api/auth/signup", { email: `${name}@example.com`, password: "correct horse battery" });
      return { ...c, me: (await c.call("GET", "/api/me")).json };
    };
    const owner = await signUp("owner");
    const member = await signUp("member");
    const outsider = await signUp("outsider");
    const workspaceA: string = owner.me.workspace.id;
    const inA = { "x-workspace-id": workspaceA };
    await h.db.insert(memberships).values({ workspaceId: workspaceA, userId: member.me.user.id, role: "member" });
    const inWorkspaceA = () => h.db.$count(businesses, eq(businesses.workspaceId, workspaceA));

    for (const method of ["POST", "DELETE"]) {
      expect((await client(h).call(method, "/api/demo")).status).toBe(401);
      expect((await member.call(method, "/api/demo", undefined, inA)).status).toBe(403);
      const res = await outsider.call(method, "/api/demo", undefined, inA);
      expect([403, 404]).toContain(res.status);
    }
    expect(await h.db.$count(businesses)).toBe(0);

    expect((await owner.call("POST", "/api/demo")).json).toEqual({ loaded: true });
    expect((await member.call("DELETE", "/api/demo", undefined, inA)).status).toBe(403);
    expect([403, 404]).toContain((await outsider.call("DELETE", "/api/demo", undefined, inA)).status);
    // In their own workspace it works, and touches only that one.
    expect((await outsider.call("POST", "/api/demo")).json).toEqual({ loaded: true });
    expect((await outsider.call("DELETE", "/api/demo")).json).toEqual({ removed: 3 });
    expect(await inWorkspaceA()).toBe(3);
  });

  it("answers a load next to a real business with a clear message", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    const { call } = client(h);
    await call("POST", "/api/businesses", realBusiness);
    const res = await call("POST", "/api/demo");
    expect([res.status, res.json.error.message]).toEqual([400, expect.stringContaining("before you add a business")]);
    expect((await call("DELETE", "/api/demo")).json).toEqual({ removed: 0 });
    expect((await call("GET", "/api/businesses")).json).toHaveLength(1);
  });
});
