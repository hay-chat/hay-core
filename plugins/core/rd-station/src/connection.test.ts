import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCrm, checkMarketing, conversionIdentifier, crmToken, marketingToken } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "rd-station-marketing-oauth", credentials } : null),
});

describe("credentials", () => {
  it("reads the Marketing access token and the CRM token, dropping a copied Bearer prefix", () => {
    expect(marketingToken(auth({ accessToken: " Bearer abc " }))).toBe("abc");
    expect(marketingToken(auth(null))).toBe("");
    expect(crmToken(config({ crmApiToken: "  tok123 " }))).toBe("tok123");
    expect(crmToken(config({}))).toBe("");
  });

  it("names chat conversions hay-chat unless the merchant chose a name", () => {
    expect(conversionIdentifier(config({}))).toBe("hay-chat");
    expect(conversionIdentifier(config({ conversionIdentifier: " lead-whatsapp " }))).toBe("lead-whatsapp");
  });
});

describe("connection checks", () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (status: number, body: unknown = {}) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it("checks RD Station Marketing with the bearer token", async () => {
    const fetch = respond(200, { fields: [] });
    vi.stubGlobal("fetch", fetch);
    await checkMarketing("abc");
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.rd.services/platform/contacts/fields");
    expect(init.headers.Authorization).toBe("Bearer abc");
  });

  it("explains a rejected Marketing connection", async () => {
    vi.stubGlobal("fetch", respond(401));
    await expect(checkMarketing("abc")).rejects.toThrow(/Connect again/);
    vi.stubGlobal("fetch", respond(403));
    await expect(checkMarketing("abc")).rejects.toThrow(/refused access/);
  });

  it("checks the CRM token and returns the account name", async () => {
    const fetch = respond(200, { email: "a@b.co", name: "Ana", organization: "Loja Ana" });
    vi.stubGlobal("fetch", fetch);
    await expect(checkCrm("tok")).resolves.toBe("Loja Ana");
    expect(fetch.mock.calls[0][0]).toBe("https://crm.rdstation.com/api/v1/token/check?token=tok");
  });

  it("explains a rejected CRM token without echoing it", async () => {
    vi.stubGlobal("fetch", respond(401));
    const message = await checkCrm("tok-secret").then(
      () => "",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/rejected the token/);
    expect(message).not.toMatch(/tok-secret/);
  });

  it("reports an unreachable product", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ENOTFOUND")));
    await expect(checkCrm("tok")).rejects.toThrow(/Could not reach RD Station CRM/);
  });
});
