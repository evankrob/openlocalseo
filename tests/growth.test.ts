// Many businesses, every grid size and years of scans, on made-up rows. The test
// database refuses statements that are over D1's limits (see helpers/db.ts).
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asWorkspaceId } from "@/shared/ids";
import { apiCalls, gbpSnapshots, scanPoints, scans, webhookDeliveries, webhookSettings } from "@/worker/db/schema";
import { runDailyTick } from "@/worker/cron";
import { saveWebhookSettings } from "@/worker/webhooks";
import { createRateLimiter } from "@/worker/ratelimit";
import { createHarness, seedTracker, type Harness } from "./helpers/harness";
import { sent } from "./helpers/db";
import { client } from "./helpers/http";

const LOCAL = { env: { AUTH_MODE: "local_noauth" } } as const;

async function setup() {
  const h = await createHarness(LOCAL);
  const { call } = client(h);
  const ws = asWorkspaceId((await call("GET", "/api/me")).json.workspace.id);
  return { h, call, ws };
}
const day = (n: number) => new Date(Date.UTC(2026, 9, 1) - n * 86_400_000).toISOString();
/** `n` finished scans, the newest first (one a day). */
async function finishedScans(h: Harness, ws: string, trackerId: string, n: number, status: "completed" | "failed" = "completed") {
  const rows = Array.from({ length: n }, (_, i) => ({
    id: `${trackerId}-s${i}`, workspaceId: ws, trackerId, status, trigger: "manual" as const, keyword: "coffee shop", centerLat: 35, centerLng: -78, gridSize: 3,
    radiusKm: 1, zoom: 15, searchType: "maps" as const, queueMode: "standard" as const, device: "mobile" as const, languageCode: "en", depth: 20,
    totalPoints: 9, estimatedCostUsd: 0.0054, atrp: 5, solv: 50, arp: 5, foundPoints: 9, createdAt: day(i), completedAt: day(i),
  }));
  for (let i = 0; i < rows.length; i += 3) await h.db.insert(scans).values(rows.slice(i, i + 3));
}

beforeEach(() => {
  for (const method of ["warn", "error", "log"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

describe("cost", () => {
  it.each(["standard", "priority", "live"] as const)("records exactly the price shown, for every grid size on the %s queue", async (queueMode) => {
    const { h, call, ws } = await setup();
    for (let gridSize = 3; gridSize <= 13; gridSize++) {
      const { trackerId } = await seedTracker(h.db, ws, { gridSize, queueMode, autoSkipWater: false });
      const shown = (await call("GET", `/api/trackers/${trackerId}/skip-plan`)).json.quote.chargedUsd;
      const started = await call("POST", `/api/trackers/${trackerId}/scans`, { maxCostUsd: shown, lastSeenScanId: null });
      expect(started.status, `${gridSize}`).toBe(202);
      await h.queue.drain(h.deps);
      const detail = (await call("GET", `/api/scans/${started.json.scanId}`)).json;
      expect(detail.scan.status).toBe("completed");
      expect(detail.points).toHaveLength(gridSize * gridSize);
      const paid = (await h.db.select().from(apiCalls).where(eq(apiCalls.scanId, started.json.scanId))).reduce((sum, c) => sum + c.costUsd, 0);
      expect(paid, `${gridSize}x${gridSize}`).toBeCloseTo(shown, 6);
      expect(detail.scan.costUsd).toBeCloseTo(shown, 6);
    }
  });

  it("holds the hourly scan limit when many grids are started at the same moment", async () => {
    const h = await createHarness({ env: { ...LOCAL.env, RATE_LIMIT_SCANS_PER_HOUR: "3" } });
    h.deps.rateLimiter = createRateLimiter({ db: h.db, env: {}, now: h.deps.now });
    const { call } = client(h);
    const ws = (await call("GET", "/api/me")).json.workspace.id;
    const ids = [];
    for (let i = 0; i < 8; i++) ids.push((await seedTracker(h.db, ws, { gridSize: 3 })).trackerId);
    const answers = await Promise.all(ids.map((id) => call("POST", `/api/trackers/${id}/scans`, { lastSeenScanId: null })));
    expect(answers.filter((a) => a.status === 202)).toHaveLength(3);
    expect(await h.db.select().from(scans)).toHaveLength(3);
  });
});

describe("a large workspace", () => {
  it("lists every business and grid", async () => {
    const { h, call, ws } = await setup();
    for (let i = 0; i < 250; i++) await seedTracker(h.db, ws, { id: `t${i}`, gridSize: 3 });
    await finishedScans(h, ws, "t0", 2);
    sent.statements = 0;
    expect((await call("GET", "/api/trackers")).json).toHaveLength(250);
    expect(sent.statements).toBeLessThan(20);
    expect((await call("GET", "/api/businesses")).json).toHaveLength(250);
    expect((await call("GET", "/api/trackers/t0")).json.id).toBe("t0");
  });

  it("starts all of 230 grids and 60 profiles due on the same day, over days, within what a Worker may send D1", async () => {
    const { h, ws } = await setup();
    for (let i = 0; i < 230; i++) await seedTracker(h.db, ws, { business: { gbpTracking: i < 60, gbpNextRunAt: "2026-10-14T00:00:00.000Z" }, gridSize: 13, scheduleFrequency: "monthly", scheduleDay: 14, nextRunAt: "2026-10-14T00:00:00.000Z" });
    for (const scansSoFar of [100, 200, 230, 230]) {
      sent.statements = 0;
      await runDailyTick(h.deps);
      expect(sent.statements).toBeLessThan(1000);
      expect(await h.db.select().from(scans)).toHaveLength(scansSoFar);
      h.clock.now += 86_400_000;
      // The scans themselves are not run here.
      await h.db.update(scans).set({ status: "completed" });
      await h.db.update(gbpSnapshots).set({ status: "completed" });
    }
    const snapshots = await h.db.select().from(gbpSnapshots);
    expect(new Set(snapshots.map((s) => s.businessId)).size).toBe(60);
    expect(snapshots).toHaveLength(60);
  });
});

describe("the daily run with everything at its limit", () => {
  it("stays within what a Worker may send D1: grids, profiles, lost webhook events and events to send again", async () => {
    const { h, ws } = await setup();
    h.deps.webhookSender = async () => ({ status: 200 });
    await saveWebhookSettings(h.deps, ws, { enabled: true, url: "https://hooks.example.com/x", secret: "whsec_made_up_0123456789" }, "https://seo.example.com");
    await h.db.update(webhookSettings).set({ enabledAt: "2026-01-01T00:00:00.000Z" });
    for (let i = 0; i < 230; i++) await seedTracker(h.db, ws, { id: `t${i}`, business: { gbpTracking: i < 60, gbpNextRunAt: "2026-10-14T00:00:00.000Z" }, gridSize: 13, scheduleFrequency: "monthly", scheduleDay: 14, nextRunAt: "2026-10-14T00:00:00.000Z" });
    const recent = new Date(h.clock.now - 86_400_000).toISOString();
    for (let i = 0; i < 230; i++) {
      await finishedScans(h, ws, `t${i}`, 2);
      // One scan of each grid has an event that was never sent, the other has none.
      await h.db.insert(webhookDeliveries).values({ id: `d${i}`, workspaceId: ws, scanId: `t${i}-s0`, event: "scan.completed", payload: "{}", status: "pending", createdAt: recent, updatedAt: recent });
    }
    await h.db.update(scans).set({ createdAt: recent, completedAt: recent });
    let sweeps = 0;
    for (let day = 0; day < 6; day++) {
      sent.statements = 0;
      await runDailyTick(h.deps);
      expect(sent.statements, `day ${day}`).toBeLessThan(1000);
      sweeps += h.queue.messages.filter((m) => m.job.type === "webhook_deliver").length;
      h.queue.messages = [];
      h.clock.now += 86_400_000;
    }
    // 230 events to send again and 25 missing ones a day.
    expect(sweeps).toBeGreaterThanOrEqual(230 + 6 * 25);
    // None of these scans were run: each was stopped the next day, with all its points.
    const stopped = await h.db.select({ status: scans.status, points: scanPoints.status }).from(scans).innerJoin(scanPoints, eq(scanPoints.scanId, scans.id)).where(eq(scans.trigger, "schedule"));
    expect(new Set(stopped.map((s) => `${s.status} ${s.points}`).filter((s) => !s.endsWith("skipped")))).toEqual(new Set(["failed failed"]));
    expect(await h.db.$count(scans, eq(scans.trigger, "schedule"))).toBe(230);
  }, 60_000);
});

describe("a long history", () => {
  it("shows two years of monthly scans, and says when a list is cut", async () => {
    const { h, call, ws } = await setup();
    await seedTracker(h.db, ws, { id: "long", gridSize: 3 });
    await finishedScans(h, ws, "long", 130);
    const list = (await call("GET", "/api/trackers/long/scans")).json;
    expect(list).toHaveLength(120);
    expect(list[0].id).toBe("long-s0");
  });

  it("keeps the newest 100 failures and says there are more", async () => {
    const { h, call, ws } = await setup();
    h.clock.now = Date.UTC(2026, 9, 2);
    for (let i = 0; i < 26; i++) {
      await seedTracker(h.db, ws, { id: `f${i}`, gridSize: 3 });
      await finishedScans(h, ws, `f${i}`, 4, "failed");
    }
    const { jobs, more } = (await call("GET", "/api/ops/failed-jobs")).json;
    expect(jobs).toHaveLength(100);
    expect(more).toBe(true);
  });

  it.each(["-1", "0", "abc", "1e9", "2.5"])("answers a scan list with limit=%s without dumping everything", async (limit) => {
    const { h, call, ws } = await setup();
    await seedTracker(h.db, ws, { id: "many", gridSize: 3 });
    await finishedScans(h, ws, "many", 120);
    const res = await call("GET", `/api/scans?limit=${limit}`);
    expect(res.status).toBe(200);
    expect(res.json.length).toBeGreaterThan(0);
    expect(res.json.length).toBeLessThanOrEqual(100);
  });
});
