import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import type { ConsumeMessage } from "amqplib";
import type { ChatProvider, ChatRequest, ChatResult } from "@server/services/llm/provider.types";

/**
 * The orchestrator worker shares its slots between organizations and bounds a turn:
 * one organization cannot hold every slot, a turn that passes its deadline has its
 * model calls cancelled, and an organization's own endpoint gets one short attempt.
 */

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({
  createLogger: () => mockLogger,
  withLogContext: <T>(_context: unknown, fn: () => T) => fn(),
}));
jest.mock("@server/lib/metrics", () => ({ metrics: { deadLetters: { inc: jest.fn() } } }));
jest.mock("@server/lib/tracing", () => ({
  withSpan: <T>(_name: string, _attributes: unknown, fn: () => T) => fn(),
}));
jest.mock("@server/database/data-source", () => ({ AppDataSource: { isInitialized: true } }));
jest.mock("@server/database/organization-context", () => ({ runAsSystem: jest.fn() }));
jest.mock("@server/repositories/conversation.repository", () => ({
  ConversationRepository: jest.fn(() => ({ updateById: jest.fn() })),
}));
jest.mock("@server/services/simulation/simulation-harness.service", () => ({
  simulationHarnessService: { runItem: jest.fn() },
}));
jest.mock("@server/services/llm/usage-sink", () => ({ emitUsage: jest.fn() }));

type Handler = (msg: ConsumeMessage) => Promise<void>;
const mockHandlers = new Map<string, Handler>();
const mockPublish = jest.fn<(queue: string, message: unknown) => Promise<boolean>>();
const mockAck = jest.fn<(msg: ConsumeMessage) => void>();
const mockNack = jest.fn<(msg: ConsumeMessage, requeue?: boolean) => void>();
jest.mock("@server/services/rabbitmq.service", () => ({
  rabbitmqService: {
    isConnected: () => true,
    on: jest.fn(),
    assertQueue: jest.fn(),
    consume: (queue: string, handler: Handler) => {
      mockHandlers.set(queue, handler);
      return Promise.resolve();
    },
    parseMessage: (msg: ConsumeMessage) => JSON.parse(msg.content.toString()),
    publish: (queue: string, message: unknown) => mockPublish(queue, message),
    ack: (msg: ConsumeMessage) => mockAck(msg),
    nack: (msg: ConsumeMessage, requeue?: boolean) => mockNack(msg, requeue),
  },
}));

const mockProcessConversation = jest.fn<(id: string) => Promise<void>>();
const mockProcessApprovalDecision = jest.fn<(id: string) => Promise<void>>();
jest.mock("@server/orchestrator", () => ({
  Orchestrator: jest.fn(() => ({
    processConversation: (id: string) => mockProcessConversation(id),
    processApprovalDecision: (id: string) => mockProcessApprovalDecision(id),
    checkInactivity: jest.fn(),
  })),
}));

const mockChat = jest.fn<(req: ChatRequest) => Promise<ChatResult>>();
const chatProvider: ChatProvider = {
  id: "fake",
  capabilities: {
    strictJsonSchema: true,
    jsonObjectMode: true,
    toolForcedJson: true,
    streaming: true,
    reportsUsage: true,
    systemRole: "message",
    supportedTiers: ["easy", "medium", "hard"],
  },
  chat: mockChat,
  chatStream: jest.fn() as never,
};
const OWN_ENDPOINT_ORG = "org-own-endpoint";
const UNREADABLE_ORG = "org-unreadable";
const mockForOrganization = jest.fn((organizationId?: string) => {
  if (organizationId === UNREADABLE_ORG) return Promise.reject(new Error("settings unreadable"));
  return Promise.resolve({
    chat: chatProvider,
    tiers: { easy: "m", medium: "m", hard: "m" },
    region: "default",
    managed: organizationId !== OWN_ENDPOINT_ORG,
  });
});
jest.mock("@server/services/llm/llm-provider.factory", () => ({
  llmProviderFactory: {
    forOrganization: (organizationId?: string) => mockForOrganization(organizationId),
  },
}));

import { config } from "@server/config/env";
import { LLMService } from "@server/services/core/llm.service";
import { ORCHESTRATOR_QUEUES } from "@server/services/orchestrator-queue.service";
import { OrchestratorWorker } from "@server/workers/orchestrator.worker";

interface Limits {
  concurrency: number;
  perOrgConcurrency: number;
  ownEndpointConcurrency: number;
  turnDeadlineMs: number;
}
const orchestratorLimits = config.orchestrator as unknown as Limits;
const llmLimits = config.llm as unknown as { ownEndpointTimeoutMs: number };

function message(organizationId: string, conversationId: string, extra: object = {}) {
  const data = {
    messageId: `m-${conversationId}`,
    conversationId,
    organizationId,
    trigger: "customer_message",
    timestamp: new Date().toISOString(),
    attempt: 1,
    ...extra,
  };
  return {
    content: Buffer.from(JSON.stringify(data)),
    fields: {},
    properties: {},
  } as ConsumeMessage;
}

function okResult(): ChatResult {
  return {
    content: "ok",
    usage: {
      promptTokens: 1,
      cachedPromptTokens: 0,
      completionTokens: 1,
      totalTokens: 2,
      estimated: false,
    },
    model: "m",
    provider: "fake",
    finishReason: "stop",
  };
}

/** A provider call that only ends when its request is cancelled. */
function hangUntilCancelled(req: ChatRequest): Promise<ChatResult> {
  return new Promise((_resolve, reject) => {
    const cancel = () => reject(new Error("Request was aborted."));
    if (req.signal?.aborted) cancel();
    else req.signal?.addEventListener("abort", cancel);
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function startWorker(): Promise<Handler> {
  mockHandlers.clear();
  await new OrchestratorWorker().start();
  return mockHandlers.get(ORCHESTRATOR_QUEUES.PROCESS)!;
}

describe("orchestrator worker", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPublish.mockResolvedValue(true);
    mockProcessConversation.mockResolvedValue(undefined);
    orchestratorLimits.concurrency = 8;
    orchestratorLimits.perOrgConcurrency = 4;
    orchestratorLimits.ownEndpointConcurrency = 2;
    orchestratorLimits.turnDeadlineMs = 120_000;
    llmLimits.ownEndpointTimeoutMs = 30_000;
  });

  describe("slots per organization", () => {
    it("defers a message over its organization's share and keeps serving other organizations", async () => {
      const handle = await startWorker();
      const release: Array<() => void> = [];
      mockProcessConversation.mockImplementation(
        () => new Promise<void>((resolve) => release.push(resolve)),
      );

      const held = [1, 2, 3, 4].map((n) => handle(message("org-a", `a${n}`)));
      await settle();
      expect(mockProcessConversation).toHaveBeenCalledTimes(4);

      const over = message("org-a", "a5", { attempt: 2 });
      await handle(over);
      expect(mockProcessConversation).not.toHaveBeenCalledWith("a5");
      expect(mockPublish).toHaveBeenCalledWith(
        ORCHESTRATOR_QUEUES.RETRY,
        expect.objectContaining({ conversationId: "a5", organizationId: "org-a", attempt: 2 }),
      );
      expect(mockAck).toHaveBeenCalledWith(over);

      const other = handle(message("org-b", "b1"));
      await settle();
      expect(mockProcessConversation).toHaveBeenCalledWith("b1");

      release.forEach((done) => done());
      await Promise.all([...held, other]);

      // A finished turn gives its slot back.
      mockProcessConversation.mockResolvedValue(undefined);
      await handle(message("org-a", "a6"));
      expect(mockProcessConversation).toHaveBeenCalledWith("a6");
    });

    it("gives an organization on its own endpoint a smaller share", async () => {
      const handle = await startWorker();
      const release: Array<() => void> = [];
      mockProcessConversation.mockImplementation(
        () => new Promise<void>((resolve) => release.push(resolve)),
      );

      const held = [1, 2].map((n) => handle(message(OWN_ENDPOINT_ORG, `t${n}`)));
      await settle();
      await handle(message(OWN_ENDPOINT_ORG, "t3"));

      expect(mockProcessConversation).toHaveBeenCalledTimes(2);
      expect(mockPublish).toHaveBeenCalledWith(
        ORCHESTRATOR_QUEUES.RETRY,
        expect.objectContaining({ conversationId: "t3", attempt: 1 }),
      );
      release.forEach((done) => done());
      await Promise.all(held);
    });

    it("uses the ordinary share when the organization's provider cannot be read", async () => {
      const handle = await startWorker();
      const release: Array<() => void> = [];
      mockProcessConversation.mockImplementation(
        () => new Promise<void>((resolve) => release.push(resolve)),
      );

      const held = [1, 2, 3].map((n) => handle(message(UNREADABLE_ORG, `u${n}`)));
      await settle();
      expect(mockProcessConversation).toHaveBeenCalledTimes(3);
      release.forEach((done) => done());
      await Promise.all(held);
    });

    it("runs a message that cannot be put back rather than losing it", async () => {
      orchestratorLimits.perOrgConcurrency = 1;
      const handle = await startWorker();
      let release = () => {};
      mockProcessConversation.mockImplementationOnce(
        () => new Promise<void>((resolve) => (release = resolve)),
      );
      const held = handle(message("org-a", "a1"));
      await settle();

      mockPublish.mockResolvedValue(false);
      const msg = message("org-a", "a2");
      await handle(msg);
      expect(mockProcessConversation).toHaveBeenCalledWith("a2");
      expect(mockAck).toHaveBeenCalledWith(msg);
      expect(mockNack).not.toHaveBeenCalled();

      release();
      await held;
    });

    it("gives the slot back after a failed turn, which is retried as before", async () => {
      orchestratorLimits.perOrgConcurrency = 1;
      const handle = await startWorker();
      mockProcessConversation.mockRejectedValueOnce(new Error("boom"));

      const failed = message("org-a", "a1");
      await handle(failed);
      expect(mockPublish).toHaveBeenCalledWith(
        ORCHESTRATOR_QUEUES.RETRY,
        expect.objectContaining({ conversationId: "a1", attempt: 2 }),
      );
      expect(mockAck).toHaveBeenCalledWith(failed);

      await handle(message("org-a", "a2"));
      expect(mockProcessConversation).toHaveBeenCalledWith("a2");
    });
  });

  describe("turn deadline", () => {
    const llm = new LLMService();

    it("cancels the turn's model call at the deadline and dead-letters a turn that fails on it", async () => {
      orchestratorLimits.turnDeadlineMs = 50;
      orchestratorLimits.perOrgConcurrency = 1;
      const handle = await startWorker();
      mockChat.mockImplementation(hangUntilCancelled);
      mockProcessApprovalDecision.mockImplementation(async () => {
        await llm.invoke({ history: "hi", organizationId: "org-a" });
      });

      const startedAt = Date.now();
      const msg = message("org-a", "a1", { trigger: "approval_decided" });
      await handle(msg);

      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(mockChat).toHaveBeenCalledTimes(1);
      expect(mockPublish).toHaveBeenCalledTimes(1);
      expect(mockPublish).toHaveBeenCalledWith(
        ORCHESTRATOR_QUEUES.DEAD,
        expect.objectContaining({
          conversationId: "a1",
          error: expect.stringMatching(/deadline/i),
        }),
      );
      expect(mockAck).toHaveBeenCalledWith(msg);
      expect(mockNack).not.toHaveBeenCalled();

      // The slot is free again.
      mockProcessConversation.mockResolvedValue(undefined);
      await handle(message("org-a", "a2"));
      expect(mockProcessConversation).toHaveBeenCalledWith("a2");
    });

    it("refuses further model calls once the deadline has passed, and acks a turn that handled it", async () => {
      orchestratorLimits.turnDeadlineMs = 50;
      const handle = await startWorker();
      mockChat.mockImplementation(hangUntilCancelled);
      const outcomes: unknown[] = [];
      // Like a conversation turn: the run records its own failure and returns.
      mockProcessConversation.mockImplementation(async () => {
        for (let call = 0; call < 2; call++) {
          await llm.invoke({ history: "hi", organizationId: "org-a" }).catch((error) => {
            outcomes.push(error);
          });
        }
      });

      const msg = message("org-a", "a1");
      await handle(msg);

      expect(outcomes).toHaveLength(2);
      expect(String(outcomes[0])).toMatch(/deadline/i);
      expect(String(outcomes[1])).toMatch(/deadline/i);
      expect(mockPublish).not.toHaveBeenCalled();
      expect(mockAck).toHaveBeenCalledWith(msg);
    });

    it("leaves a turn that finishes in time alone", async () => {
      orchestratorLimits.turnDeadlineMs = 200;
      const handle = await startWorker();
      mockChat.mockResolvedValue(okResult());
      let reply: string | undefined;
      mockProcessConversation.mockImplementation(async () => {
        reply = await llm.invoke({ history: "hi", organizationId: "org-a" });
      });

      await handle(message("org-a", "a1"));
      expect(reply).toBe("ok");
      expect(mockPublish).not.toHaveBeenCalled();
    });

    it("does not apply outside a queued turn", async () => {
      mockChat.mockResolvedValue(okResult());
      await expect(llm.invoke({ history: "hi", organizationId: "org-a" })).resolves.toBe("ok");
      expect(mockChat.mock.calls[0][0].signal?.aborted).toBe(false);
    });
  });

  describe("an organization's own endpoint", () => {
    const llm = new LLMService();
    const overloaded = Object.assign(new Error("overloaded"), { status: 529 });

    it("is tried again when the vendor says it is busy", async () => {
      mockChat.mockRejectedValueOnce(overloaded).mockResolvedValueOnce(okResult());
      await expect(llm.invoke({ history: "hi", organizationId: OWN_ENDPOINT_ORG })).resolves.toBe(
        "ok",
      );
      expect(mockChat).toHaveBeenCalledTimes(2);
    });

    it("is cut off at its timeout and not tried again", async () => {
      llmLimits.ownEndpointTimeoutMs = 30;
      mockChat.mockImplementation(hangUntilCancelled);
      await expect(llm.invoke({ history: "hi", organizationId: OWN_ENDPOINT_ORG })).rejects.toThrow(
        /timeout after 30ms/,
      );
      expect(mockChat).toHaveBeenCalledTimes(1);
    });

    it("leaves the operator's endpoints on two attempts", async () => {
      mockChat.mockRejectedValueOnce(overloaded).mockResolvedValueOnce(okResult());
      await expect(llm.invoke({ history: "hi", organizationId: "org-a" })).resolves.toBe("ok");
      expect(mockChat).toHaveBeenCalledTimes(2);
    });
  });
});
