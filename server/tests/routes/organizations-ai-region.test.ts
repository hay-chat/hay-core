import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * organizations.getAiRegion / updateAiRegion / updateLlmConfig — the EU-only switch
 * can only be turned on when the EU endpoint is configured, and a custom provider
 * cannot be saved while it is on (it would be ignored).
 */

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));

const mockFindOne = jest.fn<(id: string) => Promise<unknown>>();
const mockUpdate = jest.fn<(id: string, data: unknown) => Promise<unknown>>();
const mockPatch = jest.fn<(id: string, patch: unknown) => Promise<void>>();
jest.mock("@server/services/organization.service", () => ({
  organizationService: {
    findOne: (id: string) => mockFindOne(id),
    update: (id: string, data: unknown) => mockUpdate(id, data),
    patchSettings: (id: string, patch: unknown) => mockPatch(id, patch),
  },
}));

const mockInvalidate = jest.fn();
jest.mock("@server/services/llm/llm-provider.factory", () => ({
  llmProviderFactory: { invalidate: (id: string) => mockInvalidate(id) },
}));

const mockEuConfigured = jest.fn(() => true);
jest.mock("@server/services/llm/ai-region", () => {
  const actual = jest.requireActual<typeof import("@server/services/llm/ai-region")>(
    "@server/services/llm/ai-region",
  );
  return { ...actual, isEuRegionConfigured: () => mockEuConfigured() };
});

import { organizationsRouter } from "@server/routes/v1/organizations";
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

const llmInput = {
  chat: {
    provider: "openai-compatible" as const,
    vendor: "openai" as const,
    tiers: { easy: "e", medium: "m", hard: "h" },
  },
  embedding: { model: "text-embedding-3-small" },
};

describe("organizations AI region", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEuConfigured.mockReturnValue(true);
    mockFindOne.mockResolvedValue({ id: ORG_ID, settings: { retentionDays: 30 } });
    mockUpdate.mockResolvedValue({});
  });

  it("reports the region, whether EU is available, and whether a custom provider is set", async () => {
    mockEuConfigured.mockReturnValue(false);
    await expect(caller().getAiRegion()).resolves.toEqual({
      region: "default",
      euAvailable: false,
      hasCustomProvider: false,
      provider: expect.objectContaining({ name: expect.any(String), host: expect.any(String) }),
      visionProvider: expect.objectContaining({
        name: expect.any(String),
        host: expect.any(String),
      }),
    });
  });

  describe("custom chat endpoint", () => {
    const withEndpoint = (chat: Record<string, unknown>) => ({
      ...llmInput,
      chat: { ...llmInput.chat, ...chat },
    });

    it.each([
      ["a base URL without a key", { baseUrl: "https://8.8.8.8/v1" }],
      ["anthropic without a key", { provider: "anthropic" as const, vendor: undefined }],
      ["a non-https base URL", { baseUrl: "http://8.8.8.8/v1", apiKey: "sk" }],
      ["a private base URL", { baseUrl: "https://10.0.0.5/v1", apiKey: "sk" }],
      ["a loopback base URL", { baseUrl: "https://127.0.0.1/v1", apiKey: "sk" }],
    ])("refuses %s and stores nothing", async (_name, chat) => {
      await expect(caller().updateLlmConfig(withEndpoint(chat))).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      expect(mockPatch).not.toHaveBeenCalled();
    });

    it("saves a public https base URL with a key", async () => {
      await expect(
        caller().updateLlmConfig(withEndpoint({ baseUrl: "https://8.8.8.8/v1", apiKey: "sk" })),
      ).resolves.toEqual({ success: true });
    });

    it("needs the key re-entered before a stored key goes to a different host", async () => {
      mockFindOne.mockResolvedValue({
        id: ORG_ID,
        settings: {
          llm: { chat: { provider: "openai-compatible", apiKeyEncrypted: "enc" }, embedding: {} },
        },
      });
      await expect(
        caller().updateLlmConfig(withEndpoint({ baseUrl: "https://8.8.8.8/v1" })),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(mockPatch).not.toHaveBeenCalled();
    });
  });

  it("turns EU on, writes only the region, and drops the cached provider bundle", async () => {
    await expect(caller().updateAiRegion({ region: "eu" })).resolves.toEqual({
      success: true,
      region: "eu",
    });
    expect(mockPatch).toHaveBeenCalledWith(ORG_ID, { aiRegion: "eu" });
    expect(mockInvalidate).toHaveBeenCalledWith(ORG_ID);
  });

  it("refuses to turn EU on when the EU endpoint is not configured", async () => {
    mockEuConfigured.mockReturnValue(false);
    await expect(caller().updateAiRegion({ region: "eu" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("always allows turning EU off, even when EU is not configured", async () => {
    mockEuConfigured.mockReturnValue(false);
    mockFindOne.mockResolvedValue({ id: ORG_ID, settings: { aiRegion: "eu" } });
    await caller().updateAiRegion({ region: "default" });
    expect(mockPatch).toHaveBeenCalledWith(ORG_ID, { aiRegion: "default" });
  });

  it("rejects unknown regions", async () => {
    await expect(
      caller().updateAiRegion({ region: "us" as unknown as "eu" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses to save a custom AI provider while the org is EU-only", async () => {
    mockFindOne.mockResolvedValue({ id: ORG_ID, settings: { aiRegion: "eu" } });
    await expect(caller().updateLlmConfig(llmInput)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("still saves a custom AI provider for default-region orgs", async () => {
    const ownKey = { ...llmInput, chat: { ...llmInput.chat, apiKey: "sk-test" } };
    await expect(caller().updateLlmConfig(ownKey)).resolves.toEqual({ success: true });
    expect(mockPatch).toHaveBeenCalled();
  });
});
