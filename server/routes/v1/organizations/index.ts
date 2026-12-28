import { rateLimitMiddleware, RateLimits } from "@server/trpc/middleware/rate-limit";
import { t, authenticatedProcedure, scopedProcedure } from "@server/trpc";
import { enableDefaultPlugins } from "@server/services/default-plugins.service";
import { z } from "zod";
import { organizationService } from "@server/services/organization.service";
import {
  organizationAccessService,
  toAccessState,
} from "@server/services/organization-access.service";
import { TRPCError } from "@trpc/server";
import { LANGUAGE_CODES } from "@server/types/language.types";
import {
  DateFormat,
  TimeFormat,
  Timezone,
  DEFAULT_CONFIDENCE_GUARDRAIL_CONFIG,
  resolveActionApprovalConfig,
  APPROVAL_CATEGORIES,
  DEFAULT_NEW_ORG_RETENTION_DAYS,
  type OrganizationSettings,
  resolveMediaSettings,
  resolveChannelAiMode,
  CHANNEL_AI_MODES,
  type ChannelAiMode,
} from "@server/types/organization-settings.types";
import type { DeepPartial, EntityManager } from "typeorm";
import { AppDataSource } from "@server/database/data-source";
import { ApiKey } from "@server/entities/apikey.entity";
import { Organization } from "@server/entities/organization.entity";
import { llmProviderFactory } from "@server/services/llm/llm-provider.factory";
import { encryptValue } from "@server/lib/auth/utils/encryption";
import type { OrgLlmConfig } from "@server/services/llm/provider.types";
import {
  assertOrgChatEndpoint,
  OrgChatEndpointError,
} from "@server/services/llm/org-chat-endpoint";
import { SsrfBlockedError, validateUrlForSSRF } from "@server/utils/ssrf";
import {
  AI_REGIONS,
  describeAiProvider,
  describeVisionProvider,
  isEuRegionConfigured,
  regionFromSettings,
} from "@server/services/llm/ai-region";
import {
  AI_LABEL_MAX_LENGTH,
  customAiLabel,
  isEuOrganization,
} from "@server/services/ai-disclosure";
import { assistantRouter } from "./assistant";
import {
  CHAT_MODEL_CATALOG,
  EMBEDDING_MODEL_CATALOG,
  DEFAULT_TIER_MAP,
} from "@server/services/llm/model-catalog";
import { MANAGED_CHAT_MODELS, PROVIDER_TIER_DEFAULTS } from "@server/services/llm/tier-maps";
import { UserOrganization } from "@server/entities/user-organization.entity";
import { User } from "@server/entities/user.entity";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import {
  assertCanGrantMembership,
  revokeApiTokensIfNotAllowed,
} from "@server/lib/auth/membership-grants";
import {
  loosensActionApproval,
  moneyApprovalSwitchedOff,
  SWITCH_OFF_CONFIRMATION,
} from "@server/services/core/action-policy";
import { auditLogService } from "@server/services/audit-log.service";
import { mfaService, organizationRequiresMfa } from "@server/services/mfa.service";
import { requireMfaStepUp } from "@server/trpc/middleware/mfa";
import { requireSignedInUser } from "@server/trpc/middleware/signed-in-user";
import { apiKeyIdFromUserId } from "@server/lib/auth/api-token-actor";
import { handleUpload } from "@server/lib/upload-helper";
import { StorageService } from "@server/services/storage.service";
import { createLogger } from "@server/lib/logger";
import { notifyOperator } from "@server/services/operator-events.service";
import {
  ConfidenceGuardrailService,
  ESCALATION_OFF_CONFIRMATION,
  confidenceGuardrailLoosening,
} from "@server/services/core/confidence-guardrail.service";
import { escapeLike } from "@server/lib/sql-like";
import { config } from "@server/config/env";
import {
  INACTIVITY_MINUTES_LIMITS,
  MAX_CLOSE_MINUTES,
  WEB_INACTIVITY,
  orgCloseMinutes,
  resolveInactivityThresholds,
} from "@server/lib/inactivity-timing";

const logger = createLogger("organizations");

/**
 * Count the active owners and lock their rows until the transaction ends, so
 * concurrent demotions and removals are counted one after the other.
 */
async function countOwnersLocked(manager: EntityManager, organizationId: string): Promise<number> {
  const owners: unknown[] = await manager.query(
    `SELECT id FROM user_organizations
      WHERE organization_id = $1 AND role = 'owner' AND is_active = true
      ORDER BY id
      FOR UPDATE`,
    [organizationId],
  );
  return owners.length;
}

/** Audit row for a change to the organization's security or AI settings. */
async function recordSettingChange(
  ctx: {
    user?: { id: string } | null;
    organizationId?: string | null;
    ipAddress?: string;
    userAgent?: string;
  },
  changes: Record<string, unknown>,
): Promise<void> {
  await auditLogService.record({
    userId: ctx.user?.id,
    organizationId: ctx.organizationId!,
    action: "security.setting.change",
    resource: "organization",
    changes,
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });
}

const confidenceGuardrailSchema = z.object({
  highThreshold: z.number().min(0).max(1).optional(),
  mediumThreshold: z.number().min(0).max(1).optional(),
  enableRecheck: z.boolean().optional(),
  enableEscalation: z.boolean().optional(),
  fallbackMessage: z.string().optional(),
  recheckConfig: z
    .object({
      maxDocuments: z.number().int().min(1).max(50).optional(),
      similarityThreshold: z.number().min(0).max(1).optional(),
    })
    .optional(),
  /** Required when the change switches human escalation off (typed confirm). */
  confirmSwitchOff: z.literal(ESCALATION_OFF_CONFIRMATION).optional(),
});

const tierModelId = z.string().min(1).max(128);
const tierModelSchema = z.object({
  easy: tierModelId,
  medium: tierModelId,
  hard: tierModelId,
});

const updateLlmConfigSchema = z.object({
  chat: z.object({
    provider: z.enum(["openai-compatible", "anthropic", "gemini"]),
    vendor: z.enum(["openai", "mistral", "grok", "custom", "custom-tools"]).optional(),
    baseUrl: z.union([z.string().url(), z.literal("")]).optional(),
    // Plaintext key, only sent when the user enters/changes it; encrypted server-side.
    apiKey: z.string().optional(),
    // Explicitly drop the stored BYO key (revert to managed/env key).
    clearApiKey: z.boolean().optional(),
    tiers: tierModelSchema,
  }),
  embedding: z.object({ model: z.enum(EMBEDDING_MODEL_CATALOG as [string, ...string[]]) }),
});

/** D4-4 / D4-9: which AI write actions wait and who approves. Expiry stays at 48 h. */
const actionApprovalSchema = z
  .object({
    moneyMovesNeedApproval: z.boolean(),
    thresholdAmount: z.number().min(0).max(1_000_000),
    approverRoles: z.array(z.enum(["admin", "contributor", "member"])).max(3),
    categories: z.partialRecord(z.enum(APPROVAL_CATEGORIES), z.boolean()),
    customerConfirmation: z.boolean(),
    /** Required when the change switches approval off for a money move (typed confirm). */
    confirmSwitchOff: z.literal(SWITCH_OFF_CONFIRMATION),
  })
  .partial();

// A channel id ("web" or a channel plugin's manifest `channel`), never a plugin id.
const channelIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/i);

/** "shop.com" → "https://shop.com"; empty clears it. */
const websiteSchema = z
  .string()
  .trim()
  .max(255)
  .transform((value, ctx) => {
    if (!value) return null;
    const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    try {
      const url = new URL(withScheme);
      if (!url.hostname.includes(".")) throw new Error("no domain");
      return url.origin + url.pathname.replace(/\/+$/, "");
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Enter a website address like shop.com",
      });
      return z.NEVER;
    }
  });

const updateSettingsSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  about: z.string().max(10000).optional(),
  website: websiteSchema.nullable().optional(),
  defaultLanguage: z.enum(LANGUAGE_CODES).optional(),
  dateFormat: z.nativeEnum(DateFormat).optional(),
  timeFormat: z.nativeEnum(TimeFormat).optional(),
  timezone: z.nativeEnum(Timezone).optional(),
  testModeDefault: z.boolean().optional(),
  confidenceGuardrail: confidenceGuardrailSchema.optional(),
  retentionDays: z.number().int().min(1).max(3650).nullable().optional(), // Data retention in days (null = disabled)
  actionApproval: actionApprovalSchema.optional(),
});

export const organizationsRouter = t.router({
  assistant: assistantRouter,

  // ============================================================================
  // ORGANIZATION CREATION
  // ============================================================================

  /**
   * Create a new organization and add the current user as owner
   * Requires: authenticated user
   */
  create: authenticatedProcedure
    .use(rateLimitMiddleware(RateLimits.STRICT))
    .input(
      z.object({
        name: z.string().min(1).max(100),
        slug: z.string().min(1).max(100).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { name, slug: customSlug } = input;

      // Use transaction for atomicity
      return await AppDataSource.transaction(async (manager) => {
        const organizationRepository = manager.getRepository(Organization);
        const userOrgRepository = manager.getRepository(UserOrganization);

        // Generate or validate slug
        let orgSlug: string;
        if (customSlug) {
          // User provided a custom slug, check if it's available
          const existingOrg = await organizationService.findBySlug(customSlug);
          if (existingOrg) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Organization slug already exists",
            });
          }
          orgSlug = customSlug;
        } else {
          // Generate a unique slug automatically
          orgSlug = await organizationService.generateUniqueSlug(name);
        }

        // Double-check slug doesn't exist within transaction to prevent race condition
        const existingOrgInTransaction = await organizationRepository.findOne({
          where: { slug: orgSlug },
        });
        if (existingOrgInTransaction) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Organization with this slug already exists. Please try again.",
          });
        }

        // Create the organization
        const organization = organizationRepository.create({
          name,
          slug: orgSlug,
          isActive: true,
          limits: {
            maxUsers: 5,
            maxDocuments: 100,
            maxApiKeys: 10,
            maxJobs: 50,
            maxStorageGb: 1,
          },
          settings: { retentionDays: DEFAULT_NEW_ORG_RETENTION_DAYS },
        });

        await organizationRepository.save(organization);

        // Add the current user as owner
        const userOrg = userOrgRepository.create({
          userId: ctx.user!.id,
          organizationId: organization.id,
          role: "owner",
          isActive: true,
          joinedAt: new Date(),
        });

        await userOrgRepository.save(userOrg);

        return {
          success: true,
          message: "Organization created successfully",
          data: {
            id: organization.id,
            name: organization.name,
            slug: organization.slug,
            role: userOrg.role,
            permissions: userOrg.permissions,
          },
        };
      }).then(async (result) => {
        // Log audit event after transaction completes
        // This ensures the organization exists in the database before creating the audit log
        try {
          await auditLogService.logOrganizationCreated(ctx.user!.id, result.data.id, {
            name: result.data.name,
            slug: result.data.slug,
          });
        } catch (error) {
          logger.error({ err: error }, "Failed to create audit log");
        }
        void enableDefaultPlugins(result.data.id);
        return result;
      });
    }),

  // ============================================================================
  // ORGANIZATION SETTINGS
  // ============================================================================

  getSettings: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.READ).query(
    async ({ ctx }) => {
      const organization = await organizationService.findOneWithUrls(ctx.organizationId!);

      if (!organization) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Organization not found",
        });
      }

      // Merge confidence guardrail settings with defaults
      const confidenceGuardrail = organization.settings?.confidenceGuardrail
        ? {
            ...DEFAULT_CONFIDENCE_GUARDRAIL_CONFIG,
            ...organization.settings.confidenceGuardrail,
            // Explicitly ensure boolean values default to true if null/undefined
            enableRecheck: organization.settings.confidenceGuardrail.enableRecheck ?? true,
            enableEscalation: organization.settings.confidenceGuardrail.enableEscalation ?? true,
          }
        : DEFAULT_CONFIDENCE_GUARDRAIL_CONFIG;

      return {
        name: organization.name,
        about: organization.about || "",
        website: organization.website || "",
        defaultLanguage: organization.defaultLanguage,
        dateFormat: organization.dateFormat,
        timeFormat: organization.timeFormat,
        timezone: organization.timezone,
        testModeDefault: organization.settings?.testModeDefault || false,
        logoUrl: organization.logoUrl || null,
        confidenceGuardrail,
        retentionDays: organization.settings?.retentionDays ?? null,
        actionApproval: resolveActionApprovalConfig(organization.settings),
        mfaRequired: organizationRequiresMfa(organization),
      };
    },
  ),

  /**
   * Require two-factor authentication for every member. Members who have not
   * enrolled are sent to enrol at their next login. Only the owner may lift it.
   */
  setMfaRequired: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .use(requireMfaStepUp)
    .input(z.object({ required: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.user.authMethod !== "jwt") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This action requires a signed-in user",
        });
      }
      if (!input.required && ctx.user.getRole() !== "owner") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only the organization owner can stop requiring two-factor authentication",
        });
      }

      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }

      await organizationService.patchSettings(ctx.organizationId!, {
        mfaRequired: input.required,
      });
      await recordSettingChange(ctx, { mfaRequired: input.required });
      return { success: true, mfaRequired: input.required };
    }),

  // Static model presets + default tier maps for the settings UI (single source of
  // truth lives in services/llm/model-catalog.ts).
  getModelCatalog: authenticatedProcedure.query(() => ({
    chatModels: CHAT_MODEL_CATALOG,
    embeddingModels: EMBEDDING_MODEL_CATALOG,
    defaultTiers: DEFAULT_TIER_MAP,
    // What an organization without its own key can choose, and its starting tiers.
    managedChatModels: [...MANAGED_CHAT_MODELS],
    managedTiers: PROVIDER_TIER_DEFAULTS["openai-compatible"],
  })),

  // Read the org's LLM provider config. The encrypted BYO key is never returned —
  // only whether one is set.
  getLlmConfig: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.READ).query(
    async ({ ctx }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      const llm = organization.settings?.llm;
      if (!llm) return null;
      const { apiKeyEncrypted, ...chat } = llm.chat;
      return { chat: { ...chat, hasApiKey: !!apiKeyEncrypted }, embedding: llm.embedding };
    },
  ),

  // Write the org's LLM provider config. A new plaintext key is encrypted here;
  // an omitted key preserves the existing one; clearApiKey reverts to the managed key.
  updateLlmConfig: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .use(requireSignedInUser)
    .use(requireMfaStepUp)
    .input(updateLlmConfigSchema)
    .mutation(async ({ ctx, input }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }

      // EU-only orgs always run on the managed EU endpoint; a custom provider would
      // be ignored, so refuse to save one rather than pretend it applies.
      if (regionFromSettings(organization.settings) === "eu") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Turn off EU-only AI processing before changing the AI provider",
        });
      }

      const existing = organization.settings?.llm;
      const baseUrl = input.chat.baseUrl || undefined;
      const newApiKey = input.chat.apiKey?.trim();
      let apiKeyEncrypted = existing?.chat.apiKeyEncrypted;
      if (newApiKey) {
        apiKeyEncrypted = encryptValue(newApiKey);
      } else if (input.chat.clearApiKey) {
        apiKeyEncrypted = undefined;
      }

      // A stored key is only ever sent to the host it was entered for.
      if (baseUrl && apiKeyEncrypted && !newApiKey && baseUrl !== existing?.chat.baseUrl) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Enter the API key again to use it with a new base URL",
        });
      }

      try {
        assertOrgChatEndpoint({
          provider: input.chat.provider,
          baseUrl,
          hasOwnKey: !!apiKeyEncrypted,
        });
        if (baseUrl) await validateUrlForSSRF(baseUrl);
      } catch (error) {
        if (error instanceof OrgChatEndpointError) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
        }
        if (error instanceof SsrfBlockedError) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "The base URL must be a public internet address",
          });
        }
        throw error;
      }

      // The included key only serves the models the operator runs.
      if (
        !apiKeyEncrypted &&
        Object.values(input.chat.tiers).some((model) => !MANAGED_CHAT_MODELS.has(model))
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Choose one of the included models, or add your own API key to use another model",
        });
      }

      const llm: OrgLlmConfig = {
        chat: {
          provider: input.chat.provider,
          vendor: input.chat.provider === "openai-compatible" ? input.chat.vendor : undefined,
          baseUrl,
          apiKeyEncrypted,
          tiers: input.chat.tiers,
        },
        embedding: { provider: "openai-compatible", model: input.embedding.model },
      };

      await organizationService.patchSettings(ctx.organizationId!, { llm });
      llmProviderFactory.invalidate(ctx.organizationId!);
      // The key itself is never recorded, nor anything a URL may carry beside the address.
      const endpoint = baseUrl ? new URL(baseUrl) : undefined;
      await recordSettingChange(ctx, {
        llm: {
          provider: llm.chat.provider,
          vendor: llm.chat.vendor,
          baseUrl: endpoint && `${endpoint.origin}${endpoint.pathname}`,
          tiers: llm.chat.tiers,
          embeddingModel: llm.embedding.model,
          apiKey: newApiKey ? "changed" : input.chat.clearApiKey ? "cleared" : "unchanged",
        },
      });

      return { success: true };
    }),

  // Where the org's AI calls are processed, and whether the EU endpoint is
  // configured on this deployment (the UI only offers EU when it is).
  getAiRegion: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.READ).query(
    async ({ ctx }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      return {
        region: regionFromSettings(organization.settings),
        euAvailable: isEuRegionConfigured(),
        hasCustomProvider: !!organization.settings?.llm,
        provider: describeAiProvider(organization.settings),
        visionProvider: describeVisionProvider(),
      };
    },
  ),

  // Opt the org in or out of EU-only AI processing. Turning EU on is refused while
  // the EU endpoint is not configured, so an org is never marked EU-only without
  // an EU endpoint behind it.
  updateAiRegion: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .use(requireSignedInUser)
    .input(z.object({ region: z.enum(AI_REGIONS) }))
    .mutation(async ({ ctx, input }) => {
      if (input.region === "eu" && !isEuRegionConfigured()) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "EU AI processing is not available on this deployment",
        });
      }
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }

      await organizationService.patchSettings(ctx.organizationId!, { aiRegion: input.region });
      llmProviderFactory.invalidate(ctx.organizationId!);
      await recordSettingChange(ctx, {
        aiRegion: { from: regionFromSettings(organization.settings), to: input.region },
      });
      logger.info(
        { organizationId: ctx.organizationId, userId: ctx.user?.id, region: input.region },
        "AI processing region changed",
      );

      return { success: true, region: input.region };
    }),

  // The owner's "Pause AI everywhere" (D11-9), plus whether the operator paused
  // the AI too (usage_limit), so Home can say why the AI is quiet.
  getAiPause: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.READ).query(
    async ({ ctx }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      let pausedBy: { id: string; name: string } | null = null;
      if (organization.aiPausedByUserId) {
        const user = await AppDataSource.getRepository(User).findOne({
          where: { id: organization.aiPausedByUserId },
          select: { id: true, firstName: true, lastName: true, email: true },
        });
        if (user) {
          const name = [user.firstName, user.lastName].filter(Boolean).join(" ");
          pausedBy = { id: user.id, name: name || user.email };
        }
      }
      return {
        pausedAt: organization.aiPausedAt ?? null,
        pausedBy,
        operatorPaused: !!organization.agentPausedAt,
      };
    },
  ),

  setAiPause: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .input(z.object({ paused: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const state = await organizationAccessService.setOwnerAiPause({
        organizationId: ctx.organizationId!,
        userId: ctx.user!.id,
        paused: input.paused,
      });
      if (!state) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      return { pausedAt: state.aiPausedAt };
    }),

  // AI label on AI replies (D14-6): widget badge + first-reply line on other channels.
  getAiDisclosure: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.READ).query(
    async ({ ctx }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      const locked = isEuOrganization(organization);
      return {
        label: customAiLabel(organization.settings),
        // EU orgs always show the label, whatever was saved before.
        hiddenChannels: locked ? [] : (organization.settings?.aiDisclosure?.hiddenChannels ?? []),
        locked,
        // Channels not on "on": "drafts" (D14-7) or "off" (D7-14). Missing = "on".
        channelAiModes: Object.fromEntries(
          Object.keys(organization.settings?.channelAiModes ?? {})
            .map((channel) => [channel, resolveChannelAiMode(organization.settings, channel)])
            .filter(([, mode]) => mode !== "on"),
        ) as Record<string, ChannelAiMode>,
      };
    },
  ),

  // Rename the label or hide it on some channels. EU orgs may rename it but not
  // hide it (EU AI Act art. 50; Roger's D14 answer 5). channelAiModes sets each
  // channel to "on", "drafts" (AI replies queue for approval, D14 answer 6) or
  // "off" (the AI does not answer there, D7-14). It replaces the whole map.
  updateAiDisclosure: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .input(
      z.object({
        label: z.string().trim().max(AI_LABEL_MAX_LENGTH).nullable().optional(),
        hiddenChannels: z.array(channelIdSchema).max(50).optional(),
        channelAiModes: z
          .record(channelIdSchema, z.enum(CHANNEL_AI_MODES))
          .refine((modes) => Object.keys(modes).length <= 50, "Too many channels")
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      if (input.hiddenChannels?.length && isEuOrganization(organization)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "The AI label cannot be hidden for organizations serving the EU",
        });
      }

      const current = organization.settings?.aiDisclosure ?? {};
      const aiDisclosure = {
        ...current,
        ...(input.label !== undefined ? { label: input.label || null } : {}),
        ...(input.hiddenChannels !== undefined
          ? { hiddenChannels: [...new Set(input.hiddenChannels)] }
          : {}),
      };
      // "on" is not stored; a channel missing from the map sends automatically.
      const channelAiModes =
        input.channelAiModes &&
        Object.fromEntries(
          Object.entries(input.channelAiModes).filter(([, mode]) => mode !== "on"),
        );
      await organizationService.patchSettings(ctx.organizationId!, {
        aiDisclosure,
        ...(channelAiModes && { channelAiModes }),
      });
      await recordSettingChange(ctx, {
        hiddenChannels: aiDisclosure.hiddenChannels,
        channelAiModes: channelAiModes ?? organization.settings?.channelAiModes,
      });
      return { success: true };
    }),

  // How long a silent conversation stays open, per channel (max 3 days).
  // defaults: each channel's own close time (Web Chat plus enabled channel
  // plugins); closeMinutes: the channels this organization changed.
  getConversationCloseTimes: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.READ).query(
    async ({ ctx }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      const { pluginInstanceRepository } =
        await import("@server/repositories/plugin-instance.repository");
      const { pluginManagerService } = await import("@server/services/plugin-manager.service");
      const defaults: Record<string, number> = { web: WEB_INACTIVITY.closeMinutes };
      for (const instance of await pluginInstanceRepository.findEnabledByOrganization(
        ctx.organizationId!,
      )) {
        const pluginId = instance.plugin?.pluginId;
        const channel = instance.plugin?.manifest?.channel;
        if (!pluginId || !channel || defaults[channel] !== undefined) continue;
        defaults[channel] =
          resolveInactivityThresholds(
            pluginManagerService.getChannelInactivity(pluginId),
            config.conversation.inactivityInterval,
          ).closeMs / 60_000;
      }
      const closeMinutes = Object.fromEntries(
        Object.keys(organization.settings?.conversationCloseMinutes ?? {})
          .map((channel) => [channel, orgCloseMinutes(organization.settings, channel)] as const)
          .filter((entry): entry is readonly [string, number] => entry[1] !== undefined),
      );
      return { defaults, closeMinutes, maxMinutes: MAX_CLOSE_MINUTES };
    },
  ),

  // Replaces the whole map; a channel left out goes back to its default.
  updateConversationCloseTimes: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .input(
      z.object({
        closeMinutes: z
          .record(
            channelIdSchema,
            z.number().int().min(INACTIVITY_MINUTES_LIMITS.min).max(MAX_CLOSE_MINUTES),
          )
          .refine((map) => Object.keys(map).length <= 50, "Too many channels"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      await organizationService.patchSettings(ctx.organizationId!, {
        conversationCloseMinutes: input.closeMinutes,
      });
      await recordSettingChange(ctx, { conversationCloseMinutes: input.closeMinutes });
      return { success: true };
    }),

  // Customer photos and PDFs (D8-11): whether the AI reads them.
  getMediaSettings: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.READ).query(
    async ({ ctx }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      return resolveMediaSettings(organization.settings);
    },
  ),

  updateMediaSettings: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .input(
      z.object({
        readImages: z.boolean().optional(),
        allowIdDocuments: z.boolean().optional(),
        // D8-15: where complete product-problem cases are emailed; null turns it off.
        caseEmail: z.string().trim().email().max(254).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);
      if (!organization) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }
      const media = { ...(organization.settings?.media ?? {}) };
      if (input.readImages !== undefined) media.readImages = input.readImages;
      // Letting the AI read ID documents is the owner's call (D8-12). Cards are never readable.
      if (
        input.allowIdDocuments !== undefined &&
        input.allowIdDocuments !== media.allowIdDocuments
      ) {
        if (input.allowIdDocuments && ctx.user?.getRole() !== "owner") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Only the organization owner can let the AI read ID documents",
          });
        }
        media.allowIdDocuments = input.allowIdDocuments;
      }
      if (input.caseEmail !== undefined) media.caseEmail = input.caseEmail || null;
      await organizationService.patchSettings(ctx.organizationId!, { media });
      await recordSettingChange(ctx, {
        media: {
          readImages: media.readImages,
          allowIdDocuments: media.allowIdDocuments,
          caseEmail: media.caseEmail ? "set" : null,
        },
      });
      return resolveMediaSettings({ media });
    }),

  updateSettings: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .input(updateSettingsSchema)
    .mutation(async ({ ctx, input }) => {
      const organization = await organizationService.findOne(ctx.organizationId!);

      if (!organization) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Organization not found",
        });
      }

      // Extract settings fields from input as they go into the settings JSONB field
      const {
        testModeDefault,
        confidenceGuardrail: confidenceInput,
        retentionDays,
        actionApproval: approvalInput,
        ...topLevelFields
      } = input;
      const { confirmSwitchOff, ...actionApproval } = approvalInput ?? {};
      const approvalChanged = approvalInput !== undefined;

      // Retention permanently removes older customer data, so shortening it (or
      // setting it where none was set) is for the signed-in owner, with step-up.
      const currentRetention = organization.settings?.retentionDays ?? null;
      const shortensRetention =
        retentionDays !== undefined &&
        retentionDays !== null &&
        (currentRetention === null || retentionDays < currentRetention);
      if (shortensRetention) {
        if (ctx.user.authMethod !== "jwt") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This action requires a signed-in user",
          });
        }
        if (ctx.user.getRole() !== "owner") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Only the organization owner can shorten data retention",
          });
        }
      }

      // Only the owner may loosen approval: turn it off (master switch, a
      // category, or the shopper confirmation), raise the amount that needs
      // approval (a huge threshold is approval switched off), or change who
      // approves. Tightening (turning approval on, lowering the amount) is fine
      // for admins.
      if (
        approvalChanged &&
        loosensActionApproval(resolveActionApprovalConfig(organization.settings), actionApproval) &&
        ctx.user?.getRole() !== "owner"
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only the organization owner can loosen action approval or change who approves",
        });
      }

      // Switching approval off for a money move needs the typed confirm, in
      // the API as well as the dashboard dialog.
      if (
        approvalChanged &&
        !confirmSwitchOff &&
        moneyApprovalSwitchedOff(resolveActionApprovalConfig(organization.settings), actionApproval)
          .length > 0
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Switching approval off for money moves needs the typed confirmation",
        });
      }

      // Weakening the fact-grounding guardrail is owner-only like loosening
      // approval, and switching escalation off needs the typed confirm.
      const { confirmSwitchOff: confirmEscalationOff, ...confidenceGuardrail } =
        confidenceInput ?? {};
      const confidenceLoosening = confidenceGuardrailLoosening(
        ConfidenceGuardrailService.mergeConfig(organization.settings as Record<string, unknown>),
        confidenceGuardrail,
      );
      if (confidenceLoosening.loosened && ctx.user?.getRole() !== "owner") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only the organization owner can switch escalation off or lower the threshold",
        });
      }
      if (confidenceLoosening.escalationOff && !confirmEscalationOff) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Switching human escalation off needs the typed confirmation",
        });
      }

      if (shortensRetention) {
        await mfaService.assertStepUp(ctx.user);
      }

      // Only the settings keys this request changes.
      const settingsPatch: DeepPartial<OrganizationSettings> = {};

      if (testModeDefault !== undefined) {
        settingsPatch.testModeDefault = testModeDefault;
      }

      if (confidenceInput !== undefined) {
        settingsPatch.confidenceGuardrail = {
          ...(organization.settings?.confidenceGuardrail || {}),
          ...confidenceGuardrail,
        };
      }

      if (retentionDays !== undefined) {
        settingsPatch.retentionDays = retentionDays;
      }

      if (approvalChanged) {
        const currentApproval = organization.settings?.actionApproval || {};
        settingsPatch.actionApproval = {
          ...currentApproval,
          ...actionApproval,
          ...(actionApproval.categories && {
            categories: { ...(currentApproval.categories || {}), ...actionApproval.categories },
          }),
        };
      }

      if (Object.keys(topLevelFields).length > 0) {
        await organizationService.update(ctx.organizationId!, topLevelFields);
      }

      if (Object.keys(settingsPatch).length > 0) {
        await organizationService.patchSettings(ctx.organizationId!, settingsPatch);
      }

      const { retentionDays: _retention, ...securityChanges } = settingsPatch;
      const auditChanges = {
        ...securityChanges,
        ...(retentionDays !== undefined &&
          retentionDays !== currentRetention && {
            retentionDays: { from: currentRetention, to: retentionDays },
          }),
      };
      if (Object.keys(auditChanges).length > 0) {
        await recordSettingChange(ctx, auditChanges);
      }

      const updatedOrg = await organizationService.findOne(ctx.organizationId!);
      if (!updatedOrg) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }

      // A new website means a new page index for find_page_url and the link check.
      if (input.website !== undefined && input.website !== (organization.website ?? null)) {
        const organizationId = ctx.organizationId!;
        void import("@server/services/site-index.service").then(({ siteIndexService }) =>
          siteIndexService
            .sync(organizationId)
            .catch((error) =>
              logger.error(
                { error, organizationId },
                "Site index sync after a website change failed",
              ),
            ),
        );
        // The webchat logo and brand colour follow the site (unless set by hand).
        if (input.website) {
          const website = input.website;
          void import("@server/services/branding-import/branding-import.service").then(
            ({ brandingImportService }) =>
              brandingImportService.startImport(organizationId, website),
          );
        }
      }

      // Drop any cached LLM provider bundle so settings changes take effect immediately.
      llmProviderFactory.invalidate(ctx.organizationId!);

      return {
        success: true,
        message: "Settings updated successfully",
        data: {
          name: updatedOrg.name,
          about: updatedOrg.about,
          website: updatedOrg.website || "",
          defaultLanguage: updatedOrg.defaultLanguage,
          dateFormat: updatedOrg.dateFormat,
          timeFormat: updatedOrg.timeFormat,
          timezone: updatedOrg.timezone,
          testModeDefault: updatedOrg.settings?.testModeDefault || false,
          confidenceGuardrail: updatedOrg.settings?.confidenceGuardrail,
          actionApproval: resolveActionApprovalConfig(updatedOrg.settings),
        },
      };
    }),

  // ============================================================================
  // ORGANIZATION MEMBER MANAGEMENT
  // ============================================================================

  /**
   * List all members of the organization with pagination and search
   * Requires: organization_members:read scope
   */
  listMembers: scopedProcedure(RESOURCES.ORGANIZATION_MEMBERS, ACTIONS.READ)
    .input(
      z
        .object({
          pagination: z
            .object({
              page: z.number().min(1).default(1),
              limit: z.number().min(1).max(100).default(20),
            })
            .optional(),
          search: z.string().optional(),
          role: z.enum(["owner", "admin", "contributor", "member", "viewer"]).optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID required",
        });
      }

      const userOrgRepository = AppDataSource.getRepository(UserOrganization);

      // Build query
      const queryBuilder = userOrgRepository
        .createQueryBuilder("userOrg")
        .leftJoinAndSelect("userOrg.user", "user")
        .where("userOrg.organizationId = :organizationId", {
          organizationId: ctx.organizationId,
        });

      // Apply search filter
      if (input?.search) {
        queryBuilder.andWhere(
          "(LOWER(user.email) LIKE :search OR LOWER(user.firstName) LIKE :search OR LOWER(user.lastName) LIKE :search)",
          { search: `%${escapeLike(input.search.toLowerCase())}%` },
        );
      }

      // Apply role filter
      if (input?.role) {
        queryBuilder.andWhere("userOrg.role = :role", { role: input.role });
      }

      // Get total count
      const total = await queryBuilder.getCount();

      // Apply pagination
      const page = input?.pagination?.page || 1;
      const limit = input?.pagination?.limit || 20;
      const offset = (page - 1) * limit;

      queryBuilder.orderBy("userOrg.createdAt", "ASC").skip(offset).take(limit);

      const members = await queryBuilder.getMany();

      const items = members.map((userOrg) => ({
        id: userOrg.id,
        userId: userOrg.userId,
        email: userOrg.user.email,
        firstName: userOrg.user.firstName,
        lastName: userOrg.user.lastName,
        avatarUrl: userOrg.user.avatarUrl,
        role: userOrg.role,
        permissions: userOrg.permissions,
        isActive: userOrg.isActive,
        joinedAt: userOrg.joinedAt,
        lastAccessedAt: userOrg.lastAccessedAt,
        invitedAt: userOrg.invitedAt,
        invitedBy: userOrg.invitedBy,
      }));

      // Return paginated response
      const totalPages = Math.ceil(total / limit);
      return {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1,
        },
      };
    }),

  /**
   * Get details of a specific member
   * Requires: organization_members:read scope
   */
  getMember: scopedProcedure(RESOURCES.ORGANIZATION_MEMBERS, ACTIONS.READ)
    .input(z.object({ userId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID required",
        });
      }

      const userOrgRepository = AppDataSource.getRepository(UserOrganization);
      const userOrg = await userOrgRepository.findOne({
        where: {
          userId: input.userId,
          organizationId: ctx.organizationId,
        },
        relations: { user: true },
      });

      if (!userOrg) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Member not found in this organization",
        });
      }

      return {
        id: userOrg.id,
        userId: userOrg.userId,
        email: userOrg.user.email,
        firstName: userOrg.user.firstName,
        lastName: userOrg.user.lastName,
        role: userOrg.role,
        permissions: userOrg.permissions,
        isActive: userOrg.isActive,
        joinedAt: userOrg.joinedAt,
        lastAccessedAt: userOrg.lastAccessedAt,
        invitedAt: userOrg.invitedAt,
        invitedBy: userOrg.invitedBy,
      };
    }),

  /**
   * Update a member's role and permissions
   * Requires: organization_members:manage scope (typically owner/admin only)
   */
  updateMemberRole: scopedProcedure(RESOURCES.ORGANIZATION_MEMBERS, ACTIONS.MANAGE)
    .use(requireMfaStepUp)
    .input(
      z.object({
        userId: z.string().uuid(),
        role: z.enum(["owner", "admin", "member", "viewer", "contributor"]),
        permissions: z.array(z.string()).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID required",
        });
      }

      // Prevent changing own role
      if (ctx.user?.id === input.userId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot change your own role",
        });
      }

      // Use transaction to prevent race conditions
      return await AppDataSource.transaction(async (manager) => {
        const userOrgRepository = manager.getRepository(UserOrganization);
        const userOrg = await userOrgRepository.findOne({
          where: {
            userId: input.userId,
            organizationId: ctx.organizationId!,
          },
        });

        if (!userOrg) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Member not found in this organization",
          });
        }

        // Store old role for audit log
        const oldRole = userOrg.role;

        assertCanGrantMembership(ctx.user, {
          role: input.role,
          permissions: input.permissions,
          currentRole: oldRole,
        });

        // Prevent demoting last owner
        if (oldRole === "owner" && input.role !== "owner") {
          const ownerCount = await countOwnersLocked(manager, ctx.organizationId!);
          if (ownerCount <= 1) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Cannot demote the last owner of the organization",
            });
          }
        }

        // Update role and permissions
        userOrg.role = input.role;
        if (input.permissions !== undefined) {
          userOrg.permissions = input.permissions;
        }
        await userOrgRepository.save(userOrg);
        await revokeApiTokensIfNotAllowed(manager, userOrg);

        // Log audit event
        await auditLogService.logMemberRoleChange(
          ctx.user!.id,
          ctx.organizationId!,
          input.userId,
          oldRole,
          input.role,
          {
            permissions: input.permissions,
          },
        );

        return {
          success: true,
          message: "Member role updated successfully",
          data: {
            userId: userOrg.userId,
            role: userOrg.role,
            permissions: userOrg.permissions,
          },
        };
      });
    }),

  /**
   * Remove a member from the organization
   * Requires: organization_members:manage scope (typically admin/owner only)
   */
  removeMember: scopedProcedure(RESOURCES.ORGANIZATION_MEMBERS, ACTIONS.MANAGE)
    .use(requireMfaStepUp)
    .input(z.object({ userId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID required",
        });
      }

      // Prevent removing yourself
      if (ctx.user?.id === input.userId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot remove yourself from the organization",
        });
      }

      const organizationId = ctx.organizationId;
      const { removedUserEmail, removedUserRole } = await AppDataSource.transaction(
        async (manager) => {
          const userOrgRepository = manager.getRepository(UserOrganization);
          const userOrg = await userOrgRepository.findOne({
            where: {
              userId: input.userId,
              organizationId,
            },
            relations: { user: true },
          });

          if (!userOrg) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Member not found in this organization",
            });
          }

          // Only an owner may remove an owner
          assertCanGrantMembership(ctx.user, { currentRole: userOrg.role });

          // Prevent removing last owner
          if (userOrg.role === "owner") {
            const ownerCount = await countOwnersLocked(manager, organizationId);
            if (ownerCount <= 1) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Cannot remove the last owner of the organization",
              });
            }
          }

          // Store info for audit log before removal
          const removed = { removedUserEmail: userOrg.user.email, removedUserRole: userOrg.role };

          await userOrgRepository.remove(userOrg);

          // API tokens they created here stop working with their membership.
          await manager
            .getRepository(ApiKey)
            .update(
              { organizationId, createdByUserId: input.userId, isActive: true },
              { isActive: false },
            );

          return removed;
        },
      );

      // Their devices stop receiving this organization's alerts on their own:
      // alerts fan out only to active members.

      // Log audit event
      await auditLogService.logMemberRemove(
        ctx.user!.id,
        ctx.organizationId!,
        input.userId,
        removedUserEmail,
        {
          role: removedUserRole,
        },
      );

      return {
        success: true,
        message: "Member removed successfully",
      };
    }),

  // ============================================================================
  // ORGANIZATION LOGO UPLOAD
  // ============================================================================

  uploadLogo: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE)
    .input(
      z.object({
        logo: z.string(), // base64 data URI
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const storageService = new StorageService();

      // 1. Upload new logo using helper
      const result = await handleUpload(
        input.logo,
        "organizations",
        ctx.organizationId!,
        ctx.user!.id,
        { maxSize: 2 * 1024 * 1024 }, // 2MB for logos
      );

      // 2. Get current organization
      const org = await organizationService.findOne(ctx.organizationId!);
      if (!org) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Organization not found",
        });
      }

      // 3. Delete old logo if exists
      if (org.logoUploadId) {
        await storageService.delete(org.logoUploadId);
      }

      // 4. Update organization with new upload reference
      await organizationService.update(ctx.organizationId!, {
        logoUploadId: result.upload.id,
      });

      // 5. Return URL for immediate display
      return {
        success: true,
        id: result.upload.id,
        url: result.url,
      };
    }),

  deleteLogo: scopedProcedure(RESOURCES.ORGANIZATION_SETTINGS, ACTIONS.UPDATE).mutation(
    async ({ ctx }) => {
      const org = await organizationService.findOne(ctx.organizationId!);
      if (!org) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Organization not found",
        });
      }

      if (org.logoUploadId) {
        const storageService = new StorageService();
        await storageService.delete(org.logoUploadId);

        await organizationService.update(ctx.organizationId!, {
          logoUploadId: undefined,
        });
      }

      return {
        success: true,
        message: "Logo removed successfully",
      };
    },
  ),

  // ============================================================================
  // ORGANIZATION DELETION
  // ============================================================================

  /**
   * Delete the current organization and all associated data
   * Requires: owner role only
   */
  delete: authenticatedProcedure.use(requireMfaStepUp).mutation(async ({ ctx }) => {
    if (!ctx.organizationId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Organization ID required",
      });
    }

    // Only a signed-in owner may delete a workspace. An API token acts through a synthetic user
    // id ("api-token-<key id>") that is not a users.id, skips MFA step-up, and used to reach the
    // owner lookup below, where Postgres rejected the id with a 500. Operators delete through
    // internal.organizations.delete instead.
    if (apiKeyIdFromUserId(ctx.user!.id)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "API tokens cannot delete an organization. Sign in as an owner to delete it.",
      });
    }

    // Verify user is an owner of this organization
    const userOrgRepository = AppDataSource.getRepository(UserOrganization);
    const userOrg = await userOrgRepository.findOne({
      where: {
        userId: ctx.user!.id,
        organizationId: ctx.organizationId,
        isActive: true,
      },
    });

    if (!userOrg || userOrg.role !== "owner") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only organization owners can delete the organization",
      });
    }

    // Get organization before deletion for logging
    const organization = await organizationService.findOne(ctx.organizationId);
    if (!organization) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Organization not found",
      });
    }

    await organizationService.deleteWithData(organization, {
      userId: ctx.user!.id,
      source: "owner",
    });
    logger.info({ orgId: organization.id, userId: ctx.user!.id }, "Organization deleted by owner");
    // A hosted operator stops billing for the deleted workspace (D15-11).
    await notifyOperator({
      event: "organization.deleted",
      organizationId: organization.id,
      occurredAt: new Date().toISOString(),
    });

    return {
      success: true,
      message: "Organization deleted successfully",
    };
  }),

  // ============================================================================
  // ORGANIZATION SWITCHING
  // ============================================================================

  switchOrganization: authenticatedProcedure
    .input(z.object({ organizationId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      // Verify user is a member of the target organization
      const userOrgRepository = AppDataSource.getRepository(UserOrganization);
      const userOrg = await userOrgRepository.findOne({
        where: {
          userId: ctx.user!.id,
          organizationId: input.organizationId,
          isActive: true,
        },
        relations: { organization: { logoUpload: true } },
      });

      if (!userOrg) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Organization not found or you are not a member",
        });
      }

      // Update lastAccessedAt
      userOrg.updateLastAccessed();
      await userOrgRepository.save(userOrg);

      // Log the organization switch
      await auditLogService.logOrganizationSwitch(
        ctx.user!.id,
        ctx.organizationId || null,
        input.organizationId,
        {
          userAgent: ctx.userAgent,
          ipAddress: ctx.ipAddress,
        },
      );

      // Get logo URL if exists
      const storageService = new StorageService();
      const logoUrl = userOrg.organization.logoUpload
        ? storageService.getUrl(userOrg.organization.logoUpload)
        : null;

      return {
        success: true,
        organization: {
          id: userOrg.organization.id,
          name: userOrg.organization.name,
          slug: userOrg.organization.slug,
          logo: logoUrl,
          role: userOrg.role,
          permissions: userOrg.permissions,
          ...toAccessState(userOrg.organization),
        },
      };
    }),
});
