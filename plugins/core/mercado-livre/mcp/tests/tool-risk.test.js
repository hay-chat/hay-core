/**
 * Every tool must carry a risk class (core holds unclassified tools as unknown
 * writes), every tool has en + pt-BR labels, and the real server starts with
 * the risk annotations applied.
 */
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer } = require("./harness");
const { riskFor, CATEGORY_META_KEY } = require("@hay/plugin-sdk/tool-risk");
const { registerAllTools, createServer } = require("../index");
const toolRisk = require("../tool-risk");

describe("tool risk", () => {
  const server = registerAllTools(createFakeServer());
  const names = [...server.tools.keys()];

  it("registers the ten support tools", () => {
    expect(names).toHaveLength(10);
    expect(names.every((n) => n.startsWith("mercadolivre_"))).toBe(true);
  });

  it("classifies every tool, and nothing that is not registered", () => {
    expect(names.filter((n) => riskFor(n, toolRisk) === null)).toEqual([]);
    const declared = [...toolRisk.read, ...Object.keys(toolRisk.write)];
    expect(declared.sort()).toEqual([...names].sort());
  });

  it("marks the two writes and the sales search", () => {
    // A public, permanent answer as the seller is always held for approval.
    const answer = riskFor("mercadolivre_answer_question", toolRisk);
    expect(answer.annotations.readOnlyHint).toBe(false);
    expect(answer._meta[CATEGORY_META_KEY]).toBe("destructive");
    const message = riskFor("mercadolivre_send_message", toolRisk);
    expect(message.annotations.readOnlyHint).toBe(false);
    expect(message._meta[CATEGORY_META_KEY]).toBe("other_write");
    expect(riskFor("mercadolivre_get_order", toolRisk).annotations.readOnlyHint).toBe(true);
    expect(riskFor("mercadolivre_find_orders", toolRisk)._meta["chat.hay/customerData"]).toBe(true);
  });

  it("has an i18n label and description for every tool in en and pt-BR", () => {
    for (const lang of ["en", "pt-BR"]) {
      const i18n = require(`../../i18n/${lang}.json`);
      expect(Object.keys(i18n.tools).sort()).toEqual([...names].sort());
      for (const name of names) {
        expect(i18n.tools[name].label, `${lang} ${name}`).toBeTruthy();
        expect(i18n.tools[name].description, `${lang} ${name}`).toBeTruthy();
      }
    }
  });

  it("builds the real MCP server", () => {
    expect(() => createServer()).not.toThrow();
  });
});
