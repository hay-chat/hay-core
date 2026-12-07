/**
 * Every tool must carry a risk class (core holds unclassified tools as unknown
 * writes), the refund must be a held `refund`, the subscription lookup must be
 * customerData, and every tool needs an en and pt-BR label.
 */
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer } = require("./harness");
const { riskFor, CATEGORY_META_KEY } = require("@hay/plugin-sdk/tool-risk");
const { registerOrderTools } = require("../tools/orders");
const { registerSubscriptionTools } = require("../tools/subscriptions");
const toolRisk = require("../tool-risk");

describe("tool risk", () => {
  const server = createFakeServer();
  registerOrderTools(server);
  registerSubscriptionTools(server);
  const names = [...server.tools.keys()];

  it("registers the four playbook tools", () => {
    expect(names.sort()).toEqual(
      ["appmax_find_subscriptions", "appmax_get_order", "appmax_refund_order", "appmax_refund_status"].sort(),
    );
  });

  it("classifies every tool; the refund is destructive and categorised refund", () => {
    expect(names.filter((n) => riskFor(n, toolRisk) === null)).toEqual([]);
    const refund = riskFor("appmax_refund_order", toolRisk);
    expect(refund.annotations.destructiveHint).toBe(true);
    expect(refund._meta[CATEGORY_META_KEY]).toBe("refund");
    expect(riskFor("appmax_get_order", toolRisk).annotations.readOnlyHint).toBe(true);
    expect(riskFor("appmax_find_subscriptions", toolRisk)._meta["chat.hay/customerData"]).toBe(true);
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
