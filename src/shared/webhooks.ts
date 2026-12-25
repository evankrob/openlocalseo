// Scan webhook: the payload contract and the settings request body. Shared by
// the worker (webhooks.ts) and the Settings page.
import { z } from "zod";

export const SCAN_WEBHOOK_EVENTS = ["scan.completed"] as const;
export type ScanWebhookEvent = (typeof SCAN_WEBHOOK_EVENTS)[number];

/** Total attempts per event (the first send plus retries). */
export const WEBHOOK_MAX_ATTEMPTS = 5;
/** Wait before retry n (after attempt n failed): 30s, 2m, 10m, 30m. */
export const WEBHOOK_RETRY_DELAYS_SECONDS = [30, 120, 600, 1800] as const;

export type ScanCompletedPayload = {
  /** Event id; the same on every retry. Receivers dedupe on this (it is signed; the X-OpenLocalSEO-Delivery copy is not). */
  id: string;
  event: "scan.completed";
  /** When the event was created (ISO 8601, UTC). */
  timestamp: string;
  /** True only for "Send test event". */
  test: boolean;
  data: {
    scan: {
      id: string;
      trackerId: string;
      /** manual (UI/API), schedule (monthly Cron) or mcp. */
      trigger: string;
      status: "completed";
      createdAt: string;
      completedAt: string | null;
      /** Link to the scan in the app, when the app's address is known. */
      url: string | null;
      metrics: {
        /** Average rank where found. */
        arp: number | null;
        /** Average total rank (not found counts as 21). */
        atrp: number | null;
        /** Share of local voice: % of completed points in the top 3. */
        solv: number | null;
        foundPoints: number | null;
        top3Points: number | null;
        /** Points sent to DataForSEO. */
        scannedPoints: number;
        failedPoints: number;
        /** Points skipped before scanning (water, outside area, user). */
        skippedPoints: number;
      };
    };
    business: { id: string; name: string; placeId: string | null; cid: string | null; address: string | null };
    keyword: string;
    grid: {
      size: number;
      radiusKm: number;
      zoom: number;
      searchType: string;
      queue: string;
      device: string;
      languageCode: string;
      center: { lat: number; lng: number };
    };
  };
};

export const WEBHOOK_SECRET_MIN = 16;

export const webhookSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  /** "" clears it (and turns the webhook off). */
  url: z.string().trim().max(2000).optional(),
  /** Set your own secret; never echoed back. */
  secret: z.string().trim().min(WEBHOOK_SECRET_MIN).max(256).optional(),
  /** Generate a new random secret; returned once in this response. */
  generateSecret: z.boolean().optional(),
});
export type WebhookSettingsInput = z.infer<typeof webhookSettingsSchema>;

export type WebhookDeliveryView = {
  id: string;
  event: ScanWebhookEvent;
  test: boolean;
  scanId: string | null;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string | null;
};

export type WebhookSettingsView = {
  enabled: boolean;
  url: string | null;
  /** Masked, e.g. "••••3f9a"; null = no secret set. */
  secretMasked: string | null;
  /** The full secret, only in the response that generated it. */
  secret?: string;
  deliveries: WebhookDeliveryView[];
};

export function maskSecret(secret: string | null): string | null {
  if (!secret) return null;
  return secret.length >= 12 ? `••••${secret.slice(-4)}` : "••••";
}
