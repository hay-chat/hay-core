import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpEnv, readOriginCep, readSettings, verifyConnection } from "./connection";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T = unknown>(key: string) => values[key] as T | undefined,
});

const SETTINGS = { clientId: "hay-client", clientSecret: "hay-secret", integrationCode: "998877" };

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readOriginCep", () => {
  it("returns 8 digits, empty when unset, null when not a CEP", () => {
    expect(readOriginCep(config({}))).toBe("");
    expect(readOriginCep(config({ originCep: "01.418-200" }))).toBe("01418200");
    expect(readOriginCep(config({ originCep: "1418200" }))).toBeNull();
  });
});

describe("mcpEnv", () => {
  it("passes the credentials, the origin address and the stale threshold", () => {
    expect(
      mcpEnv(
        config({
          clientId: " hay-client ",
          clientSecret: "hay-secret",
          integrationCode: "998877",
          originCep: "01418-200",
          originStreet: "Alameda Santos, 2400",
          originCity: "São Paulo",
          originState: "SP",
          staleTrackingDomesticDays: 7,
        }),
      ),
    ).toEqual({
      LOGGI_CLIENT_ID: "hay-client",
      LOGGI_CLIENT_SECRET: "hay-secret",
      LOGGI_INTEGRATION_CODE: "998877",
      LOGGI_ORIGIN_CEP: "01418200",
      LOGGI_ORIGIN_STREET: "Alameda Santos, 2400",
      LOGGI_ORIGIN_CITY: "São Paulo",
      LOGGI_ORIGIN_STATE: "SP",
      STALE_TRACKING_DOMESTIC_DAYS: "7",
    });
  });
});

describe("verifyConnection", () => {
  it("gets a token, then activates the integration and returns the companyId", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return url.endsWith("/v2/oauth2/token")
        ? reply(200, { idToken: "tok", expiresIn: "300" })
        : reply(200, { companyId: 3214 });
    });
    expect(await verifyConnection(SETTINGS)).toBe("3214");
    expect(calls[0].url).toBe("https://api.loggi.com/v2/oauth2/token");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      client_id: "hay-client",
      client_secret: "hay-secret",
    });
    expect(calls[1].url).toBe(
      "https://api.loggi.com/v1/integrator/activate?integration_code=998877&active=true",
    );
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("asks for the integration code, and for server credentials, before calling Loggi", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(verifyConnection({ ...SETTINGS, integrationCode: "" })).rejects.toThrow(
      /integration code/,
    );
    await expect(verifyConnection({ ...SETTINGS, clientSecret: "" })).rejects.toThrow(
      /LOGGI_CLIENT_SECRET/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains rejected integrator credentials without echoing them", async () => {
    vi.stubGlobal("fetch", async () => reply(401, { code: 16 }));
    const err = await verifyConnection(SETTINGS).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/integrator credentials/);
    expect((err as Error).message).not.toContain("hay-secret");
  });

  it("explains an unknown integration code", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/v2/oauth2/token") ? reply(200, { idToken: "tok" }) : reply(404, { code: 5 }),
    );
    await expect(verifyConnection(SETTINGS)).rejects.toThrow(/did not recognise the integration code/);
  });

  it("explains rate limits and outages", async () => {
    vi.stubGlobal("fetch", async () => reply(429, { code: 8 }));
    await expect(verifyConnection(SETTINGS)).rejects.toThrow(/limiting requests/);
    vi.stubGlobal("fetch", async () => {
      throw new Error("ECONNRESET");
    });
    await expect(verifyConnection(SETTINGS)).rejects.toThrow(/Could not reach Loggi/);
  });
});

describe("readSettings", () => {
  it("trims every field", () => {
    expect(readSettings(config({ clientId: " a ", clientSecret: " b ", integrationCode: 12 }))).toEqual({
      clientId: "a",
      clientSecret: "b",
      integrationCode: "12",
    });
  });
});
