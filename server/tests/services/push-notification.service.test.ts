import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { In } from "typeorm";

/**
 * pushNotificationService — device registry (subscribe, rotate, logout drop),
 * delivery to one user's devices, pruning of dead subscriptions, and the
 * "not configured" no-op. Who gets alerted is conversation-alert.service.
 */

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));

const pushConfig = { vapidPublicKey: "", vapidPrivateKey: "", vapidSubject: "" };
jest.mock("@server/config/env", () => ({ config: { push: pushConfig } }));

const mockSendNotification =
  jest.fn<
    (
      target: unknown,
      body: string,
      options: { TTL: number; agent?: unknown; timeout?: number },
    ) => Promise<unknown>
  >();
const mockSetVapidDetails = jest.fn();
jest.mock("web-push", () => ({
  __esModule: true,
  default: { sendNotification: mockSendNotification, setVapidDetails: mockSetVapidDetails },
}));

const mockRepo = {
  find: jest.fn<(options: unknown) => Promise<unknown[]>>(),
  upsert: jest.fn<(row: unknown, conflict: string[]) => Promise<unknown>>(async () => ({})),
  findOne: jest.fn<(options: unknown) => Promise<unknown>>(),
  update: jest.fn<(criteria: unknown, data: unknown) => Promise<unknown>>(async () => ({})),
  delete: jest.fn<(criteria: unknown) => Promise<{ affected: number }>>(),
  createQueryBuilder: jest.fn<() => unknown>(),
};
jest.mock("@server/database/data-source", () => ({
  AppDataSource: { getRepository: () => mockRepo },
}));

const mockSafeAgent = { safe: true };
const mockValidateUrl = jest.fn<(url: string) => Promise<void>>();
jest.mock("@server/utils/ssrf", () => ({
  ssrfSafeHttpsAgent: mockSafeAgent,
  validateUrlForSSRF: mockValidateUrl,
}));

const mockGetOrganizationLocale = jest.fn<() => Promise<string>>(async () => "en");
jest.mock("@server/services/email.service", () => ({
  getOrganizationLocale: mockGetOrganizationLocale,
}));

import { pushNotificationService } from "@server/services/push-notification.service";
import {
  groupByNotificationLocale,
  notificationLocale,
  recipientNotificationLocale,
} from "@server/services/notification-locale";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";

const subscription = (id: string) => ({
  id,
  user_id: USER_ID,
  endpoint: `https://push.example.com/${id}`,
  p256dh: "p256dh",
  auth: "auth",
});

const payload = {
  kind: "conversation_needs_attention" as const,
  title: "A customer needs a human",
  body: "Ana: refund",
  url: "/conversations/c1?org=o1",
  tag: "conversation:c1",
};

function configure() {
  pushConfig.vapidPublicKey = "public-key";
  pushConfig.vapidPrivateKey = "private-key";
  pushConfig.vapidSubject = "mailto:alerts@example.com";
}

beforeEach(() => {
  jest.clearAllMocks();
  pushConfig.vapidPublicKey = "";
  pushConfig.vapidPrivateKey = "";
  pushConfig.vapidSubject = "";
  mockRepo.delete.mockResolvedValue({ affected: 1 });
  mockRepo.find.mockResolvedValue([]);
  mockRepo.findOne.mockResolvedValue(null);
  mockValidateUrl.mockResolvedValue(undefined);
  mockGetOrganizationLocale.mockResolvedValue("en");
});

describe("configuration", () => {
  it("reports no public key and sends nothing when VAPID keys are missing", async () => {
    mockRepo.find.mockResolvedValue([subscription("a")]);

    expect(pushNotificationService.isConfigured()).toBe(false);
    expect(pushNotificationService.getPublicKey()).toBeNull();

    const result = await pushNotificationService.sendToUser(USER_ID, payload);

    expect(result).toEqual({ devices: 1, sent: 0, removed: 0 });
    expect(mockSendNotification).not.toHaveBeenCalled();
  });

  it("exposes the public key once configured", () => {
    configure();
    expect(pushNotificationService.getPublicKey()).toBe("public-key");
  });
});

describe("sendToUser", () => {
  it("sends the payload to every device of the user with a one-hour TTL", async () => {
    configure();
    mockRepo.find.mockResolvedValue([subscription("a"), subscription("b")]);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    const result = await pushNotificationService.sendToUser(USER_ID, payload);

    expect(mockRepo.find).toHaveBeenCalledWith({ where: { user_id: USER_ID } });
    expect(result).toEqual({ devices: 2, sent: 2, removed: 0 });
    expect(mockSetVapidDetails).toHaveBeenCalledWith(
      "mailto:alerts@example.com",
      "public-key",
      "private-key",
    );
    const [target, body, options] = mockSendNotification.mock.calls[0];
    expect(target).toEqual({
      endpoint: "https://push.example.com/a",
      keys: { p256dh: "p256dh", auth: "auth" },
    });
    expect(options.TTL).toBe(3600);
    expect(JSON.parse(body)).toEqual(payload);
  });

  it("sends through the guarded agent with a request timeout", async () => {
    configure();
    mockRepo.find.mockResolvedValue([subscription("a")]);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    await pushNotificationService.sendToUser(USER_ID, payload);

    expect(mockValidateUrl).toHaveBeenCalledWith("https://push.example.com/a");
    const options = mockSendNotification.mock.calls[0][2];
    expect(options.agent).toBe(mockSafeAgent);
    expect(options.timeout).toBe(10_000);
  });

  it("does not send to an endpoint that fails validation, and keeps the row", async () => {
    configure();
    mockRepo.find.mockResolvedValue([subscription("a")]);
    mockValidateUrl.mockRejectedValue(new Error("blocked"));

    const result = await pushNotificationService.sendToUser(USER_ID, payload);

    expect(result).toEqual({ devices: 1, sent: 0, removed: 0 });
    expect(mockSendNotification).not.toHaveBeenCalled();
    expect(mockRepo.delete).not.toHaveBeenCalled();
  });

  it("deletes subscriptions the push service reports as gone (404/410) and keeps the rest", async () => {
    configure();
    mockRepo.find.mockResolvedValue([
      subscription("alive"),
      subscription("gone"),
      subscription("expired"),
      subscription("flaky"),
    ]);
    mockSendNotification
      .mockResolvedValueOnce({ statusCode: 201 })
      .mockRejectedValueOnce(Object.assign(new Error("Gone"), { statusCode: 410 }))
      .mockRejectedValueOnce(Object.assign(new Error("Not found"), { statusCode: 404 }))
      .mockRejectedValueOnce(Object.assign(new Error("Server error"), { statusCode: 500 }));

    const result = await pushNotificationService.sendToUser(USER_ID, payload);

    expect(result).toEqual({ devices: 4, sent: 1, removed: 2 });
    expect(mockRepo.delete).toHaveBeenCalledTimes(2);
    expect(mockRepo.delete).toHaveBeenCalledWith({ id: "gone" });
    expect(mockRepo.delete).toHaveBeenCalledWith({ id: "expired" });
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });
});

describe("sendTest", () => {
  it("only targets the caller's own devices, in the organization's language", async () => {
    configure();
    mockGetOrganizationLocale.mockResolvedValue("pt"); // org languages are short codes
    mockRepo.find.mockResolvedValue([subscription("mine")]);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    const result = await pushNotificationService.sendTest({ id: USER_ID }, ORG_ID);

    expect(mockRepo.find).toHaveBeenCalledWith({ where: { user_id: USER_ID } });
    expect(result).toEqual({ sent: 1, removed: 0 });
    expect(JSON.parse(mockSendNotification.mock.calls[0][1])).toMatchObject({
      kind: "test",
      title: "Alertas do Hay.chat ativados",
      url: "/",
    });
  });

  it("uses the caller's interface language over the organization's", async () => {
    configure();
    mockGetOrganizationLocale.mockResolvedValue("pt");
    mockRepo.find.mockResolvedValue([subscription("mine")]);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    await pushNotificationService.sendTest({ id: USER_ID, interfaceLanguage: "nl" }, ORG_ID);

    expect(mockGetOrganizationLocale).not.toHaveBeenCalled();
    expect(JSON.parse(mockSendNotification.mock.calls[0][1])).toMatchObject({
      title: "Hay.chat-meldingen staan aan",
    });
  });
});

describe("owner and admin alerts", () => {
  it("sends each device its user's language, falling back to the organization's", async () => {
    configure();
    mockGetOrganizationLocale.mockResolvedValue("es");
    const rows = [
      { ...subscription("pt"), user: { id: "u-pt", interfaceLanguage: "pt-BR" } },
      { ...subscription("nl"), user: { id: "u-nl", interfaceLanguage: "nl" } },
      { ...subscription("org"), user: { id: "u-org", interfaceLanguage: null } },
    ];
    const builder = {
      innerJoin: () => builder,
      leftJoin: () => builder,
      addSelect: () => builder,
      getMany: async () => rows,
    };
    mockRepo.createQueryBuilder.mockReturnValue(builder);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    await pushNotificationService.onChannelDeliveryFailed({
      organizationId: ORG_ID,
      conversationId: "c1",
    });

    const titles = new Map(
      mockSendNotification.mock.calls.map(([target, body]) => [
        (target as { endpoint: string }).endpoint,
        (JSON.parse(body) as { title: string }).title,
      ]),
    );
    expect(mockGetOrganizationLocale).toHaveBeenCalledTimes(1);
    expect(titles).toEqual(
      new Map([
        ["https://push.example.com/pt", "Uma resposta não pôde ser entregue"],
        ["https://push.example.com/nl", "Een antwoord kon niet worden afgeleverd"],
        ["https://push.example.com/org", "No se pudo entregar una respuesta"],
      ]),
    );
  });
});

describe("notification locale", () => {
  it.each([
    ["pt", "pt-BR"],
    ["pt-BR", "pt-BR"],
    ["es", "es"],
    ["nl", "nl"],
    ["nl-BE", "nl"],
    ["en", "en"],
    ["fr", "en"],
    [null, "en"],
  ])("maps the organization language %p to %p copy", (language, locale) => {
    expect(notificationLocale(language)).toBe(locale);
  });

  it("sends Spanish copy to a Spanish organization", async () => {
    configure();
    mockGetOrganizationLocale.mockResolvedValue("es");
    mockRepo.find.mockResolvedValue([subscription("mine")]);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    await pushNotificationService.sendTest({ id: USER_ID, interfaceLanguage: null }, ORG_ID);

    expect(JSON.parse(mockSendNotification.mock.calls[0][1])).toMatchObject({
      title: "Las alertas de Hay.chat están activadas",
    });
  });

  it("resolves each recipient: their interface language, else the organization's", () => {
    expect(recipientNotificationLocale("nl", "pt-BR")).toBe("nl");
    expect(recipientNotificationLocale("en", "pt-BR")).toBe("en");
    expect(recipientNotificationLocale(null, "pt-BR")).toBe("pt-BR");

    const people = [
      { id: "a", interfaceLanguage: "en" },
      { id: "b", interfaceLanguage: "nl" },
      { id: "c", interfaceLanguage: null },
      { id: "d", interfaceLanguage: "nl" },
    ];
    const groups = groupByNotificationLocale(people, (p) => p.interfaceLanguage, "pt-BR");
    expect(
      Object.fromEntries([...groups].map(([locale, g]) => [locale, g.map((p) => p.id)])),
    ).toEqual({
      en: ["a"],
      nl: ["b", "d"],
      "pt-BR": ["c"],
    });
  });
});

describe("subscribe / unsubscribe / rotate", () => {
  it("upserts on the endpoint (per user, no organization) so re-syncing is idempotent", async () => {
    await pushNotificationService.subscribe(USER_ID, {
      endpoint: "https://push.example.com/a",
      keys: { p256dh: "new-p256dh", auth: "new-auth" },
      userAgent: "x".repeat(300),
    });

    expect(mockRepo.upsert).toHaveBeenCalledTimes(1);
    const [row, conflictPaths] = mockRepo.upsert.mock.calls[0];
    expect(conflictPaths).toEqual(["endpoint"]);
    expect(row).toMatchObject({
      endpoint: "https://push.example.com/a",
      user_id: USER_ID,
      p256dh: "new-p256dh",
      auth: "new-auth",
    });
    expect(row).not.toHaveProperty("organization_id");
    expect(((row as { user_agent: string }).user_agent ?? "").length).toBe(255);
  });

  const device = (auth: string) => ({
    endpoint: "https://push.example.com/a",
    keys: { p256dh: "p2", auth },
  });

  it("refuses to move another user's endpoint without its auth secret", async () => {
    mockRepo.findOne.mockResolvedValue({ ...subscription("a"), user_id: "someone-else" });

    await expect(pushNotificationService.subscribe(USER_ID, device("other"))).rejects.toThrow(
      "Push endpoint belongs to another device",
    );
    expect(mockRepo.upsert).not.toHaveBeenCalled();
  });

  it("moves the row when the same device subscribes under another user", async () => {
    mockRepo.findOne.mockResolvedValue({ ...subscription("a"), user_id: "someone-else" });

    await pushNotificationService.subscribe(USER_ID, device("auth"));

    expect(mockRepo.upsert).toHaveBeenCalledTimes(1);
  });

  it("keeps only the 10 most recently updated devices of a user", async () => {
    mockRepo.find.mockResolvedValue(
      Array.from({ length: 11 }, (_, index) => subscription(`d${index}`)),
    );

    await pushNotificationService.subscribe(USER_ID, device("auth"));

    expect(mockRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: USER_ID }, order: { updated_at: "DESC" } }),
    );
    expect(mockRepo.delete).toHaveBeenCalledTimes(1);
    expect(mockRepo.delete).toHaveBeenCalledWith({ id: In(["d10"]) });
  });

  it("only removes the caller's own subscription", async () => {
    mockRepo.delete.mockResolvedValue({ affected: 0 });
    const removed = await pushNotificationService.unsubscribe(
      USER_ID,
      "https://push.example.com/a",
    );
    expect(mockRepo.delete).toHaveBeenCalledWith({
      endpoint: "https://push.example.com/a",
      user_id: USER_ID,
    });
    expect(removed).toBe(false);
  });

  it("re-points a rotated subscription found by its old endpoint and auth secret", async () => {
    mockRepo.findOne.mockResolvedValueOnce(subscription("old"));
    const rotated = await pushNotificationService.rotate("https://push.example.com/old", "auth", {
      endpoint: "https://push.example.com/new",
      keys: { p256dh: "p2", auth: "a2" },
    });
    expect(rotated).toBe(true);
    expect(mockRepo.delete).toHaveBeenCalledWith({
      endpoint: "https://push.example.com/new",
      user_id: USER_ID,
    });
    expect(mockRepo.update).toHaveBeenCalledWith(
      { id: "old" },
      { endpoint: "https://push.example.com/new", p256dh: "p2", auth: "a2" },
    );
  });

  it("refuses a rotation onto an endpoint held by another user", async () => {
    mockRepo.findOne
      .mockResolvedValueOnce(subscription("old"))
      .mockResolvedValueOnce({ ...subscription("new"), user_id: "someone-else" });

    const rotated = await pushNotificationService.rotate("https://push.example.com/old", "auth", {
      endpoint: "https://push.example.com/new",
      keys: { p256dh: "p2", auth: "a2" },
    });

    expect(rotated).toBe(false);
    expect(mockRepo.update).not.toHaveBeenCalled();
  });

  it("ignores a rotation for an unknown endpoint", async () => {
    mockRepo.findOne.mockResolvedValue(null);
    const rotated = await pushNotificationService.rotate(
      "https://push.example.com/unknown",
      "auth",
      {
        endpoint: "https://push.example.com/new",
        keys: { p256dh: "p2", auth: "a2" },
      },
    );
    expect(rotated).toBe(false);
    expect(mockRepo.update).not.toHaveBeenCalled();
  });
  it("refuses a rotation whose old auth secret does not match (endpoint alone is not proof)", async () => {
    mockRepo.findOne.mockResolvedValue(subscription("old"));
    for (const oldAuth of ["wrong", "", "auth-longer"]) {
      const rotated = await pushNotificationService.rotate(
        "https://push.example.com/old",
        oldAuth,
        {
          endpoint: "https://attacker.example.com/new",
          keys: { p256dh: "p2", auth: "a2" },
        },
      );
      expect(rotated).toBe(false);
    }
    expect(mockRepo.update).not.toHaveBeenCalled();
    expect(mockRepo.delete).not.toHaveBeenCalled();
  });
});
