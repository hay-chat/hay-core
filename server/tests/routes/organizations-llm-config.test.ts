import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * organizations.updateLlmConfig / getModelCatalog — an organization on the included
 * key can only put the operator's tier models on a tier; one with its own key keeps
 * a free choice.
 */

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));

const mockFindOne = jest.fn<(id: string) => Promise<unknown>>();
const mockPatch = jest.fn<(id: string, patch: unknown) => Promise<void>>();
jest.mock("@server/services/organization.service", () => ({
  organizationService: {
    findOne: (id: string) => mockFindOne(id),
    patchSettings: (id: string, patch: unknown) => mockPatch(id, patch),
  },
}));

const mockInvalidate = jest.fn();
jest.mock("@server/services/llm/llm-provider.factory", () => ({
  llmProviderFactory: { invalidate: (id: string) => mockInvalidate(id) },
}));

import { organizationsRouter } from "@server/routes/v1/organizations";
import { MANAGED_CHAT_MODELS, PROVIDER_TIER_DEFAULTS } from "@server/services/llm/tier-maps";
import type { Context } from "@server/trpc/context";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const ctx = {
  user: {
    id: "user-1",
    hasScope: () => true,
    getRole: () => "owner",
    userOrganization: { organization: {} },
  },
  organizationId: ORG_ID,
  req: { headers: {} },
  res: {},
} as unknown as Context;
const caller = () => organizationsRouter.createCaller(ctx);

const included = PROVIDER_TIER_DEFAULTS["openai-compatible"];
const input = (tiers: { easy: string; medium: string; hard: string }, apiKey?: string) => ({
  chat: { provider: "openai-compatible" as const, vendor: "openai" as const, apiKey, tiers },
  embedding: { model: "text-embedding-3-small" },
});

describe("organizations LLM config models", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOne.mockResolvedValue({ id: ORG_ID, settings: {} });
  });

  it("refuses a model that is not included when the organization has no key of its own", async () => {
    await expect(
      caller().updateLlmConfig(input({ ...included, hard: "o1" })),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("refuses it when the save also drops the stored key", async () => {
    mockFindOne.mockResolvedValue({
      id: ORG_ID,
      settings: {
        llm: { chat: { provider: "openai-compatible", apiKeyEncrypted: "enc" }, embedding: {} },
      },
    });
    const withClear = input({ ...included, hard: "o1" });
    await expect(
      caller().updateLlmConfig({ ...withClear, chat: { ...withClear.chat, clearApiKey: true } }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("saves the included models without a key", async () => {
    await expect(caller().updateLlmConfig(input(included))).resolves.toEqual({ success: true });
    expect(mockPatch).toHaveBeenCalled();
  });

  it("saves any model id for an organization with its own key", async () => {
    await expect(
      caller().updateLlmConfig(input({ easy: "o1", medium: "o1", hard: "o1" }, "sk-own")),
    ).resolves.toEqual({ success: true });
    expect(mockPatch).toHaveBeenCalled();
  });

  it("refuses an embedding model outside the catalog and an over-long model id", async () => {
    await expect(
      caller().updateLlmConfig({ ...input(included), embedding: { model: "other" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller().updateLlmConfig(input({ ...included, hard: "m".repeat(129) }, "sk-own")),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("lists the included models and their tiers in the catalog", async () => {
    const catalog = await caller().getModelCatalog();
    expect(catalog.managedChatModels).toEqual([...MANAGED_CHAT_MODELS]);
    expect(catalog.managedTiers).toEqual(included);
  });
});
