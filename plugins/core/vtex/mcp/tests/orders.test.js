import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { serverWithAllTools, mockFetch, verified, NOBODY } = require("./harness");
const { ORDER_ID, order, shippedPackage, PROFILE, daysAgo } = require("./fixtures");

const ORDER_PATH = `/api/oms/pvt/orders/${ORDER_ID}`;
const CL = "/api/dataentities/CL/search";

function routes({ theOrder = order(), afterCancel, cancel, interactions, profile = PROFILE } = {}) {
  let cancelled = false;
  return [
    {
      path: ORDER_PATH,
      reply: () => (cancelled && afterCancel ? afterCancel : theOrder),
    },
    { path: "/api/oms/pvt/orders/seq501456", reply: () => theOrder },
    { path: CL, reply: () => (profile ? [profile] : []) },
    {
      method: "POST",
      path: `${ORDER_PATH}/cancel`,
      reply: (ctx) => {
        cancelled = true;
        return cancel ? cancel(ctx) : { orderId: ORDER_ID, receipt: "r-1", date: "now" };
      },
    },
    {
      method: "POST",
      path: `${ORDER_PATH}/interactions`,
      reply: (ctx) => (interactions ? interactions(ctx) : { status: 200, body: null }),
    },
  ];
}

const posts = (calls) => calls.filter((c) => c.method === "POST");

describe("vtex_get_order", () => {
  it("opens an order for staff with plain status, money in reais and a support summary", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_get_order", { order_number: `#${ORDER_ID}` });
    expect(res.isError).toBe(false);
    expect(res.data.orderId).toBe(ORDER_ID);
    expect(res.data.statusLabel).toBe("Being prepared");
    expect(res.data.total).toEqual({ amount: 159.9, currency: "BRL" });
    expect(res.data.customer.email).toBeNull(); // the ct.vtex alias is not shown
    expect(res.data.payments[0].method).toBe("Pix");
    expect(res.data.supportSummary).toMatchObject({
      isCancellable: true,
      cancelBlocker: null,
      isPaid: true,
      isInvoiced: false,
    });
    // Staff need no identity check, so no Master Data call.
    expect(calls.map((c) => c.path)).toEqual([ORDER_PATH]);
  });

  it("opens an order by its short sequence number", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_get_order", { order_number: "501456" });
    expect(res.data.orderId).toBe(ORDER_ID);
    expect(calls[0].path).toBe("/api/oms/pvt/orders/seq501456");
  });

  it("matches the email a shopper gives against the real email behind the alias", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "vtex_get_order",
      { order_number: ORDER_ID, email: " Ana@Example.com " },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const cl = calls.find((c) => c.path === CL);
    expect(cl.query.get("userId")).toBe("user-123");
  });

  it("never opens an order on a CPF alone; a CPF only narrows an email match", async () => {
    const server = serverWithAllTools();
    mockFetch(routes());
    const cpfOnly = await server.call(
      "vtex_get_order",
      { order_number: ORDER_ID, document: "123.456.789-09" },
      NOBODY,
    );
    expect(cpfOnly.error.code).toBe("PRECONDITION");
    expect(cpfOnly.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(cpfOnly.text).not.toMatch(/Ana|Souza|example\.com/);

    const both = await server.call(
      "vtex_get_order",
      { order_number: ORDER_ID, email: "ana@example.com", document: "123.456.789-09" },
      NOBODY,
    );
    expect(both.isError).toBe(false);

    const wrongCpf = await server.call(
      "vtex_get_order",
      { order_number: ORDER_ID, email: "ana@example.com", document: "98765432100" },
      NOBODY,
    );
    expect(wrongCpf.error.details.reason).toBe("IDENTITY_MISMATCH");
  });

  it("refuses without identity, and on a wrong email, without leaking order data", async () => {
    const server = serverWithAllTools();
    mockFetch(routes());
    const none = await server.call("vtex_get_order", { order_number: ORDER_ID }, NOBODY);
    expect(none.error.code).toBe("PRECONDITION");
    expect(none.error.details.reason).toBe("IDENTITY_REQUIRED");

    const wrong = await server.call(
      "vtex_get_order",
      { order_number: ORDER_ID, email: "eve@example.org", document: "12345678909" },
      NOBODY,
    );
    expect(wrong.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(wrong.text).not.toMatch(/Ana|Souza|example\.com/);
  });

  it("lets a verified customer open their own order and nobody else's", async () => {
    const server = serverWithAllTools();
    mockFetch(routes());
    const own = await server.call(
      "vtex_get_order",
      { order_number: ORDER_ID },
      verified({ email: "ana@example.com" }),
    );
    expect(own.isError).toBe(false);
    const other = await server.call(
      "vtex_get_order",
      { order_number: ORDER_ID },
      verified({ email: "bruno@example.com" }),
    );
    expect(other.error.code).toBe("PRECONDITION");
  });

  it("returns NOT_FOUND with a next step, and routes marketplace numbers", async () => {
    const server = serverWithAllTools();
    mockFetch([]);
    const res = await server.call("vtex_get_order", { order_number: "ABC-999" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/vtex_list_customer_orders/);

    const ml = await server.call("vtex_get_order", { order_number: "2000123456789012" });
    expect(ml.error.code).toBe("NOT_FOUND");
    expect(ml.error.details.marketplace).toBe("mercado_livre");
  });

  it("resolves a checkout number without the -01 suffix through the order group", async () => {
    const server = serverWithAllTools();
    const group = "1268540501456";
    mockFetch([
      ...routes(),
      { path: `/api/oms/pvt/orders/order-group/${group}`, reply: () => [{ orderId: ORDER_ID }] },
    ]);
    const res = await server.call("vtex_get_order", { order_number: group });
    expect(res.data.orderId).toBe(ORDER_ID);
  });

  it("lists the orders of a split checkout instead of guessing", async () => {
    const server = serverWithAllTools();
    const group = "1268540501456";
    mockFetch([
      {
        path: `/api/oms/pvt/orders/order-group/${group}`,
        reply: () => [
          { orderId: `${group}-01`, status: "handling" },
          { orderId: `${group}-02`, status: "invoiced" },
        ],
      },
    ]);
    const res = await server.call("vtex_get_order", { order_number: group });
    expect(res.data.ambiguous).toBe(true);
    expect(res.data.matches.map((m) => m.orderId)).toEqual([`${group}-01`, `${group}-02`]);
  });

  it("maps an auth failure to AUTH_FAILED", async () => {
    const server = serverWithAllTools();
    mockFetch([{ path: ORDER_PATH, reply: () => ({ status: 401, body: "Unauthorized" }) }]);
    const res = await server.call("vtex_get_order", { order_number: ORDER_ID });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("vtex_get_order_tracking", () => {
  it("returns invoice, tracking, last carrier event and delivery promise", async () => {
    const server = serverWithAllTools();
    mockFetch(
      routes({
        theOrder: order({
          status: "invoiced",
          packageAttachment: { packages: [shippedPackage()] },
        }),
      }),
    );
    const res = await server.call("vtex_get_order_tracking", { order_number: ORDER_ID });
    const [shipment] = res.data.shipments;
    expect(shipment).toMatchObject({
      invoiceNumber: "NFe-00123",
      trackingNumber: "BR123456789BR",
      carrier: "Correios",
      delivered: false,
    });
    expect(shipment.lastEvent.description).toBe("Em trânsito");
    expect(shipment.stale.isStale).toBe(false);
    expect(res.data.delivery.method).toBe("Normal");
  });

  it("flags a parcel whose tracking has not moved for too long", async () => {
    const server = serverWithAllTools();
    const old = shippedPackage({
      issuanceDate: daysAgo(20),
      courierStatus: {
        finished: false,
        data: [{ lastChange: daysAgo(15), description: "Postado" }],
      },
    });
    mockFetch(
      routes({ theOrder: order({ status: "invoiced", packageAttachment: { packages: [old] } }) }),
    );
    const res = await server.call("vtex_get_order", { order_number: ORDER_ID });
    expect(res.data.supportSummary.tracking.isStale).toBe(true);
    expect(res.data.supportSummary.tracking.staleReason).toBe("NO_CARRIER_UPDATE");
    expect(res.data.supportSummary.isCancellable).toBe(false);
    expect(res.data.supportSummary.cancelBlocker).toBe("INVOICED");
  });

  it("is empty before anything is invoiced", async () => {
    const server = serverWithAllTools();
    mockFetch(routes());
    const res = await server.call("vtex_get_order_tracking", { order_number: ORDER_ID });
    expect(res.data.shipments).toEqual([]);
  });
});

describe("vtex_cancel_order", () => {
  it("cancels an uninvoiced order with the customer's reason and reports the new status", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes({ afterCancel: order({ status: "canceled" }) }));
    const res = await server.call(
      "vtex_cancel_order",
      { order_number: ORDER_ID, reason: "Comprei o tamanho errado", email: "ana@example.com" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(res.data.outcome).toBe("CANCELLED");
    expect(res.data.receipt).toBe("r-1");
    const [post] = posts(calls);
    expect(post.path).toBe(`${ORDER_PATH}/cancel`);
    expect(post.body).toEqual({ reason: "Comprei o tamanho errado" });
  });

  it("says when VTEX turned it into a cancellation request", async () => {
    const server = serverWithAllTools();
    mockFetch(routes({ afterCancel: order({ status: "waiting-for-seller-decision" }) }));
    const res = await server.call("vtex_cancel_order", { order_number: ORDER_ID });
    expect(res.data.outcome).toBe("CANCELLATION_REQUESTED");
  });

  it("refuses an invoiced order and never calls cancel", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(
      routes({
        theOrder: order({
          status: "invoiced",
          packageAttachment: { packages: [shippedPackage()] },
        }),
      }),
    );
    const res = await server.call("vtex_cancel_order", { order_number: ORDER_ID });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("INVOICED");
    expect(res.error.message).toMatch(/return/);
    expect(posts(calls)).toEqual([]);
  });

  it("refuses already cancelled and pending-cancellation orders", async () => {
    const server = serverWithAllTools();
    for (const [status, reason] of [
      ["canceled", "ALREADY_CANCELLED"],
      ["request-cancel", "CANCELLATION_ALREADY_REQUESTED"],
    ]) {
      const { calls } = mockFetch(routes({ theOrder: order({ status }) }));
      const res = await server.call("vtex_cancel_order", { order_number: ORDER_ID });
      expect(res.error.details.reason).toBe(reason);
      expect(posts(calls)).toEqual([]);
    }
  });

  it("does not cancel for a shopper whose email does not match", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "vtex_cancel_order",
      { order_number: ORDER_ID, email: "someone@else.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(posts(calls)).toEqual([]);
  });

  it("answers OUTCOME_UNKNOWN on a 5xx and does not retry", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes({ cancel: () => ({ status: 502, body: "bad gateway" }) }));
    const res = await server.call("vtex_cancel_order", { order_number: ORDER_ID });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts(calls)).toHaveLength(1);
  });

  it("turns VTEX's own refusal into PROVIDER_REFUSED with its reason", async () => {
    const server = serverWithAllTools();
    mockFetch(
      routes({
        cancel: () => ({ status: 400, body: { error: { message: "Order cannot be canceled" } } }),
      }),
    );
    const res = await server.call("vtex_cancel_order", { order_number: ORDER_ID });
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toMatch(/Order cannot be canceled/);
  });

  it("explains a missing Cancel order permission", async () => {
    const server = serverWithAllTools();
    mockFetch(routes({ cancel: () => ({ status: 403, body: "Forbidden" }) }));
    const res = await server.call("vtex_cancel_order", { order_number: ORDER_ID });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});

describe("vtex_add_order_note", () => {
  it("logs the note as an order interaction", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_add_order_note", {
      order_number: ORDER_ID,
      note: "  Cliente pediu entrega após as 18h.  ",
    });
    expect(res.data.added).toBe(true);
    const [post] = posts(calls);
    expect(post.path).toBe(`${ORDER_PATH}/interactions`);
    expect(post.body).toEqual({
      source: "AI support agent",
      message: "Cliente pediu entrega após as 18h.",
    });
  });

  it("rejects an empty note before calling VTEX", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_add_order_note", { order_number: ORDER_ID, note: "   " });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("explains a missing Orders Full Access permission", async () => {
    const server = serverWithAllTools();
    mockFetch(routes({ interactions: () => ({ status: 403, body: "Forbidden" }) }));
    const res = await server.call("vtex_add_order_note", { order_number: ORDER_ID, note: "x" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
