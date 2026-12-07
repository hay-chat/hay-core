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

async function listServerTools() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return (await client.listTools()).tools;
}

describe("tool risk classification", () => {
  let tools;
  beforeAll(async () => {
    tools = await listServerTools();
  });

  it("registers the Cal.com-compatible tool set", () => {
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_booking",
      "create_booking",
      "get_available_slots",
      "get_booking",
      "list_bookings",
      "list_event_types",
      "reschedule_booking",
    ]);
  });

  it("classifies every listed tool", () => {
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

  it("carries the declared class on the wire, with cancel held as destructive", () => {
    for (const tool of tools) {
      if (toolRisk.read.includes(tool.name)) {
        expect(tool.annotations.readOnlyHint).toBe(true);
      } else {
        expect(tool.annotations.readOnlyHint).toBe(false);
        expect(tool._meta[CATEGORY_META_KEY]).toBe(toolRisk.write[tool.name]);
      }
    }
    expect(tools.find((t) => t.name === "cancel_booking")._meta[CATEGORY_META_KEY]).toBe(
      "destructive",
    );
  });

  it("marks the customer's appointment reads as customer data", () => {
    const flagged = tools
      .filter((t) => t._meta?.[CUSTOMER_DATA_META_KEY])
      .map((t) => t.name)
      .sort();
    expect(flagged).toEqual(["get_booking", "list_bookings"]);
  });
});
