/**
 * Every tool this server registers must carry a risk class, or Hay.chat core
 * treats it as an unknown write and holds it for approval. Boots the real
 * server over an in-memory transport and reads tools/list.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll } from "vitest";

const require = createRequire(import.meta.url);
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { CATEGORY_META_KEY, CUSTOMER_DATA_META_KEY } = require("@hay/plugin-sdk/tool-risk");
const { createServer } = require("../index.js");
const toolRisk = require("../tool-risk");
const en = require("../../i18n/en.json");
const ptBR = require("../../i18n/pt-BR.json");

describe("tool risk classification", () => {
  let tools;
  beforeAll(async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    tools = (await client.listTools()).tools;
  });

  it("classifies every listed tool", () => {
    expect(tools.length).toBe(7);
    const unclassified = tools
      .filter((t) => t.annotations?.readOnlyHint !== true && !t._meta?.[CATEGORY_META_KEY])
      .map((t) => t.name);
    expect(unclassified).toEqual([]);
  });

  it("lists no tool that is not registered, and prefixes every tool with guesty_", () => {
    const names = tools.map((t) => t.name);
    const listed = [...toolRisk.read, ...Object.keys(toolRisk.write)];
    expect(listed.filter((name) => !names.includes(name))).toEqual([]);
    expect(names.filter((name) => !name.startsWith("guesty_"))).toEqual([]);
  });

  it("classifies the writes and flags no tool as core-gated customer data", () => {
    const category = (name) => tools.find((t) => t.name === name)._meta[CATEGORY_META_KEY];
    expect(category("guesty_add_reservation_note")).toBe("note");
    expect(category("guesty_hand_off_to_team")).toBe("note");
    expect(category("guesty_report_issue")).toBe("other_write");
    expect(tools.filter((t) => t._meta?.[CUSTOMER_DATA_META_KEY])).toEqual([]);
  });

  it("has an en and pt-BR label and description for every tool, and a short summary", () => {
    for (const messages of [en, ptBR]) {
      expect(typeof messages.summary).toBe("string");
      expect(messages.summary.length).toBeLessThanOrEqual(110);
      for (const tool of tools) {
        expect(messages.tools[tool.name]?.label, tool.name).toBeTruthy();
        expect(messages.tools[tool.name]?.description, tool.name).toBeTruthy();
      }
    }
  });

  it("writes no vue-i18n special characters in the translations", () => {
    for (const messages of [en, ptBR]) {
      const strings = JSON.stringify(messages).match(/"(?:[^"\\]|\\.)*"/g);
      expect(strings.filter((s) => /[@{}|]/.test(s))).toEqual([]);
    }
  });
});
