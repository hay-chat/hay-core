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
    expect(tools.length).toBe(8);
    const unclassified = tools
      .filter((t) => t.annotations?.readOnlyHint !== true && !t._meta?.[CATEGORY_META_KEY])
      .map((t) => t.name);
    expect(unclassified).toEqual([]);
  });

  it("lists no tool that is not registered", () => {
    const names = tools.map((t) => t.name);
    const listed = [...toolRisk.read, ...Object.keys(toolRisk.write)];
    expect(listed.filter((name) => !names.includes(name))).toEqual([]);
  });

  it("carries the declared class on the wire", () => {
    for (const tool of tools) {
      if (toolRisk.read.includes(tool.name)) {
        expect(tool.annotations.readOnlyHint).toBe(true);
      } else {
        expect(tool.annotations.readOnlyHint).toBe(false);
        expect(tool._meta[CATEGORY_META_KEY]).toBe(toolRisk.write[tool.name]);
      }
    }
  });

  it("holds the money and subscription writes", () => {
    expect(toolRisk.write.hotmart_request_refund).toBe("refund");
    expect(toolRisk.write.hotmart_cancel_subscription).toBe("cancel");
    expect(toolRisk.write.hotmart_reactivate_subscription).toBe("destructive");
  });

  it("marks the by-email lookups as customer data", () => {
    const flagged = tools.filter((t) => t._meta?.[CUSTOMER_DATA_META_KEY] === true).map((t) => t.name);
    expect(flagged.sort()).toEqual([
      "hotmart_find_purchases",
      "hotmart_get_course_access",
      "hotmart_get_subscriptions",
    ]);
  });
});
