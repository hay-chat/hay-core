import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * D13-11: the generic "channel failing" signal — threshold, alert fan-out,
 * alert throttling and clearing.
 */

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@server/config/env", () => ({ getDashboardUrl: () => "https://app.hay.test" }));

const query = jest.fn<(sql: string, params?: unknown[]) => Promise<unknown[]>>();
jest.mock("@server/database/data-source", () => ({ AppDataSource: { query } }));

type Instance = {
  id: string;
  channelHealth: Record<string, unknown> | null;
  plugin: { name: string };
};
let instance: Instance | null;
const updateChannelHealth = jest.fn(async (_id: string, health: Record<string, unknown>) => {
  if (instance) instance.channelHealth = health;
});
jest.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: {
    findByOrgAndPlugin: jest.fn(async () => instance),
    updateChannelHealth,
  },
}));
jest.mock("@server/services/notification-locale", () => ({
  ...jest.requireActual<object>("@server/services/notification-locale"),
  organizationNotificationLocale: jest.fn(async () => "pt-BR"),
}));
const sendTemplateEmail = jest.fn(async (_options: Record<string, unknown>) => ({ success: true }));
jest.mock("@server/services/email.service", () => ({ emailService: { sendTemplateEmail } }));
const onChannelFailing = jest.fn(async (_args: Record<string, unknown>) => undefined);
jest.mock("@server/services/push-notification.service", () => ({
  pushNotificationService: { onChannelFailing },
}));
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: { findPluginIdByChannel: jest.fn(async () => "hay-channel-whatsapp") },
}));

import { channelHealthService } from "@server/services/channel-health.service";

const admins = [
  { id: "u1", email: "owner@acme.com", first_name: "Ana", interface_language: null },
  { id: "u2", email: "admin@acme.com", first_name: null, interface_language: "nl" },
];

function mockQueries(failures: number) {
  query.mockImplementation(async (sql: string) =>
    sql.includes("COUNT(*)") ? [{ count: String(failures) }] : admins,
  );
}

describe("channelHealthService", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    instance = { id: "pi-1", channelHealth: null, plugin: { name: "WhatsApp" } };
  });

  it("stays quiet below the failure threshold", async () => {
    mockQueries(2);
    await channelHealthService.recordDeliveryFailure("org-1", "whatsapp");
    expect(updateChannelHealth).not.toHaveBeenCalled();
    expect(sendTemplateEmail).not.toHaveBeenCalled();
  });

  it("never counts recipient bounces or complaints as channel failures", async () => {
    mockQueries(2);
    await channelHealthService.recordDeliveryFailure("org-1", "email");
    const [, params] = query.mock.calls.find(([sql]) => sql.includes("COUNT(*)"))!;
    expect(params?.[3]).toEqual(expect.arrayContaining(["bounced", "complained"]));
  });

  it("marks the channel failing and alerts every owner and admin by email and push", async () => {
    mockQueries(3);
    await channelHealthService.recordDeliveryFailure("org-1", "whatsapp");

    expect(instance?.channelHealth).toMatchObject({
      status: "failing",
      reason: "delivery_failures",
    });
    expect(sendTemplateEmail).toHaveBeenCalledTimes(2);
    expect(sendTemplateEmail.mock.calls[0][0]).toMatchObject({
      to: "owner@acme.com",
      template: "notification",
      locale: "pt-BR",
      subject: "WhatsApp está com falhas no Hay.chat",
      variables: expect.objectContaining({
        notificationTitle: "WhatsApp precisa de atenção",
        actionButton: expect.objectContaining({
          text: "Abrir configurações do canal",
          url: "https://app.hay.test/org-1/integrations/plugins/hay-channel-whatsapp",
        }),
      }),
    });
    // An admin with an interface language of their own reads it instead of the organization's.
    expect(sendTemplateEmail.mock.calls[1][0]).toMatchObject({
      to: "admin@acme.com",
      locale: "nl",
      subject: "WhatsApp werkt niet goed op Hay.chat",
    });
    expect(onChannelFailing).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        tag: "channel-failing:hay-channel-whatsapp",
      }),
    );
    const { copy } = onChannelFailing.mock.calls[0][0] as {
      copy: (locale: string) => { title: string };
    };
    expect(copy("pt-BR").title).toBe("WhatsApp precisa de atenção");
    expect(copy("nl").title).toBe("WhatsApp heeft aandacht nodig");
    // The admin query is limited to active owners and admins.
    const adminSql = query.mock.calls.find(([sql]) => sql.includes("uo.role"))?.[0];
    expect(adminSql).toMatch(/uo\.role IN \('owner', 'admin'\)/);
  });

  it("does not alert again within the cooldown, even after recovering", async () => {
    mockQueries(5);
    await channelHealthService.recordDeliveryFailure("org-1", "whatsapp");
    await channelHealthService.recordDeliverySuccess("org-1", "hay-channel-whatsapp");
    expect(instance?.channelHealth).toMatchObject({ status: "ok" });

    await channelHealthService.recordDeliveryFailure("org-1", "whatsapp");
    expect(instance?.channelHealth).toMatchObject({ status: "failing" });
    expect(sendTemplateEmail).toHaveBeenCalledTimes(2); // one alert, two admins
  });

  it("asks to reconnect in the subject of a revoked connection", async () => {
    mockQueries(0);
    await channelHealthService.markFailing("org-1", "hay-channel-whatsapp", "token_revoked", "190");
    expect(sendTemplateEmail.mock.calls[0][0]).toMatchObject({
      locale: "pt-BR",
      subject: "Ação necessária: reconecte o WhatsApp para continuar respondendo clientes",
    });
    expect(sendTemplateEmail.mock.calls[1][0]).toMatchObject({
      locale: "nl",
      subject: "Actie nodig: koppel WhatsApp opnieuw om klanten te blijven antwoorden",
    });
  });

  it("warns before an expiring token dies, with the date in the message", async () => {
    mockQueries(0);
    await channelHealthService.markFailing(
      "org-1",
      "hay-channel-whatsapp",
      "token_expiring",
      "2026-11-20T10:00:00.000Z",
    );
    expect(instance?.channelHealth).toMatchObject({ status: "failing", reason: "token_expiring" });
    const email = sendTemplateEmail.mock.calls[0][0] as {
      subject: string;
      variables: { notificationMessage: string; details?: unknown };
    };
    expect(email.subject).toBe(
      "Ação necessária: reconecte o WhatsApp antes que ele pare de funcionar",
    );
    expect(email.variables.notificationMessage).toContain("20 de novembro de 2026");
    // The raw timestamp is not repeated as a detail row.
    expect(email.variables.details).toBeUndefined();
  });

  it("alerts again within the cooldown when the reason changes", async () => {
    mockQueries(0);
    await channelHealthService.markFailing(
      "org-1",
      "hay-channel-whatsapp",
      "token_expiring",
      "2026-11-20T10:00:00.000Z",
    );
    await channelHealthService.markFailing(
      "org-1",
      "hay-channel-whatsapp",
      "token_expiring",
      "2026-11-20T10:00:00.000Z",
    );
    expect(sendTemplateEmail).toHaveBeenCalledTimes(2); // one alert, two admins

    await channelHealthService.markFailing("org-1", "hay-channel-whatsapp", "token_revoked", "190");
    expect(sendTemplateEmail).toHaveBeenCalledTimes(4);
  });

  it("a successful delivery does not clear an expiry warning", async () => {
    mockQueries(0);
    await channelHealthService.markFailing(
      "org-1",
      "hay-channel-whatsapp",
      "token_expiring",
      "2026-11-20T10:00:00.000Z",
    );
    await channelHealthService.recordDeliverySuccess("org-1", "hay-channel-whatsapp");
    expect(instance?.channelHealth).toMatchObject({ status: "failing", reason: "token_expiring" });
  });

  it("a successful delivery does not clear a plugin-reported quality drop", async () => {
    mockQueries(0);
    await channelHealthService.markFailing("org-1", "hay-channel-whatsapp", "quality_drop", "RED");
    await channelHealthService.recordDeliverySuccess("org-1", "hay-channel-whatsapp");
    expect(instance?.channelHealth).toMatchObject({ status: "failing", reason: "quality_drop" });

    await channelHealthService.markOk("org-1", "hay-channel-whatsapp", ["quality_drop"]);
    expect(instance?.channelHealth).toMatchObject({ status: "ok" });
  });
});
