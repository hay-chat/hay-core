/**
 * Every tool must carry a risk class (core holds unclassified tools as unknown
 * writes), the refund must be a held `refund`, and every tool needs labels.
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

  it("registers the payment_provider contract tools plus the Asaas extras", () => {
    for (const name of Object.values(contractToolNames("asaas"))) expect(names).toContain(name);
    expect(names.sort()).toEqual(
      [
        ...Object.values(contractToolNames("asaas")),
        "asaas_find_customer",
        "asaas_get_subscription",
        "asaas_create_charge",
      ].sort(),
    );
  });

  it("classifies every tool; the refund is destructive and categorised refund", () => {
    expect(() => normalizeToolRiskSpec(toolRisk)).not.toThrow();
    expect(names.filter((n) => riskFor(n, toolRisk) === null)).toEqual([]);
    const refund = riskFor("asaas_refund", toolRisk);
    expect(refund.annotations.destructiveHint).toBe(true);
    expect(refund._meta[CATEGORY_META_KEY]).toBe("refund");
    // A classified other_write runs without approval; a new charge must always be held.
    const charge = riskFor("asaas_create_charge", toolRisk);
    expect(charge._meta[CATEGORY_META_KEY]).toBe("destructive");
    expect(charge.annotations.destructiveHint).toBe(true);
    for (const read of ["asaas_resend_payment", "asaas_find_customer", "asaas_get_subscription"]) {
      expect(riskFor(read, toolRisk).annotations.readOnlyHint).toBe(true);
    }
  });

  it("marks the customer billing reads as customer data (verified customer or staff only)", () => {
    for (const name of ["asaas_find_customer", "asaas_get_subscription"]) {
      expect(riskFor(name, toolRisk)._meta[CUSTOMER_DATA_META_KEY]).toBe(true);
    }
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
});
