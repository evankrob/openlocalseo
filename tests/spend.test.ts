// Billed provider calls are only reachable through provider.billed(authorization),
// and authorizations come from billing/spend.ts (billedProviderFor).
import { describe, expect, it } from "vitest";
import { billedProviderFor } from "@/worker/billing/spend";
import { scanPoints, scans } from "@/worker/db/schema";
import type { BilledProvider, DataForSeoProvider, ProviderScope } from "@/worker/dataforseo/types";
import { createScan } from "@/worker/scans/service";
import { MockDataForSeo } from "@/worker/dataforseo/mock";
import { createHarness, seedTracker, seedWorkspace } from "./helpers/harness";

// Compile-time: the provider interface itself exposes no billed call.
type Billed = keyof BilledProvider;
type ExposesBilledCall = Extract<Billed, keyof DataForSeoProvider> extends never ? false : true;
const noBilledCallOnProvider: ExposesBilledCall = false;

describe("spend authorization", () => {
  it("the provider interface exposes no billed method directly", () => {
    expect(noBilledCallOnProvider).toBe(false);
  });

  it("billedProviderFor reaches the billed calls, through the business's scoped provider when there is one", async () => {
    const h = await createHarness();
    const scopes: ProviderScope[] = [];
    const deps = {
      provider: h.provider,
      scopeProvider: (scope: ProviderScope) => (scopes.push(scope), new MockDataForSeo({ target: scope })),
    };
    expect(typeof billedProviderFor(deps).postTasks).toBe("function");
    expect(scopes).toEqual([]);
    const scope = { name: "Maple", placeId: "ChIJx", domain: null, category: null, lat: 35.78, lng: -78.64 };
    expect(typeof billedProviderFor(deps, scope).liveSearch).toBe("function");
    expect(scopes).toEqual([scope]);
  });

  it("a scan that cannot be queued is removed, so nothing is left half-created", async () => {
    const h = await createHarness();
    const ws = await seedWorkspace(h.db);
    const { trackerId } = await seedTracker(h.db, ws);
    h.deps.queue = { send: async () => { throw new Error("queue down"); }, sendBatch: async () => { throw new Error("queue down"); } };
    await expect(createScan(h.deps, ws, trackerId, { trigger: "manual" })).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", message: expect.stringContaining("nothing was charged") });
    expect(await h.db.select().from(scans)).toEqual([]);
    expect(await h.db.select().from(scanPoints)).toEqual([]);
  });
});
