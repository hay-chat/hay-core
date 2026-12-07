import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { CONTACT, ORDER_SUMMARY, ORDER, INVOICE, LOGISTICS_OBJECT, NAME_ROUTES, clone } = require("./fixtures");
const { registerOrderTools } = require("../tools/orders");
const { clearCaches } = require("../lib/lookups");

const ANA = verified({ email: "ana@example.com" });

let server;
beforeEach(() => {
  process.env.BLING_ACCESS_TOKEN = "tok";
  process.env.BLING_MIN_INTERVAL_MS = "0";
  delete process.env.STALE_TRACKING_DOMESTIC_DAYS;
  clearCaches();
  server = createFakeServer();
  registerOrderTools(server);
});

/** The usual Bling account: Ana, her order 1042 (Mercado Livre), its NF-e and shipment. */
function account(overrides = {}) {
  const order = overrides.order || clone(ORDER);
  return [
    ...(overrides.routes || []),
    ...NAME_ROUTES,
    {
      path: "/pedidos/vendas",
      reply: ({ query }) => {
        if (query.get("numero") === "1042") return { data: [ORDER_SUMMARY] };
        if (query.getAll("numerosLojas[]").includes("2000012345678901")) return { data: [ORDER_SUMMARY] };
        if (query.get("idContato") === "501") {
          return { data: [ORDER_SUMMARY, { ...ORDER_SUMMARY, id: 8001, numero: 990, numeroLoja: "", data: "2026-01-05", loja: { id: 0 } }] };
        }
        return { data: [] };
      },
    },
    { path: "/pedidos/vendas/9001", reply: () => ({ data: order }) },
    { method: "PATCH", path: "/pedidos/vendas/9001", reply: () => ({ status: 200, body: { data: { id: 9001 } } }) },
    { path: "/contatos/501", reply: () => ({ data: CONTACT }) },
    {
      path: "/contatos",
      reply: ({ query }) =>
        query.get("pesquisa") === "ana@example.com" || query.get("numeroDocumento") === "12345678909"
          ? { data: [{ id: 501, nome: "Ana Souza", situacao: "A" }] }
          : { data: [] },
    },
    { path: "/nfe/7001", reply: () => ({ data: INVOICE }) },
    { path: "/logisticas/objetos/3001", reply: () => ({ data: LOGISTICS_OBJECT }) },
  ];
}

describe("bling_find_customer_orders", () => {
  it("finds the verified customer's orders by their email, newest first, with names", async () => {
    const { calls } = mockFetch(account());
    const res = await server.call("bling_find_customer_orders", {}, ANA);
    expect(res.isError).toBe(false);
    expect(res.data.orders).toEqual([
      {
        order_id: 9001,
        number: 1042,
        storeOrderNumber: "2000012345678901",
        date: "2026-11-20",
        total: 259.9,
        currency: "BRL",
        status: "Em andamento",
        channel: "Mercado Livre - Loja Ana",
      },
      {
        order_id: 8001,
        number: 990,
        date: "2026-01-05",
        total: 259.9,
        currency: "BRL",
        status: "Em andamento",
        channel: "Bling (manual order, no store)",
      },
    ]);
    expect(res.data.summary).toMatch(/Found 2 orders\. Most recent: order 1042/);
    const orderQuery = calls.find((c) => c.path === "/pedidos/vendas");
    expect(orderQuery.query.get("idContato")).toBe("501");
  });

  it("refuses a customer nobody verified, without calling Bling", async () => {
    const { calls } = mockFetch(account());
    const res = await server.call("bling_find_customer_orders", { email: "ana@example.com" }, NOBODY);
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer asking for someone else's email", async () => {
    mockFetch(account());
    const res = await server.call(
      "bling_find_customer_orders",
      { email: "bob@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.data.code).toBe("PRECONDITION");
  });

  it("drops contacts found by CPF that are not the verified customer's", async () => {
    mockFetch(account());
    const res = await server.call(
      "bling_find_customer_orders",
      { document: "123.456.789-09" },
      verified({ email: "someone@else.com" }),
    );
    expect(res.data.code).toBe("NOT_FOUND");
  });

  it("lets staff search by CPF/CNPJ", async () => {
    const { calls } = mockFetch(account());
    const res = await server.call("bling_find_customer_orders", { document: "123.456.789-09" });
    expect(res.data.orders).toHaveLength(2);
    expect(calls[0].query.get("numeroDocumento")).toBe("12345678909");
  });

  it("does not count a free-text match whose email differs", async () => {
    mockFetch(account({
      routes: [{ path: "/contatos/501", reply: () => ({ data: { ...CONTACT, email: "other@example.com" } }) }],
    }));
    const res = await server.call("bling_find_customer_orders", { email: "ana@example.com" });
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toMatch(/order number/);
  });
});

describe("bling_get_order", () => {
  it("opens an order by the Bling number for the verified customer", async () => {
    mockFetch(account());
    const res = await server.call("bling_get_order", { order: "#1042" }, ANA);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      order_id: 9001,
      number: 1042,
      storeOrderNumber: "2000012345678901",
      status: "Em andamento",
      channel: "Mercado Livre - Loja Ana",
      channelType: "MercadoLivre",
      marketplaceBuyer: "ANASOUZA123",
      customer: { name: "Ana Souza", email: "ana@example.com" },
      items: [{ sku: "CAM-AZ-M", description: "Camiseta azul M", quantity: 2, unitPrice: 119.95 }],
      totals: { products: 239.9, shipping: 20, total: 259.9, currency: "BRL" },
      shipping: {
        carrier: "Correios",
        deliveryDays: 6,
        shipments: [{ volume_id: 3001, service: "SEDEX", trackingCode: "QB123456789BR" }],
      },
      invoice: {
        number: "6541",
        state: "authorized",
        danfeUrl: "https://www.bling.com.br/doc.view.php?id=abc",
      },
      customerNotes: "Entregar em horário comercial",
    });
    expect(res.data.summary).toContain("invoice (NF-e) 6541 authorized");
    // Internal fields stay out.
    expect(res.text).not.toContain("Cliente VIP");
    expect(res.text).not.toContain("<nfe/>");
  });

  it("falls back to the marketplace order number", async () => {
    const { calls } = mockFetch(account());
    const res = await server.call(
      "bling_get_order",
      { order: "2000012345678901", email: "ANA@example.com " },
      NOBODY,
    );
    expect(res.data.number).toBe(1042);
    expect(calls.map((c) => c.query.getAll("numerosLojas[]")).flat()).toContain("2000012345678901");
  });

  it("never opens an order on a CPF alone; a CPF only narrows an email match", async () => {
    mockFetch(account());
    const cpfOnly = await server.call("bling_get_order", { order: "1042", document: "12345678909" }, NOBODY);
    expect(cpfOnly.data).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(cpfOnly.text).not.toContain("Ana");

    const both = await server.call(
      "bling_get_order",
      { order: "1042", email: "ana@example.com", document: "12345678909" },
      NOBODY,
    );
    expect(both.data.number).toBe(1042);

    const wrongCpf = await server.call(
      "bling_get_order",
      { order: "1042", email: "ana@example.com", document: "98765432100" },
      NOBODY,
    );
    expect(wrongCpf.data).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
  });

  it("asks for identity first, and refuses a mismatch without revealing the order", async () => {
    mockFetch(account());
    const missing = await server.call("bling_get_order", { order: "1042" }, NOBODY);
    expect(missing.data).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });

    const wrong = await server.call("bling_get_order", { order: "1042", email: "x@y.com" }, NOBODY);
    expect(wrong.data).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(wrong.text).not.toContain("Ana");
  });

  it("routes an unknown marketplace-looking number to the marketplace", async () => {
    mockFetch(account());
    const res = await server.call("bling_get_order", { order: "2000099999999999" }, ANA);
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toMatch(/Mercado Livre/);
  });

  it("returns candidates to staff instead of guessing when a number is ambiguous", async () => {
    mockFetch(account({
      routes: [{ path: "/pedidos/vendas", reply: () => ({ data: [ORDER_SUMMARY, { ...ORDER_SUMMARY, id: 9002 }] }) }],
    }));
    const res = await server.call("bling_get_order", { order: "1042" });
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.details.matches.map((m) => m.order_id)).toEqual([9001, 9002]);
  });

  it("tells anyone else only how many orders share an ambiguous number", async () => {
    const other = { ...clone(ORDER), id: 9002, numeroLoja: "X-1", total: 999, contato: { id: 502 } };
    const ambiguous = () =>
      account({
        routes: [
          { path: "/pedidos/vendas", reply: () => ({ data: [ORDER_SUMMARY, { ...ORDER_SUMMARY, id: 9002, numeroLoja: "X-1", total: 999 }] }) },
          { path: "/pedidos/vendas/9002", reply: () => ({ data: other }) },
          { path: "/contatos/502", reply: () => ({ data: { ...CONTACT, id: 502, email: "bia@example.com", telefone: "", celular: "" } }) },
        ],
      });

    mockFetch(ambiguous());
    const anon = await server.call("bling_get_order", { order: "1042" }, NOBODY);
    expect(anon.data).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED", count: 2 } });
    expect(anon.data.details.matches).toBeUndefined();
    expect(anon.text).not.toMatch(/9001|9002|X-1|999|2000012345678901/);

    mockFetch(ambiguous());
    const stranger = await server.call("bling_get_order", { order: "1042" }, verified({ email: "eve@example.com" }));
    expect(stranger.data).toMatchObject({ code: "PRECONDITION", details: { count: 2 } });
    expect(stranger.text).not.toMatch(/9001|9002|X-1|999/);

    // The verified owner of exactly one of them gets that order.
    mockFetch(ambiguous());
    const own = await server.call("bling_get_order", { order: "1042" }, ANA);
    expect(own.isError).toBe(false);
    expect(own.data.number).toBe(1042);
  });

  it("maps an expired token to AUTH_FAILED with what to do", async () => {
    mockFetch([{ path: "/pedidos/vendas", reply: () => ({ status: 401, body: { error: { type: "UNAUTHORIZED" } } }) }]);
    const res = await server.call("bling_get_order", { order: "1042" }, ANA);
    expect(res.data).toMatchObject({ code: "AUTH_FAILED", retryable: false });
    expect(res.data.message).toMatch(/connect Bling again/);
  });

  it("maps throttling that does not clear to RATE_LIMITED", async () => {
    mockFetch([
      {
        path: "/pedidos/vendas",
        reply: () => ({ status: 429, body: { error: { type: "TOO_MANY_REQUESTS" } }, headers: { "retry-after": "0.01" } }),
      },
    ]);
    const res = await server.call("bling_get_order", { order: "1042" }, ANA);
    expect(res.data).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});

describe("bling_track_order", () => {
  it("returns each package's tracking status and link", async () => {
    mockFetch(account());
    const res = await server.call("bling_track_order", { order: "1042" }, ANA);
    expect(res.data.shipments).toEqual([
      expect.objectContaining({
        service: "SEDEX",
        trackingCode: "QB123456789BR",
        stage: "in_transit",
        carrierStatus: "Objeto em trânsito - por favor aguarde",
        trackingUrl: "https://rastreamento.correios.com.br/app/index.php?objeto=QB123456789BR",
        lastUpdate: "2026-11-23 08:00:00",
        shippedDate: "2026-11-22",
      }),
    ]);
    expect(res.data.shipments[0].tracking).toMatchObject({ shippedAt: "2026-11-22T00:00:00-03:00" });
    expect(res.data.summary).toContain("SEDEX QB123456789BR: The parcel is on its way.");
  });

  it("flags a parcel with no update for longer than the threshold", async () => {
    process.env.STALE_TRACKING_DOMESTIC_DAYS = "2";
    mockFetch(account({
      routes: [
        {
          path: "/logisticas/objetos/3001",
          reply: () => ({ data: { ...LOGISTICS_OBJECT, dataSaida: "2020-01-01", rastreamento: { ...LOGISTICS_OBJECT.rastreamento, ultimaAlteracao: "2020-01-02 10:00:00" } } }),
        },
      ],
    }));
    const res = await server.call("bling_track_order", { order: "1042" }, ANA);
    expect(res.data.isStale).toBe(true);
    expect(res.data.shipments[0].tracking).toMatchObject({ isStale: true, staleReason: "NO_CARRIER_UPDATE", thresholdDays: 2 });
    expect(res.data.next).toMatch(/stuck/);
  });

  it("falls back to the order's code when Bling has no logistics object", async () => {
    mockFetch(account({ routes: [{ path: "/logisticas/objetos/3001", reply: () => ({ status: 404, body: { error: { type: "RESOURCE_NOT_FOUND" } } }) }] }));
    const res = await server.call("bling_track_order", { order: "1042" }, ANA);
    expect(res.data.shipments[0]).toMatchObject({ trackingCode: "QB123456789BR", stage: "unknown", service: "SEDEX" });
  });

  it("says nothing was dispatched when the order has no packages", async () => {
    const order = clone(ORDER);
    order.transporte.volumes = [];
    mockFetch(account({ order }));
    const res = await server.call("bling_track_order", { order: "1042" }, ANA);
    expect(res.data.shipments).toEqual([]);
    expect(res.data.summary).toMatch(/no shipment in Bling yet/);
  });
});

describe("bling_add_order_note", () => {
  it("appends a stamped note to the internal observations", async () => {
    const { calls } = mockFetch(account());
    const res = await server.call(
      "bling_add_order_note",
      { order: "1042", note: "Customer reports the box arrived damaged." },
      ANA,
    );
    expect(res.isError).toBe(false);
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.path).toBe("/pedidos/vendas/9001");
    expect(Object.keys(patch.body)).toEqual(["observacoesInternas"]);
    expect(patch.body.observacoesInternas).toMatch(
      /^Cliente VIP\n\[Hay\.chat \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\] Customer reports the box arrived damaged\.$/,
    );
  });

  it("never writes when the order is not the customer's", async () => {
    const { calls } = mockFetch(account());
    const res = await server.call(
      "bling_add_order_note",
      { order: "1042", note: "hi" },
      verified({ email: "mallory@example.com" }),
    );
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("refuses an empty note before calling Bling", async () => {
    const { calls } = mockFetch(account());
    const res = await server.call("bling_add_order_note", { order: "1042", note: "  " }, ANA);
    expect(res.data.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("reports an unknown outcome when the write fails on Bling's side, without retrying", async () => {
    let patches = 0;
    mockFetch(account({
      routes: [{ method: "PATCH", path: "/pedidos/vendas/9001", reply: () => { patches += 1; return { status: 502, body: "" }; } }],
    }));
    const res = await server.call("bling_add_order_note", { order: "1042", note: "hi" }, ANA);
    expect(res.data.code).toBe("OUTCOME_UNKNOWN");
    expect(patches).toBe(1);
  });
});
