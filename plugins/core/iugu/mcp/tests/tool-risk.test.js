/**
 * Every tool must carry a risk class (core holds unclassified tools as unknown
 * writes), the refund and the cancellation must be held, and every tool needs labels.
 */
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer } = require("./harness");
const {
  riskFor,
  CATEGORY_META_KEY,
  CUSTOMER_DATA_META_KEY,
  normalizeToolRiskSpec,
} = require("@hay/plugin-sdk/tool-risk");
const { contractToolNames } = require("@hay/plugin-sdk/payment-provider");
const { registerAll } = require("../index");
const toolRisk = require("../tool-risk");

describe("tool risk", () => {
  const server = createFakeServer();
  registerAll(server);
  const names = [...server.tools.keys()];

  it("registers the payment_provider contract tools plus the Iugu extras", () => {
    expect(names.sort()).toEqual(
      [
        ...Object.values(contractToolNames("iugu")),
        "iugu_find_customer",
        "iugu_get_subscription",
        "iugu_cancel_subscription",
        "iugu_duplicate_invoice",
      ].sort(),
    );
  });

  it("classifies every tool; refund and cancel are destructive and held", () => {
    expect(() => normalizeToolRiskSpec(toolRisk)).not.toThrow();
    expect(names.filter((n) => riskFor(n, toolRisk) === null)).toEqual([]);
    const refund = riskFor("iugu_refund", toolRisk);
    expect(refund.annotations.destructiveHint).toBe(true);
    expect(refund._meta[CATEGORY_META_KEY]).toBe("refund");
    const cancel = riskFor("iugu_cancel_subscription", toolRisk);
    expect(cancel.annotations.destructiveHint).toBe(true);
    expect(cancel._meta[CATEGORY_META_KEY]).toBe("cancel");
    expect(riskFor("iugu_duplicate_invoice", toolRisk)._meta[CATEGORY_META_KEY]).toBe(
      "other_write",
    );
    for (const read of [
      "iugu_resend_payment",
      "iugu_find_customer",
      "iugu_get_subscription",
      "iugu_get_payment",
    ]) {
      expect(riskFor(read, toolRisk).annotations.readOnlyHint).toBe(true);
    }
  });

  it("marks the customer billing reads as customer data (verified customer or staff only)", () => {
    for (const name of ["iugu_find_customer", "iugu_get_subscription"]) {
      expect(riskFor(name, toolRisk)._meta[CUSTOMER_DATA_META_KEY]).toBe(true);
    }
  });

  it("has an i18n label for every tool in en and pt-BR, with no vue-i18n special characters", () => {
    for (const lang of ["en", "pt-BR"]) {
      const i18n = require(`../../i18n/${lang}.json`);
      expect(Object.keys(i18n.tools).sort()).toEqual([...names].sort());
      for (const name of names) {
        expect(i18n.tools[name].label).toBeTruthy();
        expect(i18n.tools[name].description).toBeTruthy();
      }
      expect(i18n.summary.length).toBeLessThanOrEqual(110);
      const strings = [];
      const walk = (v) =>
        typeof v === "string" ? strings.push(v) : Object.values(v).forEach(walk);
      walk(i18n);
      expect(strings.filter((s) => /[@{}|]/.test(s))).toEqual([]);
    }
  });
});
