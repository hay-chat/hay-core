import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  DAY,
  NOW,
  sale,
  subscription,
  page,
  TOKEN_ROUTE,
  historyRoute,
  subscriptionsRoute,
} = require("./fixtures");
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const { registerPurchaseTools } = require("../tools/purchases");
const { resetToken } = require("../lib/client");

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerPurchaseTools(server);
});

const TX = "HP12455690122399";
const apiCalls = (calls) => calls.filter((c) => c.path !== "/security/oauth/token");
const writes = (calls, method) => calls.filter((c) => c.method === method);

describe("hotmart_find_purchases", () => {
  it("lists the verified buyer's purchases across every status, newest first", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      historyRoute([
        sale(),
        sale({ transaction: "HP999", status: "REFUNDED", order_date: NOW - 40 * DAY }),
        sale({
          transaction: "HP888",
          status: "WAITING_PAYMENT",
          order_date: NOW - DAY,
          payment: { type: "BILLET", method: "BILLET" },
        }),
      ]),
    ]);
    const res = await server.call("hotmart_find_purchases", {});
    expect(res.isError).toBe(false);
    expect(res.data.purchases.map((p) => p.transaction)).toEqual(["HP888", TX, "HP999"]);
    expect(res.data.purchases[1]).toMatchObject({
      product: "Excel do Zero ao Avançado",
      status: "APPROVED",
      total: "BRL 197.00",
      guarantee: { open: true, daysLeft: 4 },
    });
    // No producer fees in the output.
    expect(res.text).not.toContain("hotmart_fee");
    const history = apiCalls(calls);
    expect(history.length).toBe(17);
    expect(history.every((c) => c.query.get("buyer_email") === "ana@example.com")).toBe(true);
    expect(new Set(history.map((c) => c.query.get("transaction_status"))).size).toBe(17);
    // Token: Basic header, client credentials in the query, asked for once.
    const tokenCalls = calls.filter((c) => c.path === "/security/oauth/token");
    expect(tokenCalls.length).toBe(1);
    expect(tokenCalls[0].init.headers.Authorization).toBe("Basic YmFzaWM=");
    expect(tokenCalls[0].query.get("grant_type")).toBe("client_credentials");
    expect(tokenCalls[0].query.get("client_id")).toBe("client-id");
    expect(history[0].init.headers.Authorization).toBe("Bearer tok-1");
  });

  it("narrows by a status word and a product name", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, historyRoute([sale({ status: "REFUNDED" })])]);
    const res = await server.call("hotmart_find_purchases", {
      status: "refunded",
      product: "excel",
    });
    expect(res.data.purchases).toHaveLength(1);
    expect(apiCalls(calls).map((c) => c.query.get("transaction_status"))).toEqual([
      "REFUNDED",
      "PARTIALLY_REFUNDED",
    ]);
  });

  it("refuses an unverified visitor without calling Hotmart", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE]);
    const res = await server.call(
      "hotmart_find_purchases",
      { email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("hotmart_get_purchase");
    expect(calls).toHaveLength(0);
  });

  it("refuses another email than the verified one", async () => {
    mockFetch([TOKEN_ROUTE]);
    const res = await server.call("hotmart_find_purchases", { email: "bob@example.com" });
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("lets staff look up any buyer", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale({}, { buyer: { name: "Bob", email: "bob@example.com" } })]),
    ]);
    const res = await server.call(
      "hotmart_find_purchases",
      { email: " Bob@Example.com " },
      AS_STAFF,
    );
    expect(res.data.found).toBe(true);
  });

  it("says so when nothing is found", async () => {
    mockFetch([TOKEN_ROUTE, historyRoute([])]);
    const res = await server.call("hotmart_find_purchases", {});
    expect(res.data.found).toBe(false);
    expect(res.data.summary).toContain("transaction code");
  });

  it("rejects an unknown status word", async () => {
    mockFetch([TOKEN_ROUTE]);
    const res = await server.call("hotmart_find_purchases", { status: "lost" });
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("hotmart_get_purchase", () => {
  it("opens a purchase for an anonymous shopper whose email matches", async () => {
    mockFetch([TOKEN_ROUTE, historyRoute([sale()])]);
    const res = await server.call(
      "hotmart_get_purchase",
      { transaction: "hp 1245-5690122399", email: "ANA@example.com" },
      ANONYMOUS,
    );
    expect(res.data.purchase).toMatchObject({ transaction: TX, status: "APPROVED" });
    expect(res.data.note).toContain("guarantee is open");
    expect(res.data.subscription).toBeNull();
  });

  it("shares nothing when the email does not match", async () => {
    mockFetch([TOKEN_ROUTE, historyRoute([sale()])]);
    const res = await server.call(
      "hotmart_get_purchase",
      { transaction: TX, email: "eve@example.com" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toContain("ana@example.com");
    expect(res.text).not.toContain("Excel");
  });

  it("matches a phone through the sale participants", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale()]),
      {
        path: "/payments/api/v1/sales/users",
        reply: () =>
          page([
            {
              transaction: TX,
              users: [
                {
                  role: "BUYER",
                  user: { email: "ana@example.com", cellphone: "+55 11 98765-4321" },
                },
              ],
            },
          ]),
      },
    ]);
    const res = await server.call(
      "hotmart_get_purchase",
      { transaction: TX, phone: "(11) 98765-4321" },
      ANONYMOUS,
    );
    expect(res.data.purchase.transaction).toBe(TX);
  });

  it("includes the subscription of a subscription purchase", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale({ transaction: "HP16616613605324", is_subscription: true })]),
      subscriptionsRoute([subscription()]),
    ]);
    const res = await server.call("hotmart_get_purchase", { transaction: "HP16616613605324" });
    expect(res.data.subscription).toMatchObject({
      status: "ACTIVE",
      subscriberCode: "ABC12DEF",
      billing: "monthly",
    });
  });

  it("points a Pix buyer to the order email for the code", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale({ status: "WAITING_PAYMENT", payment: { type: "PIX", method: "PIX" } })]),
    ]);
    const res = await server.call("hotmart_get_purchase", { transaction: TX });
    expect(res.data.paymentHint).toContain("Pix code");
  });

  it("returns NOT_FOUND to staff for an unknown code and BAD_INPUT for a malformed one", async () => {
    mockFetch([TOKEN_ROUTE, historyRoute([])]);
    expect(
      (await server.call("hotmart_get_purchase", { transaction: "HP0000000001" }, AS_STAFF)).error
        .code,
    ).toBe("NOT_FOUND");
    expect(
      (await server.call("hotmart_get_purchase", { transaction: "order 12" })).error.code,
    ).toBe("BAD_INPUT");
  });

  it("asks an anonymous shopper for an email or phone before calling Hotmart", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, historyRoute([sale()])]);
    for (const tool of ["hotmart_get_purchase", "hotmart_send_boleto", "hotmart_request_refund"]) {
      const res = await server.call(tool, { transaction: TX }, ANONYMOUS);
      expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    }
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["an anonymous shopper's email", { email: "eve@example.com" }, ANONYMOUS],
    ["an anonymous shopper's phone", { phone: "(21) 91234-5678" }, ANONYMOUS],
    ["a verified customer", {}, asVerified("eve@example.com")],
  ])("answers %s the same for an unknown code and another's purchase", async (_who, given, who) => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale()]),
      { path: "/payments/api/v1/sales/users", reply: () => page([]) },
    ]);
    const known = await server.call("hotmart_get_purchase", { transaction: TX, ...given }, who);
    const unknown = await server.call(
      "hotmart_get_purchase",
      { transaction: "HP0000000001", ...given },
      who,
    );
    expect(known.error.code).toBe("PRECONDITION");
    expect(unknown.error).toEqual(known.error);
  });
});

describe("a transaction code Hotmart does not return as such", () => {
  // Hotmart answers the history search with someone else's purchase only.
  const OTHER = sale(
    { transaction: "HP77777777777777" },
    { buyer: { name: "Eve", ucode: "B-9", email: "eve@example.com" } },
  );

  it("is NOT_FOUND, never another purchase in its place", async () => {
    mockFetch([TOKEN_ROUTE, historyRoute([OTHER])]);
    const res = await server.call("hotmart_get_purchase", { transaction: TX }, AS_STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.text).not.toContain("HP77777777777777");
  });

  it("refunds and reissues nothing", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      historyRoute([OTHER]),
      {
        method: "PUT",
        path: /\/payments\/api\/v1\/sales\/.+\/(refund|billet)$/,
        reply: () => ({}),
      },
    ]);
    const refund = await server.call("hotmart_request_refund", { transaction: TX }, AS_STAFF);
    expect(refund.error.code).toBe("NOT_FOUND");
    const boleto = await server.call("hotmart_send_boleto", { transaction: TX }, AS_STAFF);
    expect(boleto.error.code).toBe("NOT_FOUND");
    expect(writes(calls, "PUT")).toHaveLength(0);
  });
});

describe("hotmart_send_boleto", () => {
  const BOLETO = sale({ status: "EXPIRED", payment: { type: "BILLET", method: "BILLET" } });

  it("issues a new boleto for an expired boleto purchase", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      historyRoute([BOLETO]),
      {
        method: "PUT",
        path: `/payments/api/v1/sales/${TX}/billet`,
        reply: () => ({ billet_url: "https://boleto.example/1.pdf" }),
      },
    ]);
    const res = await server.call("hotmart_send_boleto", { transaction: TX });
    expect(res.data.boletoUrl).toBe("https://boleto.example/1.pdf");
    expect(writes(calls, "PUT")).toHaveLength(1);
  });

  it("refuses a card purchase without issuing anything", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, historyRoute([sale({ status: "CANCELLED" })])]);
    const res = await server.call("hotmart_send_boleto", { transaction: TX });
    expect(res.error.details.reason).toBe("NOT_BOLETO");
    expect(writes(calls, "PUT")).toHaveLength(0);
  });

  it("refuses a paid purchase", async () => {
    mockFetch([TOKEN_ROUTE, historyRoute([sale({ payment: { type: "BILLET" } })])]);
    const res = await server.call("hotmart_send_boleto", { transaction: TX });
    expect(res.error.details.reason).toBe("ALREADY_PAID");
  });

  it("maps Hotmart's 403 to SCOPE_MISSING", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([BOLETO]),
      {
        method: "PUT",
        path: `/payments/api/v1/sales/${TX}/billet`,
        reply: () => ({
          status: 403,
          body: {
            error: "unauthorized_action",
            error_description: "User is not authorized to perform this action.",
          },
        }),
      },
    ]);
    const res = await server.call("hotmart_send_boleto", { transaction: TX });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});

describe("hotmart_request_refund", () => {
  const refundRoute = (reply) => ({
    method: "PUT",
    path: `/payments/api/v1/sales/${TX}/refund`,
    reply,
  });

  it("requests the refund of a paid purchase inside the guarantee", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, historyRoute([sale()]), refundRoute(() => ({}))]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.data).toMatchObject({ refundRequested: true, amount: "BRL 197.00" });
    expect(res.data.summary).toContain("do not promise a date");
    expect(writes(calls, "PUT")).toHaveLength(1);
  });

  it("refuses after the guarantee ended, without calling the refund endpoint", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale({ status: "COMPLETE", warranty_expire_date: NOW - 2 * DAY })]),
      refundRoute(() => ({})),
    ]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.error.details.reason).toBe("GUARANTEE_EXPIRED");
    expect(writes(calls, "PUT")).toHaveLength(0);
  });

  it.each([
    ["REFUNDED", "ALREADY_REFUNDED"],
    ["CHARGEBACK", "DISPUTE_OPEN"],
    ["WAITING_PAYMENT", "NOT_PAID"],
  ])("refuses a %s purchase (%s)", async (status, reason) => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale({ status })]),
      refundRoute(() => ({})),
    ]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.error.details.reason).toBe(reason);
    expect(writes(calls, "PUT")).toHaveLength(0);
  });

  it("refuses a SEPA purchase: the bank refunds it", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale({ payment: { type: "DIRECT_DEBIT", method: "SEPA_DIRECT_DEBIT" } })]),
    ]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.error.details.reason).toBe("BANK_REFUND_ONLY");
  });

  it("refuses an anonymous shopper whose email does not match, before any write", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, historyRoute([sale()]), refundRoute(() => ({}))]);
    const res = await server.call(
      "hotmart_request_refund",
      { transaction: TX, email: "eve@example.com" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls, "PUT")).toHaveLength(0);
  });

  it("refuses a verified customer asking about someone else's purchase", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, historyRoute([sale()]), refundRoute(() => ({}))]);
    const res = await server.call(
      "hotmart_request_refund",
      { transaction: TX },
      asVerified("eve@example.com"),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls, "PUT")).toHaveLength(0);
  });

  it.each([
    ["refund_request_time_exceeded", "GUARANTEE_EXPIRED"],
    ["expired_confirmation_time", "GUARANTEE_EXPIRED"],
    ["trial_not_refunded", "TRIAL"],
    ["sepa_direct_debit", "BANK_REFUND_ONLY"],
    ["invalid_status", "INVALID_STATUS"],
  ])("translates Hotmart's %s refusal", async (error, reason) => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale()]),
      refundRoute(() => ({ status: 400, body: { error, error_description: "refused" } })),
    ]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe(reason);
  });

  it("treats an existing refund request as done, not as a failure", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale()]),
      refundRoute(() => ({
        status: 400,
        body: { error: "refund_request_already_exists", error_description: "exists" },
      })),
    ]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.data).toMatchObject({ refundRequested: true, alreadyRequested: true });
  });

  it("never replays the refund after a 5xx: OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale()]),
      refundRoute(() => ({ status: 500, body: { error: "internal_server_error" } })),
    ]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls, "PUT")).toHaveLength(1);
  });

  it("maps access_forbidden to SCOPE_MISSING", async () => {
    mockFetch([
      TOKEN_ROUTE,
      historyRoute([sale()]),
      refundRoute(() => ({
        status: 400,
        body: {
          error: "access_forbidden",
          error_description: "User logged in can not perform function",
        },
      })),
    ]);
    const res = await server.call("hotmart_request_refund", { transaction: TX });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
