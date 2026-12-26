import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));

const sendMail = jest.fn<(options: unknown) => Promise<{ messageId: string; response: string }>>();
jest.mock("nodemailer", () => ({
  __esModule: true,
  default: {
    createTransport: () => ({ verify: async () => true, close: () => undefined, sendMail }),
  },
}));
jest.mock("@server/config/env", () => ({
  config: {
    smtp: {
      enabled: true,
      host: "smtp.test",
      port: 25,
      secure: false,
      auth: {},
      from: { email: "noreply@hay.test", name: "Hay" },
      headlineFontUrl: "",
    },
  },
  getEmailAssetsUrl: () => "",
}));
jest.mock("@server/services/template.service", () => ({
  TemplateService: jest.fn(() => ({ initialize: async () => undefined })),
}));
jest.mock("@server/database/data-source", () => ({ AppDataSource: {} }));
jest.mock("@server/entities/organization.entity", () => ({ Organization: class {} }));

import { EmailService } from "@server/services/email.service";

const MAIL = { to: "a@b.co", subject: "Hello", text: "hi" };

describe("email retry queue", () => {
  let service: EmailService;

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    // The relay recovers after 50 attempts, so a pass that never ends on its own still stops.
    let attempts = 0;
    sendMail.mockImplementation(async () => {
      if (++attempts <= 50) throw new Error("550");
      return { messageId: "<id@relay>", response: "250" };
    });
    service = new EmailService();
    await service.initialize();
  });

  afterEach(async () => {
    await service.cleanup();
    jest.useRealTimers();
  });

  it("tries each queued mail once per retry pass", async () => {
    await service.sendEmail(MAIL);

    await jest.advanceTimersByTimeAsync(60_000);

    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(service.getQueueStatus().items).toHaveLength(1);
  });

  it("gives up on a mail after its maximum attempts", async () => {
    await service.sendEmail(MAIL);

    await jest.advanceTimersByTimeAsync(5 * 60_000);

    expect(sendMail).toHaveBeenCalledTimes(4);
    expect(service.getQueueStatus()).toMatchObject({ retry: 0, failed: 1 });
  });

  it("stops queuing once the queue is full", async () => {
    sendMail.mockRejectedValue(new Error("550"));

    for (let i = 0; i < 501; i++) {
      await service.sendEmail(MAIL);
    }

    expect(service.getQueueStatus().items).toHaveLength(500);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });
});
