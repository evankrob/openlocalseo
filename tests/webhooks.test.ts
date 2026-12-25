// Signed scan.completed webhook: payload, signature, once-only firing, retries,
// recovery of lost queue messages, failed scans, the settings API (masked
// secret, no secret in logs) and the test event.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { AppError } from "@/shared/errors";
import { at, must } from "@/shared/assert";
import type { TrackerId, WorkspaceId } from "@/shared/ids";
import { WEBHOOK_MAX_ATTEMPTS, type ScanCompletedPayload } from "@/shared/webhooks";
import { businesses, scans, webhookDeliveries } from "@/worker/db/schema";
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  WebhookHttpError,
  createSignedWebhookSender,
  signWebhook,
  signedWebhookUrlProblem,
  type SignedDelivery,
} from "@/worker/notify/signed";
import { handleQueueBatch, type QueueMessage } from "@/worker/queue";
import { DLQ_QUEUE } from "@/worker/scans/failed";
import type { ScanJob } from "@/worker/scans/jobs";
import { handleScanJob } from "@/worker/scans/process";
import { createScan } from "@/worker/scans/service";
import { errorCodeForLog, errorForLog } from "@/worker/lib";
import { webhookUrlProblem } from "@/worker/notify";
import { STALE_PENDING_SECONDS, describeSendError, enqueueScanCompletedSafely, handleWebhookJob, redispatchStaleWebhooks, saveWebhookSettings } from "@/worker/webhooks";
import type { Db } from "@/worker/db";
import { createHarness, getScan, seedTracker, seedWorkspace, type Harness } from "./helpers/harness";
import { business, client } from "./helpers/http";

const URL_OK = "https://hooks.example.com/olseo";
const SECRET = "whsec_test_0123456789abcdef";
const ORIGIN = "https://seo.example.com";

type Verifier = (secret: string, headers: Record<string, string>, rawBody: string) => unknown;

/** The receiver-side verifier exactly as published in the README's js block, so the docs are tested. */
function readmeVerifier(): Verifier {
  const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
  const block = must(/```js\n([\s\S]*?function verifyOpenLocalSeo[\s\S]*?)```/.exec(readme)?.[1], "README verifier snippet");
  const body = block.replace(/^import .*$/m, "").replace(/^export /m, "");
  const build = new Function("createHmac", "timingSafeEqual", "Buffer", `${body}\nreturn verifyOpenLocalSeo;`) as (...deps: unknown[]) => Verifier;
  return build(createHmac, timingSafeEqual, Buffer);
}
const readmeVerify = readmeVerifier();

/** Runs the README verifier at `nowSeconds`, with Node-style lower-case header names. */
function verify(secret: string, headers: Record<string, string>, rawBody: string, nowSeconds: number): unknown {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const clock = vi.spyOn(Date, "now").mockReturnValue(nowSeconds * 1000);
  try {
    return readmeVerify(secret, lower, rawBody);
  } finally {
    clock.mockRestore();
  }
}

/** Captures everything written to the console while `fn` runs. */
async function captureLogs(fn: () => Promise<unknown>): Promise<string> {
  const logs: unknown[] = [];
  const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args) => void logs.push(args)));
  try {
    await fn();
  } finally {
    spies.forEach((s) => s.mockRestore());
  }
  return JSON.stringify(logs);
}

type Sent = { url: string; secret: string; delivery: SignedDelivery };

let h: Harness;
let ws: WorkspaceId;
let trackerId: TrackerId;
let sent: Sent[];

async function setup(env: Parameters<typeof createHarness>[0] = {}) {
  h = await createHarness(env);
  ws = await seedWorkspace(h.db);
  ({ trackerId } = await seedTracker(h.db, ws, { business: { address: "1 Main St, Raleigh, NC" } }));
  sent = [];
  h.deps.webhookSender = async (url, secret, delivery) => {
    sent.push({ url, secret, delivery });
    return { status: 200 };
  };
}

const enable = () => saveWebhookSettings(h.deps, ws, { enabled: true, url: URL_OK, secret: SECRET }, ORIGIN);

async function runScan(trigger: "manual" | "schedule" = "manual") {
  const { scanId } = await createScan(h.deps, ws, trackerId, { trigger });
  await h.queue.drain(h.deps);
  return scanId;
}

const deliveries = () => h.db.select().from(webhookDeliveries);
const webhookJobs = () => h.queue.delivered.filter((j) => j.type === "webhook_deliver");

describe("signature", () => {
  it("is hex HMAC-SHA256 over `${timestamp}.${body}`, identical to Node's crypto", async () => {
    const body = JSON.stringify({ hello: "world", n: 1 });
    const ours = await signWebhook(SECRET, 1765300000, body);
    expect(ours).toBe(createHmac("sha256", SECRET).update(`1765300000.${body}`).digest("hex"));
    expect(ours).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the sender POSTs the raw body with event, delivery, timestamp and v1 signature headers that verify", async () => {
    const fetchStub = vi.fn(async () => new Response(null, { status: 204 }));
    const now = new Date("2026-12-09T15:00:00Z");
    const send = createSignedWebhookSender({ fetchImpl: fetchStub as unknown as typeof fetch, now: () => now });
    const body = JSON.stringify({ id: "evt_1", event: "scan.completed" });
    await expect(send(URL_OK, SECRET, { id: "evt_1", event: "scan.completed", body })).resolves.toEqual({ status: 204 });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [url, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(URL_OK);
    expect(init).toMatchObject({ method: "POST", redirect: "manual", body });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = init.headers as Record<string, string>;
    expect(headers[EVENT_HEADER]).toBe("scan.completed");
    expect(headers[DELIVERY_HEADER]).toBe("evt_1");
    expect(headers[TIMESTAMP_HEADER]).toBe(String(now.getTime() / 1000));
    expect(headers[SIGNATURE_HEADER]).toMatch(/^v1=[0-9a-f]{64}$/);
    // nothing secret travels in the clear
    expect(JSON.stringify(headers)).not.toContain(SECRET);

    const nowSeconds = now.getTime() / 1000;
    // the README verifier returns the authenticated event (dedupe on its id)
    expect(verify(SECRET, headers, body, nowSeconds)).toEqual({ id: "evt_1", event: "scan.completed" });
    expect(verify("wrong-secret-0123456789", headers, body, nowSeconds)).toBeNull();
    expect(verify(SECRET, headers, body.replace("evt_1", "evt_2"), nowSeconds)).toBeNull();
    // a replay outside the tolerance window is rejected, both directions
    expect(verify(SECRET, headers, body, nowSeconds + 301)).toBeNull();
    expect(verify(SECRET, headers, body, nowSeconds - 301)).toBeNull();
    expect(verify(SECRET, headers, body, nowSeconds + 299)).not.toBeNull();
  });

  it("the README verifier returns null, never throws, on malformed signatures and timestamps", async () => {
    const ts = 1796848400;
    const body = JSON.stringify({ id: "evt_1" });
    const good = await signWebhook(SECRET, ts, body);
    const at0 = (signature: string, timestamp = String(ts)) => verify(SECRET, { [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: signature }, body, ts);
    expect(at0(`v1=${good}`)).toEqual({ id: "evt_1" });
    for (const bad of [
      good, // missing the v1= prefix
      `v2=${good}`,
      `v1=${good.toUpperCase()}`,
      `v1=${good.slice(0, 63)}`,
      `v1=${good}0`,
      `v1=é${good.slice(1)}`, // same JS length, different byte length: used to throw in timingSafeEqual
      `v1=${"€".repeat(64)}`,
      "",
    ]) {
      expect(() => at0(bad), JSON.stringify(bad)).not.toThrow();
      expect(at0(bad), JSON.stringify(bad)).toBeNull();
    }
    for (const badTs of ["", "abc", "1e9", "-1", `${ts}.0`, ` ${ts}`]) expect(at0(`v1=${good}`, badTs), badTs).toBeNull();
  });

  it("the README verifier returns null (does not throw) for a fresh, correctly signed body that is not JSON", async () => {
    const ts = 1796848400;
    for (const raw of ["{not json", "", "evt_1"]) {
      const headers = { [TIMESTAMP_HEADER]: String(ts), [SIGNATURE_HEADER]: `v1=${await signWebhook(SECRET, ts, raw)}` };
      expect(() => verify(SECRET, headers, raw, ts), raw).not.toThrow();
      expect(verify(SECRET, headers, raw, ts), raw).toBeNull();
    }
  });

  it("URL checks normalise the hostname: trailing-dot and upper-case forms of blocked names are refused too", () => {
    for (const blocked of ["https://localhost/x", "https://printer.local/x", "https://db.internal/x", "https://nas.lan/x", "https://app.localhost/x", "https://127.0.0.1/x"]) {
      const host = new URL(blocked).hostname;
      for (const variant of [blocked, blocked.replace(host, `${host}.`), blocked.replace(host, `${host.toUpperCase()}.`), blocked.replace(host, `${host}..`)]) {
        expect(webhookUrlProblem(variant), variant).toMatch(/public hostname|not a valid URL/);
        expect(signedWebhookUrlProblem(variant, false), variant).not.toBeNull();
      }
    }
    expect(webhookUrlProblem("https://.")).not.toBeNull();
    // public names keep working with or without the root dot
    expect(webhookUrlProblem("https://hooks.example.com/x")).toBeNull();
    expect(webhookUrlProblem("https://hooks.example.com./x")).toBeNull();
    // in local_noauth the loopback exception sees the same normalised name; remote http is still refused
    expect(signedWebhookUrlProblem("http://localhost./hook", true)).toBeNull();
    expect(signedWebhookUrlProblem("http://example.com./hook", true)).not.toBeNull();
  });

  it("throws on a non-2xx answer (or redirect), and refuses non-https / internal URLs outside local_noauth", async () => {
    for (const status of [500, 302, 404]) {
      const fetchStub = vi.fn(async () => new Response("", { status }));
      const send = createSignedWebhookSender({ fetchImpl: fetchStub as unknown as typeof fetch });
      await expect(send(URL_OK, SECRET, { id: "e", event: "scan.completed", body: "{}" })).rejects.toBeInstanceOf(WebhookHttpError);
    }
    const fetchStub = vi.fn();
    const strict = createSignedWebhookSender({ fetchImpl: fetchStub as unknown as typeof fetch });
    await expect(strict("http://example.com/x", SECRET, { id: "e", event: "scan.completed", body: "{}" })).rejects.toThrow(/https/);
    await expect(strict("https://localhost/x", SECRET, { id: "e", event: "scan.completed", body: "{}" })).rejects.toThrow(/public/);
    expect(fetchStub).not.toHaveBeenCalled();

    const ok = vi.fn(async () => new Response("", { status: 200 }));
    const local = createSignedWebhookSender({ fetchImpl: ok as unknown as typeof fetch, allowLocal: true });
    await local("http://127.0.0.1:8787/hook", SECRET, { id: "e", event: "scan.completed", body: "{}" });
    expect(ok).toHaveBeenCalledTimes(1);
    // the local exception is loopback only: a remote http host is refused before any request
    await expect(local("http://example.com/hook", SECRET, { id: "e", event: "scan.completed", body: "{}" })).rejects.toThrow(/https/);
    expect(ok).toHaveBeenCalledTimes(1);
  });
});

describe("scan.completed firing", () => {
  beforeEach(() => setup());

  it("sends one signed event with the full payload when a scan completes", async () => {
    await enable();
    const scanId = await runScan();
    const scan = await getScan(h.db, scanId);
    expect(scan.status).toBe("completed");

    expect(sent).toHaveLength(1);
    const { url, secret, delivery } = at(sent, 0);
    expect(url).toBe(URL_OK);
    expect(secret).toBe(SECRET);
    expect(delivery.event).toBe("scan.completed");
    const payload = JSON.parse(delivery.body) as ScanCompletedPayload;
    expect(payload.id).toBe(delivery.id);
    expect(payload.id).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(payload).toMatchObject({ event: "scan.completed", test: false });
    expect(payload.data).toEqual({
      scan: {
        id: scanId,
        trackerId,
        trigger: "manual",
        status: "completed",
        createdAt: scan.createdAt,
        completedAt: scan.completedAt,
        url: `${ORIGIN}/scans/${scanId}`,
        metrics: {
          arp: scan.arp,
          atrp: scan.atrp,
          solv: scan.solv,
          foundPoints: scan.foundPoints,
          top3Points: scan.top3Points,
          scannedPoints: 25,
          failedPoints: 0,
          skippedPoints: 0,
        },
      },
      business: {
        id: expect.any(String),
        name: "Maple & Ember Coffee Roasters",
        placeId: "ChIJdemo0000000000000001",
        cid: null,
        address: "1 Main St, Raleigh, NC",
      },
      keyword: "coffee shop",
      grid: { size: 5, radiusKm: 6, zoom: 15, searchType: "maps", queue: "standard", device: "mobile", languageCode: "en", center: { lat: 35.7796, lng: -78.6382 } },
    });
    expect(typeof payload.data.scan.metrics.atrp).toBe("number");

    const [row] = await deliveries();
    expect(row).toMatchObject({ id: payload.id, scanId, status: "delivered", attempts: 1, lastStatusCode: 200, lastError: null, test: false });
  });

  it("fires for scheduled (monthly) scans too", async () => {
    await enable();
    await runScan("schedule");
    expect(sent).toHaveLength(1);
    expect(JSON.parse(at(sent, 0).delivery.body).data.scan.trigger).toBe("schedule");
  });

  it("does nothing while disabled, without a secret, or without a sender", async () => {
    await runScan();
    await saveWebhookSettings(h.deps, ws, { url: URL_OK, secret: SECRET }, ORIGIN); // saved, not enabled
    await runScan();
    await enable();
    h.deps.webhookSender = undefined;
    await runScan();
    expect(sent).toEqual([]);
    expect(await deliveries()).toEqual([]);
  });

  it("never fires for a failed scan (every point failed)", async () => {
    h = await createHarness({ mock: { shouldFail: () => true } });
    ws = await seedWorkspace(h.db);
    ({ trackerId } = await seedTracker(h.db, ws));
    sent = [];
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      return { status: 200 };
    };
    await enable();
    const scanId = await runScan();
    expect((await getScan(h.db, scanId)).status).toBe("failed");
    // even if something tried to announce it afterwards
    await enqueueScanCompletedSafely(h.deps, scanId);
    expect(sent).toEqual([]);
    expect(await deliveries()).toEqual([]);
  });

  it("never fires for a scan failed by the dead-letter queue", async () => {
    await enable();
    const { scanId } = await createScan(h.deps, ws, trackerId, { trigger: "manual" });
    h.queue.messages.length = 0;
    const message: QueueMessage = { body: { type: "post", scanId }, attempts: 6, ack() {}, retry() {} };
    await handleQueueBatch(h.deps, { queue: DLQ_QUEUE, messages: [message] });
    expect((await getScan(h.db, scanId)).status).toBe("failed");
    expect(h.queue.messages).toEqual([]);
    expect(sent).toEqual([]);
    expect(await deliveries()).toEqual([]);
  });

  it("fires once: re-finalizing, re-enqueueing and redelivering the job send nothing more", async () => {
    await enable();
    const scanId = await runScan();
    expect(sent).toHaveLength(1);
    const job = must(webhookJobs()[0], "the webhook job");

    await enqueueScanCompletedSafely(h.deps, scanId); // a second finalize attempt
    await handleScanJob(h.deps, job); // the queue delivers the same message again
    await h.queue.drain(h.deps);
    expect(sent).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);

    // the next scan is a new event
    await runScan();
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((s) => s.delivery.id)).size).toBe(2);
  });

  it("retries with backoff, resending the same event id and body, then records success", async () => {
    await enable();
    let calls = 0;
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      if (++calls < 3) throw new WebhookHttpError(503);
      return { status: 200 };
    };
    const started = h.clock.now;
    const scanId = await runScan();
    expect((await getScan(h.db, scanId)).status).toBe("completed");
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((s) => s.delivery.id)).size).toBe(1);
    expect(new Set(sent.map((s) => s.delivery.body)).size).toBe(1);
    expect(webhookJobs().map((j) => (j.type === "webhook_deliver" ? j.attempt : 0))).toEqual([1, 2, 3]);
    // 30s then 2 min of backoff on the virtual clock
    expect(h.clock.now - started).toBeGreaterThanOrEqual(150_000);
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: "delivered", attempts: 3, lastStatusCode: 200, lastError: null });
  });

  it("gives up after the last attempt; the scan is untouched and nothing secret is logged", async () => {
    await enable();
    const logs: unknown[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args) => void logs.push(args)));
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      throw new Error(`connect ECONNREFUSED while calling ${url} with ${secret}`);
    };
    const scanId = await runScan();
    spies.forEach((s) => s.mockRestore());

    expect((await getScan(h.db, scanId)).status).toBe("completed");
    expect(sent).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: "failed", attempts: WEBHOOK_MAX_ATTEMPTS, lastStatusCode: null });
    expect(row?.lastError).toBe("Request failed (Error)"); // never the runtime's free-form message
    expect(row?.lastError).not.toContain(URL_OK);
    expect(row?.lastError).not.toContain(SECRET);
    const logged = JSON.stringify(logs);
    expect(logged).toContain("webhook.attempt-failed");
    expect(logged).not.toContain(URL_OK);
    expect(logged).not.toContain(SECRET);
  });

  it("a delivery job in the dead-letter queue only marks the delivery failed", async () => {
    await enable();
    h.deps.webhookSender = undefined; // finalize skips; insert a pending delivery by hand below
    const scanId = await runScan();
    await h.db.insert(webhookDeliveries).values({ id: "evt_x", workspaceId: ws, scanId, event: "scan.completed", payload: "{}", status: "pending" });
    const job: ScanJob = { type: "webhook_deliver", deliveryId: "evt_x", attempt: 1 };
    await handleQueueBatch(h.deps, { queue: DLQ_QUEUE, messages: [{ body: job, attempts: 6, ack() {}, retry() {} }] });
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: "failed" });
    expect((await getScan(h.db, scanId)).status).toBe("completed");
  });
});

describe("recovery of lost queue messages", () => {
  beforeEach(() => setup());

  it("an event whose enqueue failed (queue outage) is re-queued by the sweep after an hour and delivered", async () => {
    await enable();
    const send = h.queue.send.bind(h.queue);
    let queueDown = true;
    h.queue.send = async (job, options) => {
      if (job.type === "webhook_deliver" && queueDown) throw new Error("Queue send failed: service unavailable");
      return send(job, options);
    };
    const scanId = await runScan();
    expect((await getScan(h.db, scanId)).status).toBe("completed");
    expect(sent).toEqual([]);
    expect(await deliveries()).toMatchObject([{ scanId, status: "pending", attempts: 0 }]);

    queueDown = false;
    // a second enqueue for the same scan cannot help (the event row already exists) ...
    await enqueueScanCompletedSafely(h.deps, scanId);
    expect(h.queue.messages).toEqual([]);
    // ... and the sweep leaves fresh rows alone
    expect(await redispatchStaleWebhooks(h.deps)).toEqual({ backfilled: 0, requeued: 0, failed: 0 });

    h.clock.now += (STALE_PENDING_SECONDS + 1) * 1000;
    expect(await redispatchStaleWebhooks(h.deps)).toEqual({ backfilled: 0, requeued: 1, failed: 0 });
    expect(await redispatchStaleWebhooks(h.deps)).toEqual({ backfilled: 0, requeued: 0, failed: 0 }); // claimed: not queued twice
    await h.queue.drain(h.deps);
    expect(sent).toHaveLength(1);
    expect(await deliveries()).toMatchObject([{ scanId, status: "delivered", attempts: 1 }]);
  });

  it("a stale event with a lost retry gets its next attempt; one out of attempts is failed; test rows are ignored", async () => {
    await enable();
    const scanId = await runScan();
    const old = new Date(h.clock.now - 2 * STALE_PENDING_SECONDS * 1000).toISOString();
    await h.db.update(webhookDeliveries).set({ status: "pending", attempts: 2, updatedAt: old }).where(eq(webhookDeliveries.scanId, scanId));
    await h.db.insert(webhookDeliveries).values([
      { id: "evt_spent", workspaceId: ws, scanId: null, event: "scan.completed", payload: "{}", status: "pending", attempts: WEBHOOK_MAX_ATTEMPTS, updatedAt: old },
      { id: "evt_test", workspaceId: ws, scanId: null, event: "scan.completed", test: true, payload: "{}", status: "pending", attempts: 0, updatedAt: old },
    ]);
    expect(await redispatchStaleWebhooks(h.deps)).toEqual({ backfilled: 0, requeued: 1, failed: 1 });
    expect(h.queue.messages.map((m) => m.job)).toEqual([{ type: "webhook_deliver", deliveryId: expect.stringMatching(/^evt_/), attempt: 3 }]);
    await h.queue.drain(h.deps);
    const rows = await deliveries();
    expect(rows.find((r) => r.scanId === scanId)).toMatchObject({ status: "delivered", attempts: 3 });
    expect(rows.find((r) => r.id === "evt_spent")).toMatchObject({ status: "failed" });
    expect(rows.find((r) => r.id === "evt_test")).toMatchObject({ status: "pending" });
  });
});

describe("attempt ownership and the dead-letter queue", () => {
  beforeEach(() => setup());

  async function pendingRow(id: string, attempts: number, scanId: string | null = null, updatedAt = new Date(h.clock.now).toISOString()) {
    await h.db.insert(webhookDeliveries).values({ id, workspaceId: ws, scanId, event: "scan.completed", payload: JSON.stringify({ id }), status: "pending", attempts, updatedAt });
  }
  const row = async (id: string) => must((await deliveries()).find((r) => r.id === id), id);

  it("a superseded dead-letter message (older attempt) is a no-op; the valid retry still sends", async () => {
    await enable();
    await pendingRow("evt_retry", 1); // attempt 1 failed and recorded; attempt 2 is queued
    const old: ScanJob = { type: "webhook_deliver", deliveryId: "evt_retry", attempt: 1 };
    await handleQueueBatch(h.deps, { queue: DLQ_QUEUE, messages: [{ body: old, attempts: 6, ack() {}, retry() {} }] });
    expect(await row("evt_retry")).toMatchObject({ status: "pending", attempts: 1 });

    await handleScanJob(h.deps, { type: "webhook_deliver", deliveryId: "evt_retry", attempt: 2 });
    expect(sent).toHaveLength(1);
    expect(await row("evt_retry")).toMatchObject({ status: "delivered", attempts: 2 });

    // the dead letter of the attempt the row is actually waiting for does fail it
    await pendingRow("evt_dead", 1);
    const current: ScanJob = { type: "webhook_deliver", deliveryId: "evt_dead", attempt: 2 };
    await handleQueueBatch(h.deps, { queue: DLQ_QUEUE, messages: [{ body: current, attempts: 6, ack() {}, retry() {} }] });
    expect(await row("evt_dead")).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("two copies of the same attempt running at once send exactly once (atomic claim)", async () => {
    await enable();
    await pendingRow("evt_race", 0);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      await gate;
      return { status: 200 };
    };
    const job: ScanJob = { type: "webhook_deliver", deliveryId: "evt_race", attempt: 1 };
    const both = Promise.all([handleWebhookJob(h.deps, job), handleWebhookJob(h.deps, job)]);
    await new Promise((r) => setTimeout(r, 20));
    release();
    await both;
    expect(sent).toHaveLength(1);
    expect(await row("evt_race")).toMatchObject({ status: "delivered", attempts: 1 });
  });

  it("a delayed original and its sweep replacement do not both send", async () => {
    await enable();
    // attempt 1 failed long ago; its retry message is late, so the sweep re-queues attempt 2 as well
    await pendingRow("evt_late", 1, null, new Date(h.clock.now - 2 * STALE_PENDING_SECONDS * 1000).toISOString());
    expect(await redispatchStaleWebhooks(h.deps)).toMatchObject({ requeued: 1 });
    const replacement = must(h.queue.messages[0], "sweep job").job;
    const original: ScanJob = { type: "webhook_deliver", deliveryId: "evt_late", attempt: 2 };
    expect(replacement).toEqual(original);
    await Promise.all([handleScanJob(h.deps, original), handleScanJob(h.deps, replacement)]);
    expect(sent).toHaveLength(1);
    expect(await row("evt_late")).toMatchObject({ status: "delivered", attempts: 2 });
  });

  it("an owner that dies after claiming does not lose the event: the sweep queues the next attempt", async () => {
    await enable();
    await pendingRow("evt_owner", 0);
    // the owner claims attempt 1, then its isolate is killed mid-send
    h.deps.webhookSender = async () => {
      throw new Error("worker killed");
    };
    const killing = { ...h.deps, db: failAfterClaim(h.db) };
    await expect(handleWebhookJob(killing, { type: "webhook_deliver", deliveryId: "evt_owner", attempt: 1 })).rejects.toThrow("killed");
    expect(await row("evt_owner")).toMatchObject({ status: "pending", attempts: 1 });
    // its redelivery cannot send again
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      return { status: 200 };
    };
    await handleWebhookJob(h.deps, { type: "webhook_deliver", deliveryId: "evt_owner", attempt: 1 });
    expect(sent).toEqual([]);
    h.clock.now += (STALE_PENDING_SECONDS + 1) * 1000;
    expect(await redispatchStaleWebhooks(h.deps)).toMatchObject({ requeued: 1 });
    await h.queue.drain(h.deps);
    expect(sent).toHaveLength(1);
    expect(await row("evt_owner")).toMatchObject({ status: "delivered", attempts: 2 });
  });
});

/** A db whose second webhook_deliveries update (the one after the claim) throws, like a killed isolate. */
function failAfterClaim(db: Db): Db {
  let updates = 0;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "update") {
        return (table: unknown) => {
          if (table === webhookDeliveries && ++updates > 1) throw new Error("worker killed");
          return target.update(table as typeof webhookDeliveries);
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}

describe("missing event rows (the Worker stopped between completion and the insert)", () => {
  beforeEach(() => setup());

  it("the sweep creates the event for a completed scan that has none, once", async () => {
    await enable();
    await h.db.run(sql`CREATE TRIGGER lose_event BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT, 'worker stopped'); END`);
    let scanId = "";
    await captureLogs(async () => {
      scanId = await runScan();
    });
    await h.db.run(sql`DROP TRIGGER lose_event`);
    expect((await getScan(h.db, scanId)).status).toBe("completed");
    expect(await deliveries()).toEqual([]);
    // a redelivered scan job cannot help: the scan is already terminal, so finalize exits early
    await handleScanJob(h.deps, { type: "collect", scanId, pointIds: [] });
    await handleScanJob(h.deps, { type: "post", scanId });
    expect(await deliveries()).toEqual([]);

    expect(await redispatchStaleWebhooks(h.deps)).toEqual({ backfilled: 1, requeued: 0, failed: 0 });
    expect(await redispatchStaleWebhooks(h.deps)).toEqual({ backfilled: 0, requeued: 0, failed: 0 });
    await h.queue.drain(h.deps);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(at(sent, 0).delivery.body)).toMatchObject({ event: "scan.completed", test: false, data: { scan: { id: scanId } } });
    expect(await deliveries()).toMatchObject([{ scanId, status: "delivered", attempts: 1 }]);
  });

  it("never backfills scans completed before the hook was switched on, while it is off, or outside the lookback", async () => {
    await runScan(); // before any settings
    await saveWebhookSettings(h.deps, ws, { url: URL_OK, secret: SECRET }, ORIGIN); // saved, off
    await runScan();
    expect(await redispatchStaleWebhooks(h.deps)).toMatchObject({ backfilled: 0 });
    h.clock.now += 1000;
    await enable();
    expect(await redispatchStaleWebhooks(h.deps)).toMatchObject({ backfilled: 0 });
    // off and on again: scans completed while it was off are not replayed either
    await saveWebhookSettings(h.deps, ws, { enabled: false }, ORIGIN);
    h.deps.webhookSender = undefined;
    await runScan();
    await setSenderAndEnable();
    expect(await redispatchStaleWebhooks(h.deps)).toMatchObject({ backfilled: 0 });
    expect(sent).toEqual([]);
  });

  it("never sends a demo scan, whose results are made up", async () => {
    await enable();
    h.clock.now += 1000;
    await runScan();
    await h.db.delete(webhookDeliveries);
    await h.db.update(businesses).set({ isDemo: true });
    expect(await redispatchStaleWebhooks(h.deps)).toMatchObject({ backfilled: 0 });
    await h.db.update(businesses).set({ isDemo: false });
    expect(await redispatchStaleWebhooks(h.deps)).toMatchObject({ backfilled: 1 });
  });

  async function setSenderAndEnable() {
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      return { status: 200 };
    };
    h.clock.now += 1000;
    await enable();
  }
});

describe("no secrets in logs on failed writes", () => {
  it("errorForLog drops a query error's bound params", () => {
    const error = new Error(`Failed query: insert into "webhook_settings" values (?, ?)\nparams: ws-1,${URL_OK},${SECRET}`, { cause: new Error(`SQLITE_CONSTRAINT params: ${SECRET}`) });
    const safe = JSON.stringify(errorForLog(error));
    expect(safe).toContain("Failed query");
    expect(safe).toContain("params: [redacted]");
    expect(safe).not.toContain(SECRET);
    expect(safe).not.toContain(URL_OK);
  });

  it("errorForLog / errorCodeForLog never copy a cause's free-form message; errorCodeForLog copies no message at all", () => {
    const cause = Object.assign(new Error(`constraint failed near '${SECRET}' for ${URL_OK}`), { code: "SQLITE_CONSTRAINT_FOREIGNKEY" });
    const error = new Error(`write failed: ${SECRET}`, { cause });
    const general = JSON.stringify(errorForLog(new Error("Failed query: insert ...", { cause })));
    expect(general).not.toContain(SECRET);
    expect(general).not.toContain(URL_OK);
    expect(general).toContain("SQLITE_CONSTRAINT_FOREIGNKEY");
    expect(errorCodeForLog(error)).toEqual({ name: "Error", code: "SQLITE_CONSTRAINT_FOREIGNKEY" });
    expect(errorCodeForLog(Object.assign(new Error("x"), { name: `Bad ${SECRET}`, code: `${URL_OK}` }))).toEqual({ name: "Error" });
  });

  it("a settings write failing with an unlabelled driver message that quotes the secret logs only class/code", async () => {
    await setup();
    const leaky = Object.assign(new Error(`SQLITE_CONSTRAINT: value ${SECRET} rejected for ${URL_OK}`), { code: "SQLITE_CONSTRAINT" });
    const db = new Proxy(h.db, {
      get(target, prop, receiver) {
        if (prop === "insert") return () => { throw new Error(`insert failed: ${SECRET} ${URL_OK}`, { cause: leaky }); };
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    let thrown: unknown;
    const logged = await captureLogs(async () => {
      thrown = await saveWebhookSettings({ ...h.deps, db }, ws, { enabled: true, url: URL_OK, secret: SECRET }, ORIGIN).catch((e: unknown) => e);
    });
    expect(thrown).toMatchObject({ code: "INTERNAL_ERROR", message: "Could not save the webhook settings" });
    expect(logged).toContain("webhook.settings-save-failed");
    expect(logged).toContain("SQLITE_CONSTRAINT");
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(URL_OK);
  });

  it("send errors become fixed delivery-log texts", () => {
    expect(describeSendError(new WebhookHttpError(503))).toEqual({ status: 503, error: "Webhook answered HTTP 503" });
    expect(describeSendError(Object.assign(new Error(`timeout ${URL_OK}`), { name: "TimeoutError" }))).toEqual({ status: null, error: "Timed out after 5s" });
    expect(describeSendError(new TypeError(`fetch failed for ${URL_OK}/?k=${SECRET}`))).toEqual({ status: null, error: "Network error: could not reach the webhook URL" });
    expect(describeSendError(new Error(`odd ${URL_OK}`))).toEqual({ status: null, error: "Request failed (Error)" });
    expect(describeSendError(`string ${SECRET}`)).toEqual({ status: null, error: "Request failed (unknown)" });
  });

  it("a failed settings write (foreign key) answers a generic error and logs neither the URL nor the secret", async () => {
    await setup();
    let thrown: unknown;
    const logged = await captureLogs(async () => {
      thrown = await saveWebhookSettings(h.deps, "no-such-workspace", { enabled: true, url: URL_OK, secret: SECRET }, ORIGIN).catch((e: unknown) => e);
    });
    expect(thrown).toBeInstanceOf(AppError);
    expect(thrown).toMatchObject({ code: "INTERNAL_ERROR", message: "Could not save the webhook settings" });
    expect(logged).toContain("webhook.settings-save-failed");
    expect(logged).not.toContain("Failed query");
    expect(logged).not.toContain(URL_OK);
    expect(logged).not.toContain(SECRET);
  });

  it("over HTTP: a failing settings write answers 500 with a generic message and nothing secret is logged", async () => {
    h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    const { call } = client(h);
    await call("GET", "/api/me"); // creates the local workspace
    // the driver's message carries the same values as the URL and secret fields (no "params:" label)
    await h.db.run(sql.raw(`CREATE TRIGGER fail_webhook_settings BEFORE INSERT ON webhook_settings BEGIN SELECT RAISE(ABORT, 'rejected ${URL_OK} ${SECRET}'); END`));
    let res: Awaited<ReturnType<typeof call>> | undefined;
    const logged = await captureLogs(async () => {
      res = await call("PUT", "/api/webhook-settings", { enabled: true, url: URL_OK, secret: SECRET });
    });
    expect(res?.status).toBe(500);
    expect(res?.json).toEqual({ error: { code: "INTERNAL_ERROR", message: "Could not save the webhook settings" } });
    expect(logged).not.toContain(URL_OK);
    expect(logged).not.toContain(SECRET);
  });

  it("the API's unhandled-error log never contains a failed query's params", async () => {
    h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    const { call } = client(h);
    await call("GET", "/api/me");
    await h.db.run(sql`CREATE TRIGGER fail_businesses BEFORE INSERT ON businesses BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    let status = 0;
    const logged = await captureLogs(async () => {
      status = (await call("POST", "/api/businesses", { ...business, name: "MARKER-c0ffee-param" })).status;
    });
    expect(status).toBe(500);
    expect(logged).toContain("unhandled");
    expect(logged).toContain("params: [redacted]");
    expect(logged).not.toContain("MARKER-c0ffee-param");
  });
});

describe("webhook settings API", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stores the secret, only ever returns it masked (except once when generated), and validates input", async () => {
    h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    sent = [];
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      return { status: 200 };
    };
    const { call } = client(h);

    expect((await call("GET", "/api/webhook-settings")).json).toEqual({ enabled: false, url: null, secretMasked: null, deliveries: [] });

    // enabling needs a url and a secret
    expect((await call("PUT", "/api/webhook-settings", { enabled: true })).status).toBe(400);
    expect((await call("PUT", "/api/webhook-settings", { enabled: true, url: URL_OK })).status).toBe(400);
    expect((await call("PUT", "/api/webhook-settings", { secret: "short" })).status).toBe(400);
    expect((await call("PUT", "/api/webhook-settings", { url: "ftp://example.com/x" })).status).toBe(400);

    const saved = await call("PUT", "/api/webhook-settings", { enabled: true, url: URL_OK, secret: SECRET });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ enabled: true, url: URL_OK, secretMasked: "••••cdef" });
    expect(JSON.stringify(saved.json)).not.toContain(SECRET);
    expect(JSON.stringify((await call("GET", "/api/webhook-settings")).json)).not.toContain(SECRET);

    const rotated = await call("PUT", "/api/webhook-settings", { generateSecret: true });
    expect(rotated.json.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(rotated.json.secretMasked).toBe(`••••${rotated.json.secret.slice(-4)}`);
    const after = (await call("GET", "/api/webhook-settings")).json;
    expect(after.secret).toBeUndefined();
    expect(after).toMatchObject({ enabled: true, url: URL_OK });

    // clearing the url turns it off
    expect((await call("PUT", "/api/webhook-settings", { url: "" })).json).toMatchObject({ enabled: false, url: null });
  });

  it("local_noauth accepts loopback receivers only; any other destination needs public https", async () => {
    await setup({ env: { AUTH_MODE: "local_noauth" } });
    for (const url of ["http://localhost:8788/hook", "http://127.0.0.1:9/x", "http://[::1]:8788/x", "https://localhost/x", URL_OK]) {
      await expect(saveWebhookSettings(h.deps, ws, { url }, null), url).resolves.toMatchObject({ url });
    }
    for (const url of ["http://example.com/hook", "http://hooks.example.com:8788/x", "http://10.0.0.5/x", "http://192.168.1.2/x", "https://10.0.0.5/x", "ftp://localhost/x", "http://user:pw@localhost/x"]) {
      await expect(saveWebhookSettings(h.deps, ws, { url }, null), url).rejects.toBeInstanceOf(AppError);
    }
    await setup({ env: { AUTH_MODE: "cloudflare_access" } });
    await expect(saveWebhookSettings(h.deps, ws, { url: "http://localhost:8788/hook" }, null)).rejects.toThrow(/https/);
    await expect(saveWebhookSettings(h.deps, ws, { url: "https://localhost/hook" }, null)).rejects.toThrow(/public/);
  });

  it("sends a signed test event with sample data (never a real scan) to the saved URL, and logs it", async () => {
    h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    sent = [];
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      return { status: 202 };
    };
    const { call } = client(h);
    expect((await call("POST", "/api/webhook-settings/test")).status).toBe(400); // nothing configured yet
    await call("PUT", "/api/webhook-settings", { url: URL_OK, secret: SECRET }); // not enabled: test still allowed

    const sample = await call("POST", "/api/webhook-settings/test");
    expect(sample.json).toMatchObject({ url: URL_OK, delivered: true, statusCode: 202, error: null });
    expect(at(sent, 0).url).toBe(URL_OK);
    expect(JSON.parse(at(sent, 0).delivery.body)).toMatchObject({ event: "scan.completed", test: true, data: { scan: { id: "sample-scan", url: null } } });

    // even with a completed scan, the test carries sample data only
    const biz = await call("POST", "/api/businesses", business);
    const tracker = await call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "coffee shop", gridSize: 3 });
    await call("POST", `/api/trackers/${tracker.json.id}/scans`, {});
    await h.queue.drain(h.deps);
    // the test goes to the saved URL, never to an unsaved one (the request has no body to override it)
    const other = "https://other.example.com/hook";
    await call("PUT", "/api/webhook-settings", { url: other });
    expect((await call("POST", "/api/webhook-settings/test", { url: URL_OK })).json).toMatchObject({ url: other, delivered: true });
    expect(at(sent, 1).url).toBe(other);
    const payload = JSON.parse(at(sent, 1).delivery.body) as ScanCompletedPayload;
    expect(payload).toMatchObject({ test: true, data: { scan: { id: "sample-scan" }, business: { name: "Sample Business" }, keyword: "sample keyword" } });
    expect(at(sent, 1).delivery.body).not.toContain(business.name);
    // disabled: the scan itself fired nothing
    expect(sent).toHaveLength(2);

    const view = (await call("GET", "/api/webhook-settings")).json;
    expect(view.deliveries).toHaveLength(2);
    expect(view.deliveries[0]).toMatchObject({ test: true, status: "delivered", attempts: 1, lastStatusCode: 202 });

    // a failing receiver is reported, not thrown
    h.deps.webhookSender = async () => {
      throw new WebhookHttpError(500);
    };
    expect((await call("POST", "/api/webhook-settings/test")).json).toMatchObject({ delivered: false, statusCode: 500, error: "Webhook answered HTTP 500" });
    expect(await h.db.select().from(scans).where(eq(scans.status, "failed"))).toEqual([]);
  });
});
