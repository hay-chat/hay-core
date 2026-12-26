import { rateLimitMiddleware, RateLimits } from "@server/trpc/middleware/rate-limit";
import { t, scopedProcedure } from "@server/trpc";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { vectorStoreService } from "@server/services/vector-store.service";
import { createLogger } from "@server/lib/logger";
import { isOrgOverBudget } from "@server/services/llm/org-usage-budget";
import { RESOURCES, ACTIONS } from "@server/types/scopes";

const logger = createLogger("embeddings");

const searchInput = z.object({
  query: z.string().min(1).max(2_000),
  limit: z.number().min(1).max(100).default(10),
});

export const embeddingsRouter = t.router({
  // Search embeddings
  search: scopedProcedure(RESOURCES.DOCUMENTS, ACTIONS.READ)
    .use(rateLimitMiddleware(RateLimits.LENIENT))
    .input(searchInput)
    .query(async ({ ctx, input }) => {
      const organizationId = ctx.organizationId;

      if (!organizationId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Organization ID is required",
        });
      }

      if (await isOrgOverBudget(organizationId)) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "AI_BUDGET_REACHED" });
      }

      try {
        // Initialize vector store if needed
        if (!vectorStoreService.initialized) {
          await vectorStoreService.initialize();
        }

        const results = await vectorStoreService.search(organizationId, input.query, input.limit);

        return {
          results,
          count: results.length,
        };
      } catch (error) {
        logger.error({ err: error }, "Error searching embeddings");
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to search embeddings",
        });
      }
    }),

  // Get statistics
  stats: scopedProcedure(RESOURCES.DOCUMENTS, ACTIONS.READ).query(async ({ ctx }) => {
    const organizationId = ctx.organizationId;

    if (!organizationId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Organization ID is required",
      });
    }

    try {
      const stats = await vectorStoreService.getStatistics(organizationId);
      return stats;
    } catch (error) {
      logger.error({ err: error }, "Error getting embedding stats");
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to get statistics",
      });
    }
  }),
});
