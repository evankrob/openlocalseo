// `check` marks the follow-up of a job that was delivered again while its paid
// calls looked unfinished. It never pays for anything: it runs once the first
// delivery can no longer be working, and closes off what that delivery left behind.
export type ScanJob =
  /** Submit every grid point to DataForSEO (queued modes) or fan out live searches. */
  | { type: "post"; scanId: string; check?: true }
  /** Collect queued tasks for some points; re-enqueues itself while any are pending. */
  | { type: "collect"; scanId: string; pointIds: string[] }
  /** Run live searches for some points. */
  | { type: "live"; scanId: string; pointIds: string[]; check?: true }
  /** Google Business Profile snapshot: profile call, then the reviews task_post. */
  | { type: "gbp_snapshot"; snapshotId: string; check?: true }
  /** Collect the snapshot's reviews task; re-enqueues itself with backoff while pending. */
  | { type: "gbp_reviews_collect"; snapshotId: string; attempt: number }
  /** Deliver a scan webhook event; re-enqueues itself with backoff on failure (see webhooks.ts). */
  | { type: "webhook_deliver"; deliveryId: string; attempt: number };

export type GbpJob = Extract<ScanJob, { type: "gbp_snapshot" | "gbp_reviews_collect" }>;

/** The slice of a Cloudflare Queue the scan engine uses; tests swap in a fake. */
export interface ScanQueue {
  send(job: ScanJob, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(jobs: Array<{ body: ScanJob; delaySeconds?: number }>): Promise<void>;
}

/** A queue consumer invocation is stopped after 15 minutes, so by then the first delivery is over. */
export const ABANDONED_AFTER_SECONDS = 15 * 60;
/** Shown on points whose paid call may or may not have gone through before the job stopped. */
export const ABANDONED_MESSAGE = "Processing stopped partway, and this was not sent again to avoid paying twice";

/** Points handled per job. Sized to stay under Workers' subrequest limits. */
export const COLLECT_CHUNK = 25;
export const LIVE_CHUNK = 20;
