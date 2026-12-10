// Signed JSON webhooks (scan.completed). Lives in notify/ with the Slack-style
// sender: these are the only two places besides dataforseo/ that call fetch.
//
// Scheme (documented in the README, "Scan webhook"):
//   X-OpenLocalSEO-Timestamp: <unix seconds>
//   X-OpenLocalSEO-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
// The timestamp is fresh on every attempt, the body (and its event id) is not.
import { WEBHOOK_TIMEOUT_MS, normalizeHost, webhookUrlProblem } from "./index";

export const SIGNATURE_HEADER = "X-OpenLocalSEO-Signature";
export const TIMESTAMP_HEADER = "X-OpenLocalSEO-Timestamp";
export const EVENT_HEADER = "X-OpenLocalSEO-Event";
export const DELIVERY_HEADER = "X-OpenLocalSEO-Delivery";
export const SIGNATURE_VERSION = "v1";
export const USER_AGENT = "OpenLocalSEO-Webhook/1";

export type SignedDelivery = {
  /** Event id, also sent as X-OpenLocalSEO-Delivery (unsigned, for logs; receivers dedupe on the signed body's id). */
  id: string;
  event: string;
  /** The exact JSON body; signed byte for byte. */
  body: string;
};

export type SignedSendResult = { status: number };

/** Sends one signed request. Throws on a bad URL, timeout, network error or non-2xx answer. */
export type SignedWebhookSender = (url: string, secret: string, delivery: SignedDelivery) => Promise<SignedSendResult>;

/** The URL failed the destination rules; its message is one of our fixed strings. */
export class WebhookUrlError extends Error {
  override name = "WebhookUrlError";
}

/** Error carrying the HTTP status when the receiver answered, for the delivery log. */
export class WebhookHttpError extends Error {
  constructor(public readonly status: number) {
    super(`Webhook answered HTTP ${status}`);
  }
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** hex(HMAC-SHA256(secret, `${timestamp}.${body}`)) */
export async function signWebhook(secret: string, timestamp: number, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${body}`)));
}

const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|::1)$/i;

/** True for http(s) URLs on this machine (localhost, 127.0.0.0/8, ::1), without credentials. */
function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    if (url.username || url.password) return false;
    return LOOPBACK_HOST.test(normalizeHost(url.hostname));
  } catch {
    return false;
  }
}

/**
 * The URL rule for signed webhooks: the alert-webhook rule (https, public
 * host). Only in local_noauth mode (itself loopback-only) is one more kind of
 * URL accepted: a loopback receiver over http or https, to try the hook
 * against a local echo server. Any other destination still needs public https,
 * so local scan data never leaves the machine in plaintext.
 */
export function signedWebhookUrlProblem(value: string, allowLocal: boolean): string | null {
  if (allowLocal && isLoopbackUrl(value)) return null;
  return webhookUrlProblem(value);
}

export function createSignedWebhookSender(options: {
  fetchImpl?: typeof fetch;
  allowLocal?: boolean;
  now?: () => Date;
} = {}): SignedWebhookSender {
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  return async (url, secret, delivery) => {
    const problem = signedWebhookUrlProblem(url, options.allowLocal ?? false);
    if (problem) throw new WebhookUrlError(problem);
    const timestamp = Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
    const signature = await signWebhook(secret, timestamp, delivery.body);
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        [EVENT_HEADER]: delivery.event,
        [DELIVERY_HEADER]: delivery.id,
        [TIMESTAMP_HEADER]: String(timestamp),
        [SIGNATURE_HEADER]: `${SIGNATURE_VERSION}=${signature}`,
      },
      body: delivery.body,
      // A redirect could point somewhere the URL check never saw.
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    // The answer's body is never read; release it.
    await res.body?.cancel().catch(() => undefined);
    if (res.status < 200 || res.status >= 300) throw new WebhookHttpError(res.status);
    return { status: res.status };
  };
}
