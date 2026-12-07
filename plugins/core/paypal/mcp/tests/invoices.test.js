/**
 * paypal_send_invoice against a mocked API.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerInvoiceTools } = require("../tools/invoices");
const { resetTokenCache } = require("../lib/client");
const F = require("./fixtures");

const INV = "INV2-Z56S-5LLA-Q52L-CPZ5";
let server;

beforeEach(() => {
  process.env.PAYPAL_CLIENT_ID = "client-id-test";
  process.env.PAYPAL_CLIENT_SECRET = "client-secret-test";
  process.env.PAYPAL_SANDBOX = "false";
  resetTokenCache();
  server = createFakeServer();
  registerInvoiceTools(server);
});

const args = {
  email: " bia@example.com ",
  currency: "usd",
  items: [{ name: "Consultation", quantity: 2, unit_price: 75 }],
  reference: "1042",
};

describe("paypal_send_invoice", () => {
  it("creates, sends and returns the payment link", async () => {
    const { apiCalls } = mockFetch([
      { method: "POST", path: "/v2/invoicing/search-invoices", reply: () => ({ items: [] }) },
      { method: "POST", path: "/v2/invoicing/invoices", reply: () => ({ status: 201, body: F.invoice({ status: "DRAFT" }) }) },
      { method: "POST", path: `/v2/invoicing/invoices/${INV}/send`, reply: () => ({ href: "https://www.paypal.com/invoice/p/#x", rel: "payer-view", method: "GET" }) },
      { path: `/v2/invoicing/invoices/${INV}`, reply: () => F.invoice() },
    ]);
    const res = await server.call("paypal_send_invoice", args);
    expect(res.data).toMatchObject({ invoiceId: INV, status: "SENT", total: 150, paymentUrl: expect.stringMatching(/^https:/) });
    const create = apiCalls().find((c) => c.path === "/v2/invoicing/invoices" && c.method === "POST");
    expect(create.body).toEqual({
      detail: { currency_code: "USD", payment_term: { term_type: "DUE_ON_RECEIPT" }, reference: "1042" },
      primary_recipients: [{ billing_info: { email_address: "bia@example.com" } }],
      items: [{ name: "Consultation", quantity: "2", unit_amount: { currency_code: "USD", value: "75.00" } }],
    });
    const send = apiCalls().find((c) => c.path.endsWith("/send"));
    expect(send.body).toEqual({ send_to_recipient: true, send_to_invoicer: false });
  });

  it("returns the open invoice already sent for the same reference instead of a second one", async () => {
    const { apiCalls } = mockFetch([
      { method: "POST", path: "/v2/invoicing/search-invoices", reply: () => ({ items: [F.invoice()] }) },
      { path: `/v2/invoicing/invoices/${INV}`, reply: () => F.invoice() },
    ]);
    const res = await server.call("paypal_send_invoice", args, { trust: "staff" });
    expect(res.data.alreadySent).toBe(true);
    expect(res.data.paymentUrl).toBeTruthy();
    expect(apiCalls().some((c) => c.path === "/v2/invoicing/invoices" && c.method === "POST")).toBe(false);
  });

  it("does not hand someone else's open invoice link to a caller who only typed the email", async () => {
    const { apiCalls } = mockFetch([
      { method: "POST", path: "/v2/invoicing/search-invoices", reply: () => ({ items: [F.invoice()] }) },
      { path: `/v2/invoicing/invoices/${INV}`, reply: () => F.invoice() },
    ]);
    for (const customer of [undefined, { trust: "verified", email: "eve@example.com" }]) {
      const res = await server.call("paypal_send_invoice", args, customer);
      expect(res.data).toEqual({ alreadySent: true, summary: expect.stringMatching(/already emailed/) });
      expect(res.text).not.toMatch(/https:|INV2-|"amount"/);
    }
    expect(apiCalls().some((c) => c.method === "POST" && c.path === "/v2/invoicing/invoices")).toBe(false);
    const own = await server.call("paypal_send_invoice", args, { trust: "verified", email: "BIA@example.com" });
    expect(own.data.paymentUrl).toBeTruthy();
  });

  it("refuses a malformed email before calling PayPal", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("paypal_send_invoice", { ...args, email: "bia at example" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("names the draft when sending fails, and does not create another", async () => {
    const { apiCalls } = mockFetch([
      { method: "POST", path: "/v2/invoicing/invoices", reply: () => ({ status: 201, body: F.invoice({ status: "DRAFT" }) }) },
      { method: "POST", path: `/v2/invoicing/invoices/${INV}/send`, reply: () => ({ status: 422, body: { name: "UNPROCESSABLE_ENTITY" } }) },
    ]);
    const res = await server.call("paypal_send_invoice", { ...args, reference: undefined });
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.details.invoiceId).toBe(INV);
    expect(apiCalls().filter((c) => c.path === "/v2/invoicing/invoices")).toHaveLength(1);
  });

  it("is OUTCOME_UNKNOWN when the create call fails with a 5xx (never replayed)", async () => {
    const { apiCalls } = mockFetch([
      { method: "POST", path: "/v2/invoicing/invoices", reply: () => ({ status: 502, body: {} }) },
    ]);
    const res = await server.call("paypal_send_invoice", { ...args, reference: undefined });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(apiCalls().filter((c) => c.path === "/v2/invoicing/invoices")).toHaveLength(1);
  });

  it("maps an app without invoicing to SCOPE_MISSING", async () => {
    mockFetch([{ method: "POST", path: "/v2/invoicing/search-invoices", reply: () => ({ status: 403, body: {} }) }]);
    const res = await server.call("paypal_send_invoice", args);
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
