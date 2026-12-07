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
const { createServer, eventTrackingConfigured } = require("../index.js");
const toolRisk = require("../tool-risk");

async function listTools(options) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(options).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return (await client.listTools()).tools;
}

describe("tool risk classification", () => {
  let tools;
  beforeAll(async () => {
    tools = await listTools({ eventTracking: true });
  });

  it("classifies every listed tool", () => {
    expect(tools.length).toBe(10);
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

  it("prefixes every tool with activecampaign_", () => {
    expect(tools.filter((t) => !t.name.startsWith("activecampaign_"))).toEqual([]);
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

  it("never holds an unsubscribe as destructive", () => {
    expect(toolRisk.write.activecampaign_unsubscribe).toBe("customer_update");
  });

  it("marks the contact lookup as customer data", () => {
    const flagged = tools.filter((t) => t._meta?.[CUSTOMER_DATA_META_KEY] === true);
    expect(flagged.map((t) => t.name)).toEqual(["activecampaign_get_contact"]);
  });

  it("leaves out event tracking without its credentials", async () => {
    expect(eventTrackingConfigured({ ACTIVECAMPAIGN_EVENT_ACCOUNT_ID: "1" })).toBe(false);
    const names = (await listTools({ eventTracking: false })).map((t) => t.name);
    expect(names).toHaveLength(9);
    expect(names).not.toContain("activecampaign_track_event");
  });
});
