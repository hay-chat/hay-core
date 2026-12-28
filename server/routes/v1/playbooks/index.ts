import { rateLimitMiddleware, RateLimits } from "@server/trpc/middleware/rate-limit";
import { t, scopedProcedure } from "@server/trpc";
import { z } from "zod";
import { PlaybookService, type PlaybookActor } from "../../../services/playbook.service";
import { PlaybookStatus } from "../../../database/entities/playbook.entity";
import { TRPCError } from "@trpc/server";
import type { AuditAction } from "@server/entities/audit-log.entity";
import { auditLogService } from "@server/services/audit-log.service";
import type { Context } from "@server/trpc/context";
import { assertOrgWithinBudget } from "@server/services/llm/org-usage-budget";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import { APPROVAL_CATEGORIES } from "@server/types/organization-settings.types";
import { LLMService } from "../../../services/core/llm.service";
import { PromptService } from "../../../services/prompt.service";
import { PlaybookSuggestionService } from "../../../services/playbook-suggestion.service";
import { documentRepository } from "../../../repositories/document.repository";
import { In } from "typeorm";
import { fitsInBytes } from "@server/lib/validation/json-record";
import { playbookListInputSchema } from "@server/types/entity-list-inputs";
import { listPlaybookTemplates, TEMPLATE_LOCALES } from "../../../services/playbook-templates";

const playbookService = new PlaybookService();

/**
 * Strip a single wrapping code fence from an LLM-generated markdown string.
 *
 * The generation model is told to return raw markdown, but it sometimes wraps
 * the whole `instructions` value in a ```/```markdown fence (mimicking the
 * example block in the prompt). When that happens the downstream preview runs
 * the fenced text through `marked`, which escapes the inline mention spans and
 * surfaces literal `<span class="mention-token ...">` markup instead of chips.
 * Unwrapping here fixes both the wizard preview and the saved Tiptap document
 * from a single place.
 */
function stripWrappingCodeFence(markdown: string): string {
  const trimmed = markdown.trim();
  const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return match ? match[1].trim() : markdown;
}

const playbookStatusEnum = z.enum([
  PlaybookStatus.DRAFT,
  PlaybookStatus.ACTIVE,
  PlaybookStatus.ARCHIVED,
]);

const instructionItemSchema = z.object({
  id: z.string(),
  level: z.number(),
  instructions: z.string(),
});

// Tiptap document (the format produced by the editor and persisted to the
// jsonb instructions column after the Tiptap migration). Kept loose on inner
// node shape since Tiptap nodes are open-ended.
const tiptapContentSchema = z.object({ type: z.string().optional() }).passthrough();

// Instructions may be a Tiptap document, a legacy structured list, a raw
// string, or null.
const INSTRUCTIONS_MAX_BYTES = 200_000;
const instructionsSchema = z
  .union([tiptapContentSchema, z.array(instructionItemSchema), z.string(), z.null()])
  .refine((value) => fitsInBytes(value, INSTRUCTIONS_MAX_BYTES), {
    message: "Instructions are too long",
  });

const createPlaybookSchema = z.object({
  title: z.string().min(1).max(255),
  trigger: z.string().min(1).max(255),
  description: z.string().optional(),
  instructions: instructionsSchema.optional(),
  status: playbookStatusEnum.optional().default(PlaybookStatus.DRAFT),
});

const updatePlaybookSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  trigger: z.string().min(1).max(255).optional(),
  description: z.string().optional(),
  instructions: instructionsSchema.optional(),
  status: playbookStatusEnum.optional(),
  // D4-9: categories that always need approval while this playbook runs (tighten-only).
  approvalCategories: z
    .array(z.enum(APPROVAL_CATEGORIES))
    .max(APPROVAL_CATEGORIES.length)
    .optional(),
});

/** The signed-in user, for the first-playbook activation event. API keys have none. */
function dashboardActor(ctx: Context): PlaybookActor | undefined {
  return ctx.user ? { userId: ctx.user.id, source: "dashboard" } : undefined;
}

/** Records a change to what the assistant is allowed to do. Never logs the instructions. */
async function auditPlaybook(
  ctx: Context,
  action: AuditAction,
  playbookId: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await auditLogService.record({
    userId: ctx.user?.id,
    organizationId: ctx.organizationId,
    action,
    resource: "playbook",
    changes: { playbookId, ...details },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });
}

export const playbooksRouter = t.router({
  // D8-14: ready-made playbooks; the dashboard creates a draft from one.
  templates: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
    .input(z.object({ locale: z.enum(TEMPLATE_LOCALES).default("en") }))
    .query(({ input }) => listPlaybookTemplates(input.locale)),

  list: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
    .input(playbookListInputSchema)
    .query(({ ctx, input }) => playbookService.listPlaybooks(ctx.organizationId!, input)),

  // Totals for the list page's summary cards, which a single page of results cannot give.
  counts: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ).query(({ ctx }) =>
    playbookService.countPlaybooksByStatus(ctx.organizationId!),
  ),

  get: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
    .input(
      z.object({
        id: z.string().uuid(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const playbook = await playbookService.getPlaybook(ctx.organizationId!, input.id);

      if (!playbook) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Playbook not found",
        });
      }

      return playbook;
    }),

  create: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.CREATE)
    .input(createPlaybookSchema)
    .mutation(async ({ ctx, input }) => {
      const playbook = await playbookService.createPlaybook(
        ctx.organizationId!,
        input,
        dashboardActor(ctx),
      );
      await auditPlaybook(ctx, "playbook.create", playbook.id, { title: playbook.title });
      const actionWarnings = await playbookService.validateReferencedActions(
        ctx.organizationId!,
        playbook.instructions,
      );
      return { ...playbook, actionWarnings };
    }),

  update: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.UPDATE)
    .input(
      z.object({
        id: z.string().uuid(),
        data: updatePlaybookSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const playbook = await playbookService.updatePlaybook(
        ctx.organizationId!,
        input.id,
        input.data,
        dashboardActor(ctx),
      );

      if (!playbook) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Playbook not found",
        });
      }

      await auditPlaybook(ctx, "playbook.update", playbook.id, {
        fields: Object.keys(input.data),
      });
      const actionWarnings = await playbookService.validateReferencedActions(
        ctx.organizationId!,
        playbook.instructions,
      );
      return { ...playbook, actionWarnings };
    }),

  validateActions: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
    .input(z.object({ instructions: instructionsSchema }))
    .query(async ({ ctx, input }) => {
      const warnings = await playbookService.validateReferencedActions(
        ctx.organizationId!,
        input.instructions as Parameters<typeof playbookService.validateReferencedActions>[1],
      );
      return { warnings };
    }),

  duplicate: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.CREATE)
    .input(
      z.object({
        id: z.string().uuid(),
        title: z.string().min(1).max(255),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const playbook = await playbookService.duplicatePlaybook(
        ctx.organizationId!,
        input.id,
        input.title,
      );

      if (!playbook) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Playbook not found",
        });
      }

      await auditPlaybook(ctx, "playbook.create", playbook.id, {
        title: playbook.title,
        duplicatedFrom: input.id,
      });
      return playbook;
    }),

  delete: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.DELETE)
    .input(
      z.object({
        id: z.string().uuid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const deleted = await playbookService.deletePlaybook(ctx.organizationId!, input.id);

      if (!deleted) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Playbook not found",
        });
      }

      await auditPlaybook(ctx, "playbook.delete", input.id);
      return { success: true };
    }),

  versions: t.router({
    list: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
      .input(
        z.object({
          playbookId: z.string().uuid(),
        }),
      )
      .query(async ({ ctx, input }) => {
        try {
          return await playbookService.getVersions(ctx.organizationId!, input.playbookId);
        } catch {
          throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
        }
      }),

    get: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
      .input(
        z.object({
          playbookId: z.string().uuid(),
          versionId: z.string().uuid(),
        }),
      )
      .query(async ({ ctx, input }) => {
        try {
          const version = await playbookService.getVersion(
            ctx.organizationId!,
            input.playbookId,
            input.versionId,
          );
          if (!version) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Version not found" });
          }
          return version;
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
        }
      }),

    /** A version (default: the draft) as a diff against the active version. */
    compare: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
      .input(
        z.object({
          playbookId: z.string().uuid(),
          versionId: z.string().uuid().optional(),
        }),
      )
      .query(async ({ ctx, input }) => {
        try {
          return await playbookService.compareWithActive(
            ctx.organizationId!,
            input.playbookId,
            input.versionId,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "Playbook not found";
          throw new TRPCError({
            code: "NOT_FOUND",
            message: message === "Version not found" ? message : "Playbook not found",
          });
        }
      }),

    getDraft: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.READ)
      .input(
        z.object({
          playbookId: z.string().uuid(),
        }),
      )
      .query(async ({ ctx, input }) => {
        try {
          return await playbookService.getDraft(ctx.organizationId!, input.playbookId);
        } catch {
          throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
        }
      }),

    createDraft: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.UPDATE)
      .input(
        z.object({
          playbookId: z.string().uuid(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        try {
          return await playbookService.createDraft(
            ctx.organizationId!,
            input.playbookId,
            ctx.user!.id,
          );
        } catch {
          throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
        }
      }),

    saveDraft: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.UPDATE)
      .input(
        z.object({
          playbookId: z.string().uuid(),
          instructions: z.any().optional(),
          promptTemplate: z.string().optional(),
          requiredFields: z.array(z.string()).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const { playbookId, ...data } = input;
        try {
          return await playbookService.saveDraft(
            ctx.organizationId!,
            playbookId,
            data,
            ctx.user!.id,
          );
        } catch (error) {
          if (error instanceof Error && error.message === "Playbook not found") {
            throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
          }
          throw error;
        }
      }),

    discardDraft: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.UPDATE)
      .input(
        z.object({
          playbookId: z.string().uuid(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        try {
          const discarded = await playbookService.discardDraft(
            ctx.organizationId!,
            input.playbookId,
          );
          return { discarded };
        } catch {
          throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
        }
      }),

    publish: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.UPDATE)
      .input(
        z.object({
          playbookId: z.string().uuid(),
          note: z.string().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        try {
          const version = await playbookService.publishDraft(
            ctx.organizationId!,
            input.playbookId,
            ctx.user!.id,
            input.note,
          );
          await auditPlaybook(ctx, "playbook.publish", input.playbookId, { versionId: version.id });
          const actionWarnings = await playbookService.validateReferencedActions(
            ctx.organizationId!,
            version.instructions,
          );
          return { ...version, actionWarnings };
        } catch (error) {
          if (error instanceof Error) {
            if (error.message === "Playbook not found") {
              throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
            }
            if (error.message === "No draft to publish") {
              throw new TRPCError({ code: "BAD_REQUEST", message: "No draft to publish" });
            }
          }
          throw error;
        }
      }),

    rollback: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.UPDATE)
      .input(
        z.object({
          playbookId: z.string().uuid(),
          versionId: z.string().uuid(),
          reason: z.string().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        try {
          const version = await playbookService.rollbackToVersion(
            ctx.organizationId!,
            input.playbookId,
            input.versionId,
            ctx.user!.id,
            input.reason,
          );
          await auditPlaybook(ctx, "playbook.publish", input.playbookId, {
            rolledBackToVersionId: input.versionId,
          });
          return version;
        } catch (error) {
          if (error instanceof Error) {
            if (error.message === "Playbook not found") {
              throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
            }
            if (error.message === "Version not found") {
              throw new TRPCError({ code: "NOT_FOUND", message: "Version not found" });
            }
          }
          throw error;
        }
      }),
  }),

  suggestEdits: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.UPDATE)
    .use(rateLimitMiddleware(RateLimits.MODERATE))
    .input(
      z
        .object({
          playbookId: z.string().uuid(),
          conversationId: z.string().uuid().optional(),
          feedback: z.string().max(4000).optional(),
          selection: z.string().max(8000).optional(),
        })
        .refine((i) => i.conversationId || i.feedback, {
          message: "Provide a conversationId or feedback",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertOrgWithinBudget(ctx.organizationId!);
      const suggestionService = new PlaybookSuggestionService();
      try {
        return await suggestionService.suggestEdits({
          organizationId: ctx.organizationId!,
          playbookId: input.playbookId,
          conversationId: input.conversationId,
          feedback: input.feedback,
          selection: input.selection,
        });
      } catch (error) {
        if (error instanceof Error) {
          if (
            error.message === "Playbook not found" ||
            error.message === "Conversation not found"
          ) {
            throw new TRPCError({ code: "NOT_FOUND", message: error.message });
          }
          if (error.message === "Playbook has no instructions") {
            throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
          }
          if (error instanceof SyntaxError) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Failed to parse suggested edits",
            });
          }
        }
        throw error;
      }
    }),

  generateInstructions: scopedProcedure(RESOURCES.PLAYBOOKS, ACTIONS.CREATE)
    .use(rateLimitMiddleware(RateLimits.MODERATE))
    .input(
      z.object({
        purpose: z.string().min(1).max(4000),
        actions: z
          .array(
            z.object({
              name: z.string(),
              description: z.string(),
              pluginName: z.string(),
              pluginId: z.string(),
            }),
          )
          .optional()
          .default([]),
        documentIds: z.array(z.string().uuid()).optional().default([]),
        escalationRules: z.string().optional().default(""),
        boundaries: z.string().optional().default(""),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertOrgWithinBudget(ctx.organizationId!);
      const promptService = PromptService.getInstance();
      const llmService = new LLMService();

      // Fetch document metadata for the provided IDs
      let documents: { id: string; title: string; description: string }[] = [];
      if (input.documentIds.length > 0) {
        const docs = await documentRepository.findByOrganization(ctx.organizationId!, {
          where: { id: In(input.documentIds) },
          select: { id: true, title: true, description: true },
        });
        documents = docs.map((doc) => ({
          id: doc.id,
          title: doc.title || "Untitled",
          description: doc.description || "",
        }));
      }

      // Render the prompt template
      const prompt = await promptService.getPrompt(
        "playbook/generate-instructions",
        {
          purpose: input.purpose,
          actions: input.actions,
          documents,
          escalationRules: input.escalationRules,
          boundaries: input.boundaries,
        },
        // The org's language picks the prompt (pt orgs get a Portuguese playbook).
        { organizationId: ctx.organizationId! },
      );

      const jsonSchema = {
        type: "object",
        properties: {
          title: { type: "string" },
          trigger: { type: "string" },
          description: { type: "string" },
          instructions: { type: "string" },
        },
        required: ["title", "trigger", "description", "instructions"],
        additionalProperties: false,
      };

      const response = await llmService.invoke({
        history: prompt,
        jsonSchema,
        organizationId: ctx.organizationId!,
        temperature: 0.7,
        max_tokens: 4000,
      });

      try {
        const parsed = JSON.parse(response);
        if (typeof parsed.instructions === "string") {
          parsed.instructions = stripWrappingCodeFence(parsed.instructions);
        }
        return {
          ...parsed,
          references: {
            actions: input.actions.map((a) => ({
              id: `${a.pluginId}:${a.name}`,
              name: a.name,
              pluginId: a.pluginId,
              pluginName: a.pluginName,
            })),
            documents: documents.map((d) => ({ id: d.id, title: d.title })),
          },
        };
      } catch {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to parse generated instructions",
        });
      }
    }),
});
