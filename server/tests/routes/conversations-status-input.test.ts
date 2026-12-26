import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * conversations.create / update: "awaiting-approval" is set only by the
 * approval hold, never by a client (it would leave the conversation with no AI
 * reply and no auto-close).
 */

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));
const mockFindConversation = jest.fn<(id: string, organizationId: string) => Promise<unknown>>();
jest.mock("@server/repositories/conversation.repository", () => ({
  ConversationRepository: jest.fn(() => ({
    findByIdAndOrganization: mockFindConversation,
  })),
}));

import { conversationsRouter } from "@server/routes/v1/conversations";
import { ConversationService } from "@server/services/conversation.service";
import { getDefaultScopesForRole, hasRequiredScope } from "@server/types/scopes";
import type { Context } from "@server/trpc/context";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const caller = () =>
  conversationsRouter.createCaller({
    user: {
      id: "22222222-2222-4222-8222-222222222222",
      hasScope: () => true,
      getRole: () => "owner",
      userOrganization: { organization: {} },
    },
    organizationId: ORG_ID,
    req: { headers: {} },
    res: {},
  } as unknown as Context);

describe("conversation status input", () => {
  it("create refuses awaiting-approval", async () => {
    await expect(caller().create({ status: "awaiting-approval" as "open" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("update refuses awaiting-approval", async () => {
    await expect(
      caller().update({
        id: "33333333-3333-4333-8333-333333333333",
        data: { status: "awaiting-approval" as "open" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("status changes on a taken-over conversation", () => {
  const CONVERSATION_ID = "33333333-3333-4333-8333-333333333333";
  const USER_ID = "22222222-2222-4222-8222-222222222222";
  const OTHER_USER_ID = "44444444-4444-4444-8444-444444444444";

  const callerAs = (role: "owner" | "member" | "agent") => {
    const scopes = getDefaultScopesForRole(role);
    return conversationsRouter.createCaller({
      user: {
        id: USER_ID,
        hasScope: (resource: string, action: string) => hasRequiredScope(resource, action, scopes),
        getRole: () => role,
        userOrganization: { organization: {} },
      },
      organizationId: ORG_ID,
      req: { headers: {} },
      res: {},
    } as unknown as Context);
  };

  const assignedTo = (userId: string) =>
    mockFindConversation.mockResolvedValue({
      id: CONVERSATION_ID,
      status: "human-took-over",
      assigned_user_id: userId,
    });

  let update: ReturnType<typeof jest.spyOn>;
  beforeEach(() => {
    mockFindConversation.mockReset();
    update = jest
      .spyOn(ConversationService.prototype, "updateConversation")
      .mockClear()
      .mockResolvedValue({ id: CONVERSATION_ID } as never);
  });

  const reopen = (role: "owner" | "member" | "agent") =>
    callerAs(role).update({ id: CONVERSATION_ID, data: { status: "open" } });

  it.each(["member", "agent"] as const)(
    "refuses a %s who is not the assigned person",
    async (role) => {
      assignedTo(OTHER_USER_ID);
      await expect(reopen(role)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(mockFindConversation).toHaveBeenCalledWith(CONVERSATION_ID, ORG_ID);
      expect(update).not.toHaveBeenCalled();
    },
  );

  it("allows the assigned person", async () => {
    assignedTo(USER_ID);
    await reopen("member");
    expect(update).toHaveBeenCalled();
  });

  it("allows an owner", async () => {
    assignedTo(OTHER_USER_ID);
    await reopen("owner");
    expect(update).toHaveBeenCalled();
  });

  it("leaves title-only changes unrestricted", async () => {
    assignedTo(OTHER_USER_ID);
    await callerAs("member").update({ id: CONVERSATION_ID, data: { title: "New title" } });
    expect(update).toHaveBeenCalled();
  });

  it("reports a missing conversation", async () => {
    mockFindConversation.mockResolvedValue(null);
    await expect(reopen("member")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(update).not.toHaveBeenCalled();
  });
});
