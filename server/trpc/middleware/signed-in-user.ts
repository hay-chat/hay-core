import { t } from "@server/trpc/init";
import { TRPCError } from "@trpc/server";
import { apiKeyIdFromUserId } from "@server/lib/auth/api-token-actor";

/** Actions that must be performed by a signed-in person, never through an API token. */
export const requireSignedInUser = t.middleware(async ({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  if (ctx.user.authMethod === "apikey" || apiKeyIdFromUserId(ctx.user.id)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This action requires a signed-in user. API tokens cannot perform it.",
    });
  }
  return next();
});
