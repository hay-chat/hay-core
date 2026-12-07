import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, resetOmie, NOBODY, STAFF } = require("./harness");
const { registerReceivableTools, titleStatus } = require("../tools/receivables");
const { client, clientList, receivable, receivableList, boleto } = require("./fixtures");

let server;
beforeEach(() => {
  resetOmie();
  server = createFakeServer();
  registerReceivableTools(server);
});

const error = (res) => JSON.parse(res.text);
const MARIA = verified({ email: "maria@example.com" });
const CLIENTS = { service: "geral/clientes", call: "ListarClientes", reply: () => clientList([client()]) };

describe("omie_list_receivables", () => {
  it("lists open titles with the boleto link for those that have one", async () => {
    const { calls } = mockFetch([
      CLIENTS,
      {
        service: "financas/contareceber",
        call: "ListarContasReceber",
        reply: () =>
          receivableList([
            receivable({ status_titulo: "ATRASADO", data_vencimento: "01/12/2026" }),
            receivable({ codigo_lancamento_omie: 9002, boleto: { cGerado: "N" }, data_vencimento: "10/01/2027" }),
          ]),
      },
      { service: "financas/contareceberboleto", call: "ObterBoleto", reply: () => boleto() },
    ]);
    const res = await server.call("omie_list_receivables", { document: "12345678909" }, MARIA);
    const list = calls.find((c) => c.call === "ListarContasReceber");
    expect(list.param).toMatchObject({
      filtrar_cliente: 3792227,
      filtrar_apenas_titulos_em_aberto: "S",
      ordenar_por: "DATA_VENCIMENTO",
    });
    expect(calls.filter((c) => c.call === "ObterBoleto").map((c) => c.param)).toEqual([{ nCodTitulo: 9001 }]);
    expect(res.data.receivables[0]).toMatchObject({
      receivable_id: 9001,
      amount: 935,
      status: "overdue",
      orderNumber: "1042",
      boleto: { url: "https://app.omie.com.br/boleto/xyz.pdf", linkValidFor: "24 hours" },
    });
    expect(res.data.receivables[1].boleto).toBeUndefined();
    expect(res.data.summary).toBe(
      "2 open titles, R$ 1870.00 in total, 1 overdue; next due 01/12/2026. Boleto links are " +
        "included; they expire after 24 hours, so share them now.",
    );
  });

  it("never lists another customer's title or boleto, whatever Omie returns", async () => {
    const { calls } = mockFetch([
      CLIENTS,
      {
        service: "financas/contareceber",
        call: "ListarContasReceber",
        reply: () =>
          receivableList([
            receivable({ codigo_lancamento_omie: 7777, codigo_cliente_fornecedor: 5550001 }),
            receivable(),
          ]),
      },
      { service: "financas/contareceberboleto", call: "ObterBoleto", reply: () => boleto() },
    ]);
    const res = await server.call("omie_list_receivables", { document: "12345678909" }, MARIA);
    expect(res.data.receivables.map((r) => r.receivable_id)).toEqual([9001]);
    expect(calls.filter((c) => c.call === "ObterBoleto").map((c) => c.param)).toEqual([{ nCodTitulo: 9001 }]);
  });

  it("keeps the list when a boleto link cannot be read", async () => {
    mockFetch([
      CLIENTS,
      { service: "financas/contareceber", call: "ListarContasReceber", reply: () => receivableList([receivable()]) },
      { service: "financas/contareceberboleto", call: "ObterBoleto", reply: () => boleto({ cCodStatus: "3", cLinkBoleto: "" }) },
    ]);
    const res = await server.call("omie_list_receivables", { document: "12345678909" }, STAFF);
    expect(res.data.receivables[0].boletoUnavailable).toBe(true);
  });

  it("lists paid titles newest first only when asked, without boleto links", async () => {
    const { calls } = mockFetch([
      CLIENTS,
      {
        service: "financas/contareceber",
        call: "ListarContasReceber",
        reply: () => receivableList([receivable({ status_titulo: "RECEBIDO" })]),
      },
    ]);
    const res = await server.call("omie_list_receivables", { document: "12345678909", include_paid: true }, MARIA);
    const list = calls.find((c) => c.call === "ListarContasReceber");
    expect(list.param.ordem_descrescente).toBe("S");
    expect(list.param.filtrar_apenas_titulos_em_aberto).toBeUndefined();
    expect(res.data.receivables[0].status).toBe("paid");
    expect(calls.some((c) => c.call === "ObterBoleto")).toBe(false);
    expect(res.data.summary).toBe("No open titles.");
  });

  it("says when nothing is open", async () => {
    mockFetch([CLIENTS]);
    const res = await server.call("omie_list_receivables", { document: "12345678909" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/nothing open/);
  });

  it("refuses an unverified caller and another customer's CPF", async () => {
    mockFetch([
      { service: "geral/clientes", call: "ListarClientes", reply: () => clientList([client({ email: "o@x.com", telefone1_numero: "" })]) },
    ]);
    expect(error(await server.call("omie_list_receivables", { document: "12345678909" }, NOBODY)).code).toBe(
      "PRECONDITION",
    );
    expect(error(await server.call("omie_list_receivables", { document: "12345678909" }, MARIA)).code).toBe(
      "NOT_FOUND",
    );
  });

  it("maps Omie's free-text title status", () => {
    expect(titleStatus("A VENCER")).toBe("open");
    expect(titleStatus("VENCE HOJE")).toBe("due_today");
    expect(titleStatus("Atrasado")).toBe("overdue");
    expect(titleStatus("LIQUIDADO")).toBe("paid");
    expect(titleStatus("CANCELADO")).toBe("cancelled");
    expect(titleStatus("???")).toBe("unknown");
  });
});
