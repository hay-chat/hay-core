import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from "@jest/globals";

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("@server/lib/logger", () => ({ createLogger: () => mockLogger }));

const sendMail = jest.fn<(options: unknown) => Promise<{ messageId: string; response: string }>>();
jest.mock("nodemailer", () => ({
  __esModule: true,
  default: {
    createTransport: () => ({ verify: async () => true, close: () => undefined, sendMail }),
  },
}));
const mockSmtp = {
  enabled: true,
  host: "smtp.test",
  port: 25,
  secure: false,
  auth: {},
  from: { email: "noreply@hay.test", name: "Hay" },
  headlineFontUrl: "",
};
jest.mock("@server/config/env", () => ({
  config: { smtp: mockSmtp },
  getEmailAssetsUrl: () => "",
}));
jest.mock("@server/services/template.service", () => ({
  TemplateService: jest.fn(() => ({
    initialize: async () => undefined,
    render: async () => ({ html: "<p>hi</p>", text: "hi" }),
  })),
}));
jest.mock("@server/database/data-source", () => ({ AppDataSource: {} }));
jest.mock("@server/entities/organization.entity", () => ({ Organization: class {} }));

import { emailService } from "@server/services/email.service";

const SUBJECT = "Jane Doe needs help";

const logged = () =>
  JSON.stringify(Object.values(mockLogger).flatMap((method) => method.mock.calls));

describe("email service logging", () => {
  beforeAll(async () => {
    await emailService.initialize();
  });

  afterAll(async () => {
    await emailService.cleanup();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockSmtp.enabled = true;
    sendMail.mockResolvedValue({ messageId: "<id@relay>", response: "250" });
  });

  it("keeps the subject out of the logs of a sent mail", async () => {
    await emailService.sendEmail({ to: "a@b.co", subject: SUBJECT, text: "hi" });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ subject: SUBJECT }));
    expect(logged()).not.toContain(SUBJECT);
  });

  it("keeps the subject out of the logs of a failed send", async () => {
    sendMail.mockRejectedValue(new Error("550"));

    await emailService.sendEmail({ to: "a@b.co", subject: SUBJECT, text: "hi", retry: false });

    expect(logged()).not.toContain(SUBJECT);
  });

  it("keeps the subject out of the logs when SMTP is disabled", async () => {
    mockSmtp.enabled = false;

    await emailService.sendEmail({ to: "a@b.co", subject: SUBJECT, text: "hi" });

    expect(logged()).not.toContain(SUBJECT);
  });

  it("logs the template name instead of the subject of a template mail", async () => {
    await emailService.sendTemplateEmail({ to: "a@b.co", subject: SUBJECT, template: "invite" });

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(logged()).not.toContain(SUBJECT);
    expect(logged()).toContain("invite");
  });
});
