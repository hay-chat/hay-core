/**
 * Connection test (onValidateAuth) against a mocked Intelipost API.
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
  it("accepts a key Intelipost lists delivery methods for, sent in the api-key header", async () => {
    const fetchMock = vi.fn(async () => reply(200, { status: "OK", messages: [], content: {} }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(definition.onValidateAuth(ctx({ apiKey: " k-1 " }))).resolves.toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.intelipost.com.br/api/v1/info");
    expect((init.headers as Record<string, string>)["api-key"]).toBe("k-1");
  });

  it("refuses a missing key or a malformed origin CEP before calling Intelipost", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(definition.onValidateAuth(ctx({}))).rejects.toThrow(/API key is required/);
    await expect(definition.onValidateAuth(ctx({ apiKey: "k", originCep: "123" }))).rejects.toThrow(
      /8 digits/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains a rejected key (401, or a 200 with status ERROR)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(401, { status: "ERROR", messages: [{ text: "invalid" }] })),
    );
    await expect(definition.onValidateAuth(ctx({ apiKey: "k" }))).rejects.toThrow(
      /rejected the API key/,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(200, { status: "ERROR", messages: [{ text: "Chave inválida" }] })),
    );
    await expect(definition.onValidateAuth(ctx({ apiKey: "k" }))).rejects.toThrow(/Chave inválida/);
  });

  it("reports rate limits, outages and network failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(429, {})),
    );
    await expect(definition.onValidateAuth(ctx({ apiKey: "k" }))).rejects.toThrow(/limiting/);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(502, {})),
    );
    await expect(definition.onValidateAuth(ctx({ apiKey: "k" }))).rejects.toThrow(/status 502/);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNRESET");
      }),
    );
    await expect(definition.onValidateAuth(ctx({ apiKey: "k" }))).rejects.toThrow(
      /Could not reach/,
    );
  });
});
