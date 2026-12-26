import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/** Shortening data retention needs the signed-in owner and leaves an audit row. */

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
import { mfaService } from "@server/services/mfa.service";
import type { Context } from "@server/trpc/context";

const mockStepUp = jest.spyOn(mfaService, "assertStepUp");

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const callerAs = (role: "owner" | "admin" | undefined, authMethod = "jwt") =>
  organizationsRouter.createCaller({
    user: {
      id: "user-1",
      authMethod,
      hasScope: () => true,
      getRole: () => role,
      userOrganization: { organization: {} },
    },
    organizationId: ORG_ID,
    req: { headers: {} },
    res: {},
  } as unknown as Context);

const retention = (retentionDays?: number) => {
  const org = { id: ORG_ID, name: "Shop", settings: { retentionDays } };
  mockFindOne.mockResolvedValue(org);
  mockUpdate.mockResolvedValue(org);
};

describe("organizations.updateSettings data retention", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStepUp.mockResolvedValue(undefined);
    retention(365);
  });

  it.each([
    ["an admin shortening it", 365, "admin" as const, "jwt"],
    ["an admin setting it where none was set", undefined, "admin" as const, "jwt"],
    ["an API token shortening it", 365, undefined, "apikey"],
  ])("refuses %s and stores nothing", async (_name, current, role, authMethod) => {
    retention(current);
    await expect(
      callerAs(role, authMethod).updateSettings({ name: "x", retentionDays: 1 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("asks the owner for a second factor before shortening it", async () => {
    mockStepUp.mockRejectedValue(new Error("step-up required"));
    await expect(callerAs("owner").updateSettings({ retentionDays: 30 })).rejects.toThrow(
      "step-up required",
    );
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("lets the owner shorten it and records the change", async () => {
    await callerAs("owner").updateSettings({ retentionDays: 30 });
    expect(mockPatch).toHaveBeenCalledWith(ORG_ID, { retentionDays: 30 });
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "security.setting.change",
        userId: "user-1",
        organizationId: ORG_ID,
        changes: { retentionDays: { from: 365, to: 30 } },
      }),
    );
  });

  it("leaves an unchanged, longer or cleared value to any admin", async () => {
    await callerAs("admin").updateSettings({ retentionDays: 365 });
    expect(mockRecord).not.toHaveBeenCalled();
    await callerAs("admin").updateSettings({ retentionDays: 730 });
    await callerAs("admin").updateSettings({ retentionDays: null });
    expect(mockPatch).toHaveBeenCalledTimes(3);
    expect(mockRecord).toHaveBeenCalledTimes(2);
    expect(mockStepUp).not.toHaveBeenCalled();
  });
});
