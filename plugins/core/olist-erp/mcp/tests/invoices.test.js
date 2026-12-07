import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerInvoiceTools } = require("../tools/invoices");
const { order, orderRow, invoice, list } = require("./fixtures");

let server;
beforeEach(() => {
  process.env.OLIST_ERP_ACCESS_TOKEN = "tok";
  server = createFakeServer();
  registerInvoiceTools(server);
});

const error = (res) => JSON.parse(res.text);
const MARIA = verified({ email: "maria@example.com" });
const requests = (calls) =>
  calls.map((c) => `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`);

describe("olisterp_get_invoice", () => {
  it("finds an invoice by number with its DANFE link", async () => {
    const { calls } = mockFetch([
      {
        path: "/public-api/v3/notas",
        reply: () => list([{ id: 7001, numero: "4127", serie: "1" }]),
      },
      { path: "/public-api/v3/notas/7001", reply: () => invoice() },
      {
        path: "/public-api/v3/notas/7001/link",
        reply: () => ({ link: "https://erp.example/d/7001" }),
      },
    ]);
    const res = await server.call("olisterp_get_invoice", { invoice_number: "NF 4127" }, MARIA);
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/notas?numero=4127&tipo=S&limit=5",
      "GET /public-api/v3/notas/7001",
      "GET /public-api/v3/notas/7001/link",
    ]);
    expect(res.data).toMatchObject({
      number: "4127",
      series: "1",
      status: "Autorizada",
      stage: "authorized",
      accessKey: "35261112345678000190550010000041271000041270",
      link: "https://erp.example/d/7001",
      shipping: { trackingCode: "QB123456789BR", volumes: 1 },
    });
    expect(res.data.summary).toBe(
      "Invoice 4127 (series 1): Autorizada, issued 2026-11-20. The DANFE link can be shared with the customer.",
    );
  });

  it("goes through the order for an ERP order number", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/pedidos", reply: () => list([orderRow()]) },
      { path: "/public-api/v3/pedidos/9001", reply: () => order() },
      { path: "/public-api/v3/notas/7001", reply: () => invoice({ situacao: "1" }) },
    ]);
    const res = await server.call("olisterp_get_invoice", { reference: "1042" }, MARIA);
    // A pending invoice has no DANFE: no link request.
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/pedidos?numero=1042&limit=5",
      "GET /public-api/v3/pedidos/9001",
      "GET /public-api/v3/notas/7001",
    ]);
    expect(res.data.stage).toBe("pending");
    expect(res.data.link).toBeUndefined();
    expect(res.data.summary).toMatch(/not authorized by SEFAZ yet/);
  });

  it("searches invoices by a marketplace order number directly", async () => {
    const { calls } = mockFetch([
      {
        path: "/public-api/v3/notas",
        reply: () =>
          list([
            { id: 6000, situacao: "3" },
            { id: 7001, situacao: "6" },
          ]),
      },
      { path: "/public-api/v3/notas/7001", reply: () => invoice() },
      { path: "/public-api/v3/notas/7001/link", reply: () => ({ status: 403, body: null }) },
    ]);
    const res = await server.call("olisterp_get_invoice", { reference: "2000012345678901" }, MARIA);
    expect(requests(calls).slice(0, 2)).toEqual([
      "GET /public-api/v3/notas?numeroPedidoEcommerce=2000012345678901&tipo=S&limit=5",
      "GET /public-api/v3/notas/7001",
    ]);
    // The link failing is not fatal.
    expect(res.isError).toBe(false);
    expect(res.data.link).toBeUndefined();
  });

  it("says the order is not invoiced yet", async () => {
    mockFetch([
      {
        path: "/public-api/v3/pedidos/9001",
        reply: () => order({ notaFiscal: null, idNotaFiscal: null }),
      },
    ]);
    const res = await server.call("olisterp_get_invoice", { order_id: "9001" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/has no invoice/);
  });

  it("does not show someone else's invoice", async () => {
    mockFetch([
      { path: "/public-api/v3/notas", reply: () => list([{ id: 7001 }]) },
      { path: "/public-api/v3/notas/7001", reply: () => invoice() },
    ]);
    const res = await server.call("olisterp_get_invoice", { invoice_number: "4127" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/35261112|Maria/);
  });

  it("asks which invoice when the number exists in several series", async () => {
    mockFetch([
      {
        path: "/public-api/v3/notas",
        reply: () =>
          list([
            { id: 1, numero: "10", serie: "1" },
            { id: 2, numero: "10", serie: "2" },
          ]),
      },
    ]);
    const res = await server.call("olisterp_get_invoice", { invoice_number: "10" }, MARIA);
    expect(error(res).code).toBe("BAD_INPUT");
  });

  it("needs an invoice or order number", async () => {
    const res = await server.call("olisterp_get_invoice", {}, MARIA);
    expect(error(res).code).toBe("BAD_INPUT");
  });
});
