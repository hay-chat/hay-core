import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * Routes that start AI work outside a conversation turn count against the
 * organization's daily AI budget.
 */

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));

let mockUsedTokens = "0";
let mockRedisUp = true;
jest.mock("@server/services/redis.service", () => ({
  redisService: {
    getClient: () => ({ get: async () => mockUsedTokens }),
    isConnected: () => mockRedisUp,
  },
}));
const mockRateLimit = jest.fn(async (..._args: unknown[]) => ({
  limited: false,
  remaining: 1,
  resetAt: new Date(),
}));
jest.mock("@server/services/rate-limit.service", () => ({
  rateLimitService: { checkKeyRateLimit: (...args: unknown[]) => mockRateLimit(...args) },
}));

const mockConversationUpdate = jest.fn(async (..._args: unknown[]) => null);
jest.mock("@server/repositories/conversation.repository", () => ({
  ConversationRepository: jest.fn(() => ({
    findByIdAndOrganization: async () => ({
      id: "33333333-3333-4333-8333-333333333333",
      organization_id: "11111111-1111-4111-8111-111111111111",
      language: "en",
      messages: [
        {
          id: "44444444-4444-4444-8444-444444444444",
          type: "Customer",
          content: "Merci beaucoup pour votre aide rapide",
          detectedLanguage: null,
          translations: null,
        },
      ],
    }),
    update: mockConversationUpdate,
  })),
}));

const mockTranslate = jest.fn(async (..._args: unknown[]) => {
  return new Map([
    ["44444444-4444-4444-8444-444444444444", { text: "Thank you", sourceLanguage: "fr" }],
  ]);
});
jest.mock("@server/services/translation.service", () => ({
  translationService: {
    translateTexts: (...args: unknown[]) => mockTranslate(...args),
    saveMessageTranslation: async () => undefined,
  },
}));
const mockConversationTexts = jest.fn(async (..._args: unknown[]) => []);
jest.mock("@server/services/conversation-translations.service", () => ({
  CONVERSATION_TEXT_FIELDS: ["title", "summary"],
  translateConversationTexts: (...args: unknown[]) => mockConversationTexts(...args),
}));

import { conversationsRouter } from "@server/routes/v1/conversations";
import { teamQuestionsRouter } from "@server/routes/v1/team-questions";
import { playbooksRouter } from "@server/routes/v1/playbooks";
import { documentsRouter } from "@server/routes/v1/documents";
import { docsAuditRouter } from "@server/routes/v1/docs-audit";
import { teamQuestionService } from "@server/services/team-questions/team-question.service";
import { PlaybookSuggestionService } from "@server/services/playbook-suggestion.service";
import { KnowledgeSuggestionService } from "@server/services/knowledge-suggestion.service";
import { LLMService } from "@server/services/core/llm.service";
import { jobRepository } from "@server/repositories/job.repository";
import type { Context } from "@server/trpc/context";

const UUID = "33333333-3333-4333-8333-333333333333";
const context = (hasScope: (resource: string, action: string) => boolean = () => true) =>
  ({
    user: { id: "user-1", authMethod: "jwt", hasScope, getRole: () => "owner" },
    organizationId: "11111111-1111-4111-8111-111111111111",
    req: { headers: {} },
    res: {},
  }) as unknown as Context;
const translateMessages = (ctx = context()) =>
  conversationsRouter.createCaller(ctx).translateMessages({ conversationId: UUID, language: "nl" });

describe("daily AI budget on routes", () => {
  const teamTranslate = jest.spyOn(teamQuestionService, "translateForReader");
  const playbookEdits = jest.spyOn(PlaybookSuggestionService.prototype, "suggestEdits");
  const documentEdits = jest.spyOn(KnowledgeSuggestionService.prototype, "suggest");
  const llmInvoke = jest.spyOn(LLMService.prototype, "invoke");
  const auditJob = jest.spyOn(jobRepository, "create");

  const routes: Array<[string, () => Promise<unknown>, () => jest.Mock]> = [
    ["conversations.translateMessages", () => translateMessages(), () => mockTranslate],
    [
      "conversations.translateTexts",
      () =>
        conversationsRouter
          .createCaller(context())
          .translateTexts({ conversationIds: [UUID], language: "nl" }),
      () => mockConversationTexts,
    ],
    [
      "teamQuestions.translate",
      () =>
        teamQuestionsRouter
          .createCaller(context())
          .translate({ questionIds: [UUID], language: "nl" }),
      () => teamTranslate as unknown as jest.Mock,
    ],
    [
      "playbooks.suggestEdits",
      () =>
        playbooksRouter.createCaller(context()).suggestEdits({ playbookId: UUID, feedback: "x" }),
      () => playbookEdits as unknown as jest.Mock,
    ],
    [
      "playbooks.generateInstructions",
      () => playbooksRouter.createCaller(context()).generateInstructions({ purpose: "Returns" }),
      () => llmInvoke as unknown as jest.Mock,
    ],
    [
      "documents.suggestEdits",
      () => documentsRouter.createCaller(context()).suggestEdits({ feedback: "x" }),
      () => documentEdits as unknown as jest.Mock,
    ],
    [
      "docsAudit.analyze",
      () => docsAuditRouter.createCaller(context()).analyze(),
      () => auditJob as unknown as jest.Mock,
    ],
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockUsedTokens = "0";
    mockRedisUp = true;
    teamTranslate.mockResolvedValue([]);
    playbookEdits.mockResolvedValue({} as never);
    documentEdits.mockResolvedValue({} as never);
    llmInvoke.mockResolvedValue("{}");
    auditJob.mockRejectedValue(new Error("not under test"));
  });

  it.each(routes)("%s starts no AI work over budget", async (_name, call, work) => {
    mockUsedTokens = "999999999999";

    await expect(call()).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "AI_BUDGET_REACHED",
    });
    expect(work()).not.toHaveBeenCalled();
  });

  it("lets calls through while Redis is down", async () => {
    mockUsedTokens = "999999999999";
    mockRedisUp = false;

    await translateMessages();
    expect(mockTranslate).toHaveBeenCalled();
  });

  it.each(routes.slice(0, 3))("%s is rate limited per user", async (name, call) => {
    await call();
    expect(mockRateLimit).toHaveBeenCalledWith(
      expect.stringContaining(":user-1"),
      1000,
      3600,
      false,
    );
  });

  it("limits the length of the playbook purpose", async () => {
    await expect(
      playbooksRouter.createCaller(context()).generateInstructions({ purpose: "a".repeat(4001) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(llmInvoke).not.toHaveBeenCalled();
  });

  it("changes the conversation's language only for callers who may write messages", async () => {
    await translateMessages(context((_resource, action) => action !== "create"));
    expect(mockTranslate).toHaveBeenCalled();
    expect(mockConversationUpdate).not.toHaveBeenCalled();

    await translateMessages();
    expect(mockConversationUpdate).toHaveBeenCalledWith(UUID, expect.any(String), {
      language: "fr",
    });
  });
});
