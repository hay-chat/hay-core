import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const F = require("./fixtures");
const { registerChargeTools, dueWindow } = require("../tools/charges");
const { normalizeStatus, payableCharge } = require("../lib/charges");

const ANA = verified({ email: "ana@example.com" });

let server;
beforeEach(() => {
  process.env.CONTA_AZUL_ACCESS_TOKEN = "tok";
  process.env.CONTA_AZUL_MIN_INTERVAL_MS = "0";
  server = createFakeServer();
  registerChargeTools(server);
});

function routes(extra = []) {
  return [
    ...extra,
    {
      path: "/v1/pessoas",
      reply: ({ query }) => (query.get("emails") === "ana@example.com" ? { items: [{ id: F.PERSON_ID }] } : { items: [] }),
    },
    { path: `/v1/pessoas/${F.PERSON_ID}`, reply: () => F.PERSON },
    { path: "/v1/financeiro/contas-a-receber", reply: () => F.RECEIVABLES },
    { path: "/v1/financeiro/parcelas/p-1", reply: () => F.INSTALLMENT_OPEN },
    {
      path: "/v1/financeiro/parcelas/p-2",
      reply: () => ({ ...F.INSTALLMENT_OPEN, id: "p-2", indice: 1, data_vencimento: "2026-10-10", status: "ATRASADO", solicitacoes_cobrancas: [] }),
    },
  ];
}

describe("conta_azul_list_customer_charges", () => {
  it("lists the customer's open charges with the boleto link, scoped to that customer", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("conta_azul_list_customer_charges", {}, ANA);
    expect(res.isError).toBe(false);

    const search = calls.find((c) => c.path === "/v1/financeiro/contas-a-receber");
    expect(search.query.getAll("ids_clientes")).toEqual([F.PERSON_ID]);
    expect(search.query.getAll("status")).toEqual(["EM_ABERTO", "ATRASADO", "RECEBIDO_PARCIAL"]);
    expect(search.query.get("data_vencimento_de")).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Oldest due first; another customer's charge is dropped even if the API returned it.
    expect(res.data.charges.map((c) => c.installment_id)).toEqual(["p-2", "p-1"]);
    expect(res.data.charges[0]).toMatchObject({ status: "overdue", unpaid: 99.9 });
    expect(res.data.charges[0].payment).toBeUndefined();
    expect(res.data.charges[1]).toMatchObject({
      status: "open",
      unpaid: 225.25,
      paymentMethod: "boleto_bancario",
      payment: { type: "boleto", url: "https://pagamento.contaazul.example/boleto/c-1" },
    });
    expect(res.data.totalUnpaid).toBeCloseTo(325.15);
    expect(res.data.summary).toMatch(/^2 unpaid, R\$ 325,15 in total\. /);
    expect(res.text).not.toContain("Eva");
  });

  it("asks only for paid charges when told to, without reading payment links", async () => {
    const { calls } = mockFetch(
      routes([
        {
          path: "/v1/financeiro/contas-a-receber",
          reply: () => ({ itens: [{ id: "p-0", descricao: "Parcela 0", data_vencimento: "2026-11-20", total: 225.25, pago: 225.25, nao_pago: 0, status: "ACQUITTED", cliente: { id: F.PERSON_ID } }] }),
        },
      ]),
    );
    const res = await server.call("conta_azul_list_customer_charges", { status: "paid" }, ANA);
    expect(calls.find((c) => c.path === "/v1/financeiro/contas-a-receber").query.getAll("status")).toEqual(["RECEBIDO", "RECEBIDO_PARCIAL"]);
    expect(res.data.charges).toEqual([
      { installment_id: "p-0", description: "Parcela 0", dueDate: "2026-11-20", total: 225.25, paid: 225.25, unpaid: 0, currency: "BRL", status: "paid" },
    ]);
    expect(calls.some((c) => c.path.startsWith("/v1/financeiro/parcelas/"))).toBe(false);
  });

  it("uses the dates asked for and refuses a range over 365 days before calling", async () => {
    const { calls } = mockFetch(routes());
    await server.call("conta_azul_list_customer_charges", { status: "all", due_from: "2026-01-01", due_to: "2026-06-30" }, ANA);
    const search = calls.find((c) => c.path === "/v1/financeiro/contas-a-receber");
    expect([search.query.get("data_vencimento_de"), search.query.get("data_vencimento_ate")]).toEqual(["2026-01-01", "2026-06-30"]);
    expect(search.query.has("status")).toBe(false);

    const before = calls.length;
    const tooLong = await server.call("conta_azul_list_customer_charges", { due_from: "2025-01-01", due_to: "2026-06-30" }, ANA);
    expect(tooLong.data.code).toBe("BAD_INPUT");
    const badDate = await server.call("conta_azul_list_customer_charges", { due_from: "01/02/2026" }, ANA);
    expect(badDate.data.code).toBe("BAD_INPUT");
    expect(calls.length).toBe(before);
  });

  it("says so when nothing is owed", async () => {
    mockFetch(routes([{ path: "/v1/financeiro/contas-a-receber", reply: () => ({ itens: [], itens_totais: 0 }) }]));
    const res = await server.call("conta_azul_list_customer_charges", {}, ANA);
    expect(res.data.charges).toEqual([]);
    expect(res.data.summary).toMatch(/^No open charges for Ana Souza due /);
  });

  it("refuses an unverified caller", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("conta_azul_list_customer_charges", { document: "12345678909" }, NOBODY);
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("relays Conta Azul's validation message", async () => {
    mockFetch(
      routes([
        {
          path: "/v1/financeiro/contas-a-receber",
          reply: () => ({ status: 400, body: { error: "O intervalo de datas não pode passar de 365 dias" } }),
        },
      ]),
    );
    const res = await server.call("conta_azul_list_customer_charges", {}, ANA);
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.message).toBe("Conta Azul refused: O intervalo de datas não pode passar de 365 dias");
  });
});

describe("charge helpers", () => {
  it("normalises Portuguese and English statuses and spots overdue open charges", () => {
    expect(normalizeStatus("PENDING", "2099-01-01", "2026-12-07")).toBe("open");
    expect(normalizeStatus("EM_ABERTO", "2026-01-01", "2026-12-07")).toBe("overdue");
    expect(normalizeStatus("acquitted", null)).toBe("paid");
    expect(normalizeStatus("RECEBIDO_PARCIAL", null)).toBe("partially_paid");
    expect(normalizeStatus("whatever", null)).toBeNull();
  });

  it("offers only a charge that can still be paid", () => {
    expect(payableCharge(F.INSTALLMENT_OPEN)).toEqual({
      type: "boleto",
      url: "https://pagamento.contaazul.example/boleto/c-1",
      dueDate: "2026-12-20",
      status: "registrado",
    });
    expect(payableCharge(F.INSTALLMENT_PAID)).toBeNull();
    expect(
      payableCharge({ solicitacoes_cobrancas: [{ id: "x", url: "https://pix.example/x", tipo_solicitacao_cobranca: "PIX_COBRANCA", status_solicitacao_cobranca: "AGUARDANDO_CONFIRMACAO" }] }),
    ).toMatchObject({ type: "pix" });
  });

  it("defaults the window to 180 days around today", () => {
    expect(dueWindow({}, "2026-12-07")).toEqual({ start: "2026-06-10", end: "2027-06-05" });
    expect(dueWindow({ due_from: "2026-01-01" }, "2026-12-07")).toEqual({ start: "2026-01-01", end: "2026-12-31" });
  });
});
