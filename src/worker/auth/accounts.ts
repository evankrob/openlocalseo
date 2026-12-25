import { and, eq, sql } from "drizzle-orm";
import { first, must } from "@/shared/assert";
import { asWorkspaceId, type WorkspaceId } from "@/shared/ids";
import type { Db } from "../db";
import { memberships, users, workspaces } from "../db/schema";
import { newId } from "../lib";

export type Role = "owner" | "admin" | "member";

export type AuthContext = {
  userId: string;
  email: string;
  workspaceId: WorkspaceId;
  role: Role;
  via: "access" | "noauth" | "apikey";
  /** Set when `via` is "apikey"; the per-key rate limit counts on it. */
  apiKeyId?: string;
};

const DEFAULT_WORKSPACE_ID = "default";

export const ROLE_RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };

async function getOrCreateUser(db: Db, email: string, name?: string | null) {
  const [existing] = await db.select().from(users).where(eq(users.email, email));
  if (existing) return existing;
  const id = newId();
  await db.insert(users).values({ id, email, name: name ?? null }).onConflictDoNothing();
  const [created] = await db.select().from(users).where(eq(users.email, email));
  return must(created, "user exists after insert");
}

/**
 * local_noauth and cloudflare_access share one workspace ("default"): an
 * agency's team signs in through Access and sees the same clients. The first
 * person becomes owner, later ones join as members. Emails in `adminEmails`
 * (ADMIN_EMAILS, already lowercased) are raised from member to admin at
 * sign-in; an owner is never downgraded.
 */
export async function ensureSharedWorkspaceMember(
  db: Db,
  email: string,
  firstRole: Role = "owner",
  adminEmails: readonly string[] = [],
): Promise<AuthContext> {
  const user = await getOrCreateUser(db, email);
  await db.insert(workspaces).values({ id: DEFAULT_WORKSPACE_ID, name: "My workspace", slug: "default" }).onConflictDoNothing();
  const { n } = first(await db
    .select({ n: sql<number>`count(*)` })
    .from(memberships)
    .where(eq(memberships.workspaceId, DEFAULT_WORKSPACE_ID)), "membership count");
  await db
    .insert(memberships)
    .values({ workspaceId: DEFAULT_WORKSPACE_ID, userId: user.id, role: Number(n) === 0 ? firstRole : "member" })
    .onConflictDoNothing();
  const member = first(await db
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, DEFAULT_WORKSPACE_ID), eq(memberships.userId, user.id))), "membership just inserted");
  let role = member.role;
  if (ROLE_RANK[role] < ROLE_RANK.admin && adminEmails.includes(email.trim().toLowerCase())) {
    await db
      .update(memberships)
      .set({ role: "admin" })
      .where(and(eq(memberships.workspaceId, DEFAULT_WORKSPACE_ID), eq(memberships.userId, user.id)));
    role = "admin";
  }
  return { userId: user.id, email, workspaceId: asWorkspaceId(DEFAULT_WORKSPACE_ID), role, via: "noauth" };
}

/** The caller's workspace for /api/me: name and slug from the row, role from the auth context. */
export async function getWorkspace(db: Db, workspaceId: WorkspaceId, role: Role) {
  const row = first(
    await db.select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, workspaceId)),
    "workspace of an authenticated caller",
  );
  return { ...row, role };
}
