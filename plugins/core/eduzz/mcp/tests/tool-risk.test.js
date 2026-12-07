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
    expect(tools.length).toBe(6);
    const unclassified = tools
      .filter((t) => t.annotations?.readOnlyHint !== true && !t._meta?.[CATEGORY_META_KEY])
      .map((t) => t.name);
    expect(unclassified).toEqual([]);
  });

  it("lists no tool that is not registered", () => {
    const names = tools.map((t) => t.name);
    const listed = [...toolRisk.read, ...Object.keys(toolRisk.write)];
    expect(listed.filter((name) => !names.includes(name))).toEqual([]);
    expect(names.every((n) => n.startsWith("eduzz_"))).toBe(true);
  });

  it("holds the cancellation and marks buyer lookups as customer data", () => {
    const cancel = tools.find((t) => t.name === "eduzz_cancel_subscription");
    expect(cancel._meta[CATEGORY_META_KEY]).toBe("cancel");
    const email = tools.find((t) => t.name === "eduzz_send_card_update_email");
    expect(email._meta[CATEGORY_META_KEY]).toBe("other_write");
    const flagged = tools.filter((t) => t._meta?.[CUSTOMER_DATA_META_KEY] === true).map((t) => t.name);
    expect(flagged.sort()).toEqual(["eduzz_find_purchases", "eduzz_get_subscription"]);
  });

  it("has an en and pt-BR label and description for every tool", () => {
    for (const messages of [en, ptBR]) {
      for (const tool of tools) {
        expect(messages.tools[tool.name]?.label, tool.name).toBeTruthy();
        expect(messages.tools[tool.name]?.description, tool.name).toBeTruthy();
      }
    }
  });
});
