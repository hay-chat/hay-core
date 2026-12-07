/**
 * The four tools end to end against a mocked Frenet API: requests issued,
 * output shape, and error mapping (auth, not found, rate limit, outage).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { SERVICES, QUOTE, CEP, makeEvent, makeTracking } = require("./fixtures");
const { registerShippingTools } = require("../tools/shipping");
const { resetServicesCache } = require("../lib/services");

const CODE = "AA123456789BR";
const TRACK = "/tracking/trackinginfo";
const INFO = "/shipping/info";
const QUOTE_PATH = "/shipping/quote";
const ITEM = { weight_kg: 0.5, length_cm: 20, height_cm: 5, width_cm: 15 };

const realFetch = global.fetch;
let server;

beforeEach(() => {
  resetServicesCache();
  process.env.FRENET_TOKEN = "tok-123";
  process.env.FRENET_ORIGIN_CEP = "80010000";
  server = createFakeServer();
  registerShippingTools(server);
});

afterEach(() => {
  global.fetch = realFetch;
  delete process.env.FRENET_TOKEN;
  delete process.env.FRENET_ORIGIN_CEP;
});

const route = (calls) => calls.map((c) => `${c.method} ${c.path}`);
const tracked = (code = CODE) =>
  makeTracking(code, [
    makeEvent({
      EventDateTime: new Date(Date.now() - 3600e3).toISOString(),
      EventDescription: "Objeto saiu para entrega ao destinatário",
    }),
    makeEvent({
      EventDateTime: new Date(Date.now() - 86400e3).toISOString(),
      EventDescription: "Objeto postado",
    }),
  ]);

describe("frenet_quote_shipping", () => {
  it("posts the quote with the token header and returns sorted options", async () => {
    const { calls } = mockFetch([{ method: "POST", path: QUOTE_PATH, reply: () => QUOTE }]);
    const res = await server.call("frenet_quote_shipping", {
      destination_cep: "01310-100",
      order_value: "129,90",
      items: [ITEM],
    });
    expect(res.isError).toBe(false);
    expect(route(calls)).toEqual([`POST ${QUOTE_PATH}`]);
    expect(calls[0].init.headers.token).toBe("tok-123");
    expect(calls[0].url.origin).toBe("https://api.frenet.com.br");
    expect(calls[0].body).toMatchObject({
      SellerCEP: "80010000",
      RecipientCEP: "01310100",
      ShipmentInvoiceValue: 129.9,
    });
    expect(res.data.options[0].service).toBe("PAC");
    expect(res.data.unavailable).toHaveLength(1);
  });

  it("does not call Frenet for an invalid CEP or a zero dimension", async () => {
    const { calls } = mockFetch([]);
    const bad = await server.call("frenet_quote_shipping", {
      destination_cep: "123",
      order_value: 10,
      items: [ITEM],
    });
    expect(bad.error.code).toBe("BAD_INPUT");
    const noDims = await server.call("frenet_quote_shipping", {
      destination_cep: "01310100",
      order_value: 10,
      items: [{ ...ITEM, height_cm: 0 }],
    });
    expect(noDims.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("asks the store for an origin CEP when none is configured", async () => {
    delete process.env.FRENET_ORIGIN_CEP;
    const { calls } = mockFetch([]);
    const res = await server.call("frenet_quote_shipping", {
      destination_cep: "01310100",
      order_value: 10,
      items: [ITEM],
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("maps a rejected token to AUTH_FAILED with a reconnect instruction", async () => {
    mockFetch([
      {
        method: "POST",
        path: QUOTE_PATH,
        reply: () => ({ status: 401, body: { Message: "Token inválido" } }),
      },
    ]);
    const res = await server.call("frenet_quote_shipping", {
      destination_cep: "01310100",
      order_value: 10,
      items: [ITEM],
    });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/plugin settings/);
    expect(res.text).not.toContain("tok-123");
  });

  it("explains when no carrier serves the destination", async () => {
    mockFetch([
      {
        method: "POST",
        path: QUOTE_PATH,
        reply: () => ({ ShippingSevicesArray: [{ ...QUOTE.ShippingSevicesArray[2] }] }),
      },
    ]);
    const res = await server.call("frenet_quote_shipping", {
      destination_cep: "01310100",
      order_value: 10,
      items: [ITEM],
    });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/CEP de destino não atendido/);
  });
});

describe("frenet_track_shipment", () => {
  it("resolves a Correios code to a Correios service and returns the history", async () => {
    const { calls } = mockFetch([
      { path: INFO, reply: () => SERVICES },
      { method: "POST", path: TRACK, reply: () => tracked() },
    ]);
    const res = await server.call("frenet_track_shipment", { tracking_code: "aa 123456789 br" });
    expect(res.isError).toBe(false);
    expect(route(calls)).toEqual([`GET ${INFO}`, `POST ${TRACK}`]);
    expect(calls[1].body).toEqual({ ShippingServiceCode: "03220", TrackingNumber: CODE });
    expect(res.data).toMatchObject({
      trackingCode: CODE,
      carrier: "Correios",
      status: "out_for_delivery",
      delivered: false,
      eventCount: 2,
    });
    expect(res.data.tracking.isStale).toBe(false);
  });

  it("caches the services list between calls", async () => {
    const { calls } = mockFetch([
      { path: INFO, reply: () => SERVICES },
      { method: "POST", path: TRACK, reply: () => tracked() },
    ]);
    await server.call("frenet_track_shipment", { tracking_code: CODE });
    await server.call("frenet_track_shipment", { tracking_code: CODE });
    expect(route(calls).filter((r) => r === `GET ${INFO}`)).toHaveLength(1);
  });

  it("uses the carrier the customer names, leniently", async () => {
    const { calls } = mockFetch([
      { path: INFO, reply: () => SERVICES },
      { method: "POST", path: TRACK, reply: () => tracked("JD000123") },
    ]);
    const res = await server.call("frenet_track_shipment", {
      tracking_code: "jd000123",
      carrier: " JADLOG ",
    });
    expect(res.isError).toBe(false);
    expect(calls[1].body).toEqual({ ShippingServiceCode: "JAD_EXP", TrackingNumber: "JD000123" });
    expect(res.data.carrier).toBe("Jadlog");
  });

  it("accepts a service code or a service name", async () => {
    const { calls } = mockFetch([
      { path: INFO, reply: () => SERVICES },
      { method: "POST", path: TRACK, reply: () => tracked() },
    ]);
    await server.call("frenet_track_shipment", { tracking_code: CODE, service_code: "03298" });
    await server.call("frenet_track_shipment", { tracking_code: CODE, service_code: "pac" });
    const bodies = calls.filter((c) => c.path === TRACK).map((c) => c.body.ShippingServiceCode);
    expect(bodies).toEqual(["03298", "03298"]);
  });

  it("asks which carrier when it cannot tell, and does not call tracking", async () => {
    const { calls } = mockFetch([{ path: INFO, reply: () => SERVICES }]);
    const res = await server.call("frenet_track_shipment", { tracking_code: "1234567890" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/Correios, Jadlog, Loggi/);
    expect(res.error.details.carriers).toEqual(["Correios", "Jadlog", "Loggi"]);
    expect(route(calls)).toEqual([`GET ${INFO}`]);

    const unknown = await server.call("frenet_track_shipment", {
      tracking_code: "1234567890",
      carrier: "Azul Cargo",
    });
    expect(unknown.error.code).toBe("BAD_INPUT");
    expect(unknown.error.message).toMatch(/No carrier called "Azul Cargo"/);
  });

  it("uses the only carrier on an account that has one", async () => {
    const only = { ShippingSeviceAvailableArray: [SERVICES.ShippingSeviceAvailableArray[3]] };
    const { calls } = mockFetch([
      { path: INFO, reply: () => only },
      { method: "POST", path: TRACK, reply: () => tracked("LG99") },
    ]);
    const res = await server.call("frenet_track_shipment", { tracking_code: "LG99" });
    expect(res.isError).toBe(false);
    expect(calls[1].body.ShippingServiceCode).toBe("LOG_EXP");
  });

  it("refuses when the account has no services enabled", async () => {
    mockFetch([{ path: INFO, reply: () => ({ ShippingSeviceAvailableArray: [] }) }]);
    const res = await server.call("frenet_track_shipment", { tracking_code: "1234567890" });
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("answers NOT_FOUND for empty tracking and for a 404", async () => {
    mockFetch([
      { path: INFO, reply: () => SERVICES },
      {
        method: "POST",
        path: TRACK,
        reply: () => makeTracking(CODE, [], { ErrorMessage: "Rastreamento não encontrado" }),
      },
    ]);
    const empty = await server.call("frenet_track_shipment", { tracking_code: CODE });
    expect(empty.error.code).toBe("NOT_FOUND");
    expect(empty.error.details.frenetMessage).toBe("Rastreamento não encontrado");

    resetServicesCache();
    mockFetch([
      { path: INFO, reply: () => SERVICES },
      { method: "POST", path: TRACK, reply: () => ({ status: 404, body: null }) },
    ]);
    const missing = await server.call("frenet_track_shipment", { tracking_code: CODE });
    expect(missing.error.code).toBe("NOT_FOUND");
  });

  it("refuses a malformed tracking number without calling Frenet", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("frenet_track_shipment", { tracking_code: "?" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("retries a 429 once, then reports RATE_LIMITED", async () => {
    const { calls } = mockFetch([
      { path: INFO, reply: () => SERVICES },
      {
        method: "POST",
        path: TRACK,
        reply: () => ({ status: 429, body: {}, headers: { "Retry-After": "0" } }),
      },
    ]);
    const res = await server.call("frenet_track_shipment", { tracking_code: CODE });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
    expect(route(calls).filter((r) => r === `POST ${TRACK}`)).toHaveLength(2);
  });

  it("recovers from one 5xx, and reports PROVIDER_DOWN when it persists", async () => {
    let n = 0;
    mockFetch([
      { path: INFO, reply: () => SERVICES },
      {
        method: "POST",
        path: TRACK,
        reply: () => (n++ === 0 ? { status: 503, body: {} } : tracked()),
      },
    ]);
    const recovered = await server.call("frenet_track_shipment", { tracking_code: CODE });
    expect(recovered.isError).toBe(false);

    mockFetch([
      { path: INFO, reply: () => SERVICES },
      { method: "POST", path: TRACK, reply: () => ({ status: 500, body: { Message: "erro" } }) },
    ]);
    const down = await server.call("frenet_track_shipment", { tracking_code: CODE });
    expect(down.error.code).toBe("PROVIDER_DOWN");
  });

  it("maps a 403 to SCOPE_MISSING with Frenet's message", async () => {
    mockFetch([{ path: INFO, reply: () => ({ status: 403, body: { message: "Sem permissão" } }) }]);
    const res = await server.call("frenet_track_shipment", { tracking_code: CODE });
    expect(res.error.code).toBe("SCOPE_MISSING");
    expect(res.error.message).toMatch(/Sem permissão/);
  });
});

describe("frenet_list_carriers", () => {
  it("groups services by carrier", async () => {
    mockFetch([{ path: INFO, reply: () => SERVICES }]);
    const res = await server.call("frenet_list_carriers");
    expect(res.data.carriers).toEqual([
      {
        carrier: "Correios",
        carrierCode: "COR",
        services: [
          { serviceCode: "03220", service: "SEDEX" },
          { serviceCode: "03298", service: "PAC" },
        ],
      },
      {
        carrier: "Jadlog",
        carrierCode: "JAD",
        services: [{ serviceCode: "JAD_EXP", service: ".Package" }],
      },
      {
        carrier: "Loggi",
        carrierCode: "LOG",
        services: [{ serviceCode: "LOG_EXP", service: "Loggi Express" }],
      },
    ]);
    expect(res.data.summary).toMatch(/3 carriers/);
  });

  it("says so when no services are enabled", async () => {
    mockFetch([{ path: INFO, reply: () => ({ Message: "", ShippingSeviceAvailableArray: [] }) }]);
    const res = await server.call("frenet_list_carriers");
    expect(res.data.carriers).toEqual([]);
    expect(res.data.summary).toMatch(/No shipping services/);
  });

  it("refuses a body without the services list (e.g. a token message)", async () => {
    mockFetch([{ path: INFO, reply: () => ({ Message: "Token não encontrado" }) }]);
    const res = await server.call("frenet_list_carriers");
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toMatch(/Token não encontrado/);
  });
});

describe("frenet_lookup_cep", () => {
  it("returns the address of a CEP", async () => {
    const { calls } = mockFetch([{ path: "/CEP/Address/01310100", reply: () => CEP }]);
    const res = await server.call("frenet_lookup_cep", { cep: "01310-100" });
    expect(route(calls)).toEqual(["GET /CEP/Address/01310100"]);
    expect(res.data).toEqual({
      cep: "01310-100",
      street: "Avenida Paulista",
      district: "Bela Vista",
      city: "São Paulo",
      state: "SP",
      summary: "CEP 01310-100: Avenida Paulista, Bela Vista, São Paulo/SP.",
    });
  });

  it("handles a city-wide CEP with no street", async () => {
    mockFetch([
      {
        path: "/CEP/Address/78890000",
        reply: () => ({
          ...CEP,
          CEP: "78890000",
          Street: "",
          District: "",
          City: "Sorriso",
          UF: "MT",
        }),
      },
    ]);
    const res = await server.call("frenet_lookup_cep", { cep: "78890-000" });
    expect(res.data.street).toBeUndefined();
    expect(res.data.summary).toBe("CEP 78890-000: Sorriso/MT.");
  });

  it("answers NOT_FOUND for an unknown CEP (empty 200 or 404)", async () => {
    mockFetch([
      {
        path: "/CEP/Address/99999999",
        reply: () => ({ CEP: "", City: "", Message: "CEP não encontrado" }),
      },
    ]);
    const empty = await server.call("frenet_lookup_cep", { cep: "99999-999" });
    expect(empty.error.code).toBe("NOT_FOUND");
    expect(empty.error.details.frenetMessage).toBe("CEP não encontrado");

    mockFetch([{ path: "/CEP/Address/99999999", reply: () => ({ status: 404, body: null }) }]);
    const missing = await server.call("frenet_lookup_cep", { cep: "99999999" });
    expect(missing.error.code).toBe("NOT_FOUND");
  });

  it("refuses an invalid CEP without calling Frenet", async () => {
    const { calls } = mockFetch([]);
    for (const cep of ["1234", "00000-000", "abcde-fgh"]) {
      const res = await server.call("frenet_lookup_cep", { cep });
      expect(res.error.code).toBe("BAD_INPUT");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("transport", () => {
  it("reports PROVIDER_DOWN after two network failures", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("ECONNRESET");
    };
    const res = await server.call("frenet_lookup_cep", { cep: "01310100" });
    expect(res.error.code).toBe("PROVIDER_DOWN");
    expect(n).toBe(2);
  });

  it("reports PROVIDER_DOWN for a non-JSON success body", async () => {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "<html>gateway</html>",
    });
    const res = await server.call("frenet_lookup_cep", { cep: "01310100" });
    expect(res.error.code).toBe("PROVIDER_DOWN");
  });

  it("refuses to run without a token", async () => {
    delete process.env.FRENET_TOKEN;
    const { calls } = mockFetch([]);
    const res = await server.call("frenet_lookup_cep", { cep: "01310100" });
    expect(res.error.code).toBe("INTERNAL");
    expect(calls).toHaveLength(0);
  });
});
