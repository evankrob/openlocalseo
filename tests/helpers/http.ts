import { createApp, type AppOptions } from "@/worker/app";
import type { Env } from "@/worker/env";
import { at } from "@/shared/assert";
import { createApiKey } from "@/worker/auth/apikeys";
import { memberships, users, workspaces } from "@/worker/db/schema";
import { newId } from "@/worker/lib";
import type { Harness } from "./harness";

export const origin = "http://localhost:5173";
export const business = { name: "Maple & Ember Coffee Roasters", placeId: "ChIJdemo0000000000000001", domain: "mapleember.example", lat: 35.7796, lng: -78.6382 };

/** A cookie-keeping HTTP client over the Hono app, wired to the harness deps. */
export function client(h: Harness, env: Partial<Env> = {}, defaults: Record<string, string> = {}, accessKeys?: AppOptions["accessKeys"]) {
  const app = createApp({ resolveDeps: () => h.deps, accessKeys });
  let cookie = "";
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const res = await app.request(
      `${origin}${path}`,
      {
        method,
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...defaults, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env as Env,
    );
    const set = res.headers.get("set-cookie");
    if (set) cookie = at(set.split(";"), 0);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
  };
  return { call };
}

/** One JSON-RPC call to the MCP endpoint with an API key. */
export async function mcpCall(h: Harness, key: string, method: string, params: Record<string, unknown> = {}) {
  const app = createApp({ resolveDeps: () => h.deps });
  const res = await app.request(
    `${origin}/mcp`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    {} as Env,
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (res.status === 200 ? await res.json() : await res.text()) as any };
}

/**
 * Another workspace, created directly (self-hosted deployments have no signup): a user, the
 * workspace, a membership with `role`, and an API key. `call` hits the REST API with that key,
 * which works on every signed-in route and acts with the creator's role.
 */
export async function workspaceClient(h: Harness, opts: { name?: string; email?: string; role?: "owner" | "admin" | "member"; workspaceId?: string } = {}) {
  const userId = newId();
  const email = opts.email ?? `${userId}@example.com`;
  await h.db.insert(users).values({ id: userId, email });
  const workspaceId = opts.workspaceId ?? newId();
  if (!opts.workspaceId) await h.db.insert(workspaces).values({ id: workspaceId, name: opts.name ?? "Other workspace", slug: `ws-${workspaceId}` });
  await h.db.insert(memberships).values({ workspaceId, userId, role: opts.role ?? "owner" });
  const { key } = await createApiKey(h.db, workspaceId, userId, "test");
  const { call } = client(h, {}, { authorization: `Bearer ${key}` });
  return { workspaceId, userId, email, key, call };
}
