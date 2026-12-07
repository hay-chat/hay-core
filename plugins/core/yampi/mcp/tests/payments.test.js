import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  makeOrder,
  orderRoutes,
  cardTransaction,
  pixTransaction,
  billetTransaction,
} = require("./fixtures");
const { createFakeServer, mockFetch, NOBODY } = require("./harness");
const { registerPaymentTools } = require("../tools/payments");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerPaymentTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("yampi_get_payment_instructions", () => {
  it("returns the Pix copy-and-paste code for an unpaid Pix order", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const { data } = await server.call("yampi_get_payment_instructions", { order_number: "1042" });
    expect(data).toMatchObject({ state: "awaiting_pix", pix: { code: "00020126PIXCODE" } });
  });

  it("returns the boleto link and barcode", async () => {
    mockFetch(orderRoutes(makeOrder({ transactions: [billetTransaction()] })));
    const { data } = await server.call("yampi_get_payment_instructions", { order_number: "1042" });
    expect(data.state).toBe("awaiting_boleto");
    expect(data.boleto).toMatchObject({ url: "https://boleto.test/701", dueDate: "2099-12-31" });
  });

  it("says an overdue boleto can no longer simply be paid", async () => {
    mockFetch(
      orderRoutes(makeOrder({ transactions: [billetTransaction({ billet_date: "2020-01-01" })] })),
    );
    const { data } = await server.call("yampi_get_payment_instructions", { order_number: "1042" });
    expect(data.state).toBe("boleto_overdue");
  });

  it("says when the order is already paid", async () => {
    mockFetch(orderRoutes(makeOrder({ status: "paid", transactions: [cardTransaction()] })));
    const { data } = await server.call("yampi_get_payment_instructions", { order_number: "1042" });
    expect(data.state).toBe("paid");
  });

  it("needs the shopper's email or phone", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "yampi_get_payment_instructions",
      { order_number: "1042" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/PIXCODE/);
  });
});

describe("yampi_refund_card_payment", () => {
  it("cancels the card transaction at the gateway once confirmed", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder({ status: "paid", transactions: [cardTransaction()] })),
    );
    const res = await server.call("yampi_refund_card_payment", {
      order_number: "1042",
      confirm_full_refund: true,
    });
    expect(res.isError).toBe(false);
    const put = writes(calls);
    expect(put).toHaveLength(1);
    expect(put[0].path).toBe("/v2/loja-teste/checkout/transactions/601/payment/gateway/cancel");
    expect(res.data).toMatchObject({
      status: "REFUNDED",
      moneyMoved: true,
      amount: { amount: "199.90" },
    });
  });

  it("refuses without confirmation, naming the full amount, and moves nothing", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder({ status: "paid", transactions: [cardTransaction()] })),
    );
    const res = await server.call("yampi_refund_card_payment", {
      order_number: "1042",
      confirm_full_refund: false,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).toMatch(/R\$ 199.90/);
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a paid Pix order and says the merchant refunds it", async () => {
    const { calls } = mockFetch(
      orderRoutes(
        makeOrder({
          status: "paid",
          transactions: [pixTransaction({ status: "paid", captured: true })],
        }),
      ),
    );
    const res = await server.call("yampi_refund_card_payment", {
      order_number: "1042",
      confirm_full_refund: true,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).toMatch(/Pix, boleto and deposit payments cannot be refunded/);
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a card transaction the gateway can no longer cancel", async () => {
    const { calls } = mockFetch(
      orderRoutes(
        makeOrder({ status: "paid", transactions: [cardTransaction({ can_be_cancelled: false })] }),
      ),
    );
    const res = await server.call("yampi_refund_card_payment", {
      order_number: "1042",
      confirm_full_refund: true,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an already cancelled card transaction", async () => {
    const { calls } = mockFetch(
      orderRoutes(
        makeOrder({
          status: "cancelled",
          transactions: [cardTransaction({ cancelled: true, status: "cancelled" })],
        }),
      ),
    );
    const res = await server.call("yampi_refund_card_payment", {
      order_number: "1042",
      confirm_full_refund: true,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an unverified shopper whose email does not match", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder({ status: "paid", transactions: [cardTransaction()] })),
    );
    const res = await server.call(
      "yampi_refund_card_payment",
      { order_number: "1042", confirm_full_refund: true, email: "x@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });
});
