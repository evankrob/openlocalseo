// One intended scan is paid for once, whatever happens around the paid call:
// a message delivered twice, a consumer stopped halfway, a database error right
// after the money was spent. And the scan always ends.
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "@/shared/assert";
import { asScanId } from "@/shared/ids";
import { MockDataForSeo } from "@/worker/dataforseo/mock";
import type { BilledProvider } from "@/worker/dataforseo/types";
import { alerts, apiCalls, gbpSnapshots, scanPoints, scanResults, scans } from "@/worker/db/schema";
import { createGbpSnapshot } from "@/worker/gbp/service";
import { handleQueueBatch } from "@/worker/queue";
import type { ScanJob } from "@/worker/scans/jobs";
import { handleScanJob } from "@/worker/scans/process";
import { createScan } from "@/worker/scans/service";
import { seedBusiness, snapshotsOf, wrapProvider } from "./helpers/gbp";
import { createHarness, getScan, seedTracker, seedWorkspace, type Harness } from "./helpers/harness";

type Overrides = Partial<BilledProvider>;

/** A harness whose paid calls are counted, and can be replaced to fail or hang. */
async function setup(tracker: Parameters<typeof seedTracker>[2] = {}, override: (inner: MockDataForSeo) => Overrides = () => ({})) {
  const paid = { posts: 0, points: 0, live: [] as string[], profiles: 0, reviews: 0 };
  // One provider for every scope, so its call count is the whole scan's.
  let shared: ReturnType<typeof wrapProvider> | undefined;
  const h = await createHarness({
    provider: (clock) => {
      if (shared) return shared;
      const inner = new MockDataForSeo({ now: () => clock.now });
      const o = override(inner);
      shared = wrapProvider(inner, {
        postTasks: (input) => {
          paid.posts++;
          paid.points += input.coordinates.length;
          return (o.postTasks ?? inner.postTasks.bind(inner))(input);
        },
        liveSearch: (input) => {
          paid.live.push(input.coordinate);
          return (o.liveSearch ?? inner.liveSearch.bind(inner))(input);
        },
        getBusinessProfile: (input) => {
          paid.profiles++;
          return (o.getBusinessProfile ?? inner.getBusinessProfile.bind(inner))(input);
        },
        postReviewsTask: (input) => {
          paid.reviews++;
          return (o.postReviewsTask ?? inner.postReviewsTask.bind(inner))(input);
        },
      });
      return shared;
    },
  });
  const ws = await seedWorkspace(h.db);
  const { trackerId, businessId } = await seedTracker(h.db, ws, tracker);
  return { h, ws, trackerId, businessId, paid };
}

const pointsOf = (h: Harness, scanId: string) => h.db.select().from(scanPoints).where(eq(scanPoints.scanId, scanId));
const callsOf = (h: Harness) => h.db.select().from(apiCalls);
const next = (h: Harness, type: ScanJob["type"]) => {
  const i = h.queue.messages.findIndex((m) => m.job.type === type);
  expect(i, `a queued ${type} job`).toBeGreaterThanOrEqual(0);
  return must(h.queue.messages.splice(i, 1)[0], type).job;
};
/** Lets every promise that can still move do so; a hung call stays hung. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const never = () => new Promise<never>(() => {});

/** Delivers jobs the way the queue does: errors are retried (or failed) by the consumer, never thrown. */
async function deliverAll(h: Harness) {
  for (let i = 0; i < 500 && h.queue.messages.length; i++) {
    h.queue.messages.sort((a, b) => a.at - b.at);
    const message = must(h.queue.messages.shift(), "message");
    h.clock.now = Math.max(h.clock.now, message.at);
    await deliver(h, message.job);
  }
  expect(h.queue.messages).toHaveLength(0);
}
async function deliver(h: Harness, job: ScanJob, attempts = 1) {
  await handleQueueBatch(h.deps, {
    queue: "openlocalseo-scans",
    messages: [
      {
        body: job,
        attempts,
        ack: () => {},
        retry: (o) => void h.queue.messages.push({ job, at: h.clock.now + (o?.delaySeconds ?? 0) * 1000 }),
      },
    ],
  });
}

/** Makes writes to a table fail, as a database outage would. */
async function breakWrites(h: Harness, on: "INSERT ON api_calls" | "INSERT ON scan_results" | "UPDATE ON scan_points") {
  await h.db.run(sql.raw(`CREATE TRIGGER outage BEFORE ${on} BEGIN SELECT RAISE(ABORT, 'D1_ERROR: database is busy'); END`));
}
const repairWrites = (h: Harness) => h.db.run(sql.raw("DROP TRIGGER outage"));

/** The first write that carries a usage row (api_calls) fails, however it is sent. */
function failFirstUsageRow(h: Harness) {
  const db = h.db as typeof h.db & { batch(items: unknown): Promise<unknown> };
  const insert = db.insert.bind(db);
  const batch = db.batch.bind(db);
  const state = { failures: 1 };
  let batching = false;
  const outage = () => {
    state.failures--;
    throw new Error("D1_ERROR: database is busy");
  };
  db.insert = ((table: Parameters<typeof insert>[0]) => {
    if (table !== apiCalls) return insert(table);
    const query = insert(table);
    const values = query.values.bind(query);
    query.values = ((v: Parameters<typeof values>[0]) => {
      const statement = values(v);
      batching = true;
      // Awaited on its own the statement fails; handed to a batch it stays an ordinary statement.
      return new Proxy(statement, {
        get(target, key) {
          if (key === "then" && state.failures > 0) {
            const failed = Promise.resolve().then(outage);
            return failed.then.bind(failed);
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as typeof query.values;
    return query;
  }) as typeof db.insert;
  db.batch = async (items) => (batching && state.failures > 0 ? outage() : batch(items));
  return state;
}

beforeEach(() => {
  for (const method of ["warn", "error", "log"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

describe("live scans", () => {
  it("pays once when the same message is delivered twice at the same moment", async () => {
    const { h, ws, trackerId, paid } = await setup({ gridSize: 3, queueMode: "live" });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    await deliver(h, next(h, "post"));
    const live = next(h, "live");
    await Promise.all([deliver(h, live), deliver(h, live), deliver(h, live)]);
    await deliverAll(h);
    expect(paid.live).toHaveLength(9);
    expect(new Set(paid.live).size).toBe(9);
    const scan = await getScan(h.db, scanId);
    expect(scan.status).toBe("completed");
    expect(scan.costUsd).toBeCloseTo(scan.estimatedCostUsd, 6);
  });

  it("pays once when saving fails after the searches were paid, and still ends", async () => {
    const { h, ws, trackerId, paid } = await setup({ gridSize: 3, queueMode: "live" });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    await deliver(h, next(h, "post"));
    await breakWrites(h, "INSERT ON scan_results");
    await deliver(h, next(h, "live"));
    await repairWrites(h);
    await deliverAll(h);
    expect(paid.live).toHaveLength(9);
    expect((await getScan(h.db, scanId)).status).toBe("failed");
  });

  it("pays once when the worker stops during the searches, and ends within the hour", async () => {
    const { h, ws, trackerId, paid } = await setup({ gridSize: 5, queueMode: "live" }, (inner) => {
      let calls = 0;
      return { liveSearch: (input) => (++calls === 3 ? never() : inner.liveSearch(input)) };
    });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    const started = h.clock.now;
    await deliver(h, next(h, "post"));
    const stopped = next(h, "live");
    void deliver(h, stopped);
    await settle();
    await deliver(h, stopped, 2);
    await deliverAll(h);
    expect(paid.live).toHaveLength(25);
    const scan = await getScan(h.db, scanId);
    // The other chunk's five points are kept; the abandoned ones say why they are missing.
    expect(scan.status).toBe("completed");
    expect(scan.error).toContain("20 of 25 points failed");
    expect(scan.error).toContain("not sent again to avoid paying twice");
    expect(h.clock.now - started).toBeLessThan(3600_000);
  });

  it("starts the searches when the first attempt to queue them failed", async () => {
    const { h, ws, trackerId, paid } = await setup({ gridSize: 5, queueMode: "live" });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    const sendBatch = h.queue.sendBatch.bind(h.queue);
    h.queue.sendBatch = async () => {
      h.queue.sendBatch = sendBatch;
      throw new Error("Queue sendBatch failed: temporarily overloaded");
    };
    await deliverAll(h);
    expect((await getScan(h.db, scanId)).status).toBe("completed");
    expect(paid.live).toHaveLength(25);
  });
});

describe("queued scans", () => {
  it("keeps the first paid group of a 13x13 grid when the worker stops in the second", async () => {
    const { h, ws, trackerId, paid } = await setup({ gridSize: 13 }, (inner) => {
      let calls = 0;
      return { postTasks: (input) => (++calls === 2 ? never() : inner.postTasks(input)) };
    });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    const post = next(h, "post");
    void deliver(h, post);
    await settle();
    await deliver(h, post, 2);
    await deliverAll(h);
    expect(paid.posts).toBe(2);
    const scan = await getScan(h.db, scanId);
    expect(scan.status).toBe("completed");
    expect(scan.error).toContain("69 of 169 points failed");
    expect((await pointsOf(h, scanId)).filter((p) => p.status === "completed")).toHaveLength(100);
    // The first group's cost is on the books even though the job never finished.
    expect((await callsOf(h)).map((c) => c.taskCount)).toEqual([100]);
  });

  it("does not give up on a post that is still being sent when the message is repeated", async () => {
    let release = () => {};
    const { h, ws, trackerId, paid } = await setup({ gridSize: 13 }, (inner) => {
      let calls = 0;
      return {
        postTasks: async (input) => {
          if (++calls === 2) await new Promise<void>((resolve) => (release = resolve));
          return inner.postTasks(input);
        },
      };
    });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    const post = next(h, "post");
    const first = deliver(h, post);
    await settle();
    await deliver(h, post, 2);
    release();
    await first;
    await deliverAll(h);
    expect(paid.points).toBe(169);
    const scan = await getScan(h.db, scanId);
    expect(scan).toMatchObject({ status: "completed", error: null });
    expect(scan.costUsd).toBeCloseTo(scan.estimatedCostUsd, 6);
  });

  it("does not throw away paid tasks because the usage record could not be written at first", async () => {
    const { h, ws, trackerId, paid } = await setup();
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    const outage = failFirstUsageRow(h);
    await deliverAll(h);
    expect(outage.failures).toBe(0);
    expect(paid.posts).toBe(1);
    const scan = await getScan(h.db, scanId);
    expect(scan).toMatchObject({ status: "completed", error: null });
    expect(scan.costUsd).toBeCloseTo(scan.estimatedCostUsd, 6);
  });

  it("records what a charged but failed post cost", async () => {
    const { h, ws, trackerId } = await setup({}, () => ({
      postTasks: async () => {
        throw Object.assign(new Error("DataForSEO error"), { billing: { path: ["v3", "serp", "task_post"], costUsd: 0.015 } });
      },
    }));
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    await deliverAll(h);
    expect(await getScan(h.db, scanId)).toMatchObject({ status: "failed", costUsd: 0.015 });
    expect(await callsOf(h)).toHaveLength(1);
  });

  it("does not reopen a scan that was stopped while its tasks were being posted", async () => {
    let release = () => {};
    const { h, ws, trackerId } = await setup({}, (inner) => ({
      postTasks: async (input) => {
        await new Promise<void>((resolve) => (release = resolve));
        return inner.postTasks(input);
      },
    }));
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    const posting = deliver(h, next(h, "post"));
    await settle();
    await handleQueueBatch(h.deps, {
      queue: "openlocalseo-scans-dlq",
      messages: [{ body: { type: "post", scanId }, attempts: 1, ack: () => {}, retry: () => {} }],
    });
    release();
    await posting;
    await deliverAll(h);
    expect((await getScan(h.db, scanId)).status).toBe("failed");
    expect((await h.db.select().from(alerts)).map((a) => a.kind)).toEqual(["job_failed"]);
  });

  it("finishes a scan whose worker stopped after saving the last results", async () => {
    const { h, ws, trackerId } = await setup({ gridSize: 3 });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    await deliver(h, next(h, "post"));
    const collect = next(h, "collect");
    h.clock.now += 3600_000;
    // Saved, but the closing step failed: the queue delivers the message again.
    await h.db.run(sql.raw("CREATE TRIGGER outage BEFORE UPDATE OF completed_at ON scans BEGIN SELECT RAISE(ABORT, 'D1_ERROR: database is busy'); END"));
    await deliver(h, collect);
    await repairWrites(h);
    await deliverAll(h);
    expect((await getScan(h.db, scanId)).status).toBe("completed");
  });

  it("keeps one set of results when two jobs collect the same points at once", async () => {
    const { h, ws, trackerId } = await setup({ gridSize: 5 });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    await deliver(h, next(h, "post"));
    const collect = next(h, "collect");
    h.clock.now += 3600_000;
    await Promise.all([handleScanJob(h.deps, collect), handleScanJob(h.deps, collect)]);
    const rows = await h.db.select({ pointId: scanResults.pointId, rank: scanResults.rank }).from(scanResults).where(eq(scanResults.scanId, scanId));
    expect(new Set(rows.map((r) => `${r.pointId}:${r.rank}`)).size).toBe(rows.length);
  });
});

describe("profile snapshots", () => {
  it("pays once and ends when the worker stops between the two paid calls", async () => {
    const { h, ws, paid } = await setup({}, () => ({ postReviewsTask: () => never() }));
    const businessId = await seedBusiness(h.db, ws);
    await createGbpSnapshot(h.deps, ws, businessId, { trigger: "manual" });
    const job = next(h, "gbp_snapshot");
    void deliver(h, job);
    await settle();
    await deliver(h, job, 2);
    await deliverAll(h);
    expect(paid).toMatchObject({ profiles: 1, reviews: 1 });
    expect(await snapshotsOf(h.db, businessId)).toMatchObject([{ status: "failed" }]);
  });

  it("collects a paid reviews task even if the usage record could not be written with it", async () => {
    const { h, ws, paid } = await setup();
    const businessId = await seedBusiness(h.db, ws);
    await createGbpSnapshot(h.deps, ws, businessId, { trigger: "manual" });
    // The profile call's row is written normally; the reviews task's row is the one that fails.
    const inner = h.provider.billed.bind(h.provider);
    let outage = { failures: 0 };
    h.provider.billed = (authorization) => {
      const billed = inner(authorization);
      return {
        ...billed,
        postReviewsTask: async (input) => {
          const result = await billed.postReviewsTask(input);
          outage = failFirstUsageRow(h);
          return result;
        },
      };
    };
    await deliverAll(h);
    expect(outage.failures).toBe(0);
    expect(paid).toMatchObject({ profiles: 1, reviews: 1 });
    const [snapshot] = await h.db.select().from(gbpSnapshots).where(eq(gbpSnapshots.businessId, businessId));
    expect(snapshot).toMatchObject({ status: "completed" });
    expect((await callsOf(h)).reduce((sum, c) => sum + c.costUsd, 0)).toBeCloseTo(must(snapshot, "snapshot").costUsd, 6);
  });
});

describe("starting", () => {
  it("leaves nothing behind when the scan cannot be queued, so trying again works", async () => {
    const { h, ws, trackerId, paid } = await setup();
    const send = h.queue.send.bind(h.queue);
    h.queue.send = async () => {
      h.queue.send = send;
      throw new Error("Queue send failed");
    };
    await expect(createScan(h.deps, ws, trackerId, { trigger: "manual" })).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    await deliverAll(h);
    expect(paid.posts).toBe(1);
    expect((await h.db.select().from(scans)).map((s) => [s.id, s.status])).toEqual([[scanId, "completed"]]);
  });

  it("does not pay again for a page that had not yet seen the scan it just started", async () => {
    const { h, ws, trackerId, paid } = await setup({ gridSize: 3 });
    const first = await createScan(h.deps, ws, trackerId, { trigger: "manual", lastSeenScanId: null });
    await deliverAll(h);
    // The answer was lost, or another tab or person started it: this page still shows no scan.
    await expect(createScan(h.deps, ws, trackerId, { trigger: "manual", lastSeenScanId: null })).rejects.toMatchObject({ code: "SCAN_IN_PROGRESS" });
    expect(paid.posts).toBe(1);
    expect(await h.db.select().from(scans)).toHaveLength(1);
    // Having seen it, a new scan is a new intention.
    h.clock.now += 1000;
    await createScan(h.deps, ws, trackerId, { trigger: "manual", lastSeenScanId: first.scanId });
    await deliverAll(h);
    expect(paid.posts).toBe(2);
    // An older scan than the newest is out of date too, and so is a made-up one.
    for (const lastSeenScanId of [first.scanId, asScanId("made-up")]) {
      await expect(createScan(h.deps, ws, trackerId, { trigger: "manual", lastSeenScanId })).rejects.toMatchObject({ code: "SCAN_IN_PROGRESS" });
    }
    expect(paid.posts).toBe(2);
  });
});
