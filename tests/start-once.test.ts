// Starting paid work over HTTP and from the schedule: a repeated, late or
// overlapping request must not start (and charge) a second time.
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "@/worker/app";
import { MockDataForSeo } from "@/worker/dataforseo/mock";
import { apiCalls, businesses, gbpSnapshots, scans, trackers, webhookDeliveries } from "@/worker/db/schema";
import { asBusinessId, asTrackerId } from "@/shared/ids";
import { runDailyTick } from "@/worker/cron";
import { runDueSchedules } from "@/worker/scans/schedule";
import { createScan } from "@/worker/scans/service";
import { createGbpSnapshot, runDueGbpSnapshots } from "@/worker/gbp/service";
import { seedBusiness } from "./helpers/gbp";
import { createHarness, seedTracker, seedWorkspace, type Harness } from "./helpers/harness";
import { business, client, origin } from "./helpers/http";

const noauth = { env: { AUTH_MODE: "local_noauth" } } as const;
const DUE = "2026-10-14T00:00:00.000Z";

async function setup() {
  const h = await createHarness(noauth);
  const { call } = client(h);
  const biz = (await call("POST", "/api/businesses", business)).json;
  const settings = { businessId: biz.id, keyword: "coffee shop", gridSize: 3, schedule: { frequency: "monthly", day: 5 } };
  const tracker = (await call("POST", "/api/trackers", settings)).json;
  return { h, call, biz, settings, tracker };
}
const scanRows = (h: Harness) => h.db.select().from(scans);

beforeEach(() => {
  for (const method of ["warn", "error", "log"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

describe("Run scan", () => {
  it("starts once when the answer was lost and the button is pressed again after the scan ended", async () => {
    const { h, call, tracker } = await setup();
    expect((await call("POST", `/api/trackers/${tracker.id}/scans`, { lastSeenScanId: null })).status).toBe(202);
    await h.queue.drain(h.deps);
    const again = await call("POST", `/api/trackers/${tracker.id}/scans`, { lastSeenScanId: null });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("SCAN_IN_PROGRESS");
    expect(await scanRows(h)).toHaveLength(1);
    // With the finished scan on screen, a new press is a new scan.
    expect((await call("POST", `/api/trackers/${tracker.id}/scans`, { lastSeenScanId: (await scanRows(h))[0]!.id })).status).toBe(202);
  });

  it("starts one scan for two people pressing at the same moment", async () => {
    const { h, call, tracker } = await setup();
    const answers = await Promise.all([1, 2, 3].map(() => call("POST", `/api/trackers/${tracker.id}/scans`, { lastSeenScanId: null })));
    expect(answers.map((a) => a.status).sort()).toEqual([202, 409, 409]);
    expect(await scanRows(h)).toHaveLength(1);
  });

  it.each(["{", '{"maxCostUsd":', "[1", "nope"])("starts nothing for a cut-off body %s, which may have carried a cost limit", async (raw) => {
    const { h, tracker, biz } = await setup();
    const app = createApp({ resolveDeps: () => h.deps });
    for (const path of [`/api/trackers/${tracker.id}/scans`, `/api/businesses/${biz.id}/gbp/refresh`]) {
      const res = await app.request(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: raw }, {} as never);
      expect(res.status, path).toBe(400);
    }
    expect(await scanRows(h)).toHaveLength(0);
    expect(await h.db.select().from(gbpSnapshots)).toHaveLength(0);
  });

  it("retries a failed scan once, also when Retry is pressed again after the retry finished", async () => {
    const { h, call, tracker } = await setup();
    const first = (await call("POST", `/api/trackers/${tracker.id}/scans`)).json.scanId;
    h.queue.messages = [];
    await h.db.update(scans).set({ status: "failed", completedAt: new Date(h.clock.now).toISOString() }).where(eq(scans.id, first));
    h.clock.now += 1000;
    expect((await call("GET", "/api/ops/failed-jobs")).json.jobs).toMatchObject([{ id: first, superseded: false }]);
    expect((await call("POST", `/api/scans/${first}/retry`, { maxCostUsd: 1 })).status).toBe(202);
    await h.queue.drain(h.deps);
    expect((await call("GET", "/api/ops/failed-jobs")).json.jobs).toMatchObject([{ id: first, superseded: true }]);
    expect((await call("POST", `/api/scans/${first}/retry`, { maxCostUsd: 1 })).status).toBe(409);
    expect(await scanRows(h)).toHaveLength(2);
  });
});

describe("profile refresh", () => {
  it("starts once when the answer was lost and it is pressed again after it ended", async () => {
    const { h, call, biz } = await setup();
    const press = () => call("POST", `/api/businesses/${biz.id}/gbp/refresh`, { lastSeenSnapshotId: null });
    expect((await press()).status).toBeLessThan(300);
    await h.queue.drain(h.deps);
    expect((await press()).status).toBe(409);
    expect(await h.db.select().from(gbpSnapshots)).toHaveLength(1);
  });

  it("leaves nothing behind when it cannot be queued, so trying again works", async () => {
    const { h, biz } = await setup();
    const ws = (await h.db.select().from(businesses))[0]!.workspaceId as never;
    const send = h.queue.send.bind(h.queue);
    h.queue.send = async () => { throw new Error("queue down"); };
    await expect(createGbpSnapshot(h.deps, ws, asBusinessId(biz.id), { trigger: "manual" })).rejects.toThrow();
    h.queue.send = send;
    await createGbpSnapshot(h.deps, ws, asBusinessId(biz.id), { trigger: "manual" });
    expect(await h.db.select().from(gbpSnapshots)).toHaveLength(1);
  });
});

describe("creating", () => {
  it("returns the same grid when the same request arrives twice", async () => {
    const { h, call, settings, tracker } = await setup();
    const again = await call("POST", "/api/trackers", settings);
    expect(again.json.id).toBe(tracker.id);
    // Anything different is a new grid, and so is the same one much later.
    for (const change of [{ gridSize: 5 }, { keyword: "coffee shop near me" }, { device: "desktop" }, { schedule: { frequency: "none", day: 5 } }]) {
      const other = await call("POST", "/api/trackers", { ...settings, ...change });
      expect(other.status, JSON.stringify(change)).toBe(201);
      expect(other.json.id).not.toBe(tracker.id);
    }
    await h.db.update(trackers).set({ createdAt: "2026-01-01T00:00:00.000Z" }).where(eq(trackers.id, tracker.id));
    expect((await call("POST", "/api/trackers", settings)).json.id).not.toBe(tracker.id);
  });

  it("looks a business up once when the same request arrives twice, and records what it cost", async () => {
    let lookups = 0;
    const h = await createHarness({
      ...noauth,
      provider: (clock, target) => {
        const inner = new MockDataForSeo({ now: () => clock.now, target });
        const lookup = inner.lookupPlace.bind(inner);
        inner.lookupPlace = async (id) => {
          lookups++;
          const found = await lookup(id);
          return found && { ...found, billing: { ...found.billing, costUsd: 0.0054 } };
        };
        return inner;
      },
    });
    const { call } = client(h);
    const input = { name: "Example Cafe", placeId: "ChIJexample" };
    const first = await call("POST", "/api/businesses", input);
    const second = await call("POST", "/api/businesses", input);
    expect(first.status).toBe(201);
    expect(second.json.id).toBe(first.json.id);
    expect(lookups).toBe(1);
    expect(await h.db.select().from(apiCalls)).toMatchObject([{ costUsd: 0.0054, scanId: null, taskCount: 1 }]);
    expect((await call("POST", "/api/businesses", { ...input, placeId: "ChIJexample2" })).json.id).not.toBe(first.json.id);
  });
});

describe("monthly schedule", () => {
  it("counts a manual scan that is running as this month's scan", async () => {
    const h = await createHarness();
    const ws = await seedWorkspace(h.db);
    const { trackerId } = await seedTracker(h.db, ws, { gridSize: 3, scheduleFrequency: "monthly", scheduleDay: 14, nextRunAt: DUE });
    await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    expect(await runDueSchedules(h.deps)).toMatchObject({ started: 0, failed: 0 });
    expect(await scanRows(h)).toHaveLength(1);
    expect((await h.db.select().from(trackers))[0]!.nextRunAt).toMatch(/^2026-11-14/);
  });

  it("starts one scan and one profile snapshot when the daily run fires twice at once", async () => {
    const h = await createHarness();
    const ws = await seedWorkspace(h.db);
    const { businessId } = await seedTracker(h.db, ws, { gridSize: 3, scheduleFrequency: "monthly", scheduleDay: 14, nextRunAt: DUE });
    await h.db.update(businesses).set({ gbpTracking: true, gbpNextRunAt: DUE }).where(eq(businesses.id, businessId));
    await Promise.all([runDailyTick(h.deps), runDailyTick(h.deps)]);
    await runDailyTick(h.deps);
    expect(await scanRows(h)).toHaveLength(1);
    expect(await h.db.select().from(gbpSnapshots)).toHaveLength(1);
  });

  it("skips the monthly profile snapshot while a manual one is running", async () => {
    const h = await createHarness();
    const ws = await seedWorkspace(h.db);
    const businessId = await seedBusiness(h.db, ws, { gbpTracking: true, gbpNextRunAt: DUE });
    await createGbpSnapshot(h.deps, ws, businessId, { trigger: "manual" });
    await runDueGbpSnapshots(h.deps);
    expect(await h.db.select().from(gbpSnapshots)).toHaveLength(1);
  });

  it("still runs the other steps, and the other grids, when one fails", async () => {
    const h = await createHarness();
    const ws = await seedWorkspace(h.db);
    for (const id of ["a", "b", "c"]) await seedTracker(h.db, ws, { id, gridSize: 3, scheduleFrequency: "monthly", scheduleDay: 14, nextRunAt: DUE });
    await seedBusiness(h.db, ws, { gbpTracking: true, gbpNextRunAt: DUE });
    await h.db.run(sql.raw("CREATE TRIGGER outage BEFORE UPDATE ON trackers WHEN old.id = 'b' BEGIN SELECT RAISE(ABORT, 'outage'); END"));
    await runDailyTick(h.deps);
    expect((await scanRows(h)).map((s) => s.trackerId).sort()).toEqual(["a", "c"]);
    expect(await h.db.select().from(gbpSnapshots)).toHaveLength(1);
  });

  it("still sends lost webhook events when starting scans fails", async () => {
    const h = await createHarness();
    const ws = await seedWorkspace(h.db);
    const { trackerId } = await seedTracker(h.db, ws, { gridSize: 3 });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    await h.queue.drain(h.deps);
    const old = "2026-10-14T00:00:00.000Z";
    await h.db.insert(webhookDeliveries).values({ id: "lost", workspaceId: ws, scanId, event: "scan.completed", payload: "{}", status: "pending", createdAt: old, updatedAt: old });
    await h.db.update(trackers).set({ scheduleFrequency: "monthly", nextRunAt: DUE });
    await h.db.run(sql.raw("CREATE TRIGGER outage BEFORE INSERT ON scans BEGIN SELECT RAISE(ABORT, 'outage'); END"));
    await runDailyTick(h.deps);
    expect(h.queue.messages.map((m) => m.job)).toEqual([{ type: "webhook_deliver", deliveryId: "lost", attempt: 1 }]);
  });

  it("ends a scan stuck since last month before starting this month's", async () => {
    const h = await createHarness();
    const ws = await seedWorkspace(h.db);
    const { trackerId } = await seedTracker(h.db, ws, { gridSize: 3, scheduleFrequency: "monthly", scheduleDay: 14, nextRunAt: DUE });
    await createScan(h.deps, ws, asTrackerId(trackerId), { trigger: "manual" });
    await h.db.update(scans).set({ status: "polling", createdAt: "2026-09-14T00:00:00.000Z" });
    await runDailyTick(h.deps);
    expect((await scanRows(h)).map((s) => s.status).sort()).toEqual(["failed", "queued"]);
  });
});
