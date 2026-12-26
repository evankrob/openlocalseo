import type { Context } from "hono";
import type { JWTVerifyGetKey } from "jose";
import { AppError } from "@/shared/errors";
import type { AppConfig } from "../config";
import type { Db } from "../db";
import type { Env } from "../env";
import { ROLE_RANK, ensureSharedWorkspaceMember, type AuthContext, type Role } from "./accounts";
import { remoteAccessKeys, verifyAccessJwt } from "./access";
import { authenticateApiKey } from "./apikeys";

export type AuthOptions = {
  db: Db;
  config: AppConfig;
  env: Partial<Env>;
  /** Override the Access JWKS (tests). */
  accessKeys?: JWTVerifyGetKey;
};

/** Resolves who is calling and which workspace they act in, per AUTH_MODE. */
export async function authenticate(c: Context, options: AuthOptions): Promise<AuthContext> {
  const { db, config, env } = options;
  const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) {
    const viaKey = await authenticateApiKey(db, bearer);
    if (!viaKey) throw new AppError("UNAUTHENTICATED", "Invalid API key");
    return viaKey;
  }

  if (config.authMode === "local_noauth") {
    // Only ever trust loopback hosts. A deployed Worker is reached through a
    // workers.dev or custom hostname, so one left on the default mode refuses
    // to serve instead of being open to the internet.
    const host = new URL(c.req.url).hostname;
    const isLocal = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
    if (!isLocal) {
      throw new AppError(
        "FORBIDDEN",
        "AUTH_MODE=local_noauth is for local development only, so this copy is locked. To open it, put Cloudflare Access in front of it and set AUTH_MODE=cloudflare_access, TEAM_DOMAIN and POLICY_AUD in wrangler.jsonc (README: \"After a one-click deploy\").",
      );
    }
    return ensureSharedWorkspaceMember(db, "admin@localhost", "owner", config.adminEmails);
  }

  // cloudflare_access: the default for every other AUTH_MODE value.
  const token = c.req.header("cf-access-jwt-assertion");
  if (!token) throw new AppError("UNAUTHENTICATED", "Missing Cloudflare Access token");
  if (!env.TEAM_DOMAIN || !env.POLICY_AUD) {
    throw new AppError("INTERNAL_ERROR", "TEAM_DOMAIN and POLICY_AUD must be set when AUTH_MODE=cloudflare_access");
  }
  const { email } = await verifyAccessJwt(token, {
    keys: options.accessKeys ?? remoteAccessKeys(env.TEAM_DOMAIN),
    teamDomain: env.TEAM_DOMAIN,
    audience: env.POLICY_AUD,
  });
  return { ...(await ensureSharedWorkspaceMember(db, email, "owner", config.adminEmails)), via: "access" };
}

export function requireRole(auth: AuthContext, minimum: Role) {
  if (ROLE_RANK[auth.role] < ROLE_RANK[minimum]) {
    throw new AppError("FORBIDDEN", `This needs the ${minimum} role`);
  }
}
