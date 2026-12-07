import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { CONTACT, ORDER_SUMMARY, ORDER, INVOICE, NAME_ROUTES, clone } = require("./fixtures");
const { registerInvoiceTools } = require("../tools/invoices");
const { clearCaches } = require("../lib/lookups");

const ANA = verified({ email: "ana@example.com" });

let server;
beforeEach(() => {
  process.env.BLING_ACCESS_TOKEN = "tok";
  process.env.BLING_MIN_INTERVAL_MS = "0";
  clearCaches();
  server = createFakeServer();
  registerInvoiceTools(server);
});

function routes({ order = clone(ORDER), invoice = INVOICE, nfeList = [{ id: 7001 }] } = {}) {
  return [
    ...NAME_ROUTES,
    { path: "/pedidos/vendas", reply: ({ query }) => (query.get("numero") === "1042" ? { data: [ORDER_SUMMARY] } : { data: [] }) },
    { path: "/pedidos/vendas/9001", reply: () => ({ data: order }) },
    { path: "/contatos/501", reply: () => ({ data: CONTACT }) },
    { path: "/nfe", reply: () => ({ data: nfeList }) },
    { path: "/nfe/7001", reply: () => ({ data: invoice }) },
  ];
}

describe("bling_get_invoice", () => {
  it("returns the order's authorized NF-e with its DANFE link", async () => {
    mockFetch(routes());
    const res = await server.call("bling_get_invoice", { order: "1042" }, ANA);
    expect(res.data.invoice).toEqual({
      invoice_id: 7001,
      number: "6541",
      series: 1,
      state: "authorized",
      stateDescription: "The invoice is authorized by SEFAZ.",
      issuedAt: "2026-11-21 10:15:00",
      accessKey: "35261112345678000199550010000065411000065410",
      total: 259.9,
      danfeUrl: "https://www.bling.com.br/doc.view.php?id=abc",
      pdfUrl: "https://www.bling.com.br/doc.view.php?PDF=true&id=abc",
      storeOrderNumber: "2000012345678901",
    });
    expect(res.data.summary).toBe(
      "Order 1042: NF-e 6541 series 1: The invoice is authorized by SEFAZ. DANFE: https://www.bling.com.br/doc.view.php?id=abc",
    );
  });

  it("withholds the links of an invoice that is not authorized", async () => {
    mockFetch(routes({ invoice: { ...INVOICE, situacao: 4 } }));
    const res = await server.call("bling_get_invoice", { order: "1042" }, ANA);
    expect(res.data.invoice.state).toBe("rejected");
    expect(res.data.invoice.danfeUrl).toBeUndefined();
    expect(res.data.invoice.pdfUrl).toBeUndefined();
  });

  it("says when the order has no invoice yet", async () => {
    const order = clone(ORDER);
    delete order.notaFiscal;
    mockFetch(routes({ order }));
    const res = await server.call("bling_get_invoice", { order: "1042" }, ANA);
    expect(res.isError).toBe(false);
    expect(res.data.invoice).toBeNull();
    expect(res.data.summary).toMatch(/no invoice/);
  });

  it("never opens an invoice on a CPF alone", async () => {
    mockFetch(routes());
    const res = await server.call(
      "bling_get_invoice",
      { invoice_number: "6541", document: "123.456.789-09" },
      NOBODY,
    );
    expect(res.data).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(res.text).not.toContain("Ana");
  });

  it("finds an invoice by number for a shopper whose email and CPF match it", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "bling_get_invoice",
      { invoice_number: "6541", email: "ana@example.com", document: "123.456.789-09" },
      NOBODY,
    );
    expect(res.data.invoice.number).toBe("6541");
    const list = calls.find((c) => c.path === "/nfe");
    expect(list.query.get("numero")).toBe("6541");
    expect(list.query.get("tipo")).toBe("1");
  });

  it("searches by access key when given 44 digits", async () => {
    const { calls } = mockFetch(routes());
    await server.call("bling_get_invoice", { invoice_number: INVOICE.chaveAcesso }, ANA);
    expect(calls.find((c) => c.path === "/nfe").query.get("chaveAcesso")).toBe(INVOICE.chaveAcesso);
  });

  it("refuses an invoice that is not the shopper's", async () => {
    mockFetch(routes());
    const res = await server.call("bling_get_invoice", { invoice_number: "6541", email: "x@y.com" }, NOBODY);
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.text).not.toContain("6541");
  });

  it("asks for the series when two invoices share a number", async () => {
    mockFetch(routes({ nfeList: [{ id: 7001 }, { id: 7002 }] }));
    const res = await server.call("bling_get_invoice", { invoice_number: "6541" });
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.message).toMatch(/series/);
  });

  it("reports an unknown invoice number as NOT_FOUND", async () => {
    mockFetch(routes({ nfeList: [] }));
    const res = await server.call("bling_get_invoice", { invoice_number: "999" });
    expect(res.data.code).toBe("NOT_FOUND");
  });

  it("needs an order or an invoice number", async () => {
    mockFetch(routes());
    const res = await server.call("bling_get_invoice", {});
    expect(res.data.code).toBe("BAD_INPUT");
  });

  it("maps a missing permission to SCOPE_MISSING", async () => {
    mockFetch([{ path: "/nfe", reply: () => ({ status: 403, body: { error: { type: "FORBIDDEN" } } }) }]);
    const res = await server.call("bling_get_invoice", { invoice_number: "6541" });
    expect(res.data.code).toBe("SCOPE_MISSING");
  });
});
