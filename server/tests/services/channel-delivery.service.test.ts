import { describe, it, expect, jest, beforeEach, beforeAll } from "@jest/globals";

/**
 * channelDeliveryService — outbound /deliver path (attachments + provider failures).
 */

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));

const mockPublish = jest.fn<(channel: string, data: unknown) => Promise<void>>();
jest.mock("@server/services/redis.service", () => ({ redisService: { publish: mockPublish } }));

/** What was published to RabbitMQ, oldest first. */
const published: Array<{ queue: string; id: string; waitMs?: number }> = [];
type QueueHandler = (msg: { content: Buffer }) => Promise<void>;
const mockRabbit = {
  isConnected: jest.fn(() => true),
  publish: jest.fn(async (queue: string, message: { messageId: string; waitMs?: number }) => {
    published.push({
      queue,
      id: message.messageId,
      ...(message.waitMs === undefined ? {} : { waitMs: message.waitMs }),
    });
    return true;
  }),
  assertQueue: jest.fn(async () => undefined),
  consume: jest.fn(async (_queue: string, _handler: QueueHandler) => undefined),
  parseMessage: jest.fn((msg: { content: Buffer }) => JSON.parse(msg.content.toString())),
  ack: jest.fn(),
  nack: jest.fn(),
  on: jest.fn(),
};
jest.mock("@server/services/rabbitmq.service", () => ({ rabbitmqService: mockRabbit }));

/** In-memory message_deliveries. */
type Row = { id: string; kind: string; status: string; attempts: number; lastError: string | null };
const rows = new Map<string, Row & { organizationId: string; conversationId: string }>();
const mockDeliveryRepo = {
  insertMessage: jest.fn(
    async (args: { messageId: string; organizationId: string; conversationId: string }) => {
      if (rows.has(args.messageId)) return false;
      rows.set(args.messageId, {
        id: args.messageId,
        kind: "message",
        status: "pending",
        attempts: 0,
        lastError: null,
        organizationId: args.organizationId,
        conversationId: args.conversationId,
      });
      return true;
    },
  ),
  insertEscalation: jest.fn(async (args: { organizationId: string; conversationId: string }) => {
    const id = `escalation-${rows.size}`;
    rows.set(id, {
      id,
      kind: "escalation",
      status: "pending",
      attempts: 0,
      lastError: null,
      organizationId: args.organizationId,
      conversationId: args.conversationId,
    });
    return id;
  }),
  claim: jest.fn(async (id: string) => {
    const row = rows.get(id);
    if (!row || row.status !== "pending") return null;
    row.status = "processing";
    row.attempts += 1;
    return { ...row };
  }),
  markDelivered: jest.fn(async (id: string) => {
    rows.get(id)!.status = "delivered";
  }),
  markFailed: jest.fn(async (id: string, error: string) => {
    Object.assign(rows.get(id)!, { status: "failed", lastError: error });
  }),
  scheduleRetry: jest.fn(async (id: string, _delayMs: number, error: string) => {
    Object.assign(rows.get(id)!, { status: "pending", lastError: error });
  }),
  markDead: jest.fn(async (id: string) => {
    const row = rows.get(id);
    if (!row || row.status !== "failed") return null;
    row.status = "dead";
    return { ...row };
  }),
};
jest.mock("@server/repositories/message-delivery.repository", () => ({
  messageDeliveryRepository: mockDeliveryRepo,
}));

const mockFindPluginIdByChannel =
  jest.fn<(organizationId: string, channel: string) => Promise<string | null>>();
const mockGetOrStartWorker = jest.fn<() => Promise<{ port: number }>>();
const mockGetChannelRendering = jest.fn<(pluginId: string) => Record<string, string>>();
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: {
    findPluginIdByChannel: mockFindPluginIdByChannel,
    getOrStartWorker: mockGetOrStartWorker,
    getChannelRendering: mockGetChannelRendering,
  },
}));

const mockMessageRepo = {
  updateProviderMessageId: jest.fn<(id: string, providerMessageId: string) => Promise<void>>(),
  update: jest.fn<(id: string, data: Record<string, unknown>) => Promise<unknown>>(),
  findById: jest.fn<(id: string) => Promise<unknown>>(),
};
jest.mock("@server/repositories/message.repository", () => ({
  MessageRepository: jest.fn(() => mockMessageRepo),
  messageRepository: mockMessageRepo,
}));

const mockConversationRepo = {
  findById: jest.fn<() => Promise<unknown>>(),
  updateById: jest.fn<(id: string, data: Record<string, unknown>) => Promise<unknown>>(),
};
jest.mock("@server/repositories/conversation.repository", () => ({
  ConversationRepository: jest.fn(() => mockConversationRepo),
  conversationRepository: mockConversationRepo,
}));

const mockOnChannelDeliveryFailed = jest.fn<(args: unknown) => Promise<void>>();
jest.mock("@server/services/push-notification.service", () => ({
  pushNotificationService: { onChannelDeliveryFailed: mockOnChannelDeliveryFailed },
}));

const mockUploadFind =
  jest.fn<(options: unknown) => Promise<Array<{ id: string; folder: string }>>>();
jest.mock("@server/entities/upload.entity", () => ({ Upload: { find: mockUploadFind } }));
jest.mock("@server/config/env", () => {
  // getApiUrl() reads the real module's config; without an API domain the
  // media URL comes out as "http:///v1/media/..." and parses "v1" as the host
  process.env.API_DOMAIN = "api.example";
  const actual = jest.requireActual<typeof import("@server/config/env")>("@server/config/env");
  return {
    ...actual,
    config: { ...actual.config, jwt: { ...actual.config.jwt, secret: "delivery-test-secret" } },
  };
});

import {
  ChannelDeliveryService,
  MAX_RETRY_AFTER_MS,
  retryAfterMs,
} from "@server/services/channel-delivery.service";
import { channelDeliveryQueueService } from "@server/services/channel-delivery-queue.service";
import { conversationEventsService } from "@server/services/conversation-events.service";
import { verifyMediaSignature } from "@server/services/media-url.service";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_ID = "33333333-3333-4333-8333-333333333333";

const conversation = {
  id: CONVERSATION_ID,
  organization_id: ORG_ID,
  channel: "whatsapp",
  metadata: { whatsapp: { phoneNumberId: "123" } },
  customer: { external_id: "5511999999999" },
  // The AI label is hidden on this channel here; the AI disclosure tests below turn it on.
  organization: {
    timezone: "America/Sao_Paulo",
    settings: { aiDisclosure: { hiddenChannels: ["whatsapp"] } },
  },
  messages: [],
};

const attachment = {
  id: "att-1",
  name: "photo.jpg",
  url: "https://cdn.example.com/photo.jpg",
  type: "image/jpeg",
  size: 1234,
};

const outboundEvent = (payload: Record<string, unknown>) => ({
  type: "message_received",
  organizationId: ORG_ID,
  conversationId: CONVERSATION_ID,
  payload: {
    id: "msg-1",
    type: "BotAgent",
    content: "hello",
    deliveryState: "sent",
    metadata: null,
    ...payload,
  },
});

const mockFetch =
  jest.fn<
    (
      url: string,
      init: RequestInit,
    ) => Promise<{
      ok?: boolean;
      status?: number;
      headers?: Headers;
      json: () => Promise<unknown>;
    }>
  >();

const deliverBody = () => {
  const [, init] = mockFetch.mock.calls[0] as unknown as [string, { body: string }];
  return JSON.parse(init.body) as Record<string, unknown>;
};

type TestEvent = { type: string; payload?: Record<string, unknown> };

const channelDeliveryService = new ChannelDeliveryService();

/** Queue an event's delivery the way the broadcast does and consume what got published. */
const dispatch = async (event: TestEvent, service = channelDeliveryService) => {
  const current = (await mockConversationRepo.findById()) as Parameters<
    typeof channelDeliveryQueueService.enqueueMessage
  >[0];
  if (event.type === "message_received") {
    mockMessageRepo.findById.mockResolvedValue(event.payload);
    await channelDeliveryQueueService.enqueueMessage(
      current,
      event.payload as unknown as Parameters<typeof channelDeliveryQueueService.enqueueMessage>[1],
    );
  } else {
    await channelDeliveryQueueService.enqueueEscalation(current);
  }
  const queued = published.splice(0).map(({ id }) => id);
  const results = [];
  for (const id of queued) results.push(await service.processDelivery(id));
  return results;
};

beforeEach(() => {
  rows.clear();
  published.length = 0;
});

describe("channelDeliveryService /deliver", () => {
  beforeAll(async () => {
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockConversationRepo.findById.mockResolvedValue(conversation);
    mockFindPluginIdByChannel.mockResolvedValue("hay-channel-whatsapp");
    mockGetChannelRendering.mockReturnValue({});
    mockGetOrStartWorker.mockResolvedValue({ port: 4567 });
    mockFetch.mockResolvedValue({
      json: async () => ({ success: true, providerMessageId: "wamid.OUT.1" }),
    });
  });

  it("includes attachments in the /deliver body and stores the provider id", async () => {
    await dispatch(outboundEvent({ attachments: [attachment] }));

    expect(mockFindPluginIdByChannel).toHaveBeenCalledWith(ORG_ID, "whatsapp");
    expect(mockFetch).toHaveBeenCalledWith(
      "http://127.0.0.1:4567/deliver",
      expect.objectContaining({ method: "POST" }),
    );
    expect(deliverBody()).toMatchObject({
      to: "5511999999999",
      content: "hello",
      messageId: "msg-1",
      messageType: "BotAgent",
      conversationId: CONVERSATION_ID,
      attachments: [attachment],
    });
    expect(mockMessageRepo.updateProviderMessageId).toHaveBeenCalledWith("msg-1", "wamid.OUT.1");
  });

  it("hands the worker a short-lived signed URL for private Hay uploads", async () => {
    const uploadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    mockUploadFind.mockResolvedValue([{ id: uploadId, folder: "conversation-media" }]);
    const stored = { ...attachment, id: uploadId, url: `https://api.example/v1/media/${uploadId}` };

    await dispatch(outboundEvent({ attachments: [stored] }));

    const [delivered] = deliverBody().attachments as Array<{ url: string }>;
    const url = new URL(delivered.url);
    expect(url.pathname).toBe(`/v1/media/${uploadId}`);
    const expires = url.searchParams.get("expires") ?? undefined;
    expect(Number(expires) - Date.now() / 1000).toBeGreaterThan(14 * 60);
    expect(verifyMediaSignature(uploadId, expires, url.searchParams.get("sig") ?? undefined)).toBe(
      true,
    );
  });

  it("delivers attachment-only messages with empty content", async () => {
    await dispatch(outboundEvent({ content: "", attachments: [attachment] }));

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(deliverBody()).toMatchObject({ content: "", attachments: [attachment] });
  });

  it("sends a merged conversation to the identity it started with (D13-13)", async () => {
    mockConversationRepo.findById.mockResolvedValue({
      ...conversation,
      metadata: { ...conversation.metadata, customerExternalId: "+5511888888888" },
      customer: { external_id: "instagram:123" },
    });
    await dispatch(outboundEvent({}));
    expect(deliverBody().to).toBe("+5511888888888");
  });

  it("tells the worker a person wrote the reply, for Meta's Human Agent tag (D13-14)", async () => {
    await dispatch(outboundEvent({ type: "HumanAgent" }));
    expect(deliverBody().messageType).toBe("HumanAgent");
  });

  it("sends an empty attachments array when the message has none", async () => {
    await dispatch(outboundEvent({}));

    expect(deliverBody().attachments).toEqual([]);
  });

  it("skips messages that originated from the external channel", async () => {
    await dispatch(outboundEvent({ type: "HumanAgent", metadata: { externalOrigin: true } }));

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("never sends agent join/leave lines to an external channel", async () => {
    await dispatch(
      outboundEvent({
        type: "System",
        content: "Marina Souza took over this conversation",
        metadata: { systemEvent: "agent_joined", agentFirstName: "Marina" },
      }),
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("skips queued (test-mode) messages", async () => {
    await dispatch(outboundEvent({ deliveryState: "queued" }));

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("persists a provider failure and publishes message_status_updated", async () => {
    mockFetch.mockResolvedValue({
      json: async () => ({ success: false, error: "24h_window_expired" }),
    });

    await dispatch(outboundEvent({}));

    expect(mockMessageRepo.update).toHaveBeenCalledWith("msg-1", {
      providerStatus: "failed",
      providerError: { code: "24h_window_expired" },
    });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledWith("websocket:events", {
      type: "message_status_updated",
      organizationId: ORG_ID,
      payload: {
        conversationId: CONVERSATION_ID,
        messageId: "msg-1",
        providerStatus: "failed",
        providerError: { code: "24h_window_expired" },
      },
    });
    expect(mockMessageRepo.updateProviderMessageId).not.toHaveBeenCalled();
  });
});

describe("channelDeliveryService retry (D13-7)", () => {
  const service = new ChannelDeliveryService({
    retryDelaysMs: [10, 20, 40],
    rabbit: mockRabbit as never,
  });

  /** Queue the message, then replay each retry the delay queues hand back. */
  const deliverOnce = async (event: TestEvent) => {
    let results = await dispatch(event, service);
    const retries: string[] = [];
    while (results[results.length - 1] === "retry") {
      const [next] = published.splice(0);
      retries.push(next.queue);
      results = [await service.processDelivery(next.id)];
    }
    return { result: results[results.length - 1], retries };
  };

  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    status,
    headers: new Headers(headers),
    json: async () => body,
  });

  beforeAll(async () => {
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockConversationRepo.findById.mockResolvedValue(conversation);
    mockFindPluginIdByChannel.mockResolvedValue("hay-channel-whatsapp");
    mockGetChannelRendering.mockReturnValue({});
    mockGetOrStartWorker.mockResolvedValue({ port: 4567 });
  });

  it("retries a 503 through the delay queues and stores the provider id once it goes through", async () => {
    mockFetch
      .mockResolvedValueOnce(answer(503, { success: false, error: "rate_limited" }))
      .mockResolvedValueOnce(answer(503, { success: false, error: "rate_limited" }))
      .mockResolvedValueOnce(answer(200, { success: true, providerMessageId: "wamid.OK" }));

    const { result, retries } = await deliverOnce(outboundEvent({}));

    expect(result).toBe("done");
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(retries).toEqual(["channel.deliver.retry.10", "channel.deliver.retry.20"]);
    expect(mockMessageRepo.updateProviderMessageId).toHaveBeenCalledWith("msg-1", "wamid.OK");
    expect(mockMessageRepo.update).not.toHaveBeenCalled();
    expect(mockOnChannelDeliveryFailed).not.toHaveBeenCalled();
  });

  it("waits as long as the worker's Retry-After when that is longer than the backoff", async () => {
    mockFetch
      .mockResolvedValueOnce(
        answer(429, { success: false, error: "rate_limited" }, { "Retry-After": "1" }),
      )
      .mockResolvedValueOnce(answer(200, { success: true }));

    expect(await dispatch(outboundEvent({}), service)).toEqual(["retry"]);

    expect(mockDeliveryRepo.scheduleRetry).toHaveBeenCalledWith("msg-1", 1000, "rate_limited");
    // The longest delay queue first; the rest of the wait travels with the message.
    expect(published.splice(0)).toEqual([
      { queue: "channel.deliver.retry.40", id: "msg-1", waitMs: 960 },
    ]);
    expect(await service.processDelivery("msg-1")).toBe("done");
  });

  it("keeps its own backoff when Retry-After is shorter", async () => {
    mockFetch
      .mockResolvedValueOnce(
        answer(503, { success: false, error: "rate_limited" }, { "Retry-After": "0" }),
      )
      .mockResolvedValueOnce(answer(200, { success: true }));

    const { result, retries } = await deliverOnce(outboundEvent({}));

    expect(result).toBe("done");
    expect(retries).toEqual(["channel.deliver.retry.10"]);
    expect(mockDeliveryRepo.scheduleRetry).toHaveBeenCalledWith("msg-1", 10, "rate_limited");
  });

  it("never waits longer than the maximum, whatever Retry-After says", async () => {
    mockFetch.mockResolvedValueOnce(
      answer(429, { success: false, error: "rate_limited" }, { "Retry-After": "86400" }),
    );

    await dispatch(outboundEvent({}), service);

    expect(mockDeliveryRepo.scheduleRetry).toHaveBeenCalledWith(
      "msg-1",
      MAX_RETRY_AFTER_MS,
      "rate_limited",
    );
    published.splice(0);
  });

  it("ignores Retry-After on an answer that is not retried", async () => {
    mockFetch.mockResolvedValue(
      answer(500, { success: false, error: "internal_error" }, { "Retry-After": "30" }),
    );

    const { retries } = await deliverOnce(outboundEvent({}));

    expect(retries).toEqual([]);
    expect(mockDeliveryRepo.scheduleRetry).not.toHaveBeenCalled();
  });

  it("sends a message that is still waiting back to a delay queue instead of delivering it", async () => {
    const consumer = new ChannelDeliveryService({
      retryDelaysMs: [10, 20, 40],
      rabbit: mockRabbit as never,
    });
    await consumer.initialize();
    const [, onDeliver] = mockRabbit.consume.mock.calls.find(
      ([queue]) => queue === "channel.deliver",
    )!;
    const queueMessage = (body: { messageId: string; waitMs?: number }) => ({
      content: Buffer.from(JSON.stringify(body)),
    });

    // 50 ms left: 40, then the 10 that remains, then the delivery itself.
    await onDeliver(queueMessage({ messageId: "msg-1", waitMs: 50 }));
    expect(published.splice(0)).toEqual([
      { queue: "channel.deliver.retry.40", id: "msg-1", waitMs: 10 },
    ]);
    await onDeliver(queueMessage({ messageId: "msg-1", waitMs: 10 }));
    expect(published.splice(0)).toEqual([{ queue: "channel.deliver.retry.10", id: "msg-1" }]);

    // A remainder shorter than every delay queue takes the shortest: never early.
    await onDeliver(queueMessage({ messageId: "msg-1", waitMs: 3 }));
    expect(published.splice(0)).toEqual([{ queue: "channel.deliver.retry.10", id: "msg-1" }]);

    expect(mockRabbit.ack).toHaveBeenCalledTimes(3);
    expect(mockDeliveryRepo.claim).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("gives up after 3 retries, keeps the message failed and alerts from the dead-letter path", async () => {
    mockFetch.mockResolvedValue(answer(503, { success: false, error: "rate_limited" }));

    const { result, retries } = await deliverOnce(outboundEvent({}));

    expect(result).toBe("dead");
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(retries).toHaveLength(3);
    expect(mockMessageRepo.update).toHaveBeenCalledWith("msg-1", {
      providerStatus: "failed",
      providerError: { code: "rate_limited" },
    });
    expect(mockOnChannelDeliveryFailed).not.toHaveBeenCalled();

    await service.handleDeadLetter("msg-1");
    await service.handleDeadLetter("msg-1");

    expect(mockConversationRepo.updateById).toHaveBeenCalledWith(
      CONVERSATION_ID,
      expect.objectContaining({ is_stuck: true, stuck_reason: "channel_delivery_failed" }),
    );
    expect(mockPublish).toHaveBeenCalledWith("websocket:events", {
      type: "channel_delivery_failed",
      organizationId: ORG_ID,
      payload: {
        conversationId: CONVERSATION_ID,
        messageId: "msg-1",
        channel: "whatsapp",
        providerError: { code: "rate_limited" },
      },
    });
    expect(mockOnChannelDeliveryFailed).toHaveBeenCalledTimes(1);
    expect(mockOnChannelDeliveryFailed).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      conversationId: CONVERSATION_ID,
    });
  });

  it("never retries a permanent refusal (200 success:false) and does not alert", async () => {
    mockFetch.mockResolvedValue(answer(200, { success: false, error: "24h_window_expired" }));

    const { result, retries } = await deliverOnce(outboundEvent({}));

    expect(result).toBe("done");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(retries).toEqual([]);
    expect(mockMessageRepo.update).toHaveBeenCalledWith("msg-1", {
      providerStatus: "failed",
      providerError: { code: "24h_window_expired" },
    });
    expect(mockOnChannelDeliveryFailed).not.toHaveBeenCalled();
  });

  it("never retries a 500 (the worker may have sent part of the reply)", async () => {
    mockFetch.mockResolvedValue(answer(500, { success: false, error: "internal_error" }));

    await deliverOnce(outboundEvent({}));

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockMessageRepo.update).toHaveBeenCalledWith("msg-1", {
      providerStatus: "failed",
      providerError: { code: "internal_error" },
    });
  });

  it("retries when the worker refused the connection, not on other network errors", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    mockFetch
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce(answer(200, { success: true, providerMessageId: "wamid.OK" }));
    await deliverOnce(outboundEvent({}));
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockMessageRepo.updateProviderMessageId).toHaveBeenCalledWith("msg-1", "wamid.OK");

    rows.clear();
    jest.clearAllMocks();
    mockConversationRepo.findById.mockResolvedValue(conversation);
    mockFindPluginIdByChannel.mockResolvedValue("hay-channel-whatsapp");
    mockGetChannelRendering.mockReturnValue({});
    mockGetOrStartWorker.mockResolvedValue({ port: 4567 });
    const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    mockFetch.mockRejectedValueOnce(reset);
    await deliverOnce(outboundEvent({}));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockMessageRepo.update).toHaveBeenCalledWith("msg-1", {
      providerStatus: "failed",
      providerError: { code: "worker_unreachable" },
    });
  });
});

describe("retryAfterMs", () => {
  const response = (status: number, retryAfter?: string) => ({
    status,
    headers: new Headers(retryAfter === undefined ? {} : { "Retry-After": retryAfter }),
  });

  it("reads whole seconds on 429 and 503", () => {
    expect(retryAfterMs(response(429, "30"))).toBe(30_000);
    expect(retryAfterMs(response(503, " 7 "))).toBe(7_000);
    expect(retryAfterMs(response(503, "0"))).toBe(0);
  });

  it("caps the wait", () => {
    expect(retryAfterMs(response(429, "999999999999"))).toBe(MAX_RETRY_AFTER_MS);
  });

  it("is undefined without a usable header or on another status", () => {
    expect(retryAfterMs(response(429))).toBeUndefined();
    expect(retryAfterMs(response(429, "soon"))).toBeUndefined();
    expect(retryAfterMs(response(429, "-5"))).toBeUndefined();
    expect(retryAfterMs(response(429, "1.5"))).toBeUndefined();
    expect(retryAfterMs(response(429, "Wed, 21 Oct 2026 07:28:00 GMT"))).toBeUndefined();
    expect(retryAfterMs(response(500, "30"))).toBeUndefined();
    expect(retryAfterMs(response(200, "30"))).toBeUndefined();
  });
});

describe("channel delivery queueing", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConversationRepo.findById.mockResolvedValue(conversation);
    mockFindPluginIdByChannel.mockResolvedValue("hay-channel-whatsapp");
    mockGetChannelRendering.mockReturnValue({});
    mockGetOrStartWorker.mockResolvedValue({ port: 4567 });
    mockFetch.mockResolvedValue({ json: async () => ({ success: true }) });
  });

  it("queues a message once however often it is broadcast", async () => {
    const message = outboundEvent({}).payload as never;
    await conversationEventsService.broadcastMessageReceived(conversation as never, message);
    await conversationEventsService.broadcastMessageReceived(conversation as never, message);

    expect(published).toEqual([{ queue: "channel.deliver", id: "msg-1" }]);
  });

  it("does nothing for a delivery another consumer already claimed", async () => {
    const event = outboundEvent({});
    mockMessageRepo.findById.mockResolvedValue(event.payload);
    await channelDeliveryQueueService.enqueueMessage(conversation as never, event.payload as never);

    expect(await channelDeliveryService.processDelivery("msg-1")).toBe("done");
    expect(await channelDeliveryService.processDelivery("msg-1")).toBe("skipped");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("channelDeliveryService AI disclosure (D14-7)", () => {
  const shown = {
    ...conversation,
    language: "pt",
    organization: { timezone: "America/Sao_Paulo", defaultLanguage: "en", settings: {} },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindPluginIdByChannel.mockResolvedValue("hay-channel-whatsapp");
    mockGetChannelRendering.mockReturnValue({});
    mockGetOrStartWorker.mockResolvedValue({ port: 4567 });
    mockFetch.mockResolvedValue({ json: async () => ({ success: true }) });
  });

  it("ends the first AI reply with the label in the shopper's language and records it", async () => {
    mockConversationRepo.findById.mockResolvedValue(shown);
    await dispatch(outboundEvent({ metadata: { model: "m" } }));

    expect(deliverBody()).toMatchObject({ content: "hello\n\n[Assistente de IA]" });
    expect(mockMessageRepo.update).toHaveBeenCalledWith("msg-1", {
      metadata: { model: "m", aiDisclosureSent: true },
    });
  });

  it("sends the label alone when the first AI reply has only an attachment", async () => {
    mockConversationRepo.findById.mockResolvedValue(shown);
    await dispatch(outboundEvent({ content: "", attachments: [attachment] }));
    expect(deliverBody()).toMatchObject({ content: "[Assistente de IA]" });
  });

  it("uses the org's own label", async () => {
    mockConversationRepo.findById.mockResolvedValue({
      ...shown,
      organization: { ...shown.organization, settings: { aiDisclosure: { label: "Aurora bot" } } },
    });
    await dispatch(outboundEvent({}));
    expect(deliverBody()).toMatchObject({ content: "hello\n\n[Aurora bot]" });
  });

  it("does not repeat it once an earlier AI reply carried it", async () => {
    mockConversationRepo.findById.mockResolvedValue({
      ...shown,
      messages: [{ id: "msg-0", metadata: { aiDisclosureSent: true } }],
    });
    await dispatch(outboundEvent({}));
    expect(deliverBody()).toMatchObject({ content: "hello" });
    expect(mockMessageRepo.update).not.toHaveBeenCalled();
  });

  it("never adds it to a person's reply", async () => {
    mockConversationRepo.findById.mockResolvedValue(shown);
    await dispatch(outboundEvent({ type: "HumanAgent" }));
    expect(deliverBody()).toMatchObject({ content: "hello" });
  });

  it("keeps it for an EU org even when the label was hidden on the channel", async () => {
    mockConversationRepo.findById.mockResolvedValue({
      ...shown,
      language: null,
      organization: {
        timezone: "Europe/Berlin",
        defaultLanguage: "en",
        settings: { aiDisclosure: { hiddenChannels: ["whatsapp"] } },
      },
    });
    await dispatch(outboundEvent({}));
    expect(deliverBody()).toMatchObject({ content: "hello\n\n[AI assistant]" });
  });

  it("does not record it when the reply was not delivered", async () => {
    mockConversationRepo.findById.mockResolvedValue(shown);
    mockFetch.mockResolvedValue({ status: 200, json: async () => ({ success: false }) });
    await dispatch(outboundEvent({}));
    expect(mockMessageRepo.update).not.toHaveBeenCalledWith(
      "msg-1",
      expect.objectContaining({ metadata: expect.anything() }),
    );
  });
});

describe("channelDeliveryService /escalate attachments (D8-10)", () => {
  beforeAll(async () => {
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindPluginIdByChannel.mockResolvedValue("hay-channel-chatwoot");
    mockGetOrStartWorker.mockResolvedValue({ port: 4567 });
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true }) });
  });

  const statusEvent = {
    type: "conversation_status_changed",
    organizationId: ORG_ID,
    conversationId: CONVERSATION_ID,
    payload: { status: "pending-human" },
  };

  it("lists the customer's files as signed links valid for days, never unsigned private links", async () => {
    const own = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const foreign = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    mockUploadFind.mockResolvedValue([{ id: own, folder: "conversation-media" }]);
    const file = (id: string, name: string) => ({
      id,
      name,
      url: `https://api.example/v1/media/${id}`,
      type: "image/jpeg",
      size: 10,
    });
    mockConversationRepo.findById.mockResolvedValue({
      ...conversation,
      channel: "chatwoot",
      messages: [
        { type: "Customer", attachments: [file(own, "box.jpg"), file(foreign, "x.jpg")] },
        { type: "BotAgent", attachments: [attachment] },
      ],
    });

    await dispatch(statusEvent);

    expect(mockFetch).toHaveBeenCalledWith(
      "http://127.0.0.1:4567/escalate",
      expect.objectContaining({ method: "POST" }),
    );
    const body = deliverBody() as { attachments: Array<Record<string, unknown>> };
    expect(body.attachments).toHaveLength(1);
    const [listed] = body.attachments;
    expect(listed).toMatchObject({ name: "box.jpg", type: "image/jpeg", size: 10 });
    const url = new URL(listed.url as string);
    expect(Number(url.searchParams.get("expires")) - Date.now() / 1000).toBeGreaterThan(
      6 * 24 * 60 * 60,
    );
  });

  it("sends an empty list when the customer sent no files", async () => {
    mockConversationRepo.findById.mockResolvedValue({ ...conversation, channel: "chatwoot" });
    await dispatch(statusEvent);
    expect(deliverBody().attachments).toEqual([]);
  });
});

describe("channelDeliveryService channel-aware rendering (D13-12)", () => {
  const product = {
    title: "Blue running shoe",
    sourceUrl: "https://store.example/products/blue-shoe",
    topVariant: { price: "299.90", currency: "BRL" },
  };
  const cardsEvent = outboundEvent({
    type: "ProductRecommendation",
    content: "Recommending 2 products",
    metadata: { productRecommendation: { query: "shoe", products: [product, { title: "Sock" }] } },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockConversationRepo.findById.mockResolvedValue({ ...conversation, language: "pt-BR" });
    mockFindPluginIdByChannel.mockResolvedValue("some-channel-plugin");
    mockGetOrStartWorker.mockResolvedValue({ port: 4567 });
    mockFetch.mockResolvedValue({ json: async () => ({ success: true }) });
  });

  it("sends product cards as a text list with links when the channel declares it", async () => {
    mockGetChannelRendering.mockReturnValue({ productRecommendations: "text" });
    await dispatch(cardsEvent);
    expect(mockGetChannelRendering).toHaveBeenCalledWith("some-channel-plugin");
    const content = deliverBody().content as string;
    expect(content).toContain("• Blue running shoe · R$");
    expect(content).toContain("299,90");
    expect(content).toContain("\nhttps://store.example/products/blue-shoe");
    expect(content).toContain("• Sock");
    expect(content).not.toContain("Recommending");
  });

  it("does not send product cards to a channel that declares nothing", async () => {
    mockGetChannelRendering.mockReturnValue({});
    await dispatch(cardsEvent);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("holds product cards while AI replies on the channel wait for review", async () => {
    mockGetChannelRendering.mockReturnValue({ productRecommendations: "text" });
    mockConversationRepo.findById.mockResolvedValue({
      ...conversation,
      organization: { ...conversation.organization, settings: { testModeDefault: true } },
    });
    await dispatch(cardsEvent);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("strips Markdown for a plain channel and converts it for WhatsApp", async () => {
    mockGetChannelRendering.mockReturnValue({ markdown: "plain" });
    await dispatch(outboundEvent({ content: "**Hi** see [our store](https://s.example)" }));
    expect(deliverBody().content).toBe("Hi see our store (https://s.example)");

    mockFetch.mockClear();
    mockGetChannelRendering.mockReturnValue({ markdown: "whatsapp" });
    await dispatch(outboundEvent({ id: "msg-2", content: "**Hi** *there*" }));
    expect(deliverBody().content).toBe("*Hi* _there_");
  });

  it("leaves Markdown alone when the channel declares nothing", async () => {
    mockGetChannelRendering.mockReturnValue({});
    await dispatch(outboundEvent({ content: "**Hi**" }));
    expect(deliverBody().content).toBe("**Hi**");
  });
});
