import { TRPCError } from "@trpc/server";
import type { EntityManager } from "typeorm";
import { ApiKey } from "@server/entities/apikey.entity";
import type { UserOrganization } from "@server/entities/user-organization.entity";
import type { AuthUser } from "@server/lib/auth/AuthUser";
import {
  ACTIONS,
  RESOURCES,
  getDefaultScopesForRole,
  parseScope,
  validateScopes,
} from "@server/types/scopes";

/**
 * Check that the caller may give a member (or invitee) this role and these
 * extra permissions:
 * - only an owner can make someone an owner, or change/remove an owner;
 * - only an owner or admin can make someone an admin, or change/remove an admin;
 * - anyone else can only give a role whose own permissions they all hold;
 * - extra permissions must be well-formed scopes the caller holds itself.
 */
export function assertCanGrantMembership(
  caller: AuthUser | null | undefined,
  grant: { role?: string; permissions?: string[]; currentRole?: string },
): void {
  const touchesOwner = grant.role === "owner" || grant.currentRole === "owner";
  if (touchesOwner && caller?.getRole() !== "owner") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only an organization owner can grant, change or remove the owner role",
    });
  }

  const touchesAdmin = grant.role === "admin" || grant.currentRole === "admin";
  const callerRole = caller?.getRole();
  if (touchesAdmin && callerRole !== "owner" && callerRole !== "admin") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only an organization owner or admin can grant, change or remove the admin role",
    });
  }

  if (grant.role && callerRole !== "owner" && callerRole !== "admin") {
    const roleScopes = getDefaultScopesForRole(
      grant.role as Parameters<typeof getDefaultScopesForRole>[0],
    );
    const beyondCaller = roleScopes.some((scope) => {
      const { resource, action } = parseScope(scope);
      return !caller?.hasScope(resource, action);
    });
    if (beyondCaller) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `Cannot grant the ${grant.role} role: it carries permissions you don't have`,
      });
    }
  }

  if (!grant.permissions?.length) return;

  const { valid, errors } = validateScopes(grant.permissions);
  if (!valid) {
    throw new TRPCError({ code: "BAD_REQUEST", message: errors.join("; ") });
  }
  const notHeld = grant.permissions.filter((scope) => {
    const { resource, action } = parseScope(scope);
    return !caller?.hasScope(resource, action);
  });
  if (notHeld.length > 0) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `Cannot grant permissions you don't have: ${notHeld.join(", ")}`,
    });
  }
}

/**
 * API tokens follow their creator: once a membership no longer allows creating
 * them, the ones that member made in this organization are switched off. Call
 * after saving a role or permission change.
 */
export async function revokeApiTokensIfNotAllowed(
  manager: EntityManager,
  membership: UserOrganization,
): Promise<void> {
  if (membership.isActive && membership.hasScope(RESOURCES.API_KEYS, ACTIONS.CREATE)) return;
  await manager.getRepository(ApiKey).update(
    {
      organizationId: membership.organizationId,
      createdByUserId: membership.userId,
      isActive: true,
    },
    { isActive: false },
  );
}
