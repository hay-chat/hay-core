/**
 * Every tool must carry a risk class (core holds unclassified tools as unknown
 * writes), the refund must be a held `refund`, and every tool needs labels.
 */
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer } = require("./harness");
const { riskFor, CATEGORY_META_KEY } = require("@hay/plugin-sdk/tool-risk");
const { contractToolNames } = require("@hay/plugin-sdk/payment-provider");
const { registerPaymentTools } = require("../tools/payments");
const { registerDisputeTools } = require("../tools/disputes");
const { registerInvoiceTools } = require("../tools/invoices");
const toolRisk = require("../tool-risk");

describe("tool risk", () => {
  const server = createFakeServer();
  registerPaymentTools(server);
  registerDisputeTools(server);
  registerInvoiceTools(server);
  const names = [...server.tools.keys()];

  it("registers the payment_provider contract tools plus dispute and invoice", () => {
    for (const name of Object.values(contractToolNames("paypal"))) expect(names).toContain(name);
    expect(names.sort()).toEqual(
      [...Object.values(contractToolNames("paypal")), "paypal_get_dispute", "paypal_send_invoice"].sort(),
    );
  });

  it("classifies every tool; the refund is destructive and categorised refund", () => {
    expect(names.filter((n) => riskFor(n, toolRisk) === null)).toEqual([]);
    const refund = riskFor("paypal_refund", toolRisk);
    expect(refund.annotations.destructiveHint).toBe(true);
    expect(refund._meta[CATEGORY_META_KEY]).toBe("refund");
    expect(riskFor("paypal_get_dispute", toolRisk).annotations.readOnlyHint).toBe(true);
    // Bills an amount the conversation chose: held for approval, like a refund.
    const invoice = riskFor("paypal_send_invoice", toolRisk);
    expect(invoice._meta[CATEGORY_META_KEY]).toBe("destructive");
    expect(invoice.annotations.destructiveHint).toBe(true);
  });

  it("has an i18n label for every tool in en and pt-BR", () => {
    for (const lang of ["en", "pt-BR"]) {
      const i18n = require(`../../i18n/${lang}.json`);
      expect(Object.keys(i18n.tools).sort()).toEqual([...names].sort());
      for (const name of names) {
        expect(i18n.tools[name].label).toBeTruthy();
        expect(i18n.tools[name].description).toBeTruthy();
      }
    }
  });

  it("the stdio server registers the same tools with risk annotations", async () => {
    const { createServer } = require("../index");
    const mcp = createServer();
    const registered = Object.keys(mcp._registeredTools || {});
    expect(registered.sort()).toEqual([...names].sort());
  });
});
