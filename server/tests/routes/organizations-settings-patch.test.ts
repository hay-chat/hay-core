import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/** A settings write sends only the keys its procedure owns, never the whole settings object. */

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
jest.mock("@server/services/llm/llm-provider.factory", () => ({
  llmProviderFactory: { invalidate: jest.fn() },
}));
const mockRecord = jest.fn<(entry: unknown) => Promise<void>>();
jest.mock("@server/services/audit-log.service", () => ({
  auditLogService: { record: (entry: unknown) => mockRecord(entry) },
}));

import { organizationsRouter } from "@server/routes/v1/organizations";
import type { Context } from "@server/trpc/context";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const caller = () =>
  organizationsRouter.createCaller({
    user: {
      id: "user-1",
      hasScope: () => true,
      getRole: () => "owner",
      userOrganization: { organization: {} },
    },
    organizationId: ORG_ID,
    req: { headers: {} },
    res: {},
  } as unknown as Context);

describe("organization settings writes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const org = { id: ORG_ID, name: "Shop", settings: { mfaRequired: true, retentionDays: 30 } };
    mockFindOne.mockResolvedValue(org);
    mockUpdate.mockResolvedValue(org);
  });

  it.each([
    [
      "assistant icon",
      () => caller().assistant.update({ avatarPreset: "sparkle" }),
      { assistantAvatarPreset: "sparkle" },
    ],
    ["AI region", () => caller().updateAiRegion({ region: "default" }), { aiRegion: "default" }],
    [
      "close times",
      () => caller().updateConversationCloseTimes({ closeMinutes: { web: 60 } }),
      { conversationCloseMinutes: { web: 60 } },
    ],
    [
      "media",
      () => caller().updateMediaSettings({ readImages: false }),
      { media: { readImages: false } },
    ],
    [
      "test mode",
      () => caller().updateSettings({ testModeDefault: true }),
      { testModeDefault: true },
    ],
  ])("writes only its own key: %s", async (_name, run, patch) => {
    await run();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(ORG_ID, patch);
    for (const [, data] of mockUpdate.mock.calls) {
      expect(data).not.toHaveProperty("settings");
    }
  });

  it("keeps profile fields and settings keys in separate writes", async () => {
    await caller().updateSettings({ name: "New name", testModeDefault: false });
    expect(mockUpdate).toHaveBeenCalledWith(ORG_ID, { name: "New name" });
    expect(mockPatch).toHaveBeenCalledWith(ORG_ID, { testModeDefault: false });
  });
});
