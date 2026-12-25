import { createApp, defaultResolveDeps } from "./app";
import { runDailyTick } from "./cron";
import type { Env } from "./env";
import { handleQueueBatch } from "./queue";
import type { ScanJob } from "./scans/jobs";

const app = createApp();

export default {
  fetch: app.fetch,

  // Queue consumer for openlocalseo-scans (one message per scan step, see
  // scans/process.ts) and its dead-letter queue (see queue.ts).
  async queue(batch: MessageBatch<ScanJob>, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleQueueBatch(defaultResolveDeps(env, ctx), batch);
  },

  // Daily Cron: reap stuck scans and snapshots, start the due monthly ones,
  // re-queue lost scan webhook events, prune old rows (see cron.ts).
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await runDailyTick(defaultResolveDeps(env));
  },
} satisfies ExportedHandler<Env, ScanJob>;
