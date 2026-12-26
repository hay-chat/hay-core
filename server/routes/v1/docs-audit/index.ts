import { rateLimitMiddleware, RateLimits } from "@server/trpc/middleware/rate-limit";
import { t, scopedProcedure } from "@server/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import { jobRepository } from "@server/repositories/job.repository";
import { JobStatus, JobPriority } from "@server/entities/job.entity";
import { docsAuditService } from "@server/services/docs-audit.service";
import { AUDIT_LANGUAGES } from "@server/services/docs-audit.copy";
import { createLogger } from "@server/lib/logger";
import { assertOrgWithinBudget } from "@server/services/llm/org-usage-budget";

const logger = createLogger("docs-audit");

export const docsAuditRouter = t.router({
  /**
   * Start a documentation quality audit for the current organization.
   * Creates a job and runs the analysis in the background.
   *
   * `language` ("en" by default, or "pt" for Brazilian Portuguese) sets the language
   * of the result's human-readable text; it is echoed as `result.language`.
   */
  analyze: scopedProcedure(RESOURCES.DOCUMENTS, ACTIONS.UPDATE)
    .use(rateLimitMiddleware(RateLimits.MODERATE))
    .input(
      z
        .object({
          language: z.enum(AUDIT_LANGUAGES).default("en"),
        })
        .optional(),
    )
    .mutation(async ({ ctx, input }) => {
      await assertOrgWithinBudget(ctx.organizationId!);
      const organizationId = ctx.organizationId!;
      const language = input?.language ?? "en";

      // Create a job to track the audit
      const job = await jobRepository.create({
        title: "Documentation Quality Audit",
        description: "Analyzing documentation across multiple quality dimensions",
        status: JobStatus.PROCESSING,
        priority: JobPriority.NORMAL,
        organizationId,
        data: { type: "docs_audit", stage: "starting", language },
      });

      // Run audit in background
      docsAuditService.runAudit(organizationId, job.id, language).catch((error) => {
        logger.error({ jobId: job.id, organizationId, error }, "Background audit failed");
      });

      return {
        jobId: job.id,
        message: "Documentation audit started. Poll getResult for progress.",
      };
    }),

  /**
   * Get the status/results of a documentation audit job.
   */
  getResult: scopedProcedure(RESOURCES.DOCUMENTS, ACTIONS.READ)
    .input(
      z.object({
        jobId: z.string().uuid(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const organizationId = ctx.organizationId!;
      const job = await jobRepository.findByIdAndOrganization(input.jobId, organizationId);

      if (!job || job.data?.type !== "docs_audit") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Audit job not found" });
      }

      return {
        id: job.id,
        status: job.status,
        data: job.data,
        result: job.result,
      };
    }),
});
