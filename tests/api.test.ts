import { beforeEach, describe, expect, it } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { createApp, type AppOptions } from "@/worker/app";
import { ensureSharedWorkspaceMember } from "@/worker/auth/accounts";
import type { Env } from "@/worker/env";
import { eq } from "drizzle-orm";
import { alerts, scans } from "@/worker/db/schema";
import { GRID_MAX_SIZE, GRID_MIN_SIZE } from "@/shared/grid";
import { at, first, must } from "@/shared/assert";
import { createHarness, type Harness } from "./helpers/harness";

const origin = "http://localhost:5173";
const business = { name: "Maple & Ember Coffee Roasters", placeId: "ChIJdemo0000000000000001", domain: "mapleember.example", lat: 35.7796, lng: -78.6382 };

function client(h: Harness, env: Partial<Env> = {}, accessKeys?: AppOptions["accessKeys"]) {
  const app = createApp({ resolveDeps: () => h.deps, accessKeys });
  let cookie = "";
  let headers: Record<string, string> = {};
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const res = await app.request(
      `${origin}${path}`,
      {
        method,
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env as Env,
    );
    const set = res.headers.get("set-cookie");
    if (set) cookie = at(set.split(";"), 0);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
  };
  return { call, setHeaders: (h2: Record<string, string>) => (headers = h2), clearCookie: () => (cookie = "") };
}

describe("POST /api/estimate matches what createScan holds", () => {
  const trackerBody = (businessId: string, gridSize: number, queueMode: string) => ({
    businessId, keyword: "coffee shop", gridSize, queueMode, radius: { value: 3, unit: "mi" }, schedule: { frequency: "none" },
  });

  it("BYOK: the quote equals the scan's estimate for every tracker size, including the maximum", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    const { call } = client(h);
    const biz = await call("POST", "/api/businesses", business);
    for (const [gridSize, queueMode] of [[3, "standard"], [7, "live"], [13, "priority"]] as const) {
      const tracker = await call("POST", "/api/trackers", trackerBody(biz.json.id, gridSize, queueMode));
      expect(tracker.status).toBe(201);
      const est = await call("POST", "/api/estimate", { gridSize: tracker.json.gridSize, queueMode: tracker.json.queueMode });
      expect(est.json.points).toBe(gridSize * gridSize);
      // The quote is also the ceiling the UI sends: it must be accepted as is.
      const run = await call("POST", `/api/trackers/${tracker.json.id}/scans`, { maxCostUsd: est.json.chargedUsd });
      expect(run.status).toBe(202);
      const [scan] = await h.db.select().from(scans).where(eq(scans.id, run.json.scanId));
      expect(scan?.estimatedCostUsd).toBe(est.json.providerCostUsd);
      expect(scan?.reservedCredits).toBe(est.json.credits);
      await h.queue.drain(h.deps);
    }
  });

  it("refuses a run when the real quote exceeds the amount the user saw", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    const { call } = client(h);
    const biz = await call("POST", "/api/businesses", business);
    const tracker = await call("POST", "/api/trackers", trackerBody(biz.json.id, 5, "standard"));
    const est = await call("POST", "/api/estimate", { gridSize: 5, queueMode: "standard" });
    const run = await call("POST", `/api/trackers/${tracker.json.id}/scans`, { maxCostUsd: est.json.chargedUsd / 2 });
    expect(run.status).toBe(409);
    expect(run.json.error.code).toBe("COST_CEILING_EXCEEDED");
  });

  it("hosted: returns credits, and the estimate limit equals the tracker limit", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "local_noauth", BILLING_MODE: "hosted" } });
    const { call } = client(h);
    const est = await call("POST", "/api/estimate", { gridSize: 7, queueMode: "standard" });
    expect(est.json).toMatchObject({ points: 49, providerCostUsd: 0.0294, credits: 38 });
    expect((await call("POST", "/api/estimate", { gridSize: GRID_MAX_SIZE, queueMode: "standard" })).status).toBe(200);
    expect((await call("POST", "/api/estimate", { gridSize: GRID_MAX_SIZE + 1, queueMode: "standard" })).status).toBe(400);
    expect((await call("POST", "/api/estimate", { gridSize: GRID_MIN_SIZE - 1, queueMode: "standard" })).status).toBe(400);
  });
});

describe("local_noauth: the whole flow over HTTP", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
  });

  it("business -> tracker -> estimate -> scan -> heatmap data, competitors, history", async () => {
    const { call } = client(h);
    const biz = await call("POST", "/api/businesses", business);
    expect(biz.status).toBe(201);

    const tracker = await call("POST", "/api/trackers", {
      businessId: biz.json.id,
      keyword: "coffee shop",
      gridSize: 5,
      radius: { value: 3, unit: "mi" },
      schedule: { frequency: "monthly", day: 5 },
    });
    expect(tracker.status).toBe(201);
    expect(tracker.json.radiusKm).toBeCloseTo(4.828, 2);
    expect(tracker.json.nextRunAt).toMatch(/-05T00:00:00/);
    expect(tracker.json.zoom).toBe(15);
    expect(tracker.json.queueMode).toBe("standard");

    const est = await call("POST", "/api/estimate", { gridSize: 13, queueMode: "priority" });
    expect(est.json).toMatchObject({ points: 169, providerCostUsd: 0.2028, chargedUsd: 0.2028, credits: 0 });

    const run = await call("POST", `/api/trackers/${tracker.json.id}/scans`, {});
    expect(run.status).toBe(202);
    const again = await call("POST", `/api/trackers/${tracker.json.id}/scans`, {});
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("SCAN_IN_PROGRESS");

    await h.queue.drain(h.deps);

    const detail = await call("GET", `/api/scans/${run.json.scanId}`);
    expect(detail.json.scan.status).toBe("completed");
    expect(detail.json.points).toHaveLength(25);
    expect(detail.json.metrics.totalPoints).toBe(25);
    expect(detail.json.competitors.length).toBeGreaterThan(5);
    const me = detail.json.competitors.find((c: { name: string }) => c.name === business.name);
    expect(me.atrp).toBe(detail.json.scan.atrp);

    const point = detail.json.points[12];
    const pointRes = await call("GET", `/api/scans/${run.json.scanId}/points/${point.id}`);
    expect(pointRes.json.results.length).toBeGreaterThan(5);
    expect(pointRes.json.results[0].rank).toBe(1);

    const history = await call("GET", `/api/trackers/${tracker.json.id}/scans`);
    expect(history.json).toHaveLength(1);

    const trackers = await call("GET", "/api/trackers");
    expect(trackers.json[0].lastCompleted.id).toBe(run.json.scanId);

    const usage = await call("GET", "/api/usage");
    expect(usage.json).toMatchObject({ billingMode: "byok", providerCostUsd: 0, scans: 1 });
    expect(usage.json.simulatedCostUsd).toBeCloseTo(0.015, 6);
  });

  it("validates input", async () => {
    const { call } = client(h);
    const biz = await call("POST", "/api/businesses", business);
    const bad = await call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "x", gridSize: 15 });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("VALIDATION_ERROR");
    const hugeRadius = await call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "x", radius: { value: 100, unit: "mi" } });
    expect(hugeRadius.status).toBe(400);
    expect((await call("POST", "/api/businesses", { name: "x", lat: 200, lng: 0 })).status).toBe(400);
  });

  it("fills coordinates from the place ID, so lat/lng are never typed", async () => {
    const { call } = client(h);
    const res = await call("POST", "/api/businesses", { name: "Maple", placeId: "ChIJabc123", domain: "", address: "" });
    expect(res.status).toBe(201);
    expect(res.json.lat).toBeCloseTo(35.78, 1);
    expect(res.json.address).toBe("101 Mock St, Raleigh, NC");
  });

  it("geocodes the address when there is no place ID, without the Find button", async () => {
    const seen: string[] = [];
    h.deps.geocode = async (a) => { seen.push(a); return { lat: 40.1, lng: -75.2, address: "x" }; };
    const { call } = client(h);
    const res = await call("POST", "/api/businesses", { name: "Shop", address: "1 Main St, Doylestown, PA" });
    expect(res.status).toBe(201);
    expect([res.json.lat, res.json.lng, res.json.address]).toEqual([40.1, -75.2, "1 Main St, Doylestown, PA"]);
    expect(seen).toEqual(["1 Main St, Doylestown, PA"]);
  });

  it("falls back to the address when the place ID is unknown, and explains when nothing resolves", async () => {
    h.deps.geocode = async () => null;
    const { call } = client(h);
    const none = await call("POST", "/api/businesses", { name: "Shop" });
    expect(none.status).toBe(400);
    expect(none.json.error.message).toMatch(/place ID or an address/);
    const bad = await call("POST", "/api/businesses", { name: "Shop", placeId: "ChIJunknown" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toMatch(/couldn't confirm that place ID/);
    h.deps.geocode = async () => ({ lat: 1, lng: 2, address: "y" });
    const viaAddr = await call("POST", "/api/businesses", { name: "Shop", placeId: "ChIJunknown", address: "5 Elm" });
    expect(viaAddr.status).toBe(201);
    expect(viaAddr.json.lat).toBe(1);
  });

  it("keeps the typed place ID and ignores a lookup that answers for a different listing", async () => {
    const { call } = client(h);
    const ok = await call("POST", "/api/businesses", { name: "Maple", placeId: "ChIJexact123" });
    expect(ok.json.placeId).toBe("ChIJexact123");
    h.deps.geocode = async () => null;
    const mismatch = await call("POST", "/api/businesses", { name: "Maple", placeId: "ChIJother999" });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error.message).toMatch(/couldn't confirm that place ID/);
    h.deps.geocode = async () => ({ lat: 41, lng: -80, address: "z" });
    const viaAddr = await call("POST", "/api/businesses", { name: "Maple", placeId: "ChIJother999", address: "1 Main St" });
    expect(viaAddr.status).toBe(201);
    expect([viaAddr.json.placeId, viaAddr.json.lat, viaAddr.json.address]).toEqual(["ChIJother999", 41, "1 Main St"]);
  });

  it("refuses to run on a non-local hostname, so a deployed copy is never open", async () => {
    const app = createApp({ resolveDeps: () => h.deps });
    const res = await app.request("https://tracker.example.com/api/me", {}, {} as Env);
    const json = (await res.json()) as { error: { message: string } };
    expect(res.status).toBe(403);
    expect(json.error.message).toMatch(/local development only/);
    expect((await app.request("http://127.0.0.1:8787/api/me", {}, {} as Env)).status).toBe(200);
  });
});

describe("hosted accounts and tenant isolation", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ env: { AUTH_MODE: "hosted", BILLING_MODE: "hosted", HOSTED_FREE_CREDITS: "200" } });
  });

  it("signs up with a free-credit workspace, requires a session, and keeps workspaces apart", async () => {
    const a = client(h);
    const b = client(h);
    expect((await a.call("GET", "/api/me")).status).toBe(401);

    const signup = await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "correct horse battery" });
    expect(signup.status).toBe(201);
    const me = await a.call("GET", "/api/me");
    expect(me.json.workspace.role).toBe("owner");
    expect((await a.call("GET", "/api/usage")).json.credits.balance).toBe(200);

    const biz = await a.call("POST", "/api/businesses", business);
    const tracker = await a.call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "coffee shop", gridSize: 7 });
    const run = await a.call("POST", `/api/trackers/${tracker.json.id}/scans`, {});
    expect(run.json.quote).toMatchObject({ credits: 38 });
    expect((await a.call("GET", "/api/usage")).json.credits.balance).toBe(162);
    await h.queue.drain(h.deps);

    await b.call("POST", "/api/auth/signup", { email: "b@example.com", password: "another long password" });
    expect((await b.call("GET", `/api/scans/${run.json.scanId}`)).status).toBe(404);
    expect((await b.call("GET", "/api/trackers")).json).toEqual([]);
    expect((await b.call("POST", `/api/trackers/${tracker.json.id}/scans`, {})).status).toBe(404);
    // asking for a workspace you are not in is refused outright
    const wsA = me.json.workspace.id;
    b.setHeaders({ "x-workspace-id": wsA });
    expect((await b.call("GET", "/api/trackers")).status).toBe(403);
  });

  it("rejects weak passwords, duplicate emails, bad logins and cross-origin writes", async () => {
    const a = client(h);
    expect((await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "short" })).status).toBe(400);
    await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "correct horse battery" });
    const dup = client(h);
    expect((await dup.call("POST", "/api/auth/signup", { email: "A@example.com", password: "correct horse battery" })).status).toBe(400);
    const login = client(h);
    expect((await login.call("POST", "/api/auth/login", { email: "a@example.com", password: "wrong wrong wrong" })).status).toBe(401);
    expect((await login.call("POST", "/api/auth/login", { email: "nobody@example.com", password: "wrong wrong wrong" })).status).toBe(401);
    expect((await login.call("POST", "/api/auth/login", { email: "a@example.com", password: "correct horse battery" })).status).toBe(200);
    const evil = await login.call("POST", "/api/businesses", business, { origin: "https://evil.example" });
    expect(evil.status).toBe(403);
  });

  it("logout invalidates the session server-side", async () => {
    const a = client(h);
    const signup = await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "correct horse battery" });
    const oldCookie = at(must(signup.headers.get("set-cookie"), "set-cookie header").split(";"), 0);
    expect((await a.call("GET", "/api/me", undefined, { cookie: oldCookie })).status).toBe(200);
    await a.call("POST", "/api/auth/logout", undefined, { cookie: oldCookie });
    // replaying the stolen/old cookie must no longer work
    expect((await client(h).call("GET", "/api/me", undefined, { cookie: oldCookie })).status).toBe(401);
  });
});

describe("cloudflare_access", () => {
  it("accepts a valid Access JWT, rejects wrong audience, and shares one workspace", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "cloudflare_access" } });
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const keys = createLocalJWKSet({ keys: [jwk] });
    const env = { TEAM_DOMAIN: "https://team.cloudflareaccess.com", POLICY_AUD: "aud123" };
    const { call } = client(h, env, keys);
    const sign = (email: string, aud = "aud123") =>
      new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(env.TEAM_DOMAIN).setAudience(aud).setExpirationTime("5m").sign(privateKey);

    expect((await call("GET", "/api/me")).status).toBe(401);
    expect((await call("GET", "/api/me", undefined, { "cf-access-jwt-assertion": await sign("x@example.com", "other") })).status).toBe(401);

    const first = await call("GET", "/api/me", undefined, { "cf-access-jwt-assertion": await sign("owner@agency.com") });
    expect(first.json.workspace.role).toBe("owner");
    const second = await call("GET", "/api/me", undefined, { "cf-access-jwt-assertion": await sign("staff@agency.com") });
    expect(second.json.workspace).toMatchObject({ id: first.json.workspace.id, role: "member" });
    // members cannot manage API keys
    expect((await call("GET", "/api/api-keys", undefined, { "cf-access-jwt-assertion": await sign("staff@agency.com") })).status).toBe(403);
  });

  it("ADMIN_EMAILS raises listed members to admin without downgrading the owner", async () => {
    const h = await createHarness({
      env: { AUTH_MODE: "cloudflare_access", ADMIN_EMAILS: " Owner@Agency.com, LEAD@agency.com ,," },
    });
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const keys = createLocalJWKSet({ keys: [jwk] });
    const env = { TEAM_DOMAIN: "https://team.cloudflareaccess.com", POLICY_AUD: "aud123" };
    const { call } = client(h, env, keys);
    const me = async (email: string) => {
      const token = await new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(env.TEAM_DOMAIN).setAudience("aud123").setExpirationTime("5m").sign(privateKey);
      return (await call("GET", "/api/me", undefined, { "cf-access-jwt-assertion": token })).json.workspace.role;
    };

    // first person is owner even though listed; stays owner on later sign-ins
    expect(await me("owner@agency.com")).toBe("owner");
    expect(await me("owner@agency.com")).toBe("owner");
    // listed (case-insensitive) later sign-in -> admin; unlisted -> member
    expect(await me("Lead@Agency.com")).toBe("admin");
    expect(await me("lead@agency.com")).toBe("admin");
    expect(await me("staff@agency.com")).toBe("member");
  });

  it("ADMIN_EMAILS upgrades an existing member at their next sign-in; empty changes nothing", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "local_noauth", ADMIN_EMAILS: "" } });
    const { call } = client(h);
    expect((await call("GET", "/api/me")).json.workspace.role).toBe("owner");

    expect((await ensureSharedWorkspaceMember(h.deps.db, "late@agency.com")).role).toBe("member");
    expect((await ensureSharedWorkspaceMember(h.deps.db, "late@agency.com", "owner", [])).role).toBe("member");
    expect((await ensureSharedWorkspaceMember(h.deps.db, "late@agency.com", "owner", ["late@agency.com"])).role).toBe("admin");
    // owner (admin@localhost in local_noauth) is never downgraded
    expect((await ensureSharedWorkspaceMember(h.deps.db, "admin@localhost", "owner", ["admin@localhost"])).role).toBe("owner");
  });

  it("fails closed when TEAM_DOMAIN / POLICY_AUD are not configured", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "cloudflare_access" } });
    const { call } = client(h, {});
    expect((await call("GET", "/api/me", undefined, { "cf-access-jwt-assertion": "x.y.z" })).status).toBe(500);
  });
});

describe("white-label share links", () => {
  async function setup(showCompetitors = true) {
    const h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    const c = client(h);
    const biz = await c.call("POST", "/api/businesses", business);
    const tracker = await c.call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "coffee shop", gridSize: 5 });
    const run = await c.call("POST", `/api/trackers/${tracker.json.id}/scans`, {});
    await h.queue.drain(h.deps);
    await c.call("PUT", "/api/branding", { brandName: "Raleigh Digital", primaryColor: "#0a7d5a", logoUrl: "https://cdn.example/logo.png", hideAttribution: true });
    const share = await c.call("POST", `/api/trackers/${tracker.json.id}/shares`, { showCompetitors });
    return { h, c, tracker: tracker.json, run: run.json, share: share.json };
  }

  it("serves a public, branded report without leaking internals", async () => {
    const { h, share, run } = await setup();
    expect(share.url).toContain(`/r/${share.token}`);
    const anon = client(h); // no auth needed
    const res = await anon.call("GET", `/api/public/reports/${share.token}`);
    expect(res.status).toBe(200);
    expect(res.json.branding).toMatchObject({ brandName: "Raleigh Digital", primaryColor: "#0a7d5a", hideAttribution: true });
    expect(res.json.scan.id).toBe(run.scanId);
    expect(res.json.scan.points).toHaveLength(25);
    expect(res.json.competitors.length).toBeGreaterThan(0);
    const raw = JSON.stringify(res.json);
    for (const secret of ["costUsd", "estimatedCostUsd", "workspaceId", "billedCredits", "error\""]) expect(raw).not.toContain(secret);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const point = await anon.call("GET", `/api/public/reports/${share.token}/points/${res.json.scan.points[0].id}?scan=${run.scanId}`);
    expect(point.status).toBe(200);
  });

  it("hides competitors when the share excludes them", async () => {
    const { h, share, run } = await setup(false);
    const anon = client(h);
    const res = await anon.call("GET", `/api/public/reports/${share.token}`);
    expect(res.json.competitors).toEqual([]);
    expect((await anon.call("GET", `/api/public/reports/${share.token}/points/${res.json.scan.points[0].id}?scan=${run.scanId}`)).status).toBe(404);
  });

  it("revoked, expired and made-up tokens all look the same", async () => {
    const { h, c, share, tracker } = await setup();
    const anon = client(h);
    expect((await anon.call("GET", "/api/public/reports/olrep_doesnotexist")).status).toBe(404);
    expect((await anon.call("GET", "/api/public/reports/garbage")).status).toBe(404);
    const expired = await c.call("POST", `/api/trackers/${tracker.id}/shares`, { showCompetitors: true, expiresAt: "2020-01-01T00:00:00.000Z" });
    expect((await anon.call("GET", `/api/public/reports/${expired.json.token}`)).status).toBe(404);
    await c.call("DELETE", `/api/shares/${share.id}`);
    expect((await anon.call("GET", `/api/public/reports/${share.token}`)).status).toBe(404);
  });

  it("rejects unsafe branding values", async () => {
    const { c } = await setup();
    expect((await c.call("PUT", "/api/branding", { logoUrl: "javascript:alert(1)" })).status).toBe(400);
    expect((await c.call("PUT", "/api/branding", { primaryColor: "red" })).status).toBe(400);
  });
});

describe("MCP server", () => {
  async function mcp(h: Harness, key: string, method: string, params: Record<string, unknown> = {}, id = 1) {
    const app = createApp({ resolveDeps: () => h.deps });
    const res = await app.request(
      `${origin}/mcp`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      },
      {} as Env,
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, json: (res.status === 200 ? await res.json() : await res.text()) as any };
  }

  it("requires an API key, lists the tools, and runs a scan end to end", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "local_noauth" } });
    const c = client(h);
    const biz = await c.call("POST", "/api/businesses", business);
    const tracker = await c.call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "coffee shop", gridSize: 5 });
    const key = (await c.call("POST", "/api/api-keys", { name: "Claude" })).json.key as string;

    const anon = createApp({ resolveDeps: () => h.deps });
    expect((await anon.request(`${origin}/mcp`, { method: "POST", body: "{}" }, {} as Env)).status).toBe(401);
    expect((await mcp(h, "olseo_wrong", "tools/list")).status).toBe(401);

    const list = await mcp(h, key, "tools/list");
    // the catalog write tools are covered in mcp-catalog.test.ts
    expect(list.json.result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["get_gbp_profile", "get_scan", "list_alerts", "list_reviews", "list_scans", "list_trackers", "quote_scan", "run_scan"]));

    const trackers = await mcp(h, key, "tools/call", { name: "list_trackers", arguments: {} });
    expect(trackers.json.result.structuredContent.trackers[0].trackerId).toBe(tracker.json.id);

    const tooCheap = await mcp(h, key, "tools/call", { name: "run_scan", arguments: { trackerId: tracker.json.id, maxCostUsd: 0.001 } });
    expect(tooCheap.json.result.isError).toBe(true);
    expect(tooCheap.json.result.content[0].text).toContain("COST_CEILING_EXCEEDED");

    const run = await mcp(h, key, "tools/call", { name: "run_scan", arguments: { trackerId: tracker.json.id, maxCostUsd: 0.05 } });
    const scanId = run.json.result.structuredContent.scanId;
    expect(run.json.result.structuredContent.status).toBe("queued");

    const pending = await mcp(h, key, "tools/call", { name: "get_scan", arguments: { scanId } });
    expect(pending.json.result.structuredContent.status).toBe("queued");
    await h.queue.drain(h.deps);

    const done = await mcp(h, key, "tools/call", { name: "get_scan", arguments: { scanId, competitors: 3 } });
    const sc = done.json.result.structuredContent;
    expect(sc.status).toBe("completed");
    expect(sc.grid).toHaveLength(5);
    expect(sc.grid[0]).toHaveLength(5);
    expect(sc.competitors).toHaveLength(3);
    expect(sc.overlay.expired).toBe(false);
    expect(sc.overlay.competitors).toHaveLength(5);
    expect(sc.overlay.competitors[0]).toMatchObject({ source: "default", totalPoints: 25 });
    expect(Object.keys(sc.overlay.competitors[0].headToHead).sort()).toEqual(["losses", "neither", "ties", "wins"]);
    expect((await mcp(h, key, "tools/call", { name: "get_scan", arguments: { scanId, competitors: 0 } })).json.result.structuredContent.overlay).toBeNull();
    expect(sc.metrics.totalPoints).toBe(25);

    const scans = await mcp(h, key, "tools/call", { name: "list_scans", arguments: { trackerId: tracker.json.id } });
    expect(scans.json.result.structuredContent.scans[0]).toMatchObject({ scanId, status: "completed" });
  });

  it("a key only sees its own workspace", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "hosted" } });
    const a = client(h);
    const b = client(h);
    await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "correct horse battery" });
    await b.call("POST", "/api/auth/signup", { email: "b@example.com", password: "another long password" });
    const biz = await a.call("POST", "/api/businesses", business);
    const tracker = await a.call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "coffee shop", gridSize: 5 });
    const bKey = (await b.call("POST", "/api/api-keys", { name: "b" })).json.key as string;
    const res = await mcp(h, bKey, "tools/call", { name: "run_scan", arguments: { trackerId: tracker.json.id, maxCostUsd: 1 } });
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toContain("NOT_FOUND");
  });
});

describe("hosted top-ups", () => {
  it("POST /api/admin/credits needs ADMIN_TOKEN, not a user session, and adds credits", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "hosted", BILLING_MODE: "hosted", HOSTED_FREE_CREDITS: "0" } });
    const a = client(h);
    await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "correct horse battery" });
    const wsId = (await a.call("GET", "/api/me")).json.workspace.id;
    const env = { ADMIN_TOKEN: "s3cret-admin-token" } as Partial<Env>;
    const admin = client(h, env);
    expect((await admin.call("POST", "/api/admin/credits", { workspaceId: wsId, credits: 500 })).status).toBe(401);
    expect((await admin.call("POST", "/api/admin/credits", { workspaceId: wsId, credits: 500 }, { authorization: "Bearer wrong" })).status).toBe(401);
    // unset token disables the endpoint entirely
    expect((await a.call("POST", "/api/admin/credits", { workspaceId: wsId, credits: 500 }, { authorization: "Bearer undefined" })).status).toBe(401);
    const ok = await admin.call("POST", "/api/admin/credits", { workspaceId: wsId, credits: 500 }, { authorization: "Bearer s3cret-admin-token" });
    expect(ok.status).toBe(200);
    expect((await a.call("GET", "/api/usage")).json.credits.balance).toBe(500);
  });
});

describe("alerts API", () => {
  const sampleMetrics = JSON.stringify({
    before: { atrp: 2, solv: 60, foundPoints: 24, totalPoints: 25, centerRank: 1 },
    after: { atrp: 9, solv: 10, foundPoints: 10, totalPoints: 25, centerRank: null },
    reasons: ["atrp", "solv"],
  });

  /** Two hosted workspaces; A owns a finished scan with two alerts. */
  async function setup() {
    const h = await createHarness({ env: { AUTH_MODE: "hosted" } });
    const a = client(h);
    const b = client(h);
    await a.call("POST", "/api/auth/signup", { email: "a@example.com", password: "correct horse battery" });
    await b.call("POST", "/api/auth/signup", { email: "b@example.com", password: "another long password" });
    const biz = await a.call("POST", "/api/businesses", business);
    const tracker = await a.call("POST", "/api/trackers", { businessId: biz.json.id, keyword: "coffee shop", gridSize: 5 });
    const run = await a.call("POST", `/api/trackers/${tracker.json.id}/scans`, {});
    await h.queue.drain(h.deps);
    const scanRow = first(await h.db.select().from(scans).where(eq(scans.id, run.json.scanId)), "the scan row");
    const insert = (id: string, kind: "rank_drop" | "data_problem", createdAt: string) =>
      h.db.insert(alerts).values({ id, workspaceId: scanRow.workspaceId, trackerId: scanRow.trackerId, scanId: scanRow.id, kind, severity: "critical", metrics: sampleMetrics, createdAt });
    await insert("alert-old", "rank_drop", "2026-10-01T00:00:00.000Z");
    await insert("alert-new", "data_problem", "2026-10-02T00:00:00.000Z");
    return { h, a, b };
  }

  const readAtOf = async (h: Harness, id: string) => at(await h.db.select().from(alerts).where(eq(alerts.id, id)), 0).readAt;

  it("GET /api/alerts lists unread first with tracker, keyword, metrics and an unread count; respects limit", async () => {
    const { a } = await setup();
    expect((await a.call("POST", "/api/alerts/alert-new/read")).json).toEqual({ ok: true });
    const list = await a.call("GET", "/api/alerts");
    expect(list.status).toBe(200);
    expect(list.json.unreadCount).toBe(1);
    expect(list.json.alerts.map((x: { id: string }) => x.id)).toEqual(["alert-old", "alert-new"]);
    expect(list.json.alerts[0]).toMatchObject({
      businessName: business.name,
      keyword: "coffee shop",
      severity: "critical",
      readAt: null,
      metrics: { reasons: ["atrp", "solv"], before: { atrp: 2 }, after: { atrp: 9 } },
    });
    expect(list.json.alerts[1].readAt).not.toBeNull();
    expect((await a.call("GET", "/api/alerts?limit=1")).json.alerts).toHaveLength(1);
    expect((await a.call("GET", "/api/alerts?limit=0")).status).toBe(400);
    expect((await a.call("GET", "/api/alerts?limit=abc")).status).toBe(400);
  });

  it("GET /api/alerts never shows another workspace's alerts", async () => {
    const { b } = await setup();
    expect((await b.call("GET", "/api/alerts")).json).toEqual({ unreadCount: 0, alerts: [] });
  });

  it("POST /api/alerts/:id/read is workspace-scoped and idempotent", async () => {
    const { h, a, b } = await setup();
    const cross = await b.call("POST", "/api/alerts/alert-old/read");
    expect(cross.status).toBe(404);
    expect(cross.json.error.code).toBe("NOT_FOUND");
    expect(await readAtOf(h, "alert-old")).toBeNull();
    expect((await a.call("POST", "/api/alerts/alert-old/read")).status).toBe(200);
    const readAt = await readAtOf(h, "alert-old");
    expect(readAt).not.toBeNull();
    expect((await a.call("POST", "/api/alerts/alert-old/read")).status).toBe(200);
    expect(await readAtOf(h, "alert-old")).toBe(readAt);
    expect((await a.call("POST", "/api/alerts/nope/read")).status).toBe(404);
  });

  it("POST /api/alerts/read-all only touches the caller's workspace", async () => {
    const { h, a, b } = await setup();
    expect((await b.call("POST", "/api/alerts/read-all")).json).toEqual({ updated: 0 });
    expect((await h.db.select().from(alerts)).every((r) => r.readAt === null)).toBe(true);
    expect((await a.call("POST", "/api/alerts/read-all")).json).toEqual({ updated: 2 });
    expect((await a.call("GET", "/api/alerts")).json.unreadCount).toBe(0);
  });

  it("GET/PUT /api/alert-settings: defaults, validation, round trip, per-workspace isolation", async () => {
    const { a, b } = await setup();
    const defaults = await a.call("GET", "/api/alert-settings");
    expect(defaults.json).toMatchObject({ enabled: true, atrpWorse: 2, solvDown: 15, foundDropPct: 25, centerTop3: true, criticalAtrp: 5, criticalSolv: 30, webhookUrl: null, webhookConfigured: false });

    expect((await a.call("PUT", "/api/alert-settings", { atrpWorse: -3 })).status).toBe(400);
    const http = await a.call("PUT", "/api/alert-settings", { webhookUrl: "http://hooks.example.com/x" });
    expect(http.status).toBe(400);
    expect(http.json.error.code).toBe("VALIDATION_ERROR");
    expect((await a.call("PUT", "/api/alert-settings", { webhookUrl: "https://127.0.0.1/x" })).status).toBe(400);

    const saved = await a.call("PUT", "/api/alert-settings", { enabled: false, atrpWorse: 3.5, webhookUrl: "https://hooks.example.com/x" });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ enabled: false, atrpWorse: 3.5, solvDown: 15, webhookUrl: "https://hooks.example.com/x", webhookConfigured: true });
    expect((await a.call("GET", "/api/alert-settings")).json).toMatchObject({ enabled: false, atrpWorse: 3.5 });

    // a partial update leaves the rest alone; an empty string turns the webhook off
    const cleared = await a.call("PUT", "/api/alert-settings", { webhookUrl: "" });
    expect(cleared.json).toMatchObject({ enabled: false, atrpWorse: 3.5, webhookUrl: null, webhookConfigured: false });

    // workspace B still has the defaults and cannot change A's
    expect((await b.call("GET", "/api/alert-settings")).json).toMatchObject({ enabled: true, atrpWorse: 2, webhookUrl: null });
    await b.call("PUT", "/api/alert-settings", { atrpWorse: 9 });
    expect((await a.call("GET", "/api/alert-settings")).json.atrpWorse).toBe(3.5);
  });

  it("members can read the settings but not change them, and never see the webhook url", async () => {
    const h = await createHarness({ env: { AUTH_MODE: "cloudflare_access" } });
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
    const env = { TEAM_DOMAIN: "https://team.cloudflareaccess.com", POLICY_AUD: "aud123" };
    const { call } = client(h, env, keys);
    const as = async (email: string) => ({
      "cf-access-jwt-assertion": await new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(env.TEAM_DOMAIN).setAudience("aud123").setExpirationTime("5m").sign(privateKey),
    });
    await call("GET", "/api/me", undefined, await as("owner@agency.com"));
    const set = await call("PUT", "/api/alert-settings", { webhookUrl: "https://hooks.example.com/x" }, await as("owner@agency.com"));
    expect(set.status).toBe(200);
    const asMember = await call("GET", "/api/alert-settings", undefined, await as("staff@agency.com"));
    expect(asMember.json).toMatchObject({ webhookUrl: null, webhookConfigured: true });
    expect((await call("PUT", "/api/alert-settings", { enabled: false }, await as("staff@agency.com"))).status).toBe(403);
  });

  it("MCP list_alerts returns this workspace's alerts only", async () => {
    const { h, a, b } = await setup();
    const mcpCall = async (key: string, args: Record<string, unknown>) => {
      const res = await createApp({ resolveDeps: () => h.deps }).request(
        `${origin}/mcp`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_alerts", arguments: args } }),
        },
        {} as Env,
      );
      const json = (await res.json()) as { result: { structuredContent: { unreadCount: number; alerts: Array<{ alertId: string } & Record<string, unknown>> } } };
      return json.result.structuredContent;
    };
    const aKey = (await a.call("POST", "/api/api-keys", { name: "a" })).json.key as string;
    const bKey = (await b.call("POST", "/api/api-keys", { name: "b" })).json.key as string;
    const mine = await mcpCall(aKey, {});
    expect(mine.unreadCount).toBe(2);
    expect(mine.alerts.map((x: { alertId: string }) => x.alertId)).toEqual(["alert-new", "alert-old"]);
    expect(mine.alerts[0]).toMatchObject({ business: business.name, keyword: "coffee shop", reasons: ["atrp", "solv"], read: false });
    await a.call("POST", "/api/alerts/alert-new/read");
    expect((await mcpCall(aKey, { unreadOnly: true })).alerts.map((x: { alertId: string }) => x.alertId)).toEqual(["alert-old"]);
    expect((await mcpCall(bKey, {})).alerts).toEqual([]);
  });
});
