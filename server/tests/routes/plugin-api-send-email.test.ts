import { describe, it, expect, jest, beforeEach, beforeAll, afterAll } from "@jest/globals";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import nodemailer from "nodemailer";
import type { EmailSendOptions } from "@server/types/plugin-api.types";

/** Recipient rule of the plugin API's send-email route: one bare mailbox per list entry. */

const ORG_ID = "11111111-1111-4111-8111-111111111111";

const mockSendEmail =
  jest.fn<
    (auth: unknown, options: EmailSendOptions) => Promise<{ success: true; messageId: string }>
  >();
jest.mock("@server/services/plugin-api/plugin-api.service", () => ({
  PluginAPIService: {
    getInstance: () => ({
      validateToken: async () => ({
        organizationId: ORG_ID,
        pluginId: "hay-email-test",
        capabilities: ["email"],
      }),
      sendEmail: mockSendEmail,
    }),
  },
}));
jest.mock("@server/repositories/organization.repository", () => ({
  organizationRepository: { findById: async () => ({ isActive: true, suspendedAt: null }) },
}));
jest.mock("@server/lib/plugin-api-token", () => ({ isOrganizationOpenToPlugins: () => true }));
jest.mock("@server/database/organization-context", () => ({
  runInOrganization: (_organizationId: string, run: () => void) => run(),
}));
jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

import pluginApiRestRouter from "@server/routes/v1/plugin-api";

let server: Server;
let url: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/v1/plugin-api", pluginApiRestRouter);
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/plugin-api/send-email`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSendEmail.mockResolvedValue({ success: true, messageId: "<id@relay>" });
});

const send = (change: Record<string, unknown>) =>
  fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer token", "content-type": "application/json" },
    body: JSON.stringify({ to: ["a@b.co"], subject: "Re: Hello", body: "Hi", ...change }),
  });

describe("plugin API send-email recipients", () => {
  it.each(["josé@example.com", "user@exämple.de", "用户@例え.jp", "root@localhost"])(
    "accepts a reply to %s",
    async (address) => {
      const response = await send({ to: [address] });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ data: { recipients: [address] } });
      expect(mockSendEmail.mock.calls[0][1].to).toEqual([address]);
    },
  );

  it.each([
    ["josé@example.com", "josé@example.com"],
    ["user@exämple.de", "user@xn--exmple-cua.de"],
  ])("hands %s to the mail library as a single recipient", async (address, delivered) => {
    await send({ to: [address] });
    const [recipient] = mockSendEmail.mock.calls[0][1].to as string[];

    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const info = await transport.sendMail({ from: "support@hay.test", to: recipient, text: "Hi" });

    expect(info.envelope.to).toEqual([delivered]);
  });

  const refused: [string, unknown][] = [
    ["an object", { address: "a@b.c" }],
    ["a nested list", ["a@b.c"]],
    ["a comma-separated list", "a@b.c, d@e.f"],
    ["a semicolon-separated list", "a@b.c;d@e.f"],
    ["a group", "team:a@b.c"],
    ["a display-name form", "Name <a@b.c>"],
    ["a quoted local part", '"a"@b.c'],
    ["a header line break", "a@b.c\r\nBcc: x@y.z"],
    ["a control character", "a\u0000@b.c"],
    ["two @ signs", "a@@b.c"],
    ["no local part", "@b.c"],
    ["no domain", "a@"],
    ["no @ sign", "not-an-address"],
    ["more than 320 characters", `${"a".repeat(317)}@b.c`],
  ];

  describe.each(["to", "cc", "bcc"])("in %s", (field) => {
    it.each(refused)("answers 400 to %s and sends nothing", async (_label, entry) => {
      const response = await send({ [field]: [entry] });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ success: false });
      expect(mockSendEmail).not.toHaveBeenCalled();
    });
  });
});
