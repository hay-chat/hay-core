import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { TRPCError } from "@trpc/server";
import { AppDataSource } from "@server/database/data-source";
import { User } from "@server/entities/user.entity";
import { UserOrganization } from "@server/entities/user-organization.entity";
import { AuthUser } from "@server/lib/auth/AuthUser";
import { assertSsoPolicy } from "@server/lib/auth/sso/policy";
import type { McpGrantContext } from "@server/services/mcp-oauth.service";

/**
 * The person behind an MCP connection, with the same membership, role and
 * single-sign-on rules a dashboard request gets (see `enhanceWithOrgContext`).
 * Checked on every request, so leaving the organization, being deactivated or
 * changing the password ends the connection at once.
 */
export async function resolveMcpUser(grant: McpGrantContext): Promise<AuthUser> {
  const user = await AppDataSource.getRepository(User).findOne({ where: { id: grant.userId } });
  if (!user?.isActive || (user.tokenVersion ?? 0) !== grant.tokenVersion) {
    throw new InvalidTokenError("This connection is no longer valid");
  }

  const membership = await AppDataSource.getRepository(UserOrganization).findOne({
    where: { userId: user.id, organizationId: grant.organizationId, isActive: true },
    relations: { organization: true },
  });
  if (!membership) throw new InvalidTokenError("This connection is no longer valid");

  try {
    await assertSsoPolicy({ id: user.id, ssoOrganizationId: grant.ssoOrganizationId }, membership);
  } catch (error) {
    if (error instanceof TRPCError) throw new InvalidTokenError(error.message);
    throw error;
  }

  return new AuthUser(user, "jwt", {
    ssoOrganizationId: grant.ssoOrganizationId,
    organizationId: grant.organizationId,
    userOrganization: membership,
  });
}
