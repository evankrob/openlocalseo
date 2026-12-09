// Signed scan.completed webhook: payload, signature, once-only firing, retries,
// failed scans, the settings API (masked secret) and the test event.
import { createHmac, timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { at, must } from "@/shared/assert";
import type { TrackerId, WorkspaceId } from "@/shared/ids";
import { WEBHOOK_MAX_ATTEMPTS, type ScanCompletedPayload } from "@/shared/webhooks";
import { scans, webhookDeliveries } from "@/worker/db/schema";
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  WebhookHttpError,
  createSignedWebhookSender,
  signWebhook,
  type SignedDelivery,
} from "@/worker/notify/signed";
import { handleQueueBatch, type QueueMessage } from "@/worker/queue";
import { DLQ_QUEUE } from "@/worker/scans/failed";
import type { ScanJob } from "@/worker/scans/jobs";
import { handleScanJob } from "@/worker/scans/process";
import { createScan } from "@/worker/scans/service";
import { enqueueScanCompletedSafely, saveWebhookSettings } from "@/worker/webhooks";
import { createHarness, getScan, seedTracker, seedWorkspace, type Harness } from "./helpers/harness";
import { business, client } from "./helpers/http";

const URL_OK = "https://hooks.example.com/olseo";
const SECRET = "whsec_test_0123456789abcdef";
const ORIGIN = "https://seo.example.com";

/** The receiver-side check from the README, verbatim in spirit (Node crypto, not WebCrypto). */
function verify(secret: string, headers: Record<string, string>, rawBody: string, nowSeconds: number, toleranceSeconds = 300): boolean {
  const timestamp = Number(headers[TIMESTAMP_HEADER]);
  if (!Number.isInteger(timestamp) || Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const given = (headers[SIGNATURE_HEADER] ?? "").replace(/^v1=/, "");
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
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
    expect(verify(SECRET, headers, body, nowSeconds)).toBe(true);
    expect(verify("wrong-secret-0123456789", headers, body, nowSeconds)).toBe(false);
    expect(verify(SECRET, headers, body.replace("evt_1", "evt_2"), nowSeconds)).toBe(false);
    // a replay outside the tolerance window is rejected
    expect(verify(SECRET, headers, body, nowSeconds + 301)).toBe(false);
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
    expect(row?.lastError).toContain("ECONNREFUSED");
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

  it("local_noauth accepts an http://localhost receiver; other modes require public https", async () => {
    await setup({ env: { AUTH_MODE: "local_noauth" } });
    await expect(saveWebhookSettings(h.deps, ws, { url: "http://localhost:8788/hook" }, null)).resolves.toMatchObject({ url: "http://localhost:8788/hook" });
    await setup({ env: { AUTH_MODE: "hosted" } });
    await expect(saveWebhookSettings(h.deps, ws, { url: "http://localhost:8788/hook" }, null)).rejects.toThrow(/https/);
    await expect(saveWebhookSettings(h.deps, ws, { url: "https://localhost/hook" }, null)).rejects.toThrow(/public/);
  });

  it("sends a signed test event built from the latest completed scan, and logs it", async () => {
    h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    sent = [];
    h.deps.webhookSender = async (url, secret, delivery) => {
      sent.push({ url, secret, delivery });
      return { status: 202 };
    };
    const { call } = client(h);
    expect((await call("POST", "/api/webhook-settings/test")).status).toBe(400); // nothing configured yet
    await call("PUT", "/api/webhook-settings", { url: URL_OK, secret: SECRET }); // not enabled: test still allowed

    // no completed scan yet: a sample payload
    const sample = await call("POST", "/api/webhook-settings/test");
    expect(sample.json).toMatchObject({ delivered: true, statusCode: 202, error: null });
    expect(JSON.parse(at(sent, 0).delivery.body)).toMatchObject({ event: "scan.completed", test: true, data: { scan: { id: "sample-scan" } } });

    // with a scan: the real data, test: true, and the scan link from the saved origin
    const biz = await call("POST", "/api/businesses", business);
    const tracker = await call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "coffee shop", gridSize: 3 });
    const run = await call("POST", `/api/trackers/${tracker.json.id}/scans`, {});
    await h.queue.drain(h.deps);
    const real = await call("POST", "/api/webhook-settings/test");
    expect(real.json.delivered).toBe(true);
    const payload = JSON.parse(at(sent, 1).delivery.body) as ScanCompletedPayload;
    expect(payload).toMatchObject({ test: true, data: { scan: { id: run.json.scanId, url: `http://localhost:5173/scans/${run.json.scanId}` }, keyword: "coffee shop" } });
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
