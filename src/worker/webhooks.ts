// Scan webhook: a signed JSON POST to a workspace's URL when a scan completes
// (manual, scheduled or MCP). Settings, the once-only enqueue from the scan's
// finalize step, the queue job that delivers with retries, and the test event.
//
// - Fires once per scan: only the finalize winner enqueues, and
//   webhook_deliveries is unique on (scan, event). Failed scans never fire.
// - Delivery runs as its own queue job (`webhook_deliver`), so it never blocks
//   or fails the scan. A failed attempt re-enqueues itself with backoff
//   (WEBHOOK_RETRY_DELAYS_SECONDS) up to WEBHOOK_MAX_ATTEMPTS; the body and
//   event id stay the same, the timestamp and signature are fresh each time.
// - At-least-once: a crash right after a send can repeat it; receivers dedupe
//   on the event id in the signed body. A lost queue message (failed enqueue,
//   crash) leaves the event pending; the daily Cron re-queues it
//   (redispatchStaleWebhooks).
// - The URL and the secret are never logged.
import { and, asc, count, desc, eq, lt } from "drizzle-orm";
import { AppError } from "@/shared/errors";
import {
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_DELAYS_SECONDS,
  maskSecret,
  type ScanCompletedPayload,
  type WebhookDeliveryView,
  type WebhookSettingsInput,
  type WebhookSettingsView,
} from "@/shared/webhooks";
import type { Db } from "./db";
import { businesses, scanPoints, scans, trackers, webhookDeliveries, webhookSettings } from "./db/schema";
import { errorForLog, newId, nowIso, randomToken } from "./lib";
import { WEBHOOK_TIMEOUT_MS } from "./notify";
import { WebhookHttpError, signedWebhookUrlProblem, type SignedWebhookSender } from "./notify/signed";
import type { ScanQueue } from "./scans/jobs";
import type { AppConfig } from "./config";

export type WebhookDeps = {
  db: Db;
  queue: ScanQueue;
  config: AppConfig;
  now?: () => Date;
  /** Signed sender; absent = never send (tests that do not care, scripts). */
  webhookSender?: SignedWebhookSender;
};

export type WebhookJob = { type: "webhook_deliver"; deliveryId: string; attempt: number };

type SettingsRow = typeof webhookSettings.$inferSelect;
type DeliveryRow = typeof webhookDeliveries.$inferSelect;

const RECENT_DELIVERIES = 10;
// local_noauth refuses non-loopback hosts, so a local echo receiver is fine there.
const allowLocal = (config: AppConfig) => config.authMode === "local_noauth";

// ---- settings ---------------------------------------------------------------------

async function loadSettings(db: Db, workspaceId: string): Promise<SettingsRow | undefined> {
  const [row] = await db.select().from(webhookSettings).where(eq(webhookSettings.workspaceId, workspaceId));
  return row;
}

function deliveryView(row: DeliveryRow): WebhookDeliveryView {
  return {
    id: row.id,
    event: row.event,
    test: row.test,
    scanId: row.scanId,
    status: row.status,
    attempts: row.attempts,
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Admin view: the secret only ever leaves masked. */
export async function getWebhookSettings(db: Db, workspaceId: string): Promise<WebhookSettingsView> {
  const row = await loadSettings(db, workspaceId);
  const recent = await db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.workspaceId, workspaceId))
    .orderBy(desc(webhookDeliveries.createdAt))
    .limit(RECENT_DELIVERIES);
  return {
    enabled: row?.enabled ?? false,
    url: row?.url ?? null,
    secretMasked: maskSecret(row?.secret ?? null),
    deliveries: recent.map(deliveryView),
  };
}

export const generateWebhookSecret = () => `whsec_${randomToken(32)}`;

export async function saveWebhookSettings(
  deps: Pick<WebhookDeps, "db" | "config" | "now">,
  workspaceId: string,
  input: WebhookSettingsInput,
  appOrigin: string | null,
): Promise<WebhookSettingsView> {
  const current = await loadSettings(deps.db, workspaceId);
  const generated = input.generateSecret ? generateWebhookSecret() : undefined;
  const url = input.url === undefined ? (current?.url ?? null) : input.url === "" ? null : input.url;
  const secret = generated ?? input.secret ?? current?.secret ?? null;
  // Clearing the URL turns the hook off.
  const enabled = url === null ? false : (input.enabled ?? current?.enabled ?? false);
  if (input.enabled && !url) throw new AppError("VALIDATION_ERROR", "Set a webhook URL before turning the webhook on");
  if (url) {
    const problem = signedWebhookUrlProblem(url, allowLocal(deps.config));
    if (problem) throw new AppError("VALIDATION_ERROR", problem);
  }
  if (enabled && !secret) throw new AppError("VALIDATION_ERROR", "Set or generate a signing secret before turning the webhook on");
  const values = { enabled, url, secret, appOrigin: appOrigin ?? current?.appOrigin ?? null, updatedAt: nowIso(deps.now?.()) };
  try {
    await deps.db
      .insert(webhookSettings)
      .values({ workspaceId, ...values })
      .onConflictDoUpdate({ target: webhookSettings.workspaceId, set: values });
  } catch (error) {
    // The failed query's message lists its parameters (the URL and the secret):
    // log a reduced error and answer with a generic one.
    console.error("webhook.settings-save-failed", { workspaceId, error: errorForLog(error) });
    throw new AppError("INTERNAL_ERROR", "Could not save the webhook settings");
  }
  const view = await getWebhookSettings(deps.db, workspaceId);
  return generated ? { ...view, secret: generated } : view;
}

// ---- payload ----------------------------------------------------------------------

/** The scan.completed payload for a stored, completed scan; null when it is not one. */
export async function buildScanCompletedPayload(
  db: Db,
  scanId: string,
  meta: { id: string; timestamp: string; test: boolean; appOrigin: string | null },
): Promise<ScanCompletedPayload | null> {
  const [row] = await db
    .select({ scan: scans, business: businesses })
    .from(scans)
    .innerJoin(trackers, eq(trackers.id, scans.trackerId))
    .innerJoin(businesses, eq(businesses.id, trackers.businessId))
    .where(eq(scans.id, scanId));
  if (!row || row.scan.status !== "completed") return null;
  const { scan, business } = row;
  const [failed] = await db
    .select({ n: count() })
    .from(scanPoints)
    .where(and(eq(scanPoints.scanId, scanId), eq(scanPoints.status, "failed")));
  return {
    id: meta.id,
    event: "scan.completed",
    timestamp: meta.timestamp,
    test: meta.test,
    data: {
      scan: {
        id: scan.id,
        trackerId: scan.trackerId,
        trigger: scan.trigger,
        status: "completed",
        createdAt: scan.createdAt,
        completedAt: scan.completedAt,
        url: meta.appOrigin ? `${meta.appOrigin}/scans/${scan.id}` : null,
        metrics: {
          arp: scan.arp,
          atrp: scan.atrp,
          solv: scan.solv,
          foundPoints: scan.foundPoints,
          top3Points: scan.top3Points,
          scannedPoints: scan.totalPoints,
          failedPoints: failed?.n ?? 0,
          skippedPoints: scan.skippedPoints,
        },
      },
      business: { id: business.id, name: business.name, placeId: business.placeId, cid: business.cid, address: business.address },
      keyword: scan.keyword,
      grid: {
        size: scan.gridSize,
        radiusKm: scan.radiusKm,
        zoom: scan.zoom,
        searchType: scan.searchType,
        queue: scan.queueMode,
        device: scan.device,
        languageCode: scan.languageCode,
        center: { lat: scan.centerLat, lng: scan.centerLng },
      },
    },
  };
}

const newEventId = () => `evt_${newId().replace(/-/g, "")}`;

// ---- firing -----------------------------------------------------------------------

/**
 * Called from the scan's once-only finalize step for completed scans. Stores
 * the event and queues its delivery. Idempotent (unique scan + event); a
 * failure is logged and never thrown, so the scan is unaffected.
 */
export async function enqueueScanCompletedSafely(deps: WebhookDeps, scanId: string): Promise<void> {
  try {
    if (!deps.webhookSender) return;
    const [scan] = await deps.db.select({ workspaceId: scans.workspaceId }).from(scans).where(eq(scans.id, scanId));
    if (!scan) return;
    const settings = await loadSettings(deps.db, scan.workspaceId);
    if (!settings?.enabled || !settings.url || !settings.secret) return;
    const id = newEventId();
    const now = nowIso(deps.now?.());
    const payload = await buildScanCompletedPayload(deps.db, scanId, { id, timestamp: now, test: false, appOrigin: settings.appOrigin });
    if (!payload) return;
    const inserted = await deps.db
      .insert(webhookDeliveries)
      .values({ id, workspaceId: scan.workspaceId, scanId, event: "scan.completed", payload: JSON.stringify(payload), status: "pending", createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: [webhookDeliveries.scanId, webhookDeliveries.event] })
      .returning({ id: webhookDeliveries.id });
    if (inserted.length === 0) return;
    await deps.queue.send({ type: "webhook_deliver", deliveryId: id, attempt: 1 });
  } catch (error) {
    // A stored event whose job could not be queued is picked up by redispatchStaleWebhooks.
    console.error("webhook.enqueue-failed", { scanId, error: errorForLog(error) });
  }
}

// ---- delivery ---------------------------------------------------------------------

type AttemptOutcome = { ok: true; status: number } | { ok: false; status: number | null; error: string };

/** One send. Never throws; the error text never contains the URL or the secret. */
async function attemptSend(sender: SignedWebhookSender, settings: { url: string; secret: string }, delivery: DeliveryRow): Promise<AttemptOutcome> {
  try {
    const { status } = await sender(settings.url, settings.secret, { id: delivery.id, event: delivery.event, body: delivery.payload });
    return { ok: true, status };
  } catch (error) {
    if (error instanceof WebhookHttpError) return { ok: false, status: error.status, error: error.message };
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") return { ok: false, status: null, error: `Timed out after ${WEBHOOK_TIMEOUT_MS / 1000}s` };
    const message = (error instanceof Error ? error.message : "Request failed")
      .split(settings.url).join("[url]")
      .split(settings.secret).join("[secret]")
      .slice(0, 200);
    return { ok: false, status: null, error: message || "Request failed" };
  }
}

export const retryDelayFor = (attempt: number) =>
  WEBHOOK_RETRY_DELAYS_SECONDS[Math.min(attempt, WEBHOOK_RETRY_DELAYS_SECONDS.length) - 1] ?? 30;

/** Queue job: one attempt, then success, a scheduled retry, or a final failure. */
export async function handleWebhookJob(deps: WebhookDeps, job: WebhookJob): Promise<void> {
  const { db } = deps;
  const [delivery] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, job.deliveryId));
  // Redelivered or superseded message: this attempt already ran.
  if (!delivery || delivery.status !== "pending" || delivery.attempts !== job.attempt - 1) return;
  const at = () => nowIso(deps.now?.());
  const thisAttempt = and(eq(webhookDeliveries.id, delivery.id), eq(webhookDeliveries.attempts, job.attempt - 1));

  const settings = await loadSettings(db, delivery.workspaceId);
  if (!deps.webhookSender || !settings?.enabled || !settings.url || !settings.secret) {
    await db
      .update(webhookDeliveries)
      .set({ status: "failed", lastError: "Webhook was turned off before delivery", updatedAt: at() })
      .where(thisAttempt);
    return;
  }

  const outcome = await attemptSend(deps.webhookSender, { url: settings.url, secret: settings.secret }, delivery);
  if (outcome.ok) {
    await db
      .update(webhookDeliveries)
      .set({ status: "delivered", attempts: job.attempt, lastStatusCode: outcome.status, lastError: null, updatedAt: at() })
      .where(thisAttempt);
    console.log("webhook.delivered", { deliveryId: delivery.id, attempt: job.attempt, status: outcome.status });
    return;
  }

  const final = job.attempt >= WEBHOOK_MAX_ATTEMPTS;
  console.warn("webhook.attempt-failed", { deliveryId: delivery.id, attempt: job.attempt, final, status: outcome.status, error: outcome.error });
  // Queue the retry before recording the attempt: if recording fails, the
  // redelivered message re-sends (at-least-once) instead of stalling.
  if (!final) await deps.queue.send({ type: "webhook_deliver", deliveryId: delivery.id, attempt: job.attempt + 1 }, { delaySeconds: retryDelayFor(job.attempt) });
  await db
    .update(webhookDeliveries)
    .set({ status: final ? "failed" : "pending", attempts: job.attempt, lastStatusCode: outcome.status, lastError: outcome.error, updatedAt: at() })
    .where(thisAttempt);
}

/** Dead-letter path: the delivery job itself kept crashing (D1 down?). */
export async function failWebhookDelivery(db: Db, deliveryId: string, reason: string, now?: Date): Promise<boolean> {
  const won = await db
    .update(webhookDeliveries)
    .set({ status: "failed", lastError: reason, updatedAt: nowIso(now) })
    .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.status, "pending")))
    .returning({ id: webhookDeliveries.id });
  return won.length > 0;
}

// ---- recovery ---------------------------------------------------------------------

/**
 * A pending event untouched for this long has lost its queue message (the
 * enqueue failed, or a job crashed after its attempt): the longest legitimate
 * wait is the last backoff step (30 min).
 */
export const STALE_PENDING_SECONDS = 3600;
const SWEEP_BATCH = 100;

/**
 * Daily-Cron safety net: re-queues stale pending events (next attempt) and
 * fails those already out of attempts. Bounded per run; idempotent (each row
 * is claimed by bumping updated_at, so a second sweep waits another hour).
 */
export async function redispatchStaleWebhooks(deps: WebhookDeps): Promise<{ requeued: number; failed: number }> {
  const now = deps.now?.() ?? new Date();
  const cutoff = nowIso(new Date(now.getTime() - STALE_PENDING_SECONDS * 1000));
  const stale = await deps.db
    .select({ id: webhookDeliveries.id, attempts: webhookDeliveries.attempts, updatedAt: webhookDeliveries.updatedAt })
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.status, "pending"), eq(webhookDeliveries.test, false), lt(webhookDeliveries.updatedAt, cutoff)))
    .orderBy(asc(webhookDeliveries.updatedAt))
    .limit(SWEEP_BATCH);
  let requeued = 0;
  let failed = 0;
  for (const row of stale) {
    const unchanged = and(
      eq(webhookDeliveries.id, row.id),
      eq(webhookDeliveries.status, "pending"),
      eq(webhookDeliveries.attempts, row.attempts),
      eq(webhookDeliveries.updatedAt, row.updatedAt ?? ""),
    );
    if (row.attempts >= WEBHOOK_MAX_ATTEMPTS) {
      const done = await deps.db
        .update(webhookDeliveries)
        .set({ status: "failed", lastError: "Gave up: retry was lost", updatedAt: nowIso(now) })
        .where(unchanged)
        .returning({ id: webhookDeliveries.id });
      failed += done.length;
      continue;
    }
    const claimed = await deps.db.update(webhookDeliveries).set({ updatedAt: nowIso(now) }).where(unchanged).returning({ id: webhookDeliveries.id });
    if (claimed.length === 0) continue;
    await deps.queue.send({ type: "webhook_deliver", deliveryId: row.id, attempt: row.attempts + 1 });
    requeued++;
  }
  return { requeued, failed };
}

// ---- test event -------------------------------------------------------------------

export type TestEventResult = {
  deliveryId: string;
  /** The saved URL the test went to (the admin already sees it in the settings). */
  url: string;
  delivered: boolean;
  statusCode: number | null;
  error: string | null;
};

/**
 * "Send test event": one immediate, signed scan.completed with `test: true`
 * and synthetic data (never a real scan: the endpoint may not be the final
 * one yet), sent to the *saved* URL and secret. Not retried; recorded in the
 * delivery log. Works while disabled, so a receiver can be checked first.
 */
export async function sendTestWebhook(deps: WebhookDeps, workspaceId: string): Promise<TestEventResult> {
  const settings = await loadSettings(deps.db, workspaceId);
  if (!settings?.url || !settings.secret) throw new AppError("VALIDATION_ERROR", "Save a webhook URL and secret first");
  if (!deps.webhookSender) throw new AppError("VALIDATION_ERROR", "Webhook sending is not available here");
  const id = newEventId();
  const now = nowIso(deps.now?.());
  const payload = samplePayload({ id, timestamp: now, test: true });
  const row: DeliveryRow = {
    id,
    workspaceId,
    scanId: null,
    event: "scan.completed",
    test: true,
    payload: JSON.stringify(payload),
    status: "pending",
    attempts: 0,
    lastStatusCode: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  await deps.db.insert(webhookDeliveries).values(row);
  const outcome = await attemptSend(deps.webhookSender, { url: settings.url, secret: settings.secret }, row);
  await deps.db
    .update(webhookDeliveries)
    .set({
      status: outcome.ok ? "delivered" : "failed",
      attempts: 1,
      lastStatusCode: outcome.status,
      lastError: outcome.ok ? null : outcome.error,
      updatedAt: nowIso(deps.now?.()),
    })
    .where(eq(webhookDeliveries.id, id));
  return { deliveryId: id, url: settings.url, delivered: outcome.ok, statusCode: outcome.status, error: outcome.ok ? null : outcome.error };
}

function samplePayload(meta: { id: string; timestamp: string; test: boolean }): ScanCompletedPayload {
  return {
    id: meta.id,
    event: "scan.completed",
    timestamp: meta.timestamp,
    test: meta.test,
    data: {
      scan: {
        id: "sample-scan",
        trackerId: "sample-tracker",
        trigger: "manual",
        status: "completed",
        createdAt: meta.timestamp,
        completedAt: meta.timestamp,
        url: null,
        metrics: { arp: 3.4, atrp: 7.9, solv: 44, foundPoints: 40, top3Points: 22, scannedPoints: 49, failedPoints: 0, skippedPoints: 0 },
      },
      business: { id: "sample-business", name: "Sample Business", placeId: null, cid: null, address: null },
      keyword: "sample keyword",
      grid: { size: 7, radiusKm: 5, zoom: 15, searchType: "maps", queue: "standard", device: "mobile", languageCode: "en", center: { lat: 35.7796, lng: -78.6382 } },
    },
  };
}
