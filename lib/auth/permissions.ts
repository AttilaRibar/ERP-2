import { cache } from "react";
import { getCurrentUser } from "@/lib/auth/session";
import { type ErpRole, isErpRole } from "@/lib/auth/roles";

export type { ErpRole } from "@/lib/auth/roles";

/** Maps ERP roles (Supabase `app_metadata.erp_roles`) to permission strings. */
export const PERMISSIONS: Record<ErpRole, string[]> = {
  "erp-admin": ["*"],
  "erp-manager": [
    "orders:*",
    "inventory:*",
    "hr:read",
    "partners:*",
    "projects:*",
    "quotes:*",
    "budgets:*",
    "versions:*",
    "budget-items:*",
    "imports:*",
    "reports:*",
    "comparisons:*",
    "agent-proposals:*",
    "ai-chat:*",
    "internet-search:use",
    "settlements:*",
    "feedback:create",
  ],
  "erp-accountant": [
    "finance:*",
    "orders:read",
    "inventory:read",
    "partners:read",
    "projects:read",
    "quotes:read",
    "budgets:read",
    "versions:read",
    "budget-items:read",
    "reports:read",
    "comparisons:read",
    "agent-proposals:read",
    "ai-chat:*",
    "internet-search:use",
    "settlements:read",
    "feedback:create",
  ],
  "erp-viewer": [
    "orders:read",
    "inventory:read",
    "finance:read",
    "partners:read",
    "projects:read",
    "quotes:read",
    "budgets:read",
    "versions:read",
    "budget-items:read",
    "reports:read",
    "comparisons:read",
    "agent-proposals:read",
    "ai-chat:*",
    "internet-search:use",
    "feedback:create",
  ],
};

/*
 * Feedback: every role may send feedback ("feedback:create") and see its own
 * submissions. Reading everyone's feedback ("feedback:read") and changing its
 * status ("feedback:manage") is admin-only (erp-admin has "*").
 */

export function hasPermission(roles: ErpRole[], permission: string): boolean {
  return roles.some((role) => {
    const perms = PERMISSIONS[role] ?? [];
    return (
      perms.includes("*") ||
      perms.includes(permission) ||
      perms.includes(`${permission.split(":")[0]}:*`)
    );
  });
}

/**
 * Roles of the signed-in user, read from the verified Supabase access token
 * (session cookie, `getClaims()`), never from request headers: a header can be
 * sent by the client itself on any route the proxy does not overwrite. Cached
 * per request.
 */
export const getCurrentRoles = cache(async (): Promise<ErpRole[]> => {
  const session = await getCurrentUser();
  if (!session) return [];
  const roles = session.user.roles.filter(isErpRole);
  // In development, grant admin if the Supabase user has no roles assigned
  if (roles.length === 0 && process.env.NODE_ENV === "development") {
    return ["erp-admin"];
  }
  return roles;
});

/**
 * Throws "FORBIDDEN" if the signed-in user lacks the
 * required permission. Call at the top of every Server Action.
 */
export async function requirePermission(permission: string): Promise<void> {
  const roles = await getCurrentRoles();
  if (!hasPermission(roles, permission)) {
    throw new Error("FORBIDDEN");
  }
}
