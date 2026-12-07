/**
 * The Intelipost client: headers, error mapping, retries, envelope handling.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { mockFetch, okBody, errorBody, createFakeServer, NOBODY } = require("./harness");
const { intelipost } = require("../lib/client");
const { registerShippingTools } = require("../tools/shipping");

const PATH = "/api/v1/info";

beforeEach(() => {
  process.env.INTELIPOST_API_KEY = "key-1";
});

async function codeOf(promise) {
  try {
    await promise;
  } catch (err) {
    return err.code;
  }
  return "no error";
}

describe("intelipost client", () => {
  it("sends the api-key, JSON and neutral connector headers and returns content", async () => {
    const { calls } = mockFetch([{ path: PATH, reply: () => okBody({ id: 1 }) }]);
    await expect(intelipost("GET", "/info")).resolves.toEqual({ id: 1 });
    const headers = calls[0].init.headers;
    expect(calls[0].url.origin).toBe("https://api.intelipost.com.br");
    expect(headers).toMatchObject({
      "api-key": "key-1",
      "Content-Type": "application/json",
      platform: "support-agent",
      plugin: "support-agent",
    });
    expect(JSON.stringify(headers)).not.toMatch(/hay/i);
  });

  it("maps 401, 403, 400 and 5xx to coded errors", async () => {
    mockFetch([
      {
        path: PATH,
        reply: () => ({ status: 401, body: errorBody("invalid api_key", "error.401") }),
      },
    ]);
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("AUTH_FAILED");
    mockFetch([
      { path: PATH, reply: () => ({ status: 403, body: errorBody("forbidden", "error.403") }) },
    ]);
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("SCOPE_MISSING");
    mockFetch([
      { path: PATH, reply: () => ({ status: 400, body: errorBody("bad", "error.400") }) },
    ]);
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("BAD_INPUT");
    mockFetch([{ path: PATH, reply: () => ({ status: 503, body: errorBody("down") }) }]);
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("PROVIDER_DOWN");
  });

  it("retries a 429 once, honouring ratelimit-reset, then reports RATE_LIMITED", async () => {
    let n = 0;
    const { calls } = mockFetch([
      {
        path: PATH,
        reply: () =>
          n++ === 0
            ? {
                status: 429,
                body: { message: "API rate limit exceeded." },
                headers: { "ratelimit-reset": "0" },
              }
            : okBody({ ok: true }),
      },
    ]);
    await expect(intelipost("GET", "/info")).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);

    mockFetch([
      { path: PATH, reply: () => ({ status: 429, body: { message: "API rate limit exceeded." } }) },
    ]);
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("RATE_LIMITED");
  });

  it("retries a network error once, then reports PROVIDER_DOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n++;
      throw new Error("ECONNRESET");
    };
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("PROVIDER_DOWN");
    expect(n).toBe(2);
  });

  it("treats a 200 with status ERROR as a refusal and a non-JSON body as an outage", async () => {
    mockFetch([{ path: PATH, reply: () => errorBody("Campo weight inválido") }]);
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("BAD_INPUT");
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "<html>",
    });
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("PROVIDER_DOWN");
  });

  it("refuses to call without an API key", async () => {
    delete process.env.INTELIPOST_API_KEY;
    await expect(codeOf(intelipost("GET", "/info"))).resolves.toBe("INTERNAL");
  });

  it("surfaces auth failures through the tools", async () => {
    const server = createFakeServer();
    registerShippingTools(server);
    mockFetch([
      {
        path: /tracking_code/,
        reply: () => ({ status: 401, body: errorBody("invalid", "error.401") }),
      },
    ]);
    const res = await server.call(
      "intelipost_track_shipment",
      { tracking_code: "PZ562304306BR" },
      NOBODY,
    );
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/update the Intelipost API key/);
    expect(res.text).not.toContain("key-1");
  });
});
