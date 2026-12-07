/**
 * Both tools end to end against a mocked Loggi API: requests issued, output
 * shape, and error mapping (auth, not found, rate limit, outage).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { CODE, COMPANY_ID, TOKEN, ACTIVATE, QUOTE, ORIGIN_ENV, makePackage } = require("./fixtures");
const { registerShippingTools } = require("../tools/shipping");
const { resetCache } = require("../lib/client");

const TOKEN_PATH = "/v2/oauth2/token";
const ACTIVATE_PATH = "/v1/integrator/activate";
const TRACK = `/v1/companies/${COMPANY_ID}/packages/${CODE}/tracking`;
const QUOTE_PATH = `/v1/companies/${COMPANY_ID}/quotations`;
const ENV = {
  LOGGI_CLIENT_ID: "hay-client",
  LOGGI_CLIENT_SECRET: "hay-secret",
  LOGGI_INTEGRATION_CODE: "998877",
  ...ORIGIN_ENV,
};
const QUOTE_ARGS = {
  destination_cep: "01310-100",
  destination_street: "Avenida Paulista",
  destination_city: "São Paulo",
  destination_state: "SP",
  weight_kg: 0.8,
  length_cm: 30,
  width_cm: 20,
  height_cm: 10,
  goods_value: 129.9,
};

const realFetch = global.fetch;
let server;

beforeEach(() => {
  resetCache();
  Object.assign(process.env, ENV);
  server = createFakeServer();
  registerShippingTools(server);
});

afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(ENV)) delete process.env[k];
});

const route = (calls) => calls.map((c) => `${c.method} ${c.path}`);
const auth = [
  { method: "POST", path: TOKEN_PATH, reply: () => TOKEN },
  { method: "POST", path: ACTIVATE_PATH, reply: () => ACTIVATE },
];

describe("loggi_track_package", () => {
  it("handshakes once, tracks the code and returns the summary", async () => {
    const { calls } = mockFetch([
      ...auth,
      { method: "GET", path: TRACK, reply: () => ({ packages: [makePackage()] }) },
    ]);
    const res = await server.call("loggi_track_package", { tracking_code: "am1007503594lg" });
    expect(res.isError).toBe(false);
    expect(route(calls)).toEqual([`POST ${TOKEN_PATH}`, `POST ${ACTIVATE_PATH}`, `GET ${TRACK}`]);
    expect(calls[2].init.headers.Authorization).toBe("Bearer id-token-1");
    expect(res.data.status).toBe("in_transit");
    expect(res.data.expectedDelivery).toBe("2026-12-08");
    expect(res.data.summary).toContain(CODE);

    await server.call("loggi_track_package", { tracking_code: CODE });
    expect(route(calls).slice(3)).toEqual([`GET ${TRACK}`]);
  });

  it("never puts the token or the receiver's data in the result", async () => {
    mockFetch([...auth, { method: "GET", path: TRACK, reply: () => ({ packages: [makePackage()] }) }]);
    const res = await server.call("loggi_track_package", { tracking_code: CODE });
    for (const secret of ["id-token-1", "hay-secret", "Maria", "123456789-01", "ABC4E67"]) {
      expect(res.text).not.toContain(secret);
    }
  });

  it("refuses an implausible code without calling Loggi", async () => {
    const { calls } = mockFetch(auth);
    const res = await server.call("loggi_track_package", { tracking_code: "??" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("answers NOT_FOUND for an unknown code", async () => {
    mockFetch([...auth, { method: "GET", path: TRACK, reply: () => ({ status: 404, body: { code: 5 } }) }]);
    const res = await server.call("loggi_track_package", { tracking_code: CODE });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("answers AUTH_FAILED when Loggi rejects the integrator credentials", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: TOKEN_PATH, reply: () => ({ status: 401, body: { code: 16 } }) },
    ]);
    const res = await server.call("loggi_track_package", { tracking_code: CODE });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.text).not.toContain("hay-secret");
    expect(route(calls)).toEqual([`POST ${TOKEN_PATH}`]);
  });

  it("answers RATE_LIMITED after one retry", async () => {
    mockFetch([...auth, { method: "GET", path: TRACK, reply: () => ({ status: 429, body: { code: 8 } }) }]);
    const res = await server.call("loggi_track_package", { tracking_code: CODE });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
  });
});

describe("loggi_quote_shipping", () => {
  it("posts the quotation for the store's company and returns sorted options", async () => {
    const { calls } = mockFetch([...auth, { method: "POST", path: QUOTE_PATH, reply: () => QUOTE }]);
    const res = await server.call("loggi_quote_shipping", QUOTE_ARGS);
    expect(res.isError).toBe(false);
    expect(route(calls)).toEqual([`POST ${TOKEN_PATH}`, `POST ${ACTIVATE_PATH}`, `POST ${QUOTE_PATH}`]);
    expect(calls[2].body.shipTo.correios).toMatchObject({ cep: "01310100", uf: "SP" });
    expect(calls[2].body.shipFrom.correios.cep).toBe("01418200");
    expect(res.data.options[0].service).toBe("Loggi Econômico");
    expect(res.data.summary).toContain("Cheapest");
  });

  it("refuses without the store's ship-from address and never calls Loggi", async () => {
    delete process.env.LOGGI_ORIGIN_CITY;
    const { calls } = mockFetch([...auth, { method: "POST", path: QUOTE_PATH, reply: () => QUOTE }]);
    const res = await server.call("loggi_quote_shipping", QUOTE_ARGS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("answers NOT_FOUND when Loggi has no service for the route", async () => {
    mockFetch([
      ...auth,
      { method: "POST", path: QUOTE_PATH, reply: () => ({ packagesQuotations: [{ quotations: [] }] }) },
    ]);
    const res = await server.call("loggi_quote_shipping", QUOTE_ARGS);
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("answers SCOPE_MISSING when the integration is switched off", async () => {
    mockFetch([...auth, { method: "POST", path: QUOTE_PATH, reply: () => ({ status: 403, body: { code: 7 } }) }]);
    const res = await server.call("loggi_quote_shipping", QUOTE_ARGS);
    expect(res.error.code).toBe("SCOPE_MISSING");
  });

  it("answers PROVIDER_DOWN when Loggi keeps failing", async () => {
    mockFetch([...auth, { method: "POST", path: QUOTE_PATH, reply: () => ({ status: 503, body: { code: 14 } }) }]);
    const res = await server.call("loggi_quote_shipping", QUOTE_ARGS);
    expect(res.error.code).toBe("PROVIDER_DOWN");
  });
});
