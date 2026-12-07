import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, fault, verified, resetOmie, requests, NOBODY, STAFF } = require("./harness");
const { registerInvoiceTools } = require("../tools/invoices");
const { client, order, orderList, invoice, nfeDocs } = require("./fixtures");

let server;
beforeEach(() => {
  resetOmie();
  server = createFakeServer();
  registerInvoiceTools(server);
});

const error = (res) => JSON.parse(res.text);
const MARIA = verified({ email: "maria@example.com" });

describe("omie_get_invoice", () => {
  it("gets an NF-e by number with the DANFE and portal links, never the XML", async () => {
    const { calls } = mockFetch([
      { service: "produtos/nfconsultar", call: "ConsultarNF", reply: () => invoice() },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
      { service: "produtos/dfedocs", call: "ObterNfe", reply: () => nfeDocs() },
    ]);
    const res = await server.call("omie_get_invoice", { invoice_number: "004127", series: "1" }, MARIA);
    expect(requests(calls)).toEqual([
      "produtos/nfconsultar ConsultarNF",
      "geral/clientes ConsultarCliente",
      "produtos/dfedocs ObterNfe",
    ]);
    expect(calls[0].param).toEqual({ tpNF: "1", nNF: "4127", serie: "1" });
    expect(calls[2].param).toEqual({ nIdNfe: 777 });
    expect(res.data).toMatchObject({
      number: "4127",
      series: "1",
      status: "issued",
      accessKey: "35261212345678000190550010000041271000000010",
      total: 935,
      danfeUrl: "https://app.omie.com.br/danfe/abc.pdf",
      portalUrl: "https://portal.omie.com.br/doc/abc",
    });
    expect(res.text).not.toMatch(/nfeProc/);
    expect(res.data.summary).toMatch(/NF-e 4127 \(series 1\): Emitida, issued 03\/12\/2026\. The DANFE link/);
  });

  it("finds the invoice through the order number, after checking the order is the shopper's", async () => {
    const { calls } = mockFetch([
      { service: "produtos/pedido", call: "ListarPedidos", reply: () => orderList([order()]) },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
      { service: "produtos/nfconsultar", call: "ConsultarNF", reply: () => invoice() },
      { service: "produtos/dfedocs", call: "ObterNfe", reply: () => nfeDocs() },
    ]);
    const res = await server.call("omie_get_invoice", { reference: "1042", phone: "+55 11 99999-0000" }, NOBODY);
    expect(calls.find((c) => c.call === "ConsultarNF").param).toEqual({ tpNF: "1", nIdPedido: 25953530 });
    // The customer record is read once and reused for the invoice check.
    expect(calls.filter((c) => c.call === "ConsultarCliente")).toHaveLength(1);
    expect(res.data.danfeUrl).toBeTruthy();
  });

  it("explains an order that has no invoice yet", async () => {
    mockFetch([
      { service: "produtos/pedido", call: "ListarPedidos", reply: () => orderList([order()]) },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
    ]);
    const res = await server.call("omie_get_invoice", { reference: "1042" }, STAFF);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/has no NF-e yet/);
  });

  it("does not fetch links for a cancelled invoice", async () => {
    const { calls } = mockFetch([
      { service: "produtos/nfconsultar", call: "ConsultarNF", reply: () => invoice({ ide: { dCan: "04/12/2026" } }) },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
    ]);
    const res = await server.call("omie_get_invoice", { invoice_number: "4127" }, STAFF);
    expect(res.data.status).toBe("cancelled");
    expect(res.data.danfeUrl).toBeUndefined();
    expect(calls.some((c) => c.call === "ObterNfe")).toBe(false);
  });

  it("refuses an invoice whose customer is not the verified one", async () => {
    const { calls } = mockFetch([
      { service: "produtos/nfconsultar", call: "ConsultarNF", reply: () => invoice() },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client({ email: "o@x.com", telefone1_numero: "" }) },
    ]);
    const res = await server.call("omie_get_invoice", { invoice_number: "4127" }, MARIA);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls.some((c) => c.call === "ObterNfe")).toBe(false);
  });

  it("answers NOT_FOUND for an unknown number and BAD_INPUT with nothing to search", async () => {
    mockFetch([
      {
        service: "produtos/nfconsultar",
        call: "ConsultarNF",
        reply: () => ({ status: 500, body: fault("Nota Fiscal não cadastrada para o número [9]!") }),
      },
    ]);
    expect(error(await server.call("omie_get_invoice", { invoice_number: "9" }, STAFF)).code).toBe("NOT_FOUND");
    expect(error(await server.call("omie_get_invoice", {}, STAFF)).code).toBe("BAD_INPUT");
  });
});
