import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { t, authenticatedProcedure } from "@server/trpc";
import type { Context } from "@server/trpc/context";
import { auditLogService } from "@server/services/audit-log.service";
import {
  approveConsentRequest,
  denyConsentRequest,
  describeConsentRequest,
  listConnections,
  mcpResourceUrl,
  revokeConnection,
  MCP_SCOPES,
} from "@server/services/mcp-oauth.service";

/**
 * What the dashboard needs for the MCP server: the consent page an application
 * sends a person to, and the list of applications they have connected to the
 * current organization.
 *
 * A connection acts as a person, so only a signed-in person can approve one;
 * API tokens cannot.
 */

const requestInput = z.object({ request: z.string().min(1).max(200) });

const EXPIRED_REQUEST = new TRPCError({
  code: "NOT_FOUND",
  message: "This connection request has expired. Start again from the application.",
});

function requirePerson(ctx: Context): void {
  if (ctx.user?.authMethod !== "jwt") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only a signed-in person can do this" });
  }
}

export const mcpConnectionsRouter = t.router({
  /** The address people paste into Claude or another MCP client. */
  serverUrl: authenticatedProcedure.query(() => ({ url: mcpResourceUrl() })),

  consentRequest: authenticatedProcedure.input(requestInput).query(async ({ ctx, input }) => {
    requirePerson(ctx);
    const request = await describeConsentRequest(input.request);
    if (!request) throw EXPIRED_REQUEST;
    return {
      clientName: request.clientName,
      redirectHost: request.redirectHost,
      requestsWrite: request.scopes.includes(MCP_SCOPES.WRITE),
    };
  }),

  approve: authenticatedProcedure
    .input(requestInput.extend({ allowWrite: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      requirePerson(ctx);
      const redirectUrl = await approveConsentRequest(
        input.request,
        {
          userId: ctx.user!.id,
          organizationId: ctx.organizationId!,
          ssoOrganizationId: ctx.user!.ssoOrganizationId,
        },
        { allowWrite: input.allowWrite },
      );
      if (!redirectUrl) throw EXPIRED_REQUEST;

      await auditLogService.record({
        userId: ctx.user!.id,
        organizationId: ctx.organizationId,
        action: "mcp.connection.create",
        resource: "mcp_connection",
        changes: { redirectHost: new URL(redirectUrl).host, allowWrite: input.allowWrite },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });
      return { redirectUrl };
    }),

  deny: authenticatedProcedure.input(requestInput).mutation(async ({ ctx, input }) => {
    requirePerson(ctx);
    const redirectUrl = await denyConsentRequest(input.request);
    if (!redirectUrl) throw EXPIRED_REQUEST;
    return { redirectUrl };
  }),

  list: authenticatedProcedure.query(({ ctx }) =>
    listConnections(ctx.user!.id, ctx.organizationId!),
  ),

  revoke: authenticatedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const revoked = await revokeConnection(input.id, ctx.user!.id, ctx.organizationId!);
      if (!revoked) throw new TRPCError({ code: "NOT_FOUND", message: "Connection not found" });

      await auditLogService.record({
        userId: ctx.user!.id,
        organizationId: ctx.organizationId,
        action: "mcp.connection.revoke",
        resource: "mcp_connection",
        changes: { connectionId: input.id },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });
      return { success: true };
    }),
});
