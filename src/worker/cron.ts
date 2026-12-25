// The daily Cron tick. Each step stands alone: one failing (a database hiccup,
// a bad row) must not keep the others from running, or they wait a whole day.
import { errorForLog } from "./lib";
import { reapStaleGbpSnapshots } from "./gbp/process";
import { runDueGbpSnapshots } from "./gbp/service";
import { runRetention } from "./retention";
import { reapStaleScans, type ProcessDeps } from "./scans/process";
import { runDueSchedules } from "./scans/schedule";
import { redispatchStaleWebhooks } from "./webhooks";

export async function runDailyTick(deps: ProcessDeps): Promise<void> {
  const steps: Array<[string, () => Promise<unknown>]> = [
    // Stuck work first: it would block this month's scan of the same tracker.
    ["reap-scans", () => reapStaleScans(deps)],
    ["reap-gbp", () => reapStaleGbpSnapshots(deps)],
    ["schedule", () => runDueSchedules(deps)],
    ["gbp", () => runDueGbpSnapshots(deps)],
    // Scan webhook events whose queue message was lost (queue outage, crash).
    ["webhook-sweep", () => redispatchStaleWebhooks(deps)],
    ["retention", () => runRetention(deps)],
  ];
  for (const [name, run] of steps) {
    try {
      console.log(`cron.${name}`, await run());
    } catch (error) {
      console.error(`cron.${name}-failed`, { error: errorForLog(error) });
    }
  }
}
