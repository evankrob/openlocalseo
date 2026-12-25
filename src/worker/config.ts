import type { QueueMode } from "@/shared/pricing";
import type { Env } from "./env";

export type AppConfig = {
  authMode: "local_noauth" | "cloudflare_access";
  dataMode: "mock" | "live";
  /** Seconds between collection attempts for a queued task, per queue. */
  pollDelaySeconds: Record<Exclude<QueueMode, "live">, number>;
  /** Give up on a queued scan after this long. */
  maxScanSeconds: Record<QueueMode, number>;
  /** Give up on a Google Business Profile reviews task after this long. */
  maxGbpSeconds: number;
  /** Requests allowed per window; 0 = rule off. Defaults in DEFAULT_RATE_LIMITS. */
  rateLimits: RateLimitConfig;
  /** Days to keep prunable rows; 0 = keep forever. */
  retention: RetentionConfig;
  /**
   * ADMIN_EMAILS, lowercased and trimmed. In local_noauth / cloudflare_access,
   * these people get the admin role in the shared workspace when they sign in.
   */
  adminEmails: string[];
};

export type RateLimitConfig = {
  publicReportPerMin: number;
  scansPerHour: number;
  apiKeyPerMin: number;
};

export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  publicReportPerMin: 60,
  scansPerHour: 30,
  apiKeyPerMin: 600,
};

export type RetentionConfig = {
  /** scan_results (per-point competitor lists) and their raw R2 archives. */
  scanResultsDays: number;
  apiCallsDays: number;
  rateLimitDays: number;
};

export const DEFAULT_RETENTION: RetentionConfig = { scanResultsDays: 400, apiCallsDays: 180, rateLimitDays: 1 };

/** Whole number >= 0, else the default (blank, negative, fractional or non-numeric values are ignored). */
function count(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Comma-separated emails -> lowercased, trimmed, blanks dropped. */
export function parseEmailList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

export function loadConfig(env: Partial<Env>): AppConfig {
  // Anything but local_noauth (including the retired "hosted") means Cloudflare Access.
  const authMode = env.AUTH_MODE === "local_noauth" ? "local_noauth" : "cloudflare_access";
  const dataMode = env.DATAFORSEO_MODE === "live" ? "live" : "mock";
  const poll = Number(env.POLL_INTERVAL_SECONDS);
  const hasPoll = env.POLL_INTERVAL_SECONDS !== undefined && Number.isFinite(poll) && poll > 0;
  return {
    authMode,
    dataMode,
    // Standard queue turnaround is minutes; priority is tens of seconds.
    // The mock answers in seconds, so poll quickly while developing.
    pollDelaySeconds: hasPoll
      ? { standard: poll, priority: poll }
      : dataMode === "mock"
        ? { standard: 5, priority: 3 }
        : { standard: 60, priority: 15 },
    maxScanSeconds: { standard: 3 * 3600, priority: 30 * 60, live: 15 * 60 },
    maxGbpSeconds: 3600,
    rateLimits: {
      publicReportPerMin: count(env.RATE_LIMIT_PUBLIC_REPORT_PER_MIN, DEFAULT_RATE_LIMITS.publicReportPerMin),
      scansPerHour: count(env.RATE_LIMIT_SCANS_PER_HOUR, DEFAULT_RATE_LIMITS.scansPerHour),
      apiKeyPerMin: count(env.RATE_LIMIT_API_KEY_PER_MIN, DEFAULT_RATE_LIMITS.apiKeyPerMin),
    },
    retention: {
      scanResultsDays: count(env.RETENTION_SCAN_RESULTS_DAYS, DEFAULT_RETENTION.scanResultsDays),
      apiCallsDays: count(env.RETENTION_API_CALLS_DAYS, DEFAULT_RETENTION.apiCallsDays),
      rateLimitDays: count(env.RETENTION_RATE_LIMIT_ROWS, DEFAULT_RETENTION.rateLimitDays),
    },
    adminEmails: parseEmailList(env.ADMIN_EMAILS),
  };
}
