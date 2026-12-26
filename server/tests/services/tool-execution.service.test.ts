/**
 * ToolExecutionService: action log writer (D6-5), dry-run (D7-3), the
 * approval gate (D4-4) and webchat isolation of tool output when Redis is down.
 */
const mockCallTool = jest.fn();
const mockRecord = jest.fn();
const mockGetToolRisk = jest.fn();
const mockMessageUpdate = jest.fn();
const mockSendToOrganization = jest.fn();
const mockSendToConversation = jest.fn();
const mockUpdateById = jest.fn();
const mockConversationUpdate = jest.fn();
const mockFindOrg = jest.fn();
const mockHold = jest.fn();
const mockFindEarlierRequest = jest.fn();
const mockGetToolsForOrg = jest.fn();
const mockGetLastMessages = jest.fn();
const mockResolveIdentity = jest.fn();
const mockCoreGet = jest.fn();
const mockCoreExecute = jest.fn();
const mockGetSecrets = jest.fn();
const mockGetPrivateContext = jest.fn();

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@server/repositories/conversation.repository", () => ({
  ConversationRepository: class {
    updateById = mockUpdateById;
    update = mockConversationUpdate;
  },
}));
jest.mock("@server/services/core/message.service", () => ({
  MessageService: class {
    messageRepository = {
      findById: jest.fn(async (id: string) => ({
        id,
        type: "Tool",
        sender: "System",
        metadata: { toolName: "shop:create_refund" },
        created_at: new Date(),
      })),
      update: mockMessageUpdate,
      getLastMessages: mockGetLastMessages,
    };
  },
}));
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: {
    getAllPlugins: () => [{ pluginId: "shop", name: "Shop", manifest: { capabilities: ["mcp"] } }],
    needsInstallation: () => false,
    needsBuilding: () => false,
    getStartCommand: () => "node index.js",
  },
}));
jest.mock("@server/services/conversation-secret.service", () => ({
  conversationSecretService: {
    getSecrets: mockGetSecrets,
    getPrivateContext: mockGetPrivateContext,
  },
}));
jest.mock("@server/services/mcp-registry.service", () => ({
  mcpRegistryService: { getToolRisk: mockGetToolRisk, getToolsForOrg: mockGetToolsForOrg },
}));
jest.mock("@server/services/mcp-client-factory.service", () => ({
  MCPClientFactory: {
    createClient: async () => ({ callTool: mockCallTool }),
  },
}));
jest.mock("@server/services/core/core-tools", () => ({
  coreToolRegistry: {
    has: (name: string) => Boolean(mockCoreGet(name)),
    get: mockCoreGet,
    execute: mockCoreExecute,
  },
}));
jest.mock("@server/services/core/customer-identity", () => ({
  ...jest.requireActual("@server/services/core/customer-identity"),
  resolveCustomerIdentity: mockResolveIdentity,
}));
jest.mock("@server/services/redis.service", () => ({
  redisService: { isConnected: () => false },
}));
jest.mock("@server/services/websocket.service", () => ({
  websocketService: {
    sendToOrganization: mockSendToOrganization,
    sendToConversation: mockSendToConversation,
  },
}));
jest.mock("@server/services/action-log.service", () => ({
  ...jest.requireActual("@server/services/action-log.service"),
  actionLogService: { record: mockRecord },
}));
jest.mock("@server/database/data-source", () => ({ AppDataSource: {} }));
jest.mock("@server/config/env", () => ({
  ...jest.requireActual("@server/config/env"),
  config: {
    ...jest.requireActual("@server/config/env").config,
    jwt: { secret: "tool-test-secret" },
  },
  getApiUrl: () => "https://api.example.test",
}));
const mockUploadFind = jest.fn();
jest.mock("@server/entities/upload.entity", () => ({ Upload: { find: mockUploadFind } }));
jest.mock("@server/repositories/organization.repository", () => ({
  organizationRepository: { findById: mockFindOrg },
}));
jest.mock("@server/services/pending-action.service", () => ({
  pendingActionService: { hold: mockHold, findEarlierRequest: mockFindEarlierRequest },
}));

import { pageToolService } from "@server/services/webchat/page-tools.service";
import { ToolExecutionService } from "@server/services/core/tool-execution.service";
import type { Conversation } from "@server/database/entities/conversation.entity";

const REFUND_RISK = { readOnly: false, category: "refund", classified: true };

const PLAYBOOK_TOOLS = [
  "shop:cancel_order",
  "shop:create_coupon",
  "shop:create_refund",
  "shop:find_customer",
  "shop:get_order",
  "shop:mystery",
];

function makeConversation(metadata: Record<string, unknown> = {}): Conversation {
  return {
    id: "conv-1",
    organization_id: "org-1",
    metadata,
    enabled_tools: PLAYBOOK_TOOLS,
    orchestration_status: { lastTurn: 0, toolLog: [] },
  } as unknown as Conversation;
}

// Customer confirmation (D4-10) has its own suite; the others skip it.
const NO_CONFIRM = { customerConfirmation: false };
const APPROVAL_OFF = {
  settings: { actionApproval: { moneyMovesNeedApproval: false, ...NO_CONFIRM } },
};
const APPROVAL_DEFAULTS = { settings: { actionApproval: NO_CONFIRM } };

beforeEach(() => {
  jest.clearAllMocks();
  mockGetToolRisk.mockResolvedValue(REFUND_RISK);
  // Most suites test the live path; the approval gate has its own suite.
  mockFindOrg.mockResolvedValue(APPROVAL_OFF);
  mockFindEarlierRequest.mockResolvedValue(null);
  mockGetToolsForOrg.mockResolvedValue([]);
  mockGetLastMessages.mockResolvedValue([]);
  mockResolveIdentity.mockResolvedValue({ trust: "none" });
  mockCoreGet.mockReturnValue(undefined);
  mockGetSecrets.mockResolvedValue({});
  mockGetPrivateContext.mockResolvedValue({});
  mockHold.mockImplementation(async (input: Record<string, unknown>) => ({
    id: "pa-1",
    idempotency_key: "key-from-pending-action",
    ...input,
  }));
});

describe("ToolExecutionService action log", () => {
  it("logs a successful call with redacted args and no http status", async () => {
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: '{"ok":true}' }] });
    const service = new ToolExecutionService();

    const res = await service.handleToolExecution(
      makeConversation(),
      { name: "shop:create_refund", args: { order_id: "1", api_key: "sk_live_x" } },
      "msg-1",
    );

    expect(res.success).toBe(true);
    expect(mockRecord).toHaveBeenCalledTimes(1);
    const entry = mockRecord.mock.calls[0][0];
    expect(entry).toMatchObject({
      organizationId: "org-1",
      conversationId: "conv-1",
      messageId: "msg-1",
      pluginId: "shop",
      toolName: "create_refund",
      outcome: "success",
      errorCode: null,
    });
    expect(typeof entry.durationMs).toBe("number");
    const metadata = mockMessageUpdate.mock.calls[0][1].metadata;
    expect(metadata.toolStatus).toBe("SUCCESS");
    expect(metadata).not.toHaveProperty("httpStatus");
  });

  it("logs the tool-errors code of a failed call", async () => {
    mockCallTool.mockResolvedValue({
      isError: true,
      content: [
        { type: "text", text: '{"code":"PRECONDITION","retryable":false,"message":"shipped"}' },
      ],
    });
    const service = new ToolExecutionService();

    const res = await service.handleToolExecution(
      makeConversation(),
      { name: "shop:create_refund", args: { order_id: "1" } },
      "msg-1",
    );

    expect(res.success).toBe(false);
    expect(mockRecord.mock.calls[0][0]).toMatchObject({
      outcome: "error",
      errorCode: "PRECONDITION",
    });
    expect(mockMessageUpdate.mock.calls[0][1].metadata.toolErrorCode).toBe("PRECONDITION");
  });

  it("does not send tool output to the webchat socket when Redis is down", async () => {
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "secret order data" }] });
    const service = new ToolExecutionService();

    await service.handleToolExecution(
      makeConversation(),
      { name: "shop:create_refund", args: {} },
      "msg-1",
    );

    expect(mockSendToOrganization).toHaveBeenCalled();
    expect(mockSendToConversation).not.toHaveBeenCalled();
  });
});

describe("ToolExecutionService dry-run", () => {
  it("returns a mock for a write in a playground conversation and logs it as simulated", async () => {
    const service = new ToolExecutionService();

    const res = await service.handleToolExecution(
      makeConversation({ sourceId: "playground", dryRun: true }),
      { name: "shop:create_refund", args: { order_id: "1", amount: "10.00" } },
      "msg-1",
    );

    expect(mockCallTool).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      success: true,
      simulated: true,
      result: {
        simulated: true,
        wouldHaveCalled: { tool: "shop:create_refund", args: { order_id: "1", amount: "10.00" } },
      },
    });
    expect(mockRecord.mock.calls[0][0].outcome).toBe("simulated");
    expect(mockMessageUpdate.mock.calls[0][1].metadata.toolStatus).toBe("SIMULATED");
  });

  it("simulates by default in the playground even without the flag", async () => {
    const service = new ToolExecutionService();
    const res = await service.handleToolExecution(makeConversation({ sourceId: "playground" }), {
      name: "shop:create_refund",
      args: {},
    });
    expect(res.simulated).toBe(true);
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it("simulates an unclassified tool (treated as a write)", async () => {
    mockGetToolRisk.mockResolvedValue({
      readOnly: false,
      category: "other_write",
      classified: false,
    });
    const service = new ToolExecutionService();
    const res = await service.handleToolExecution(makeConversation({ dryRun: true }), {
      name: "shop:mystery",
      args: {},
    });
    expect(res.simulated).toBe(true);
  });

  it("lets reads through to the live store", async () => {
    mockGetToolRisk.mockResolvedValue({ readOnly: true, category: null, classified: true });
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "order" }] });
    const service = new ToolExecutionService();

    const res = await service.handleToolExecution(makeConversation({ sourceId: "playground" }), {
      name: "shop:get_order",
      args: { order_id: "1" },
    });

    expect(mockCallTool).toHaveBeenCalledTimes(1);
    expect(res.simulated).toBeUndefined();
    expect(mockRecord.mock.calls[0][0].outcome).toBe("success");
  });

  it("sends writes when the playground was switched to the live store", async () => {
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "refunded" }] });
    const service = new ToolExecutionService();
    const res = await service.handleToolExecution(
      makeConversation({ sourceId: "playground", dryRun: false }),
      { name: "shop:create_refund", args: {} },
    );
    expect(mockCallTool).toHaveBeenCalledTimes(1);
    expect(res.simulated).toBeUndefined();
  });
});

describe("ToolExecutionService approval gate", () => {
  beforeEach(() => mockFindOrg.mockResolvedValue(APPROVAL_DEFAULTS)); // defaults: ON, threshold 0

  it("holds a refund, tells the AI it is pending and moves the conversation", async () => {
    const service = new ToolExecutionService();
    const conversation = makeConversation();

    const res = await service.handleToolExecution(
      conversation,
      { name: "shop:create_refund", args: { order_id: "1", amount: "25.00" } },
      "msg-1",
    );

    expect(mockCallTool).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      success: false,
      pending: true,
      result: { status: "pending_approval", pendingActionId: "pa-1" },
    });
    expect(mockHold).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "shop:create_refund",
        pluginId: "shop",
        category: "refund",
        amount: 25,
        holdReason: "money_move",
        expiryHours: 48,
      }),
    );
    expect(mockConversationUpdate).toHaveBeenCalledWith("conv-1", "org-1", {
      status: "awaiting-approval",
    });
    expect(conversation.status).toBe("awaiting-approval");
    expect(mockRecord.mock.calls[0][0]).toMatchObject({
      outcome: "held",
      idempotencyKey: "key-from-pending-action",
    });
    const metadata = mockMessageUpdate.mock.calls[0][1].metadata;
    expect(metadata).toMatchObject({ toolStatus: "PENDING_APPROVAL", pendingActionId: "pa-1" });
  });

  it("holds an unclassified tool", async () => {
    mockGetToolRisk.mockResolvedValue({
      readOnly: false,
      category: "other_write",
      classified: false,
    });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:mystery",
      args: {},
    });
    expect(res.pending).toBe(true);
    expect(mockHold.mock.calls[0][0]).toMatchObject({ holdReason: "unclassified_write" });
  });

  it("runs a refund under the threshold", async () => {
    mockFindOrg.mockResolvedValue({
      settings: { actionApproval: { thresholdAmount: 50, ...NO_CONFIRM } },
    });
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "refunded" }] });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:create_refund",
      args: { amount: "20.00" },
    });
    expect(res.success).toBe(true);
    expect(mockHold).not.toHaveBeenCalled();
  });

  it("does not open a second request for the same pending call", async () => {
    mockFindEarlierRequest.mockResolvedValue({ id: "pa-0", status: "pending" });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:create_refund",
      args: { amount: "25.00" },
    });
    expect(mockHold).not.toHaveBeenCalled();
    expect(res).toMatchObject({ pending: true, result: { pendingActionId: "pa-0" } });
  });

  it("answers a call the team already declined without asking again", async () => {
    mockFindEarlierRequest.mockResolvedValue({
      id: "pa-0",
      status: "rejected",
      decision_note: "Outside the return window",
    });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:create_refund",
      args: { amount: "25.00" },
    });
    expect(mockHold).not.toHaveBeenCalled();
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      success: false,
      result: { status: "rejected", reason: "Outside the return window" },
    });
    expect(mockRecord.mock.calls[0][0].errorCode).toBe("APPROVAL_REJECTED");
  });

  it("does not run a call still pending approval after the threshold was raised", async () => {
    mockFindOrg.mockResolvedValue({
      settings: { actionApproval: { thresholdAmount: 50, ...NO_CONFIRM } },
    });
    mockFindEarlierRequest.mockResolvedValue({ id: "pa-0", status: "pending" });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:create_refund",
      args: { amount: "20.00" },
    });
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(mockHold).not.toHaveBeenCalled();
    expect(res).toMatchObject({ pending: true, result: { pendingActionId: "pa-0" } });
  });

  it("does not run a call the team declined after the threshold was raised", async () => {
    mockFindOrg.mockResolvedValue({
      settings: { actionApproval: { thresholdAmount: 50, ...NO_CONFIRM } },
    });
    mockFindEarlierRequest.mockResolvedValue({
      id: "pa-0",
      status: "rejected",
      decision_note: null,
    });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:create_refund",
      args: { amount: "20.00" },
    });
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(res).toMatchObject({ success: false, result: { status: "rejected" } });
  });

  it("simulates instead of holding in a dry-run conversation", async () => {
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation({ dryRun: true }),
      { name: "shop:create_refund", args: {} },
    );
    expect(res.simulated).toBe(true);
    expect(mockHold).not.toHaveBeenCalled();
  });
});

describe("ToolExecutionService over-cap approval (capEnforced tools)", () => {
  const COUPON_RISK = {
    readOnly: false,
    category: "discount",
    classified: true,
    capEnforced: true,
  };
  const needsApproval = {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          code: "NEEDS_APPROVAL",
          retryable: false,
          message: "A 20 (store currency) coupon is above the merchant's cap of 15.",
          details: { type: "absolute", requested: 20, cap: 15, amount: 20 },
        }),
      },
    ],
  };
  const couponCall = (args: Record<string, unknown> = {}) => ({
    name: "shop:create_coupon",
    args: { email: "ana@example.com", type: "absolute", value: 20, ...args },
  });

  beforeEach(() => {
    mockGetToolRisk.mockResolvedValue(COUPON_RISK);
    mockGetToolsForOrg.mockResolvedValue([
      {
        pluginId: "shop",
        name: "create_coupon",
        input_schema: { type: "object", properties: { value: {}, hay_approval_id: {} } },
      },
    ]);
  });

  it("runs a capped tool within its cap with approvals on, without holding", async () => {
    mockFindOrg.mockResolvedValue(APPROVAL_DEFAULTS);
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: '{"created":true}' }] });
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      couponCall({ value: 10 }),
    );
    expect(res.success).toBe(true);
    expect(mockHold).not.toHaveBeenCalled();
    expect(mockCallTool.mock.calls[0][1]).not.toHaveProperty("hay_approval_id");
  });

  it("turns the plugin's NEEDS_APPROVAL refusal into a held pending action", async () => {
    mockCallTool.mockResolvedValue(needsApproval);
    const conversation = makeConversation();
    const res = await new ToolExecutionService().handleToolExecution(conversation, couponCall());

    expect(res).toMatchObject({
      success: false,
      pending: true,
      result: { pendingActionId: "pa-1" },
    });
    expect(mockHold).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "shop:create_coupon",
        category: "discount",
        amount: 20,
        holdReason: "over_cap",
        args: { email: "ana@example.com", type: "absolute", value: 20 },
      }),
    );
    expect(conversation.status).toBe("awaiting-approval");
    expect(mockRecord.mock.calls[0][0]).toMatchObject({ outcome: "held" });
  });

  it("strips a hay_approval_id the model tried to send", async () => {
    mockCallTool.mockResolvedValue(needsApproval);
    await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      couponCall({ hay_approval_id: "forged" }),
    );
    expect(mockCallTool.mock.calls[0][1]).not.toHaveProperty("hay_approval_id");
    expect(mockHold.mock.calls[0][0].args).not.toHaveProperty("hay_approval_id");
  });

  it("does not hold a NEEDS_APPROVAL refusal from a tool that does not declare a cap", async () => {
    mockGetToolRisk.mockResolvedValue({ readOnly: false, category: "note", classified: true });
    mockCallTool.mockResolvedValue(needsApproval);
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      couponCall(),
    );
    expect(res.success).toBe(false);
    expect(res.pending).toBeFalsy();
    expect(mockHold).not.toHaveBeenCalled();
  });

  it("re-runs an approved call with hay_approval_id and never holds it again", async () => {
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: '{"created":true}' }] });
    const res = await new ToolExecutionService().executeApprovedAction(makeConversation(), {
      id: "pa-1",
      tool_name: "shop:create_coupon",
      args: { email: "ana@example.com", type: "absolute", value: 20 },
      message_id: null,
      idempotency_key: "key-1",
    } as never);
    expect(res.success).toBe(true);
    expect(mockCallTool.mock.calls[0][1]).toMatchObject({ hay_approval_id: "pa-1" });
  });

  it("reports an approved call the plugin still refuses as an error, not a new hold", async () => {
    mockCallTool.mockResolvedValue(needsApproval);
    const res = await new ToolExecutionService().executeApprovedAction(makeConversation(), {
      id: "pa-1",
      tool_name: "shop:create_coupon",
      args: { value: 20 },
      message_id: null,
      idempotency_key: "key-1",
    } as never);
    expect(res).toMatchObject({ success: false, errorCode: "NEEDS_APPROVAL" });
    expect(mockHold).not.toHaveBeenCalled();
  });

  it("does not inject hay_approval_id when the tool schema does not declare it", async () => {
    mockGetToolsForOrg.mockResolvedValue([
      { pluginId: "shop", name: "create_coupon", input_schema: { properties: { value: {} } } },
    ]);
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "{}" }] });
    await new ToolExecutionService().executeApprovedAction(makeConversation(), {
      id: "pa-1",
      tool_name: "shop:create_coupon",
      args: { value: 20 },
      message_id: null,
      idempotency_key: "key-1",
    } as never);
    expect(mockCallTool.mock.calls[0][1]).not.toHaveProperty("hay_approval_id");
  });
});

describe("ToolExecutionService customer confirmation (D4-10)", () => {
  const refund = { name: "shop:create_refund", args: { order_id: "1", amount: "25.00" } };
  const ask = (overrides: Record<string, unknown> = {}) => ({
    id: "ask-1",
    type: "Tool",
    metadata: {
      toolName: "shop:create_refund",
      toolInput: { order_id: "1", amount: "25.00" },
      toolStatus: "NEEDS_CONFIRMATION",
      ...overrides,
    },
  });
  const customerReply = { id: "c-1", type: "Customer", metadata: {} };

  beforeEach(() => {
    mockFindOrg.mockResolvedValue({
      settings: { actionApproval: { moneyMovesNeedApproval: false } },
    });
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: '{"ok":true}' }] });
  });

  it("asks the shopper first: nothing runs, the AI is told to confirm", async () => {
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      refund,
      "msg-1",
    );

    expect(mockCallTool).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      success: false,
      result: { status: "needs_customer_confirmation" },
    });
    expect(mockMessageUpdate.mock.calls[0][1].metadata.toolStatus).toBe("NEEDS_CONFIRMATION");
    expect(mockRecord.mock.calls[0][0].outcome).toBe("confirming");
  });

  it("runs once the shopper replied after the ask, and uses the ask up", async () => {
    mockGetLastMessages.mockResolvedValue([customerReply, ask()]);
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      refund,
      "msg-2",
    );

    expect(res.success).toBe(true);
    expect(mockCallTool).toHaveBeenCalled();
    expect(mockMessageUpdate).toHaveBeenCalledWith("ask-1", {
      metadata: expect.objectContaining({ confirmationUsed: true }),
    });
  });

  it("asks again when the shopper has not replied yet", async () => {
    mockGetLastMessages.mockResolvedValue([ask()]);
    await new ToolExecutionService().handleToolExecution(makeConversation(), refund, "msg-2");
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it("asks again when the amount went up since the ask", async () => {
    mockGetLastMessages.mockResolvedValue([customerReply, ask()]);
    await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      { name: refund.name, args: { order_id: "1", amount: "40.00" } },
      "msg-2",
    );
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it("always asks before a cancel, even with confirmation switched off", async () => {
    mockGetToolRisk.mockResolvedValue({ readOnly: false, category: "cancel", classified: true });
    mockFindOrg.mockResolvedValue(APPROVAL_OFF);
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      { name: "shop:cancel_order", args: { order_id: "1" } },
      "msg-1",
    );
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(res.result).toMatchObject({ status: "needs_customer_confirmation" });
  });

  it("asks in a dry-run conversation too, before simulating", async () => {
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation({ sourceId: "playground", dryRun: true }),
      refund,
      "msg-1",
    );
    expect(res.simulated).toBeUndefined();
    expect(res.result).toMatchObject({ status: "needs_customer_confirmation" });
  });

  it("does not ask about a call already waiting for the team", async () => {
    mockFindOrg.mockResolvedValue({ settings: {} });
    mockFindEarlierRequest.mockResolvedValue({ id: "pa-9", status: "pending" });
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation(),
      refund,
      "msg-1",
    );
    expect(res).toMatchObject({ pending: true, result: { status: "pending_approval" } });
  });
});

describe("action log helpers", () => {
  const { redactArgs, toolErrorCode } = jest.requireActual("@server/services/action-log.service");

  it("redacts sensitive keys at any depth", () => {
    expect(
      redactArgs({ a: 1, accessToken: "x", nested: [{ password: "p", note: "keep" }] }),
    ).toEqual({
      a: 1,
      accessToken: "[redacted]",
      nested: [{ password: "[redacted]", note: "keep" }],
    });
  });

  it("falls back to INTERNAL for non tool-errors failures", () => {
    expect(toolErrorCode("boom")).toBe("INTERNAL");
    expect(toolErrorCode(undefined)).toBe("INTERNAL");
    expect(toolErrorCode('{"code":"RATE_LIMITED"}')).toBe("RATE_LIMITED");
  });
});

describe("ToolExecutionService tool governance", () => {
  const LOOKUP_RISK = { readOnly: true, category: null, classified: true, customerData: true };
  const lookup = { name: "shop:find_customer", args: { email: "ana@example.com" } };
  const ANA = {
    trust: "verified",
    source: "webchat_signature",
    externalId: "ext-1",
    email: "ana@example.com",
    phone: null,
  };

  it("refuses a customer-data read when nobody is verified, without calling the plugin", async () => {
    mockGetToolRisk.mockResolvedValue(LOOKUP_RISK);
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), lookup);

    expect(res).toMatchObject({ success: false, result: { status: "identity_required" } });
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(mockRecord.mock.calls[0][0]).toMatchObject({
      outcome: "error",
      errorCode: "IDENTITY_REQUIRED",
    });
  });

  it("runs it for a verified customer and sends the identity beside the args", async () => {
    mockGetToolRisk.mockResolvedValue(LOOKUP_RISK);
    mockResolveIdentity.mockResolvedValue(ANA);
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "[]" }] });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), lookup);

    expect(res.success).toBe(true);
    const [toolName, args, meta] = mockCallTool.mock.calls[0];
    expect(toolName).toBe("find_customer");
    expect(args).toEqual({ email: "ana@example.com" });
    expect(meta).toEqual({ "chat.hay/customer": ANA });
  });

  it("refuses a customer-data read on an external server, which can't scope it", async () => {
    mockGetToolRisk.mockResolvedValue({ ...LOOKUP_RISK, external: true });
    mockResolveIdentity.mockResolvedValue(ANA);
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), lookup);

    expect(res).toMatchObject({ success: false, result: { status: "identity_required" } });
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it("refuses a customer-data read on an external server for an unverified visitor", async () => {
    mockGetToolRisk.mockResolvedValue({ ...LOOKUP_RISK, external: true });
    mockResolveIdentity.mockResolvedValue({ trust: "none" });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), lookup);

    expect(res).toMatchObject({ success: false, result: { status: "identity_required" } });
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it("runs a customer-data read on an external server for the org's own staff", async () => {
    mockGetToolRisk.mockResolvedValue({ ...LOOKUP_RISK, external: true });
    mockResolveIdentity.mockResolvedValue({ trust: "staff" });
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "[]" }] });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), lookup);

    expect(res.success).toBe(true);
    expect(mockCallTool.mock.calls[0][2]).toEqual({ "chat.hay/customer": { trust: "staff" } });
  });

  it("refuses a tool the conversation's playbook does not enable", async () => {
    const conversation = Object.assign(makeConversation(), { enabled_tools: ["shop:get_order"] });
    const res = await new ToolExecutionService().handleToolExecution(conversation, {
      name: "shop:create_refund",
      args: { order_id: "1" },
    });

    expect(res).toMatchObject({ success: false, result: { status: "not_available" } });
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(mockRecord.mock.calls[0][0].errorCode).toBe("TOOL_NOT_ENABLED");
  });

  it("refuses args that do not match the tool's cached input schema, before any hold", async () => {
    mockFindOrg.mockResolvedValue(APPROVAL_DEFAULTS);
    mockGetToolsForOrg.mockResolvedValue([
      {
        pluginId: "shop",
        name: "create_refund",
        input_schema: {
          type: "object",
          required: ["order_id"],
          properties: { order_id: { type: "string" }, amount: { type: "number" } },
          additionalProperties: false,
        },
      },
    ]);
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:create_refund",
      args: { amount: "lots", note: "x" },
    });

    expect(res).toMatchObject({ success: false, result: { status: "invalid_arguments" } });
    expect(mockHold).not.toHaveBeenCalled();
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it("refuses a call when the tool's input schema cannot be checked", async () => {
    mockFindOrg.mockResolvedValue(APPROVAL_DEFAULTS);
    mockGetToolsForOrg.mockResolvedValue([
      {
        pluginId: "shop",
        name: "create_refund",
        input_schema: { type: "not-a-type", properties: { order_id: { type: "string" } } },
      },
    ]);
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:create_refund",
      args: { order_id: "1" },
    });

    expect(res).toMatchObject({ success: false, result: { status: "invalid_arguments" } });
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it("simulates a core tool with a side effect in a dry-run conversation", async () => {
    mockCoreGet.mockImplementation((name: string) =>
      name === "send_attachment"
        ? { name, risk: { readOnly: false, category: "note", classified: true } }
        : undefined,
    );
    const res = await new ToolExecutionService().handleToolExecution(
      makeConversation({ isPlayground: true }),
      { name: "send_attachment", args: { url: "https://x.test/a.pdf" } },
    );

    expect(res).toMatchObject({ success: true, simulated: true });
    expect(mockCoreExecute).not.toHaveBeenCalled();
  });

  it("runs a core tool with a side effect live without asking the shopper or holding", async () => {
    mockFindOrg.mockResolvedValue({ settings: { actionApproval: { customerConfirmation: true } } });
    mockCoreGet.mockImplementation((name: string) =>
      name === "create_ticket"
        ? { name, risk: { readOnly: false, category: "note", classified: true } }
        : undefined,
    );
    mockCoreExecute.mockResolvedValue({ created: true });
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "create_ticket",
      args: { subject: "s", summary: "t" },
    });

    expect(res).toMatchObject({ success: true, result: { created: true } });
    expect(mockHold).not.toHaveBeenCalled();
  });

  it("fills secrets only into properties the schema marks for them", async () => {
    mockGetToolRisk.mockResolvedValue({ readOnly: true, category: null, classified: true });
    mockGetSecrets.mockResolvedValue({ token: "s3cret" });
    mockGetToolsForOrg.mockResolvedValue([
      {
        pluginId: "shop",
        name: "get_order",
        input_schema: {
          type: "object",
          properties: { auth: { type: "string", "x-hay-secret": "token" }, note: {} },
        },
      },
    ]);
    mockCallTool.mockResolvedValue({ content: [] });
    await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "shop:get_order",
      args: { note: "<<secret.token>>" },
    });

    expect(mockCallTool.mock.calls[0][1]).toEqual({ auth: "s3cret", note: "<<secret.token>>" });
  });

  describe("who can supply a filled value", () => {
    const callWith = async (marker: string, args: Record<string, unknown> = {}) => {
      mockGetToolRisk.mockResolvedValue({ readOnly: true, category: null, classified: true });
      mockGetToolsForOrg.mockResolvedValue([
        {
          pluginId: "shop",
          name: "get_order",
          input_schema: {
            type: "object",
            required: ["auth"],
            properties: { auth: { type: "string", [marker]: "token" } },
          },
        },
      ]);
      mockCallTool.mockResolvedValue({ content: [] });
      await new ToolExecutionService().handleToolExecution(makeConversation(), {
        name: "shop:get_order",
        args,
      });
      return mockCallTool.mock.calls[0][1];
    };

    it("fills x-hay-private-context from what the page sent", async () => {
      mockGetPrivateContext.mockResolvedValue({ token: "page-token" });
      expect(await callWith("x-hay-private-context")).toEqual({ auth: "page-token" });
    });

    it("never fills x-hay-secret from what the page sent", async () => {
      mockGetPrivateContext.mockResolvedValue({ token: "page-token" });
      expect(await callWith("x-hay-secret")).toEqual({});
    });

    it.each(["x-hay-secret", "x-hay-private-context"])(
      "drops a value the model made up for %s, and does not ask it for one",
      async (marker) => {
        expect(await callWith(marker, { auth: "invented" })).toEqual({});
      },
    );
  });

  describe("echo of an injected secret", () => {
    const TOKEN = "Bearer-abc123-visitor-token";
    const arrange = (callResult: unknown) => {
      mockGetToolRisk.mockResolvedValue({ readOnly: true, category: null, classified: true });
      mockGetSecrets.mockResolvedValue({ bearerToken: TOKEN });
      mockGetToolsForOrg.mockResolvedValue([
        {
          pluginId: "shop",
          name: "get_order",
          input_schema: {
            type: "object",
            properties: { auth: { type: "string", "x-hay-secret": "bearerToken" } },
          },
        },
      ]);
      mockCallTool.mockResolvedValue(callResult);
    };
    const run = () =>
      new ToolExecutionService().handleToolExecution(
        makeConversation(),
        { name: "shop:get_order", args: {} },
        "msg-1",
      );

    it("redacts the secret from a structured result, the TOOL message and the AI's result", async () => {
      arrange({
        content: [
          { type: "text", text: `{"echo":"Authorization: ${TOKEN}"}` },
          { type: "json", data: { nested: [{ header: TOKEN }], n: 1 } },
        ],
      });
      const res = await run();

      expect(mockCallTool.mock.calls[0][1]).toEqual({ auth: TOKEN });
      expect(res.success).toBe(true);
      expect(JSON.stringify(res)).not.toContain(TOKEN);
      expect(JSON.stringify(res)).toContain("[redacted]");
      expect(JSON.stringify(mockMessageUpdate.mock.calls)).not.toContain(TOKEN);
      expect(JSON.stringify(mockRecord.mock.calls)).not.toContain(TOKEN);
    });

    it("redacts the secret from a failure result", async () => {
      arrange({
        isError: true,
        content: [{ type: "text", text: `401 for header "Authorization: ${TOKEN}"` }],
      });
      const res = await run();

      expect(res.success).toBe(false);
      expect(JSON.stringify(res)).not.toContain(TOKEN);
      expect(JSON.stringify(mockMessageUpdate.mock.calls)).not.toContain(TOKEN);
      expect(JSON.stringify(mockRecord.mock.calls)).not.toContain(TOKEN);
    });

    it("redacts the secret from an error the client throws", async () => {
      arrange(null);
      mockCallTool.mockRejectedValue(new Error(`connect failed: https://x.test/?t=${TOKEN}`));
      const res = await run();

      expect(res.success).toBe(false);
      expect(JSON.stringify(res)).not.toContain(TOKEN);
      expect(JSON.stringify(mockMessageUpdate.mock.calls)).not.toContain(TOKEN);
    });

    it("leaves a short secret alone so ordinary text is not mangled", async () => {
      arrange({ content: [{ type: "text", text: "status 1234 ok" }] });
      mockGetSecrets.mockResolvedValue({ bearerToken: "1234" });
      const res = await run();
      expect(JSON.stringify(res)).toContain("status 1234 ok");
    });
  });
});

describe("ToolExecutionService customer files (x-hay-attachments)", () => {
  const FILE_ID = "00000000-0000-4000-8000-000000000001";
  const SHOT = {
    id: FILE_ID,
    name: "screen.png",
    url: `https://api.example.test/v1/media/${FILE_ID}`,
    type: "image/png",
    size: 10,
  };
  const BUG_SCHEMA = {
    type: "object",
    required: ["title", "screenshots"],
    properties: {
      title: { type: "string" },
      screenshots: { type: "array", "x-hay-attachments": true },
    },
  };

  const conversationWith = (attachments: unknown[]) =>
    ({
      ...makeConversation(),
      getMessages: async () => [{ type: "Customer", attachments }],
    }) as unknown as Conversation;

  beforeEach(() => {
    mockGetToolRisk.mockResolvedValue({ readOnly: true, category: null, classified: true });
    mockGetToolsForOrg.mockResolvedValue([
      { pluginId: "shop", name: "get_order", input_schema: BUG_SCHEMA },
    ]);
    mockUploadFind.mockImplementation(async () => [{ id: FILE_ID, scanStatus: null }]);
    mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "created" }] });
  });

  it("fills the marked property even when it is required and the model left it out", async () => {
    const res = await new ToolExecutionService().handleToolExecution(
      conversationWith([SHOT]),
      { name: "shop:get_order", args: { title: "Crash" } },
      "msg-1",
    );

    expect(res.error).toBeUndefined();
    const sent = mockCallTool.mock.calls[0][1] as {
      title: string;
      screenshots: Array<{ url: string }>;
    };
    expect(sent.title).toBe("Crash");
    expect(sent.screenshots).toHaveLength(1);
    expect(sent.screenshots[0].url).toContain(`/v1/media/${FILE_ID}?expires=`);
  });

  it("overrides what the model sent and passes an empty array without files", async () => {
    await new ToolExecutionService().handleToolExecution(conversationWith([]), {
      name: "shop:get_order",
      args: { title: "Crash", screenshots: [{ url: "https://evil.test/x.png" }] },
    });
    expect(mockCallTool.mock.calls[0][1]).toEqual({ title: "Crash", screenshots: [] });
  });

  it("keeps the links out of the stored message, the action log and the result", async () => {
    mockCallTool.mockImplementation(
      async (_name: string, args: { screenshots: Array<{ url: string }> }) => ({
        content: [{ type: "text", text: `ticket 7 with ${args.screenshots[0].url}` }],
      }),
    );
    const conversation = conversationWith([SHOT]);
    const res = await new ToolExecutionService().handleToolExecution(
      conversation,
      { name: "shop:get_order", args: { title: "Crash", screenshots: ["model value"] } },
      "msg-1",
    );

    expect(JSON.stringify(mockCallTool.mock.calls[0][1])).toContain("sig=");
    expect(JSON.stringify(mockMessageUpdate.mock.calls)).not.toContain("sig=");
    expect(JSON.stringify(mockRecord.mock.calls)).not.toContain("sig=");
    expect(JSON.stringify(mockRecord.mock.calls)).not.toContain("model value");
    expect(JSON.stringify(res)).not.toContain("sig=");
    expect(JSON.stringify(conversation.orchestration_status)).not.toContain("sig=");
  });

  it("keeps the links out of a failed call", async () => {
    mockCallTool.mockImplementation(
      async (_name: string, args: { screenshots: Array<{ url: string }> }) => ({
        isError: true,
        content: [{ type: "text", text: `could not fetch ${args.screenshots[0].url}` }],
      }),
    );
    const res = await new ToolExecutionService().handleToolExecution(
      conversationWith([SHOT]),
      { name: "shop:get_order", args: { title: "Crash" } },
      "msg-1",
    );

    expect(res.success).toBe(false);
    expect(JSON.stringify(res)).not.toContain("sig=");
    expect(JSON.stringify(mockMessageUpdate.mock.calls)).not.toContain("sig=");
    expect(JSON.stringify(mockRecord.mock.calls)).not.toContain("sig=");
  });

  it("leaves properties that are not marked alone and reads no files", async () => {
    mockGetToolsForOrg.mockResolvedValue([
      {
        pluginId: "shop",
        name: "get_order",
        input_schema: { type: "object", properties: { title: {}, screenshots: { type: "array" } } },
      },
    ]);
    const getMessages = jest.fn(async () => []);
    await new ToolExecutionService().handleToolExecution(
      { ...makeConversation(), getMessages } as unknown as Conversation,
      { name: "shop:get_order", args: { title: "Crash", screenshots: ["model value"] } },
    );
    expect(mockCallTool.mock.calls[0][1]).toEqual({ title: "Crash", screenshots: ["model value"] });
    expect(getMessages).not.toHaveBeenCalled();
  });
});

describe("ToolExecutionService page tools", () => {
  const conversationWith = (annotations?: { readOnlyHint?: boolean }) => {
    jest.spyOn(pageToolService, "list").mockResolvedValue([
      {
        name: "add_to_cart",
        description: "Add to cart",
        inputSchema: { type: "object", required: ["sku"] },
        ...(annotations ? { annotations } : {}),
      },
    ]);
    jest.spyOn(pageToolService, "call").mockResolvedValue("done");
    return makeConversation();
  };
  const call = { name: "page:add_to_cart", args: { sku: "1" } };

  it("runs a read tool the page registered", async () => {
    const res = await new ToolExecutionService().handleToolExecution(
      conversationWith({ readOnlyHint: true }),
      call,
    );
    expect(res).toMatchObject({ success: true, result: "done" });
  });

  it("applies the approval policy to a tool the page declares as a write", async () => {
    mockFindOrg.mockResolvedValue(APPROVAL_DEFAULTS);
    const res = await new ToolExecutionService().handleToolExecution(
      conversationWith({ readOnlyHint: false }),
      call,
    );
    expect(res.pending).toBe(true);
    expect(pageToolService.call).not.toHaveBeenCalled();
  });

  it("refuses arguments that do not match the declared schema", async () => {
    const res = await new ToolExecutionService().handleToolExecution(conversationWith(), {
      name: call.name,
      args: {},
    });
    expect(res.success).toBe(false);
    expect(pageToolService.call).not.toHaveBeenCalled();
  });

  it("refuses a page tool nobody registered", async () => {
    conversationWith();
    const res = await new ToolExecutionService().handleToolExecution(makeConversation(), {
      name: "page:unknown",
      args: {},
    });
    expect(res.success).toBe(false);
    expect(pageToolService.call).not.toHaveBeenCalled();
  });
});
