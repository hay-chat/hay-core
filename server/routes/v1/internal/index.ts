import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router } from "@server/trpc/init";
import { internalProcedure } from "@server/trpc/middleware/internal";
import { organizationService } from "@server/services/organization.service";
import { organizationAccessService } from "@server/services/organization-access.service";
import {
  AGENT_PAUSE_REASONS,
  SUSPENSION_REASONS,
  accessNoticeSchema,
} from "@server/types/organization-access.types";
import { resolutionLedgerService } from "@server/services/resolution-ledger.service";
import { copyWebsite } from "@server/services/website-copy.service";
import { createLogger } from "@server/lib/logger";
import { internalUsersRouter } from "./users";
import { AppDataSource } from "@server/database/data-source";
import { ApiKey } from "@server/entities/apikey.entity";
import { Organization } from "@server/entities/organization.entity";
import { UserOrganization } from "@server/entities/user-organization.entity";
import { generateApiKey, hashApiKey } from "@server/lib/auth/utils/hashing";
import { ApiTokenScope } from "@server/types/api-token-scopes";
import { auditLogService } from "@server/services/audit-log.service";

const logger = createLogger("internal");

/** Keys minted for an operator are read-only and expire. */
const OPERATOR_ACCESS_SCOPES = [
  ApiTokenScope.CONVERSATIONS_READ,
  ApiTokenScope.MESSAGES_READ,
  ApiTokenScope.CUSTOMERS_READ,
  ApiTokenScope.DOCUMENTS_READ,
  ApiTokenScope.ASSISTANT_READ,
  ApiTokenScope.PLAYBOOKS_READ,
  ApiTokenScope.ANALYTICS_READ,
  ApiTokenScope.SETTINGS_READ,
  ApiTokenScope.PRODUCTS_READ,
] as const;
const OPERATOR_ACCESS_TTL_DAYS = 90;

/**
 * Operator-only procedures (shared-secret auth, see trpc/middleware/internal.ts).
 * Core stays billing-agnostic: an external system decides *when* an organization
 * loses access and tells core through these generic endpoints.
 */

const organizationIdInput = z.object({ organizationId: z.string().uuid() });

const internalOrganizationsRouter = router({
  getAccessState: internalProcedure.input(organizationIdInput).query(async ({ input }) => {
    const state = await organizationAccessService.getAccessState(input.organizationId);
    if (!state) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
    }
    return state;
  }),

  setAccessState: internalProcedure
    .input(
      organizationIdInput.extend({
        suspension: z
          .object({
            reason: z.enum(SUSPENSION_REASONS),
            redirectUrl: z.string().url().max(2048).optional(),
          })
          .nullable(),
        // Optional so an operator that predates agent pauses keeps working (= resume).
        agentPause: z
          .object({ reason: z.enum(AGENT_PAUSE_REASONS) })
          .nullable()
          .default(null),
        notice: accessNoticeSchema.nullable(),
      }),
    )
    .mutation(async ({ input }) => {
      const state = await organizationAccessService.setAccessState(input);
      if (!state) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      return state;
    }),

  /**
   * The current billing period (end exclusive), sent by the operator on every
   * usage run. The usage page and the exclusion allowance follow it; null goes
   * back to UTC calendar months.
   */
  setBillingPeriod: internalProcedure
    .input(
      organizationIdInput.extend({
        period: z
          .object({ start: z.coerce.date(), end: z.coerce.date() })
          .refine((p) => p.end.getTime() > p.start.getTime(), {
            message: "The period must end after it starts",
          })
          .nullable(),
      }),
    )
    .mutation(async ({ input }) => {
      const state = await organizationAccessService.setBillingPeriod(input);
      if (!state) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      return state;
    }),

  /**
   * Plan limits from the operator (Lane A4). `maxSimulationsPerMonth` null
   * falls back to the core default (config/simulation-caps.ts).
   * `includedResolutions` is the plan's resolutions per billing period, shown
   * as the quota on the dashboard; left out, it is not changed.
   */
  setLimits: internalProcedure
    .input(
      organizationIdInput.extend({
        maxSimulationsPerMonth: z.number().int().min(0).max(100_000).nullable(),
        includedResolutions: z.number().int().min(0).max(10_000_000).nullable().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const limits = await organizationAccessService.setLimits(input);
      if (!limits) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      return limits;
    }),

  /**
   * For an operator that meets an organization it did not create (e.g. a Shopify
   * store connected to a workspace made before signup went through the
   * operator's onboarding): the organization's name and owner, and a fresh API
   * key with the given read scopes for the operator's own monitoring.
   */
  provisionOperatorAccess: internalProcedure
    .input(
      organizationIdInput.extend({
        keyName: z.string().min(1).max(100),
        scopes: z
          .array(z.nativeEnum(ApiTokenScope))
          .min(1)
          .max(20)
          .refine(
            (scopes) =>
              scopes.every((scope) =>
                (OPERATOR_ACCESS_SCOPES as readonly ApiTokenScope[]).includes(scope),
              ),
            {
              message: `Only these scopes are allowed: ${OPERATOR_ACCESS_SCOPES.join(", ")}`,
            },
          ),
      }),
    )
    .mutation(async ({ input }) => {
      const organization = await AppDataSource.getRepository(Organization).findOneBy({
        id: input.organizationId,
      });
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      const owner = await AppDataSource.getRepository(UserOrganization).findOne({
        where: { organizationId: input.organizationId, role: "owner" },
        relations: { user: true },
        order: { createdAt: "ASC" },
      });

      const token = generateApiKey();
      const apiKey = AppDataSource.getRepository(ApiKey).create({
        organizationId: input.organizationId,
        keyHash: await hashApiKey(token),
        name: input.keyName,
        scopes: input.scopes.map((scope) => {
          const [resource, action] = scope.split(":");
          return { resource: resource || "*", actions: action ? [action] : ["*"] };
        }),
        isActive: true,
        keyPrefix: token.slice(0, 8),
        expiresAt: new Date(Date.now() + OPERATOR_ACCESS_TTL_DAYS * 24 * 60 * 60 * 1000),
      });
      await AppDataSource.getRepository(ApiKey).save(apiKey);
      await auditLogService.record({
        organizationId: input.organizationId,
        action: "apikey.create",
        resource: "api_key",
        changes: { apiKeyId: apiKey.id, name: input.keyName, scopes: input.scopes, by: "operator" },
      });
      logger.info({ organizationId: input.organizationId }, "Operator access provisioned");

      return {
        organization: { id: organization.id, name: organization.name },
        owner: owner?.user
          ? {
              email: owner.user.email,
              firstName: owner.user.firstName ?? null,
              lastName: owner.user.lastName ?? null,
            }
          : null,
        apiToken: token,
      };
    }),

  /**
   * Start an organization off with a website another organization already imported (the
   * operator's free docs audit), instead of crawling it again. Pages arrive in the background.
   */
  copyWebsite: internalProcedure
    .input(
      organizationIdInput.extend({
        fromOrganizationId: z.string().uuid(),
        sourceId: z.string().uuid(),
        wholeSite: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      if (input.fromOrganizationId === input.organizationId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot copy onto itself" });
      }
      if (!(await organizationService.findOne(input.organizationId))) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      const copy = await copyWebsite({
        fromOrganizationId: input.fromOrganizationId,
        sourceId: input.sourceId,
        toOrganizationId: input.organizationId,
        wholeSite: input.wholeSite,
      });
      if (!copy) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No imported website to copy" });
      }
      logger.info(
        { orgId: input.organizationId, fromOrgId: input.fromOrganizationId, pages: copy.pages },
        "Copying a website into an organization",
      );
      return { sourceId: copy.source.id, pages: copy.pages };
    }),

  delete: internalProcedure.input(organizationIdInput).mutation(async ({ input }) => {
    const organization = await organizationService.findOne(input.organizationId);
    if (!organization) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
    }

    await organizationService.deleteWithData(organization, { source: "operator" });
    logger.warn({ orgId: organization.id }, "Organization deleted by operator");

    return { success: true };
  }),
});

/**
 * Exclusions over the self-serve allowance wait for Hay.chat staff (Lane A3).
 * Staff work from the operator's admin UI; core only sees the shared secret,
 * so the operator passes the staff login as `reviewer` for the audit trail.
 */
const internalResolutionsRouter = router({
  listPendingExclusions: internalProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
    )
    .query(({ input }) => resolutionLedgerService.listPendingExclusions(input)),

  reviewExclusion: internalProcedure
    .input(
      organizationIdInput.extend({
        outcomeId: z.string().uuid(),
        decision: z.enum(["approve", "deny"]),
        reviewer: z.string().trim().min(1).max(255),
        note: z.string().trim().max(1000).optional(),
      }),
    )
    .mutation(({ input }) => resolutionLedgerService.reviewExclusion(input)),
});

export const internalRouter = router({
  organizations: internalOrganizationsRouter,
  resolutions: internalResolutionsRouter,
  users: internalUsersRouter,
});
