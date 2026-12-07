import { describe, expect, it, vi, afterEach } from "vitest";
import { parseWebhookUrl, redactWebhook } from "./webhook";
import plugin from "./index";

const SECRET = "s3cr3tc0de99";
const URL_BR = `https://acme.bitrix24.com.br/rest/7/${SECRET}/`;

describe("parseWebhookUrl", () => {
  it.each([
    [URL_BR, `https://acme.bitrix24.com.br/rest/7/${SECRET}`, "acme.bitrix24.com.br"],
    [`https://acme.bitrix24.eu/rest/1/${SECRET}/profile.json`, `https://acme.bitrix24.eu/rest/1/${SECRET}`, "acme.bitrix24.eu"],
    [`acme.bitrix24.com/rest/1/${SECRET}`, `https://acme.bitrix24.com/rest/1/${SECRET}`, "acme.bitrix24.com"],
    [`https://crm.example.com/rest/api/3/${SECRET}/`, `https://crm.example.com/rest/3/${SECRET}`, "crm.example.com"],
    [`https://intranet.example.com:8443/portal/rest/3/${SECRET}`, `https://intranet.example.com:8443/portal/rest/3/${SECRET}`, "intranet.example.com"],
  ])("parses %s", (raw, baseUrl, host) => {
    expect(parseWebhookUrl(raw)).toMatchObject({ baseUrl, host });
  });

  it.each([
    "",
    "https://acme.bitrix24.com",
    "https://acme.bitrix24.com/rest/abc/def",
    `http://acme.bitrix24.com/rest/1/${SECRET}`,
    `https://user:pw@acme.bitrix24.com/rest/1/${SECRET}`,
  ])("rejects %j", (raw) => {
    expect(parseWebhookUrl(raw)).toBeNull();
  });
});

describe("redactWebhook", () => {
  it("removes the URL and the bare code", () => {
    const text = `fetch ${URL_BR}crm.category.list failed; code ${SECRET}`;
    const out = redactWebhook(text, URL_BR);
    expect(out).not.toContain(SECRET);
    expect(out).toContain("[redacted]");
  });
});

describe("onValidateAuth", () => {
  const logs: string[] = [];
  const logger = {
    debug: () => {},
    info: (...a: unknown[]) => logs.push(JSON.stringify(a)),
    warn: (...a: unknown[]) => logs.push(JSON.stringify(a)),
    error: (...a: unknown[]) => logs.push(JSON.stringify(a)),
  };
  const ctx = (webhookUrl: string) =>
    ({
      logger,
      config: { getOptional: () => webhookUrl, get: () => webhookUrl },
    }) as never;
  const definition = (plugin as unknown as (g: unknown) => { onValidateAuth: (c: unknown) => Promise<boolean> })({ logger });

  afterEach(() => {
    vi.unstubAllGlobals();
    logs.length = 0;
  });

  it("accepts a webhook whose crm.category.list call succeeds", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: { categories: [] } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(definition.onValidateAuth(ctx(URL_BR))).resolves.toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(`https://acme.bitrix24.com.br/rest/7/${SECRET}/crm.category.list`);
  });

  it("explains a rejected webhook without leaking it", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ error: "INVALID_CREDENTIALS", error_description: "Invalid request credentials" }), { status: 401 }),
    );
    const err = await definition.onValidateAuth(ctx(URL_BR)).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/rejected the webhook/);
    expect((err as Error).message).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("asks for the CRM permission when the scope is missing", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "insufficient_scope" }), { status: 401 }));
    const err = await definition.onValidateAuth(ctx(URL_BR)).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/CRM permission/);
  });

  it("keeps the secret out of network errors and logs", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error(`request to ${URL_BR}crm.category.list failed`);
    });
    const err = await definition.onValidateAuth(ctx(URL_BR)).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/Could not reach the Bitrix24 portal at acme.bitrix24.com.br/);
    expect((err as Error).message).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("rejects something that is not a webhook URL without calling out", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(definition.onValidateAuth(ctx("https://acme.bitrix24.com"))).rejects.toThrow(/inbound webhook URL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
