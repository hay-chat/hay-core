import { TRPCError } from "@trpc/server";
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * Public widget API (publicConversations.*): the guards in front of create.
 */

jest.mock("@server/config/env", () => ({
  config: {
    domain: { dashboard: "app.hay.chat", api: "api.hay.chat:443" },
    jwt: { secret: "test" },
  },
}));
const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));
jest.mock("@server/trpc", () => jest.requireActual("@server/trpc/init"));
jest.mock("@server/database/data-source", () => ({ AppDataSource: { isInitialized: false } }));

const mockCreateConversation = jest.fn(async (_orgId: string, _data: unknown) => ({
  id: "conv-1",
  created_at: new Date("2026-10-27T00:00:00Z"),
  addMessage: jest.fn(async () => undefined),
}));
jest.mock("@server/services/conversation.service", () => ({
  ConversationService: jest.fn(() => ({ createConversation: mockCreateConversation })),
}));
const mockConversation = jest.fn<() => unknown>(() => null);
type ProofResult = { success: boolean; newNonce?: string; error?: string };
const mockVerifyProof = jest.fn<(...args: unknown[]) => Promise<ProofResult>>(async () => ({
  success: false,
  error: "Invalid proof",
}));
jest.mock("@server/services/webchat/dpop-proof.service", () => ({
  ...jest.requireActual<typeof import("@server/services/webchat/dpop-proof.service")>(
    "@server/services/webchat/dpop-proof.service",
  ),
  verifyDPoPForRequest: (...args: unknown[]) => mockVerifyProof(...args),
}));
const mockFindMessage = jest.fn<() => Promise<unknown>>(async () => null);
const mockUpdateMessage = jest.fn(async () => undefined);
jest.mock("@server/repositories/message.repository", () => ({
  MessageRepository: jest.fn(() => ({ findById: mockFindMessage, update: mockUpdateMessage })),
}));
jest.mock("@server/services/orchestrator-queue.service", () => ({
  orchestratorQueueService: { enqueue: jest.fn(async () => undefined) },
}));
jest.mock("@server/services/dpop-cache.service", () => ({
  dpopCacheService: { generateNonce: jest.fn(async () => "nonce-1") },
}));
const mockFindVisitorConversations =
  jest.fn<(orgId: string, visitor: unknown, limit: number) => Promise<unknown[]>>();
const mockLastReplies = jest.fn<(ids: string[]) => Promise<Map<string, unknown>>>();
jest.mock("@server/repositories/conversation.repository", () => ({
  conversationRepository: {
    updateById: jest.fn(async () => undefined),
    findById: jest.fn(async () => mockConversation()),
    findWebConversationsForVisitor: (orgId: string, visitor: unknown, limit: number) =>
      mockFindVisitorConversations(orgId, visitor, limit),
    getLastWidgetReplies: (ids: string[]) => mockLastReplies(ids),
  },
}));
const mockAcknowledge = jest.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
jest.mock("@server/services/widget-events.service", () => ({
  CLIENT_MESSAGE_ID_MAX_LENGTH: 64,
  acknowledgeVisitorMessage: (...args: unknown[]) => mockAcknowledge(...args),
}));
class MockFeedbackMessageNotFoundError extends Error {}
const mockRateAsVisitor = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}));
jest.mock("@server/services/message-feedback.service", () => ({
  FeedbackMessageNotFoundError: MockFeedbackMessageNotFoundError,
  MessageFeedbackService: jest.fn(() => ({
    rateAsVisitor: (...args: unknown[]) => mockRateAsVisitor(...args),
  })),
}));
const mockFindCustomerById = jest.fn<() => Promise<unknown>>(async () => null);
const mockFindByEmail = jest.fn(async () => ({ id: "existing-customer" }));
const mockCreateCustomer = jest.fn(async (_data: unknown) => ({ id: "claimed-customer" }));
const mockUpdateCustomer = jest.fn(async (..._args: unknown[]) => ({}));
const mockFindByExternalId = jest.fn<(id: string, orgId: string) => Promise<unknown>>(
  async () => null,
);
jest.mock("@server/repositories/customer.repository", () => ({
  CustomerRepository: jest.fn(() => ({
    findByExternalId: mockFindByExternalId,
    findByEmail: mockFindByEmail,
    findByIdAndOrganization: mockFindCustomerById,
    create: mockCreateCustomer,
    update: mockUpdateCustomer,
  })),
}));

type IdentityClaim = { customerExternalId?: string; signature?: string; expiresAt?: number };
const mockVerifiedCustomerExternalId = jest.fn<
  (orgId: string, claim: IdentityClaim) => Promise<string | null>
>(async () => null);
jest.mock("@server/services/webchat/webchat-identity.service", () => ({
  verifiedCustomerExternalId: mockVerifiedCustomerExternalId,
}));

const mockFindOrganization = jest.fn<(id: string) => Promise<unknown>>();
jest.mock("@server/repositories/organization.repository", () => ({
  OrganizationRepository: jest.fn(() => ({ findById: mockFindOrganization })),
  organizationRepository: {},
}));

jest.mock("@server/repositories/webchat-settings.repository", () => ({
  webchatSettingsRepository: {},
}));
jest.mock("@server/services/storage.service", () => ({ storageService: {} }));

const mockIsEnabled = jest.fn<(orgId: string) => Promise<boolean>>();
const mockGetSettings =
  jest.fn<(orgId: string) => Promise<{ allowedDomains: string[]; preChatForm?: unknown }>>();
jest.mock("@server/services/webchat/webchat-settings.service", () => {
  const actual = jest.requireActual<
    typeof import("@server/services/webchat/webchat-settings.service")
  >("@server/services/webchat/webchat-settings.service");
  return {
    matchesAllowedDomains: actual.matchesAllowedDomains,
    webchatSettingsService: {
      isEnabled: mockIsEnabled,
      getSettings: mockGetSettings,
      isDomainAllowed: async (orgId: string, hostname: string | null) =>
        actual.matchesAllowedDomains((await mockGetSettings(orgId)).allowedDomains, hostname),
    },
  };
});

const mockMergeVisitorSecrets = jest.fn<(...args: unknown[]) => Promise<void>>(
  async () => undefined,
);
jest.mock("@server/services/conversation-secret.service", () => ({
  conversationSecretService: {
    mergeVisitorSecrets: (...args: unknown[]) => mockMergeVisitorSecrets(...args),
  },
}));

const mockRateLimited =
  jest.fn<
    (
      checks: Array<{ rule: string; id: string }>,
      options?: { failClosed?: boolean },
    ) => Promise<boolean>
  >();
jest.mock("@server/services/public-widget-limits", () => ({
  PUBLIC_WIDGET_LIMITS: { maxMessageLength: 4000 },
  isPublicWidgetRateLimited: mockRateLimited,
}));

type GateOutcomeMock = {
  decision: "allow" | "deny" | "flag";
  results: Array<{ pluginId: string; decision: string; reason?: string }>;
};
const mockRecordConsent = jest.fn<(event: unknown) => Promise<void>>(async () => undefined);
jest.mock("@server/services/webchat/consent-record.service", () => ({
  recordWebchatConsent: mockRecordConsent,
}));
const mockSaveHandoffEmail = jest.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
jest.mock("@server/services/web-follow-up.service", () => ({
  saveHandoffEmail: mockSaveHandoffEmail,
}));

const mockRunGates = jest.fn<(...args: unknown[]) => Promise<GateOutcomeMock>>(async () => ({
  decision: "allow",
  results: [],
}));
jest.mock("@server/services/webchat/webchat-extensions.service", () => ({
  webchatExtensionsService: { runGates: mockRunGates },
}));

const mockRecordCreateAttempt = jest.fn<(orgId: string, ip: string) => Promise<boolean>>(
  async () => false,
);
jest.mock("@server/services/webchat/under-attack.service", () => ({
  recordCreateAttempt: mockRecordCreateAttempt,
  isUnderAttack: async () => false,
}));

import {
  publicConversationsRouter,
  publicMetadata,
  withVisitorContext,
} from "@server/routes/v1/public-conversations";
import { getDatabaseContext } from "@server/database/organization-context";
import { MessageType } from "@server/database/entities/message.entity";
import { conversationRepository } from "@server/repositories/conversation.repository";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const createInput = {
  organizationId: ORG_ID,
  publicJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
};

function callerFor(headers: Record<string, string> = {}, ipAddress = "203.0.113.7") {
  return publicConversationsRouter.createCaller({
    user: null,
    organizationId: null,
    req: { headers },
    res: {},
    ipAddress,
  } as never);
}

describe("publicConversations.create allowed domains", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["shop.example.com", "*.brand.com"] });
    mockRateLimited.mockResolvedValue(false);
  });

  it("creates a conversation from an allowed origin", async () => {
    const result = await callerFor({ origin: "https://shop.example.com" }).create(createInput);
    expect(result).toMatchObject({ id: "conv-1", nonce: "nonce-1" });
  });

  it("accepts a subdomain of a wildcard entry", async () => {
    await expect(
      callerFor({ origin: "https://eu.brand.com" }).create(createInput),
    ).resolves.toMatchObject({ id: "conv-1" });
  });

  it("falls back to Referer when Origin is absent", async () => {
    await expect(
      callerFor({ referer: "https://shop.example.com/products/1" }).create(createInput),
    ).resolves.toMatchObject({ id: "conv-1" });
  });

  it("rejects an origin that is not on the list", async () => {
    await expect(
      callerFor({ origin: "https://evilbrand.com" }).create(createInput),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("rejects a request with no Origin or Referer when the list is restricted", async () => {
    await expect(callerFor().create(createInput)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("allows any site, and header-less clients, when the list is *", async () => {
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    await expect(callerFor().create(createInput)).resolves.toMatchObject({ id: "conv-1" });
  });

  it("always allows the Hay.chat dashboard (widget preview)", async () => {
    await expect(
      callerFor({ origin: "https://app.hay.chat" }).create(createInput),
    ).resolves.toMatchObject({ id: "conv-1" });
  });

  it("creates the conversation in the validated organization's database context", async () => {
    const seen: unknown[] = [];
    mockCreateConversation.mockImplementationOnce(async () => {
      seen.push(getDatabaseContext());
      return { id: "conv-1", created_at: new Date(), addMessage: jest.fn(async () => undefined) };
    });
    mockRunGates.mockImplementationOnce(async () => {
      seen.push(getDatabaseContext());
      return { decision: "allow", results: [] };
    });
    await callerFor({ origin: "https://shop.example.com" }).create(createInput);
    const inOrg = { kind: "organization", organizationId: ORG_ID };
    expect(seen).toEqual([inOrg, inOrg]);
    expect(getDatabaseContext()).toBeUndefined();
  });

  it.each([
    ["missing", null],
    ["suspended", { id: ORG_ID, suspendedAt: new Date(), settings: {} }],
  ])("runs nothing under a %s organization", async (_label, organization) => {
    mockFindOrganization.mockResolvedValue(organization);
    const seen: unknown[] = [];
    mockIsEnabled.mockImplementation(async () => {
      seen.push(getDatabaseContext());
      return true;
    });
    await expect(
      callerFor({ origin: "https://shop.example.com" }).create(createInput),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(seen).toEqual([]);
  });

  it("rejects unknown, suspended or webchat-disabled organizations", async () => {
    mockFindOrganization.mockResolvedValueOnce(null);
    await expect(callerFor().create(createInput)).rejects.toMatchObject({ code: "FORBIDDEN" });

    mockFindOrganization.mockResolvedValueOnce({ id: ORG_ID, suspendedAt: new Date() });
    await expect(callerFor().create(createInput)).rejects.toMatchObject({ code: "FORBIDDEN" });

    mockIsEnabled.mockResolvedValueOnce(false);
    await expect(callerFor().create(createInput)).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(mockCreateConversation).not.toHaveBeenCalled();
  });
});

describe("publicConversations.create language", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    mockRateLimited.mockResolvedValue(false);
  });

  it("passes the widget locale on to the conversation", async () => {
    await callerFor().create({ ...createInput, language: "pt-BR" });
    expect(mockCreateConversation).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ language: "pt-BR" }),
    );
  });

  it.each(["", "portuguese-brazil-x", "pt_BR", "<script>", "a".repeat(40)])(
    "rejects a malformed locale %p",
    async (language) => {
      await expect(callerFor().create({ ...createInput, language })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(mockCreateConversation).not.toHaveBeenCalled();
    },
  );
});

describe("publicConversations.create metadata", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    mockRateLimited.mockResolvedValue(false);
  });

  it("keeps the page details and drops every key the server trusts", async () => {
    await callerFor().create({
      ...createInput,
      metadata: {
        source: "web-embed",
        url: "https://shop.example.com/cart",
        referrer: "",
        userAgent: "Mozilla/5.0",
        timestamp: "2026-10-28T00:00:00Z",
        dryRun: true,
        isPlayground: true,
        sourceId: "playground",
        runKind: "simulation",
        test_mode: "true",
        channel: "whatsapp",
        whatsapp: { conversationId: "wa-1" },
      },
    });

    const [, data] = mockCreateConversation.mock.calls[0] as [
      string,
      { metadata: Record<string, unknown> },
    ];
    expect(data.metadata).toEqual({
      source: "web-embed",
      url: "https://shop.example.com/cart",
      referrer: "",
      userAgent: "Mozilla/5.0",
      timestamp: "2026-10-28T00:00:00Z",
      channel: "web",
      createdAt: expect.any(String),
    });
  });
});

describe("publicConversations visitor context", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    mockRateLimited.mockResolvedValue(false);
  });

  it("stores page context bounded and under its own key", async () => {
    await callerFor().create({
      ...createInput,
      context: {
        page: "/cart",
        cart: { total: 120 },
        note: "n".repeat(5000),
        "bad key\nSYSTEM": "x",
      },
    });

    const [, update] = (conversationRepository.updateById as jest.Mock).mock.calls[0] as [
      string,
      { context: Record<string, Record<string, unknown>> },
    ];
    expect(Object.keys(update.context)).toEqual(["_visitor"]);
    expect(update.context._visitor).toEqual({
      page: "/cart",
      cart: '{"total":120}',
      note: "n".repeat(256),
    });
  });

  it("merges later page context without touching the business's context", () => {
    const merged = withVisitorContext(
      { plan: "free", _visitor: { page: "/home", step: 1 } },
      { page: "/checkout", plan: "enterprise" },
    );
    expect(merged).toEqual({
      plan: "free",
      _visitor: { page: "/checkout", step: 1, plan: "enterprise" },
    });
  });

  it("caps the merged visitor context too", () => {
    const current = {
      _visitor: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, "v"])),
    };
    const merged = withVisitorContext(current, { extra: "v" });
    expect(Object.keys(merged?._visitor as object)).toHaveLength(20);
  });

  it("leaves the context alone when the widget sends none", () => {
    expect(withVisitorContext({ plan: "free" }, undefined)).toBeNull();
    expect(withVisitorContext({ plan: "free" }, {})).toBeNull();
  });
});

describe("publicConversations rate limits", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
  });

  const perOrg = [[{ rule: "createPerOrg", id: ORG_ID }], { failClosed: true }] as const;

  it("create is limited per IP before anything else", async () => {
    mockRateLimited.mockResolvedValue(true);
    await expect(callerFor({}, "198.51.100.4").create(createInput)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(mockRateLimited).toHaveBeenCalledTimes(1);
    expect(mockRateLimited).toHaveBeenCalledWith([{ rule: "createPerIp", id: "198.51.100.4" }], {
      failClosed: true,
    });
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("create is limited per org", async () => {
    mockRateLimited.mockImplementation(async (checks) => checks[0]?.rule === "createPerOrg");
    await expect(callerFor().create(createInput)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(mockRateLimited).toHaveBeenCalledWith(...perOrg);
    expect(mockRecordCreateAttempt).not.toHaveBeenCalled();
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("create does not spend the org budget on a refused origin", async () => {
    mockRateLimited.mockResolvedValue(false);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["shop.example.com"] });
    await expect(
      callerFor({ origin: "https://other.example" }).create(createInput),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const spent = mockRateLimited.mock.calls.flatMap(([checks]) => checks.map((c) => c.rule));
    expect(spent).toEqual(["createPerIp"]);
  });

  it("counts an IPv6 visitor by /64 and gives the gates the full address", async () => {
    mockRateLimited.mockResolvedValue(false);
    await callerFor({}, "2001:db8:1:2::9").create(createInput);
    expect(mockRateLimited).toHaveBeenCalledWith(
      [{ rule: "createPerIp", id: "2001:db8:1:2::/64" }],
      { failClosed: true },
    );
    expect(mockRecordCreateAttempt).toHaveBeenCalledWith(ORG_ID, "2001:db8:1:2::/64");
    expect(mockRunGates).toHaveBeenCalledWith(
      ORG_ID,
      "conversation.create",
      expect.objectContaining({ ip: "2001:db8:1:2::9" }),
    );
  });

  it("create is refused as unavailable when limits cannot be checked", async () => {
    mockRateLimited.mockRejectedValue(new TRPCError({ code: "SERVICE_UNAVAILABLE" }));
    await expect(callerFor({}, "198.51.100.4").create(createInput)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  const sendInput = {
    conversationId: "22222222-2222-4222-8222-222222222222",
    content: "hello",
    proof: "proof",
  };

  it("sendMessage is limited per IP before the proof is checked", async () => {
    mockRateLimited.mockResolvedValue(true);
    await expect(callerFor({}, "198.51.100.4").sendMessage(sendInput)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(mockRateLimited).toHaveBeenCalledTimes(1);
    expect(mockRateLimited).toHaveBeenCalledWith([{ rule: "messagePerIp", id: "198.51.100.4" }]);
  });

  it("sendMessage does not spend the per-conversation budget on an unverified proof", async () => {
    mockRateLimited.mockResolvedValue(false);
    await expect(callerFor().sendMessage(sendInput)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(mockRateLimited).not.toHaveBeenCalledWith([
      { rule: "messagePerConversation", id: sendInput.conversationId },
    ]);
  });

  it("sendMessage rejects content over the length cap", async () => {
    mockRateLimited.mockResolvedValue(false);
    await expect(
      callerFor().sendMessage({ ...sendInput, content: "x".repeat(4001) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockRateLimited).not.toHaveBeenCalled();
  });
});

describe("publicConversations.sendAttachment guards (D8-9)", () => {
  beforeEach(() => jest.clearAllMocks());

  const attachmentInput = {
    conversationId: "22222222-2222-4222-8222-222222222222",
    data: Buffer.from("abc").toString("base64"),
    mimeType: "image/jpeg" as const,
    filename: "photo.jpg",
    proof: "proof",
  };

  it("is limited per IP before the proof is checked", async () => {
    mockRateLimited.mockResolvedValue(true);
    await expect(
      callerFor({}, "198.51.100.4").sendAttachment(attachmentInput),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(mockRateLimited).toHaveBeenCalledTimes(1);
    expect(mockRateLimited).toHaveBeenCalledWith(
      [{ rule: "attachmentPerIp", id: "198.51.100.4" }],
      { failClosed: true },
    );
  });

  it("requires a valid proof for the conversation (ownership) before anything is stored", async () => {
    mockRateLimited.mockResolvedValue(false);
    await expect(callerFor().sendAttachment(attachmentInput)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(mockRateLimited).not.toHaveBeenCalledWith(
      [{ rule: "attachmentPerConversation", id: attachmentInput.conversationId }],
      { failClosed: true },
    );
  });

  it("refuses types other than images and PDF", async () => {
    mockRateLimited.mockResolvedValue(false);
    await expect(
      callerFor().sendAttachment({ ...attachmentInput, mimeType: "video/mp4" as never }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockRateLimited).not.toHaveBeenCalled();
  });
});

describe("publicConversations.submitCsat guards", () => {
  beforeEach(() => jest.clearAllMocks());

  const csatInput = {
    conversationId: "22222222-2222-4222-8222-222222222222",
    rating: 4,
    proof: "proof",
  };

  it("is limited per IP before the proof is checked", async () => {
    mockRateLimited.mockResolvedValue(true);
    await expect(callerFor({}, "198.51.100.4").submitCsat(csatInput)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(mockRateLimited).toHaveBeenCalledWith([{ rule: "messagePerIp", id: "198.51.100.4" }]);
  });

  it("requires a valid proof for the conversation before the rating is stored", async () => {
    mockRateLimited.mockResolvedValue(false);
    const { conversationRepository } = jest.requireMock<{
      conversationRepository: { updateById: jest.Mock };
    }>("@server/repositories/conversation.repository");
    await expect(callerFor().submitCsat(csatInput)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(conversationRepository.updateById).not.toHaveBeenCalled();
  });

  describe("database context", () => {
    const ended = { id: csatInput.conversationId, organization_id: ORG_ID, status: "closed" };

    it("looks the conversation up in a system context and stores the rating in its organization", async () => {
      mockRateLimited.mockResolvedValue(false);
      mockVerifyProof.mockResolvedValueOnce({ success: true, newNonce: "n" });
      const seen: unknown[] = [];
      mockConversation.mockImplementationOnce(() => {
        seen.push(getDatabaseContext());
        return ended;
      });
      jest.mocked(conversationRepository.updateById).mockImplementationOnce((async () => {
        seen.push(getDatabaseContext());
      }) as never);
      await expect(callerFor().submitCsat(csatInput)).resolves.toMatchObject({ saved: true });
      expect(seen).toEqual([
        {
          kind: "system",
          reason:
            "public conversation: find the organization of a conversation the caller holds the key for",
        },
        { kind: "organization", organizationId: ORG_ID },
      ]);
    });

    it("runs nothing under any organization for an unknown conversation", async () => {
      mockRateLimited.mockResolvedValue(false);
      mockVerifyProof.mockResolvedValueOnce({ success: true, newNonce: "n" });
      mockConversation.mockReturnValueOnce(null);
      await expect(callerFor().submitCsat(csatInput)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(conversationRepository.updateById).not.toHaveBeenCalled();
    });
  });

  it.each([0, 6, 3.5])("rejects a rating of %p", async (rating) => {
    mockRateLimited.mockResolvedValue(false);
    await expect(callerFor().submitCsat({ ...csatInput, rating })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(mockRateLimited).not.toHaveBeenCalled();
  });
});

describe("publicConversations.create plugin gates", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    mockRateLimited.mockResolvedValue(false);
  });

  it("passes the challenge token and page host to the gates", async () => {
    await callerFor({ origin: "https://shop.example.com" }).create({
      ...createInput,
      challengeToken: "tok",
    });
    expect(mockRunGates).toHaveBeenCalledWith(
      ORG_ID,
      "conversation.create",
      expect.objectContaining({
        token: "tok",
        pageHostname: "shop.example.com",
        frameHostname: "api.hay.chat",
      }),
    );
  });

  it("counts the attempt and tells the gates when the org is under attack", async () => {
    mockRecordCreateAttempt.mockResolvedValueOnce(true);
    await callerFor().create(createInput);
    expect(mockRecordCreateAttempt).toHaveBeenCalledWith(ORG_ID, expect.any(String));
    expect(mockRunGates).toHaveBeenCalledWith(
      ORG_ID,
      "conversation.create",
      expect.objectContaining({ underAttack: true }),
    );
  });

  it("refuses with VERIFICATION_FAILED and creates nothing when a gate denies", async () => {
    mockRunGates.mockResolvedValueOnce({
      decision: "deny",
      results: [{ pluginId: "p", decision: "deny", reason: "invalid_token" }],
    });
    await expect(callerFor().create(createInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "VERIFICATION_FAILED",
    });
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("creates a flagged conversation and records the bot check", async () => {
    const results = [{ pluginId: "p", decision: "flag", reason: "provider_unavailable" }];
    mockRunGates.mockResolvedValueOnce({ decision: "flag", results });
    await callerFor().create(createInput);
    const data = mockCreateConversation.mock.calls[0][1] as { metadata: Record<string, unknown> };
    expect(data.metadata.botCheck).toMatchObject({ decision: "flag", results });
  });
});

describe("publicConversations.create customer link (D1)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    mockRateLimited.mockResolvedValue(false);
    mockFindByExternalId.mockResolvedValue({ id: "customer-ana" });
  });

  it("links the store's customer when the id is signed", async () => {
    mockVerifiedCustomerExternalId.mockResolvedValue("ana@shop.com");

    await callerFor().create({
      ...createInput,
      customerExternalId: "ana@shop.com",
      customerExternalIdSignature: "a".repeat(64),
    });

    expect(mockVerifiedCustomerExternalId).toHaveBeenCalledWith(ORG_ID, {
      customerExternalId: "ana@shop.com",
      signature: "a".repeat(64),
      expiresAt: undefined,
    });
    expect(mockFindByExternalId).toHaveBeenCalledWith("ana@shop.com", ORG_ID);
    expect(mockCreateConversation).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ customer_id: "customer-ana" }),
    );
  });

  it.each([
    ["unsigned", undefined],
    ["wrongly signed", "b".repeat(64)],
  ])("never links an %s id: the visitor gets a fresh customer", async (_label, signature) => {
    mockVerifiedCustomerExternalId.mockResolvedValue(null);

    await callerFor().create({
      ...createInput,
      customerExternalId: "ana@shop.com",
      ...(signature ? { customerExternalIdSignature: signature } : {}),
    });

    expect(mockFindByExternalId).not.toHaveBeenCalled();
    expect(mockCreateConversation).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ customer_id: null }),
    );
  });

  it("a signed id with no matching customer stays anonymous", async () => {
    mockVerifiedCustomerExternalId.mockResolvedValue("new@shop.com");
    mockFindByExternalId.mockResolvedValue(null);

    await callerFor().create({
      ...createInput,
      customerExternalId: "new@shop.com",
      customerExternalIdSignature: "c".repeat(64),
    });

    expect(mockCreateConversation).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ customer_id: null }),
    );
  });
});

describe("publicConversations.create pre-chat form", () => {
  const form = {
    id: "prechat",
    fields: [
      { name: "email", label: "Email", type: "email", required: true, mapToCustomer: "email" },
    ],
  };
  const answers = { response: { email: "someone@example.com" } };
  const origin = { origin: "https://shop.example.com" };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["shop.example.com"], preChatForm: form });
    mockRateLimited.mockResolvedValue(false);
    mockVerifiedCustomerExternalId.mockResolvedValue(null);
  });

  it("refuses answers when the organization has no form, whatever schema is sent", async () => {
    mockGetSettings.mockResolvedValue({ allowedDomains: ["shop.example.com"], preChatForm: null });
    await expect(
      callerFor(origin).create({
        ...createInput,
        preChatForm: { schema: form, ...answers },
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("validates against the organization's form, not one the client sends", async () => {
    const forged = { id: "forged", fields: [{ name: "other", label: "x", type: "text" }] };
    await expect(
      callerFor(origin).create({
        ...createInput,
        preChatForm: { schema: forged, response: { other: "x" } },
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("gives a typed email its own record instead of linking the matching customer", async () => {
    await callerFor(origin).create({ ...createInput, preChatForm: answers });
    expect(mockFindByEmail).not.toHaveBeenCalled();
    expect(mockCreateCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ email: "someone@example.com" }),
    );
    expect(mockCreateConversation).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        customer_id: "claimed-customer",
        metadata: expect.objectContaining({ customerLinkSource: "prechat_email" }),
      }),
    );
  });

  it("does not change a signed customer from form answers", async () => {
    mockVerifiedCustomerExternalId.mockResolvedValue("c-1");
    mockFindByExternalId.mockResolvedValue({ id: "signed-customer" });
    await callerFor(origin).create({ ...createInput, preChatForm: answers });
    expect(mockUpdateCustomer).not.toHaveBeenCalled();
    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockCreateConversation).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({
        customer_id: "signed-customer",
        metadata: expect.objectContaining({ customerLinkSource: "webchat_signature" }),
      }),
    );
  });

  it("does not let the browser set the link source", () => {
    expect(publicMetadata({ customerLinkSource: "webchat_signature" })).toEqual({});
  });

  it.each([
    ["an oversized answer", { name: "x".repeat(10_000) }],
    ["an oversized field name", { ["x".repeat(201)]: "a" }],
    ["too many fields", Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${i}`, "a"]))],
  ])("refuses %s at the input", async (_label, response) => {
    await expect(
      callerFor().create({ ...createInput, preChatForm: { response } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockGetSettings).not.toHaveBeenCalled();
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });
});

describe("publicConversations DPoP proofs", () => {
  const conversationId = "22222222-2222-4222-8222-222222222222";

  beforeEach(() => jest.clearAllMocks());

  it("checks a proof against the procedure called, not what the body names", async () => {
    await callerFor({ host: "chat.selfhosted.test" })
      .getMessages({
        conversationId,
        proof: "proof",
        method: "GET",
        url: "https://elsewhere.test/anything",
      } as never)
      .catch(() => undefined);

    expect(mockVerifyProof).toHaveBeenCalledWith(conversationId, "proof", {
      method: "POST",
      path: "/v1/publicConversations.getMessages",
      schemes: ["http:", "https:"],
      hosts: ["api.hay.chat:443", "chat.selfhosted.test"],
    });
  });
});

describe("publicConversations.submitForm", () => {
  const conversationId = "22222222-2222-4222-8222-222222222222";
  const messageId = "33333333-3333-4333-8333-333333333333";
  const schema = {
    id: "details",
    fields: [
      { name: "name", label: "Name", type: "text", mapToCustomer: "name" },
      { name: "phone", label: "Phone", type: "text", mapToCustomer: "phone" },
    ],
  };
  const input = {
    conversationId,
    messageId,
    response: { name: "Sam Typed", phone: "+15550100" },
    proof: "proof",
  };
  const conversation = (metadata: Record<string, unknown>) => ({
    id: conversationId,
    organization_id: ORG_ID,
    customer_id: "customer-1",
    context: {},
    metadata,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null });
    mockIsEnabled.mockResolvedValue(true);
    mockVerifyProof.mockResolvedValueOnce({ success: true, newNonce: "nonce-2" });
    mockFindMessage.mockResolvedValue({
      id: messageId,
      conversation_id: conversationId,
      type: MessageType.FORM,
      metadata: { ui: { kind: "form", schema, status: "PENDING" } },
    });
  });

  it("keeps answers as visitor context and leaves a signed customer untouched", async () => {
    mockConversation.mockReturnValueOnce(conversation({ customerLinkSource: "webchat_signature" }));
    const { conversationRepository } = jest.requireMock<{
      conversationRepository: { updateById: jest.Mock };
    }>("@server/repositories/conversation.repository");

    await callerFor().submitForm(input);

    expect(conversationRepository.updateById).toHaveBeenCalledWith(conversationId, {
      context: expect.objectContaining({
        _visitor: expect.objectContaining({ name: "Sam Typed" }),
      }),
    });
    expect(mockUpdateCustomer).not.toHaveBeenCalled();
  });

  it("refuses an oversized answer at the input", async () => {
    await expect(
      callerFor().submitForm({ ...input, response: { name: "x".repeat(10_000) } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockVerifyProof).not.toHaveBeenCalled();
    mockVerifyProof.mockReset();
  });

  it("is refused once webchat is turned off", async () => {
    mockIsEnabled.mockResolvedValue(false);
    mockConversation.mockReturnValueOnce(conversation({}));
    await expect(callerFor().submitForm(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mockUpdateMessage).not.toHaveBeenCalled();
  });

  it("stores the page's private context before the AI resumes", async () => {
    mockConversation.mockReturnValueOnce(conversation({}));
    await callerFor().submitForm({ ...input, privateContext: { bearerToken: "fresh-token" } });
    expect(mockMergeVisitorSecrets).toHaveBeenCalledWith(
      conversationId,
      { bearerToken: "fresh-token" },
      32,
    );
  });

  it("only fills empty fields of a customer created from a typed email", async () => {
    mockConversation.mockReturnValueOnce(conversation({ customerLinkSource: "prechat_email" }));
    mockFindCustomerById.mockResolvedValueOnce({ id: "customer-1", name: null, phone: "+1999" });

    await callerFor().submitForm(input);

    expect(mockUpdateCustomer).toHaveBeenCalledWith("customer-1", ORG_ID, { name: "Sam Typed" });
  });
});

describe("publicConversations.sendMessage acks (C3)", () => {
  const conversationId = "22222222-2222-4222-8222-222222222222";
  const addMessage = jest.fn(async (data: Record<string, unknown>) => ({
    id: "msg-1",
    created_at: new Date(),
    ...data,
  }));

  beforeEach(() => {
    jest.clearAllMocks();
    mockRateLimited.mockResolvedValue(false);
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null });
    mockIsEnabled.mockResolvedValue(true);
    mockVerifyProof.mockResolvedValue({ success: true, newNonce: "nonce-2" });
    mockConversation.mockReturnValue({
      id: conversationId,
      organization_id: ORG_ID,
      channel: "web",
      context: null,
      addMessage,
    });
  });

  it("keeps the widget's id on the message and acknowledges it", async () => {
    await callerFor().sendMessage({
      conversationId,
      content: "hello",
      proof: "proof",
      clientMessageId: "local-1",
    });

    expect(addMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ clientMessageId: "local-1" }),
      }),
    );
    expect(mockAcknowledge).toHaveBeenCalledWith(
      expect.objectContaining({ id: conversationId }),
      expect.objectContaining({ id: "msg-1" }),
    );
  });

  it("refuses an oversized client id", async () => {
    await expect(
      callerFor().sendMessage({
        conversationId,
        content: "hello",
        proof: "proof",
        clientMessageId: "x".repeat(65),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it.each([
    ["webchat is turned off", { suspendedAt: null }, false],
    ["the organization is suspended", { suspendedAt: new Date() }, true],
  ])("refuses writes when %s", async (_label, organization, enabled) => {
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, ...organization });
    mockIsEnabled.mockResolvedValue(enabled);

    await expect(
      callerFor().sendMessage({ conversationId, content: "hello", proof: "proof" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Webchat is not available" });
    await expect(
      callerFor().setContactEmail({ conversationId, email: "a@b.co", proof: "proof" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(addMessage).not.toHaveBeenCalled();
    expect(mockSaveHandoffEmail).not.toHaveBeenCalled();
  });
});

describe("publicConversations private context (HAY-252)", () => {
  const conversationId = "22222222-2222-4222-8222-222222222222";
  const TOKEN = "visitor-bearer-token-123";
  const order: string[] = [];
  const addMessage = jest.fn(async (data: Record<string, unknown>) => {
    order.push("addMessage");
    return { id: "msg-1", created_at: new Date(), ...data };
  });

  beforeEach(() => {
    jest.clearAllMocks();
    order.length = 0;
    mockMergeVisitorSecrets.mockImplementation(async () => {
      order.push("store");
    });
    mockRateLimited.mockResolvedValue(false);
    mockVerifyProof.mockResolvedValue({ success: true, newNonce: "nonce-2" });
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    mockConversation.mockReturnValue({
      id: conversationId,
      organization_id: ORG_ID,
      channel: "web",
      context: null,
      metadata: {},
      addMessage,
    });
  });

  it("stores the page's private values before the message is added", async () => {
    await callerFor().sendMessage({
      conversationId,
      content: "where is my order?",
      proof: "proof",
      privateContext: { bearerToken: TOKEN, bad: 5 },
    });

    expect(order).toEqual(["store", "addMessage"]);
    expect(mockMergeVisitorSecrets).toHaveBeenCalledWith(
      conversationId,
      { bearerToken: TOKEN },
      32,
    );
  });

  it("never puts the value in the context, the message or the metadata", async () => {
    await callerFor().sendMessage({
      conversationId,
      content: "hi",
      proof: "proof",
      context: { page: "/cart" },
      privateContext: { bearerToken: TOKEN },
    });

    const written = JSON.stringify([
      (conversationRepository.updateById as jest.Mock).mock.calls,
      (conversationRepository as unknown as { mergeMetadata?: jest.Mock }).mergeMetadata?.mock
        ?.calls,
      addMessage.mock.calls,
    ]);
    expect(written).not.toContain(TOKEN);
  });

  it("still sends the message when the private value is malformed", async () => {
    const res = await callerFor().sendMessage({
      conversationId,
      content: "hi",
      proof: "proof",
      privateContext: "not an object",
    });
    expect(res.messageId).toBe("msg-1");
    expect(mockMergeVisitorSecrets).not.toHaveBeenCalled();
  });

  it("still sends the message when storing fails", async () => {
    mockMergeVisitorSecrets.mockRejectedValue(new Error("redis down"));
    const res = await callerFor().sendMessage({
      conversationId,
      content: "hi",
      proof: "proof",
      privateContext: { bearerToken: TOKEN },
    });
    expect(res.messageId).toBe("msg-1");
  });

  it("stores the values on create, outside the conversation context", async () => {
    await callerFor().create({
      ...createInput,
      context: { page: "/cart" },
      privateContext: { bearerToken: TOKEN },
    });

    expect(mockMergeVisitorSecrets).toHaveBeenCalledWith("conv-1", { bearerToken: TOKEN }, 32);
    expect(
      JSON.stringify((conversationRepository.updateById as jest.Mock).mock.calls),
    ).not.toContain(TOKEN);
    expect(JSON.stringify(mockCreateConversation.mock.calls)).not.toContain(TOKEN);
  });
});

describe("publicConversations.rateMessage (C3)", () => {
  const conversationId = "22222222-2222-4222-8222-222222222222";
  const messageId = "44444444-4444-4444-8444-444444444444";
  const rateInput = { conversationId, messageId, rating: "up" as const, proof: "proof" };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRateLimited.mockResolvedValue(false);
    mockVerifyProof.mockResolvedValue({ success: true, newNonce: "nonce-2" });
    mockConversation.mockReturnValue({ id: conversationId, organization_id: ORG_ID });
  });

  it("stores the visitor's rating behind the conversation's proof", async () => {
    await expect(callerFor().rateMessage(rateInput)).resolves.toEqual({
      saved: true,
      nonce: "nonce-2",
      error: null,
    });
    expect(mockVerifyProof).toHaveBeenCalledWith(
      conversationId,
      "proof",
      expect.objectContaining({ path: "/v1/publicConversations.rateMessage" }),
    );
    expect(mockRateAsVisitor).toHaveBeenCalledWith(
      expect.objectContaining({ id: conversationId }),
      messageId,
      "up",
    );
  });

  it("refuses without a valid proof", async () => {
    mockVerifyProof.mockResolvedValue({ success: false, error: "Public key mismatch" });
    await expect(callerFor().rateMessage(rateInput)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(mockRateAsVisitor).not.toHaveBeenCalled();
  });

  it("returns a fresh nonce when the proof's nonce expired", async () => {
    mockVerifyProof.mockResolvedValue({
      success: false,
      error: "Invalid or expired nonce",
      newNonce: "fresh",
    });
    await expect(callerFor().rateMessage(rateInput)).resolves.toEqual({
      saved: false,
      nonce: "fresh",
      error: "NONCE_EXPIRED",
    });
  });

  it("answers NOT_FOUND for a message that is not an AI answer of this conversation", async () => {
    mockRateAsVisitor.mockRejectedValueOnce(new MockFeedbackMessageNotFoundError());
    await expect(callerFor().rateMessage(rateInput)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("only takes up or down", async () => {
    await expect(
      callerFor().rateMessage({ ...rateInput, rating: "meh" as never }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("publicConversations.listMine (C3)", () => {
  const mine = "22222222-2222-4222-8222-222222222222";
  const notMine = "33333333-3333-4333-8333-333333333333";

  beforeEach(() => {
    jest.clearAllMocks();
    mockRateLimited.mockResolvedValue(false);
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, assistantName: "Hay" });
    mockVerifyProof.mockImplementation(async (conversationId) => ({
      success: conversationId === mine,
    }));
    mockFindVisitorConversations.mockImplementation(async (_org, visitor) =>
      (visitor as { conversationIds: string[] }).conversationIds.map((id) => ({
        id,
        status: "resolved",
      })),
    );
    mockLastReplies.mockResolvedValue(
      new Map([
        [
          mine,
          {
            id: "m1",
            type: "BotAgent",
            content: "Your order   shipped\ntoday.",
            created_at: new Date("2026-11-01T10:00:00Z"),
            metadata: null,
          },
        ],
      ]),
    );
  });

  it("lists only conversations whose key the browser proves, read-only", async () => {
    const list = await callerFor().listMine({
      organizationId: ORG_ID,
      conversations: [
        { conversationId: mine, proof: "p1" },
        { conversationId: notMine, proof: "p2" },
      ],
    });

    expect(mockVerifyProof).toHaveBeenCalledWith(
      mine,
      "p1",
      expect.objectContaining({ path: "/v1/publicConversations.listMine" }),
      { checkNonce: false },
    );
    expect(mockFindVisitorConversations).toHaveBeenCalledWith(
      ORG_ID,
      { conversationIds: [mine], customerId: null },
      20,
    );
    expect(list).toEqual([
      {
        id: mine,
        status: "closed",
        lastMessagePreview: "Your order shipped today.",
        lastMessageAt: "2026-11-01T10:00:00.000Z",
        lastSenderName: "Hay",
        resumable: true,
      },
    ]);
  });

  it("adds the signed-in customer's conversations", async () => {
    mockVerifiedCustomerExternalId.mockResolvedValueOnce("ext-1");
    mockFindByExternalId.mockResolvedValueOnce({ id: "customer-1" });

    await callerFor().listMine({
      organizationId: ORG_ID,
      customerExternalId: "ext-1",
      customerExternalIdSignature: "sig",
    });

    expect(mockVerifiedCustomerExternalId).toHaveBeenCalledWith(ORG_ID, {
      customerExternalId: "ext-1",
      signature: "sig",
      expiresAt: undefined,
    });
    expect(mockFindVisitorConversations).toHaveBeenCalledWith(
      ORG_ID,
      { conversationIds: [], customerId: "customer-1" },
      20,
    );
  });

  it("an unsigned customer id lists nothing", async () => {
    mockFindVisitorConversations.mockResolvedValue([]);
    await expect(
      callerFor().listMine({ organizationId: ORG_ID, customerExternalId: "ext-1" }),
    ).resolves.toEqual([]);
    expect(mockFindByExternalId).not.toHaveBeenCalled();
  });

  it("checks one proof per conversation", async () => {
    await callerFor().listMine({
      organizationId: ORG_ID,
      conversations: Array.from({ length: 20 }, (_, i) => ({
        conversationId: mine,
        proof: `p${i}`,
      })),
    });
    expect(mockVerifyProof).toHaveBeenCalledTimes(1);
    expect(mockVerifyProof).toHaveBeenCalledWith(mine, "p0", expect.anything(), {
      checkNonce: false,
    });
  });

  it("caps the proofs a request may carry", async () => {
    await expect(
      callerFor().listMine({
        organizationId: ORG_ID,
        conversations: Array.from({ length: 21 }, () => ({ conversationId: mine, proof: "p" })),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("publicConversations customer identity forms", () => {
  const SECRET = "org-identity-secret";
  const identity = jest.requireActual<
    typeof import("@server/services/webchat/webchat-identity.service")
  >("@server/services/webchat/webchat-identity.service");
  let requireExpiring = false;
  const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
  const expiring = (id: string, expiresAt: number) => ({
    customerExternalId: id,
    customerExternalIdExpiresAt: expiresAt,
    customerExternalIdSignature: identity.signExpiringCustomerExternalId(SECRET, id, expiresAt),
  });
  const legacy = (id: string) => ({
    customerExternalId: id,
    customerExternalIdSignature: identity.signCustomerExternalId(SECRET, id),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    requireExpiring = false;
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null, settings: {} });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["*"] });
    mockRateLimited.mockResolvedValue(false);
    mockFindByExternalId.mockResolvedValue({ id: "customer-ana" });
    mockFindVisitorConversations.mockResolvedValue([]);
    // The route's input goes through the real check, with a fixed secret.
    mockVerifiedCustomerExternalId.mockImplementation(async (_organizationId, claim) =>
      identity.checkCustomerIdentity(SECRET, claim, {
        requireExpiring,
        nowSeconds: Math.floor(Date.now() / 1000),
      }).valid
        ? (claim.customerExternalId ?? null)
        : null,
    );
  });

  afterAll(() => {
    mockVerifiedCustomerExternalId.mockReset();
    mockVerifiedCustomerExternalId.mockResolvedValue(null);
  });

  const createdFor = async (claim: Record<string, unknown>) => {
    await callerFor().create({ ...createInput, ...claim });
    return (mockCreateConversation.mock.calls[0][1] as { customer_id: string | null }).customer_id;
  };
  const listedFor = async (claim: Record<string, unknown>) => {
    await callerFor().listMine({ organizationId: ORG_ID, ...claim });
    const call = mockFindVisitorConversations.mock.calls[0] as unknown as [
      string,
      { customerId: string | null },
    ];
    return call[1].customerId;
  };

  it("create links the customer for an expiring signature", async () => {
    expect(await createdFor(expiring("ana@shop.com", inAnHour()))).toBe("customer-ana");
  });

  it("create leaves an expired or far-future signature anonymous", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await createdFor(expiring("ana@shop.com", now - 3600))).toBeNull();
    mockCreateConversation.mockClear();
    expect(await createdFor(expiring("ana@shop.com", now + 30 * 86400))).toBeNull();
    expect(mockFindByExternalId).not.toHaveBeenCalled();
  });

  it("create refuses an expiry that was changed after signing", async () => {
    const claim = expiring("ana@shop.com", inAnHour());
    expect(
      await createdFor({
        ...claim,
        customerExternalIdExpiresAt: claim.customerExternalIdExpiresAt + 600,
      }),
    ).toBeNull();
  });

  it("create links a legacy signature until the organization requires an expiry", async () => {
    expect(await createdFor(legacy("ana@shop.com"))).toBe("customer-ana");

    requireExpiring = true;
    mockCreateConversation.mockClear();

    expect(await createdFor(legacy("ana@shop.com"))).toBeNull();
    mockCreateConversation.mockClear();
    expect(await createdFor(expiring("ana@shop.com", inAnHour()))).toBe("customer-ana");
  });

  it("listMine lists the customer's conversations for an expiring signature only until it expires", async () => {
    expect(await listedFor(expiring("ana@shop.com", inAnHour()))).toBe("customer-ana");
    mockFindVisitorConversations.mockClear();
    expect(
      await listedFor(expiring("ana@shop.com", Math.floor(Date.now() / 1000) - 3600)),
    ).toBeNull();
  });

  it("listMine follows the organization's switch for the legacy form", async () => {
    expect(await listedFor(legacy("ana@shop.com"))).toBe("customer-ana");
    requireExpiring = true;
    mockFindVisitorConversations.mockClear();
    expect(await listedFor(legacy("ana@shop.com"))).toBeNull();
  });

  it("refuses an expiry that is not a whole number", async () => {
    await expect(
      callerFor().listMine({
        organizationId: ORG_ID,
        ...legacy("ana@shop.com"),
        customerExternalIdExpiresAt: 1.5,
      }),
    ).rejects.toThrow();
  });
});

describe("publicConversations.recordConsent", () => {
  const consent = { organizationId: ORG_ID, action: "grant" as const, mode: "strict" as const };
  const shop = { origin: "https://shop.example.com" };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRateLimited.mockResolvedValue(false);
    mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: null });
    mockIsEnabled.mockResolvedValue(true);
    mockGetSettings.mockResolvedValue({ allowedDomains: ["shop.example.com"] });
  });

  it.each(["https://shop.example.com", "https://app.hay.chat"])(
    "records a decision made on %s",
    async (origin) => {
      await expect(callerFor({ origin }).recordConsent(consent)).resolves.toEqual({
        recorded: true,
      });
      expect(mockRecordConsent).toHaveBeenCalledWith(consent);
    },
  );

  it.each([
    ["webchat is turned off", () => mockIsEnabled.mockResolvedValue(false), shop],
    ["the organization is unknown", () => mockFindOrganization.mockResolvedValue(null), shop],
    [
      "the organization is suspended",
      () => mockFindOrganization.mockResolvedValue({ id: ORG_ID, suspendedAt: new Date() }),
      shop,
    ],
    ["the origin is not allowed", () => undefined, { origin: "https://other.example" }],
  ])("records nothing when %s", async (_label, arrange, headers) => {
    arrange();
    await expect(callerFor(headers).recordConsent(consent)).resolves.toEqual({ recorded: false });
    expect(mockRecordConsent).not.toHaveBeenCalled();
  });

  it("is capped per organization, apart from the new-conversation budget", async () => {
    mockRateLimited.mockImplementation(async (checks) => checks[0]?.rule === "createPerOrg");
    await expect(callerFor(shop).recordConsent(consent)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(mockRateLimited).toHaveBeenCalledWith([
      { rule: "createPerOrg", id: `consent:${ORG_ID}` },
    ]);
    expect(mockRecordConsent).not.toHaveBeenCalled();
  });
});
