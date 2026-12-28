import { describe, it, expect, jest } from "@jest/globals";

const createTransport = jest.fn((_options: Record<string, unknown>) => ({
  verify: jest.fn(async () => true),
  close: jest.fn(),
}));
jest.mock("nodemailer", () => ({ __esModule: true, default: { createTransport } }));
jest.mock("@server/config/env", () => ({
  config: { smtp: { enabled: true, host: "smtp.test", port: 25, secure: false, auth: {} } },
  getEmailAssetsUrl: () => "",
}));
jest.mock("@server/services/template.service", () => ({
  TemplateService: jest.fn(() => ({ initialize: jest.fn(async () => undefined) })),
}));
jest.mock("@server/database/data-source", () => ({ AppDataSource: {} }));
jest.mock("@server/entities/organization.entity", () => ({ Organization: class {} }));
jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

import { emailService } from "@server/services/email.service";

describe("email transport", () => {
  it("never reads files or fetches URLs named in message content", async () => {
    await emailService.initialize();

    expect(createTransport.mock.calls[0][0]).toMatchObject({
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    await emailService.cleanup();
  });
});
