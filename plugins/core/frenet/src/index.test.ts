/**
 * Connection test (onValidateAuth) against a mocked Frenet API.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import plugin from "./index";

type Factory = (ctx: unknown) => { onValidateAuth: (ctx: unknown) => Promise<boolean> };

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const definition = (plugin as unknown as Factory)({ logger: silent });
const ctx = (values: Record<string, unknown>) => ({
  config: { getOptional: (key: string) => values[key] },
  logger: silent,
});
const reply = (status: number, body: unknown) =>
  new Response(body === undefined ? "" : JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe("onValidateAuth", () => {
  it("accepts a token Frenet lists services for, sending it in the token header", async () => {
    const fetchMock = vi.fn(async () => reply(200, { ShippingSeviceAvailableArray: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(definition.onValidateAuth(ctx({ token: " t-1 " }))).resolves.toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.frenet.com.br/shipping/info");
    expect((init.headers as Record<string, string>).token).toBe("t-1");
  });

  it("refuses a missing token or a malformed origin CEP before calling Frenet", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(definition.onValidateAuth(ctx({}))).rejects.toThrow(/token is required/);
    await expect(definition.onValidateAuth(ctx({ token: "t", originCep: "123" }))).rejects.toThrow(
      /8 digits/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains a rejected token (401, or a 200 without the services list)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(401, { Message: "Token inválido" })),
    );
    await expect(definition.onValidateAuth(ctx({ token: "t" }))).rejects.toThrow(
      /rejected the token/,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(200, { Message: "Token não encontrado" })),
    );
    await expect(definition.onValidateAuth(ctx({ token: "t" }))).rejects.toThrow(
      /Token não encontrado/,
    );
  });

  it("reports rate limits, outages and network failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(429, {})),
    );
    await expect(definition.onValidateAuth(ctx({ token: "t" }))).rejects.toThrow(/limiting/);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(502, {})),
    );
    await expect(definition.onValidateAuth(ctx({ token: "t" }))).rejects.toThrow(/status 502/);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNRESET");
      }),
    );
    await expect(definition.onValidateAuth(ctx({ token: "t" }))).rejects.toThrow(/Could not reach/);
  });
});
