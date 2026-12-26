import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AppDataSource } from "@server/database/data-source";
import { runInOrganization } from "@server/database/organization-context";
import { Conversation } from "@server/database/entities/conversation.entity";
import {
  PlaybookStatus,
  type PlaybookInstructions,
} from "@server/database/entities/playbook.entity";
import { DocumentationStatus, DocumentationType } from "@server/entities/document.entity";
import type { MentionReferences } from "@server/services/playbook-instructions-text";
import type { AuthUser } from "@server/lib/auth/AuthUser";
import { getDashboardUrl } from "@server/config/env";
import { createLogger } from "@server/lib/logger";
import type { v1Router } from "@server/routes/v1";
import {
  HANDOFF_TOKEN,
  markdownToPlaybookInstructions,
  playbookInstructionsToMarkdown,
} from "./instructions-markdown";
import { formatTranscript, oneLine, truncate, type TranscriptMessage } from "./transcript";

/**
 * The tools of the Hay MCP server. Each one calls the same tRPC procedures the
 * dashboard uses, as the person who approved the connection, so roles,
 * validation, rate limits and audit logs apply unchanged. Tools that change
 * anything are only offered when the connection was granted write access.
 */

const logger = createLogger("mcp-tools");

export interface ToolContext {
  caller: ReturnType<typeof v1Router.createCaller>;
  user: AuthUser;
  organizationId: string;
  canWrite: boolean;
}

const CONVERSATION_STATUSES = [
  "open",
  "processing",
  "pending-human",
  "awaiting-approval",
  "human-took-over",
  "resolved",
  "unresolved",
  "closed",
] as const;
/** The statuses a person sets; the rest belong to imports and processing. */
const DOCUMENT_STATUS = z.enum([
  DocumentationStatus.DRAFT,
  DocumentationStatus.PUBLISHED,
  DocumentationStatus.ARCHIVED,
]);

const MAX_DOCUMENT_CHARS = 100_000;
const TEST_REPLY_POLL_MS = 1_500;
/** Statuses in which the AI has stopped and a person is expected to act. */
const WAITING_ON_PERSON = new Set(["pending-human", "awaiting-approval", "human-took-over"]);

const INSTRUCTIONS_FORMAT =
  "Markdown: headings (#, ##), bullet and numbered lists, **bold**. " +
  "Reference a tool the AI should call as <<action:ID>> (IDs from list_actions), " +
  "a knowledge base document as <<document:ID>>, and a planned handoff to a person as " +
  `${HANDOFF_TOKEN}. Tools and documents only work when written as these tokens.`;

function textResult(value: unknown): CallToolResult {
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
    ],
  };
}

function errorResult(tool: string, error: unknown): CallToolResult {
  let message = "Something went wrong running this tool.";
  if (error instanceof TRPCError) {
    message =
      error.code === "FORBIDDEN"
        ? `Not allowed: ${error.message}. The person who connected this app does not have that permission in this organization.`
        : error.code === "INTERNAL_SERVER_ERROR"
          ? message
          : error.message;
  } else if (error instanceof ToolInputError) {
    message = error.message;
  }
  // The client only gets the generic line for these, so the cause has to be findable here.
  const expected = error instanceof ToolInputError || error instanceof TRPCError;
  if (!expected || (error instanceof TRPCError && error.code === "INTERNAL_SERVER_ERROR")) {
    logger.error({ err: error, tool }, "MCP tool failed");
  }
  return { content: [{ type: "text", text: message }], isError: true };
}

/** A problem with what the client asked for, reported to it as is. */
class ToolInputError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

/** Tools and documents named by tokens in `markdown`, looked up so they become mentions. */
async function resolveReferences(ctx: ToolContext, markdown: string): Promise<MentionReferences> {
  const references: MentionReferences = { actions: [], documents: [] };
  if (markdown.includes("<<action:")) {
    const tools = await ctx.caller.plugins.getMCPTools();
    references.actions = tools.map((tool) => ({
      id: tool.id,
      name: tool.label || tool.name,
      pluginId: tool.pluginId,
      pluginName: tool.pluginName,
    }));
  }
  const documentIds = new Set(
    [...markdown.matchAll(/<<document:([0-9a-f-]{36})>>/gi)].map((match) => match[1]),
  );
  for (const id of [...documentIds].slice(0, 50)) {
    try {
      const document = await ctx.caller.documents.getById({ id });
      references.documents.push({ id, title: document.title });
    } catch (error) {
      if (!(error instanceof TRPCError && error.code === "NOT_FOUND")) throw error;
    }
  }
  return references;
}

async function toInstructions(
  ctx: ToolContext,
  markdown: string,
): Promise<{ instructions: PlaybookInstructions; notes: string[] }> {
  const references = await resolveReferences(ctx, markdown);
  const { document, unknownReferences } = markdownToPlaybookInstructions(markdown, references);
  const notes = unknownReferences.map(
    (token) => `${token} does not match an available tool or document and was kept as plain text.`,
  );
  return { instructions: document, notes };
}

async function conversationHeader(ctx: ToolContext, id: string) {
  return AppDataSource.getRepository(Conversation).findOne({
    where: { id, organization_id: ctx.organizationId },
    select: {
      id: true,
      title: true,
      status: true,
      channel: true,
      language: true,
      summary: true,
      playbook_id: true,
      customer_id: true,
      metadata: true,
      created_at: true,
      closed_at: true,
    },
  });
}

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const tool = <Shape extends z.ZodRawShape>(
    definition: {
      name: string;
      title: string;
      description: string;
      write?: boolean;
      /** Changes what customers are told, so clients should ask before running it. */
      destructive?: boolean;
      input: Shape;
    },
    run: (args: z.infer<z.ZodObject<Shape>>) => Promise<unknown>,
  ): void => {
    if (definition.write && !ctx.canWrite) return;
    server.registerTool(
      definition.name,
      {
        title: definition.title,
        description: definition.description,
        inputSchema: definition.input,
        annotations: {
          readOnlyHint: !definition.write,
          destructiveHint: definition.destructive === true,
          openWorldHint: false,
        },
      },
      (async (args: z.infer<z.ZodObject<Shape>>): Promise<CallToolResult> => {
        try {
          return textResult(await runInOrganization(ctx.organizationId, () => run(args)));
        } catch (error) {
          return errorResult(definition.name, error);
        }
      }) as Parameters<typeof server.registerTool>[2],
    );
  };

  tool(
    {
      name: "whoami",
      title: "Who am I",
      description:
        "The Hay account and organization this connection works in, the person's role, and whether it may make changes.",
      input: {},
    },
    async () => ({
      email: ctx.user.email,
      organization: {
        id: ctx.organizationId,
        name: ctx.user.userOrganization?.organization?.name,
      },
      role: ctx.user.getRole(),
      access: ctx.canWrite ? "read and write" : "read only",
      dashboard: getDashboardUrl(),
    }),
  );

  // -------------------------------------------------------------------------
  // Conversations
  // -------------------------------------------------------------------------

  tool(
    {
      name: "list_conversations",
      title: "List conversations",
      description:
        "Customer conversations, newest first. Filter by status or search titles. Test conversations are left out unless include_test is set.",
      input: {
        status: z.enum(CONVERSATION_STATUSES).optional(),
        search: z.string().max(200).optional().describe("Text to look for in conversation titles"),
        include_test: z.boolean().optional(),
        page: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async (args) => {
      const result = await ctx.caller.conversations.list({
        pagination: { page: args.page ?? 1, limit: args.limit ?? 20 },
        filters: { status: args.status, excludePlayground: !args.include_test },
        search: args.search ? { query: args.search } : undefined,
      });
      return {
        conversations: result.items.map((conversation) => ({
          id: conversation.id,
          title: conversation.title,
          status: conversation.status,
          channel: conversation.channel,
          language: conversation.language,
          summary: conversation.summary,
          created_at: iso(conversation.created_at),
          last_message_at: iso(conversation.lastMessageAt),
        })),
        pagination: result.pagination,
      };
    },
  );

  tool(
    {
      name: "get_conversation",
      title: "Read a conversation",
      description:
        "A conversation's status and transcript: customer and AI messages, the tools the AI called, the documents and playbook it used. Set verbose for full tool input and output.",
      input: {
        conversation_id: z.string().uuid(),
        message_limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Latest N messages (default 100)"),
        verbose: z.boolean().optional(),
      },
    },
    async (args) => {
      // getMessages checks the permission and that the conversation is this organization's.
      const messages = await ctx.caller.conversations.getMessages({
        conversationId: args.conversation_id,
        limit: args.message_limit ?? 100,
      });
      const header = await conversationHeader(ctx, args.conversation_id);
      const lines = [
        `Conversation ${args.conversation_id}`,
        `status: ${header?.status ?? "?"} | channel: ${header?.channel ?? "?"} | language: ${header?.language ?? "?"} | created: ${iso(header?.created_at) ?? "?"}`,
        `title: ${oneLine(header?.title ?? "")}`,
      ];
      if (header?.summary) lines.push(`summary: ${oneLine(header.summary)}`);
      if (header?.playbook_id) lines.push(`playbook: ${header.playbook_id}`);
      lines.push("", formatTranscript(messages as TranscriptMessage[], args.verbose));
      return lines.join("\n");
    },
  );

  // -------------------------------------------------------------------------
  // Playbooks
  // -------------------------------------------------------------------------

  tool(
    {
      name: "list_playbooks",
      title: "List playbooks",
      description:
        "Playbooks: the step-by-step instructions the AI follows for a kind of request. Shows each one's trigger, status and whether it has an unpublished draft.",
      input: {},
    },
    async () => {
      const playbooks = [];
      for (let page = 1; ; page++) {
        const result = await ctx.caller.playbooks.list({ pagination: { page, limit: 100 } });
        playbooks.push(...result.items);
        if (!result.pagination.hasNext) break;
      }
      return playbooks.map((playbook) => ({
        id: playbook.id,
        title: playbook.title,
        trigger: playbook.trigger,
        description: playbook.description,
        status: playbook.status,
        has_unpublished_draft: !!playbook.draft_version_id,
        updated_at: iso(playbook.updated_at),
      }));
    },
  );

  tool(
    {
      name: "get_playbook",
      title: "Read a playbook",
      description:
        "A playbook's trigger, description and instructions as markdown: the published version the AI follows now and, if there is one, the unpublished draft. " +
        "In the markdown <<action:ID>> is a tool the AI calls, <<document:ID>> a knowledge base document, and <<handoff>> a planned handoff to a person.",
      input: { playbook_id: z.string().uuid() },
    },
    async (args) => {
      const playbook = await ctx.caller.playbooks.get({ id: args.playbook_id });
      const [active, draft] = await Promise.all([
        playbook.active_version_id
          ? ctx.caller.playbooks.versions.get({
              playbookId: playbook.id,
              versionId: playbook.active_version_id,
            })
          : null,
        ctx.caller.playbooks.versions.getDraft({ playbookId: playbook.id }),
      ]);
      const sections = [
        `# ${playbook.title}`,
        `id: ${playbook.id}\nstatus: ${playbook.status}\ntrigger: ${playbook.trigger}\ndescription: ${playbook.description ?? ""}`,
        active
          ? `## Published instructions (version ${active.version_number})\n\n${playbookInstructionsToMarkdown(active.instructions)}`
          : "## Published instructions\n\nNothing is published yet.",
      ];
      if (draft) {
        sections.push(
          `## Unpublished draft\n\n${playbookInstructionsToMarkdown(draft.instructions)}`,
        );
      }
      return sections.join("\n\n");
    },
  );

  tool(
    {
      name: "list_actions",
      title: "List actions",
      description:
        "The tools from connected integrations that the AI can call (look up an order, issue a refund, ...). Use an action's id in playbook instructions as <<action:ID>>.",
      input: {},
    },
    async () => {
      const tools = await ctx.caller.plugins.getMCPTools();
      return tools.map((action) => ({
        id: action.id,
        name: action.label || action.name,
        integration: action.pluginName,
        description: truncate(action.description ?? "", 300),
      }));
    },
  );

  tool(
    {
      name: "create_playbook",
      title: "Create a playbook",
      description:
        "Create a playbook as a draft. It does not affect customers until publish_playbook is called; try it first with send_test_message. " +
        `Instructions format: ${INSTRUCTIONS_FORMAT}`,
      write: true,
      input: {
        title: z.string().min(1).max(255),
        trigger: z
          .string()
          .min(1)
          .max(255)
          .describe(
            "When the AI should use this playbook, e.g. 'Customer asks where their order is'",
          ),
        description: z.string().max(2000).optional(),
        instructions: z.string().min(1).max(100_000),
      },
    },
    async (args) => {
      const { instructions, notes } = await toInstructions(ctx, args.instructions);
      const playbook = await ctx.caller.playbooks.create({
        title: args.title,
        trigger: args.trigger,
        description: args.description,
        instructions,
        status: PlaybookStatus.DRAFT,
      });
      return {
        id: playbook.id,
        title: playbook.title,
        status: "draft",
        warnings: [...notes, ...(playbook.actionWarnings ?? [])],
        next: "Test it with send_test_message (draft_playbook_id), then call publish_playbook to make it live.",
        url: `${getDashboardUrl()}/playbooks/${playbook.id}`,
      };
    },
  );

  tool(
    {
      name: "update_playbook",
      title: "Update a playbook",
      description:
        "Change a playbook. New instructions replace the draft and are not live until publish_playbook is called; title, trigger and description change at once. " +
        `Read the playbook first with get_playbook and send the full instructions back. Instructions format: ${INSTRUCTIONS_FORMAT}`,
      write: true,
      input: {
        playbook_id: z.string().uuid(),
        title: z.string().min(1).max(255).optional(),
        trigger: z.string().min(1).max(255).optional(),
        description: z.string().max(2000).optional(),
        instructions: z.string().min(1).max(100_000).optional(),
      },
    },
    async (args) => {
      const { playbook_id: id, instructions: markdown, ...details } = args;
      const changed: string[] = [];
      const warnings: string[] = [];

      const data = Object.fromEntries(
        Object.entries(details).filter(([, value]) => value !== undefined),
      );
      if (Object.keys(data).length > 0) {
        await ctx.caller.playbooks.update({ id, data });
        changed.push(...Object.keys(data));
      }
      if (markdown !== undefined) {
        const { instructions, notes } = await toInstructions(ctx, markdown);
        await ctx.caller.playbooks.versions.saveDraft({ playbookId: id, instructions });
        const validation = await ctx.caller.playbooks.validateActions({ instructions });
        warnings.push(...notes, ...validation.warnings);
        changed.push("instructions (draft)");
      }
      if (changed.length === 0) throw new ToolInputError("Nothing to change was given.");

      return {
        id,
        changed,
        warnings,
        next:
          markdown !== undefined
            ? "The new instructions are a draft. Test with send_test_message (draft_playbook_id), then call publish_playbook."
            : undefined,
      };
    },
  );

  tool(
    {
      name: "publish_playbook",
      title: "Publish a playbook",
      description:
        "Make a playbook's draft the version the AI follows with customers from now on. The previous version stays in the playbook's history.",
      write: true,
      destructive: true,
      input: {
        playbook_id: z.string().uuid(),
        note: z.string().max(500).optional().describe("What changed, for the version history"),
      },
    },
    async (args) => {
      const version = await ctx.caller.playbooks.versions.publish({
        playbookId: args.playbook_id,
        note: args.note,
      });
      return {
        playbook_id: args.playbook_id,
        published_version: version.version_number,
        warnings: version.actionWarnings ?? [],
      };
    },
  );

  // -------------------------------------------------------------------------
  // Knowledge base
  // -------------------------------------------------------------------------

  tool(
    {
      name: "search_knowledge",
      title: "Search the knowledge base",
      description:
        "Find knowledge base documents by meaning and keywords, the way the AI looks things up when answering a customer.",
      input: {
        query: z.string().min(1).max(500),
        limit: z.number().int().min(1).max(20).optional(),
      },
    },
    async (args) => {
      const results = await ctx.caller.documents.search({
        query: args.query,
        limit: args.limit ?? 8,
      });
      return results.map((document) => ({
        id: document.id,
        title: document.title,
        type: document.type,
        status: document.status,
        source_url: document.sourceUrl,
        relevance: document.relevanceScore,
        excerpt: document.content,
      }));
    },
  );

  tool(
    {
      name: "list_documents",
      title: "List documents",
      description: "Knowledge base documents (without their content), newest first.",
      input: {
        search: z.string().max(200).optional(),
        status: DOCUMENT_STATUS.optional(),
        page: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async (args) => {
      const result = await ctx.caller.documents.list({
        pagination: { page: args.page ?? 1, limit: args.limit ?? 20 },
        filters: { status: args.status },
        search: args.search ? { query: args.search } : undefined,
      });
      return {
        documents: result.items.map((document) => ({
          id: document.id,
          title: document.title,
          type: document.type,
          status: document.status,
          source_url: document.sourceUrl,
          updated_at: iso(document.updatedAt),
        })),
        pagination: result.pagination,
      };
    },
  );

  tool(
    {
      name: "get_document",
      title: "Read a document",
      description: "A knowledge base document with its full content.",
      input: { document_id: z.string().uuid() },
    },
    async (args) => {
      const document = await ctx.caller.documents.getById({ id: args.document_id });
      const content = document.content ?? "";
      return [
        `# ${document.title}`,
        `id: ${document.id}\ntype: ${document.type}\nstatus: ${document.status}\nsource: ${document.sourceUrl ?? document.importMethod ?? ""}`,
        content.length > MAX_DOCUMENT_CHARS
          ? `${content.slice(0, MAX_DOCUMENT_CHARS)}\n\n[Cut at ${MAX_DOCUMENT_CHARS} of ${content.length} characters]`
          : content,
      ].join("\n\n");
    },
  );

  tool(
    {
      name: "create_document",
      title: "Add a document",
      description:
        "Add a document to the knowledge base. The AI can use it in answers as soon as it is saved. Content is markdown or plain text.",
      write: true,
      destructive: true,
      input: {
        title: z.string().min(1).max(255),
        content: z.string().min(1).max(500_000),
        type: z.enum(DocumentationType).optional(),
      },
    },
    async (args) => {
      const document = await ctx.caller.documents.create({
        title: args.title,
        content: args.content,
        type: args.type,
        status: DocumentationStatus.PUBLISHED,
      });
      return {
        id: document.id,
        title: document.title,
        url: `${getDashboardUrl()}/documents/${document.id}`,
      };
    },
  );

  tool(
    {
      name: "update_document",
      title: "Update a document",
      description:
        "Change a knowledge base document's title, content or status. Content replaces the whole document, so read it first with get_document. Archiving stops the AI from using it.",
      write: true,
      destructive: true,
      input: {
        document_id: z.string().uuid(),
        title: z.string().min(1).max(255).optional(),
        content: z.string().min(1).max(500_000).optional(),
        status: DOCUMENT_STATUS.optional(),
      },
    },
    async (args) => {
      if (args.content !== undefined) {
        const current = await ctx.caller.documents.getById({ id: args.document_id });
        // Editor documents are stored as HTML; markdown sent here would be saved as literal text.
        if (current.importMethod === "editor") {
          throw new ToolInputError(
            `This document was written in the Hay editor, so its content can only be changed there: ${getDashboardUrl()}/documents/${args.document_id}`,
          );
        }
      }
      const document = await ctx.caller.documents.update({
        id: args.document_id,
        title: args.title,
        content: args.content,
        status: args.status,
      });
      return { id: document.id, title: document.title, updated: true };
    },
  );

  // -------------------------------------------------------------------------
  // Test conversations
  // -------------------------------------------------------------------------

  tool(
    {
      name: "send_test_message",
      title: "Send a test message",
      description:
        "Talk to the AI as a customer in a test conversation and get its reply, with the playbook, documents and tools it used. " +
        "Omit conversation_id to start a new test conversation; pass it to continue one. " +
        "Set draft_playbook_id when starting to try a playbook's unpublished draft. " +
        "Test conversations never reach a customer, and actions that would change something in a connected system are simulated.",
      write: true,
      input: {
        message: z.string().min(1).max(20_000),
        conversation_id: z.string().uuid().optional(),
        draft_playbook_id: z.string().uuid().optional(),
        wait_seconds: z
          .number()
          .int()
          .min(5)
          .max(90)
          .optional()
          .describe("How long to wait for the reply (default 45)"),
      },
    },
    async (args) => {
      let conversationId = args.conversation_id;
      if (!conversationId) {
        let playbookVersionOverride: { playbookId: string; versionId: string } | undefined;
        if (args.draft_playbook_id) {
          const draft = await ctx.caller.playbooks.versions.getDraft({
            playbookId: args.draft_playbook_id,
          });
          if (!draft) {
            throw new ToolInputError(
              "That playbook has no unpublished draft. Leave draft_playbook_id out to test what is published.",
            );
          }
          playbookVersionOverride = { playbookId: args.draft_playbook_id, versionId: draft.id };
        }
        const conversation = await ctx.caller.conversations.create({
          title: "Test conversation",
          status: "open",
          metadata: { sourceId: "playground", dryRun: true },
          playbookVersionOverride,
        });
        conversationId = conversation.id;
      } else if (args.draft_playbook_id) {
        throw new ToolInputError("draft_playbook_id can only be set when starting a conversation.");
      }

      // Refused by the API unless the conversation is a test one.
      const sent = await ctx.caller.conversations.sendMessage({
        conversationId,
        content: args.message,
        role: "user",
      });

      const deadline = Date.now() + (args.wait_seconds ?? 45) * 1000;
      let replies: TranscriptMessage[] = [];
      let status: string | undefined;
      let settled = false;
      while (!settled && Date.now() < deadline) {
        await sleep(TEST_REPLY_POLL_MS);
        const messages = (await ctx.caller.conversations.getMessages({
          conversationId,
          limit: 100,
        })) as TranscriptMessage[];
        const sentIndex = messages.findIndex((message) => message.id === sent.id);
        replies = messages.slice(sentIndex + 1).filter((message) => message.type !== "Customer");
        status = (await conversationHeader(ctx, conversationId))?.status;
        const answered = replies.some((message) => message.type === "BotAgent");
        settled =
          (answered && status !== "processing") || (!!status && WAITING_ON_PERSON.has(status));
      }

      return [
        `Test conversation ${conversationId} (status: ${status ?? "?"})`,
        replies.length > 0 ? formatTranscript(replies) : "",
        settled
          ? ""
          : "No complete reply yet. Read it later with get_conversation, or send the next message to continue.",
      ]
        .filter(Boolean)
        .join("\n\n");
    },
  );
}
