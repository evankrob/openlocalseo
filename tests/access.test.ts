// Who can do what, and what a client report link still opens.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memberships, reportShares } from "@/worker/db/schema";
import { createHarness, type Harness } from "./helpers/harness";
import { business, client } from "./helpers/http";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function setup() {
  const h = await createHarness({ env: { AUTH_MODE: "hosted", BILLING_MODE: "byok" } });
  const { call } = client(h);
  await call("POST", "/api/auth/signup", { email: "owner@example.com", password: "only for local tests" });
  const biz = (await call("POST", "/api/businesses", business)).json;
  const tracker = (await call("POST", "/api/trackers", { businessId: biz.id, keyword: "coffee shop", gridSize: 3 })).json;
  const scanId = (await call("POST", `/api/trackers/${tracker.id}/scans`, {})).json.scanId;
  await h.queue.drain(h.deps);
  const point = (await call("GET", `/api/scans/${scanId}`)).json.points[0].id;
  const share = (await call("POST", `/api/trackers/${tracker.id}/shares`, { label: "client", showCompetitors: true })).json;
  const token = new URL(share.url).pathname.split("/").pop()!;
  const opens = async () => [
    (await client(h).call("GET", `/api/public/reports/${token}`)).status,
    (await client(h).call("GET", `/api/public/reports/${token}/points/${point}?scan=${scanId}`)).status,
  ];
  return { h, call, biz, tracker, share, opens };
}

type Setup = Awaited<ReturnType<typeof setup>>;

describe("a report link stops working, map points included,", () => {
  it.each<[string, (s: Setup) => Promise<unknown>]>([
    ["when it is turned off", (s) => s.call("DELETE", `/api/shares/${s.share.id}`)],
    ["when it expires", (s) => s.h.db.update(reportShares).set({ expiresAt: "2020-01-01T00:00:00.000Z" })],
    ["when its grid is deleted", (s) => s.call("DELETE", `/api/trackers/${s.tracker.id}`)],
    ["when its business is removed", (s) => s.call("DELETE", `/api/businesses/${s.biz.id}`)],
  ])("%s", async (_, end) => {
    const s = await setup();
    expect(await s.opens()).toEqual([200, 200]);
    await end(s);
    expect(await s.opens()).toEqual([404, 404]);
  });
});

describe("members", () => {
  const demote = (h: Harness) => h.db.update(memberships).set({ role: "member" });

  it("cannot delete a grid or a business, which the app only offers to admins", async () => {
    const s = await setup();
    await demote(s.h);
    expect((await s.call("DELETE", `/api/trackers/${s.tracker.id}`)).status).toBe(403);
    expect((await s.call("DELETE", `/api/businesses/${s.biz.id}`)).status).toBe(403);
    expect((await s.call("GET", `/api/trackers/${s.tracker.id}`)).status).toBe(200);
    await s.h.db.update(memberships).set({ role: "admin" }).where(eq(memberships.role, "member"));
    expect((await s.call("DELETE", `/api/trackers/${s.tracker.id}`)).status).toBeLessThan(300);
  });
});
