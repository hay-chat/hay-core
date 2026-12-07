/**
 * Every tool this server registers must carry a risk class, or Hay.chat core
 * treats it as an unknown write and holds it for approval; and every tool needs
 * a label in both locales. Boots the real server over an in-memory transport
 * and reads tools/list.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll } from "vitest";

const require = createRequire(import.meta.url);
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { CATEGORY_META_KEY, CUSTOMER_DATA_META_KEY } = require("@hay/plugin-sdk/tool-risk");
const { createServer } = require("../index.js");
const toolRisk = require("../tool-risk");

const locale = (name) =>
  JSON.parse(readFileSync(new URL(`../../i18n/${name}.json`, import.meta.url), "utf8"));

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

  it("registers the seven playbook tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual([
      "zoho_crm_add_note",
      "zoho_crm_create_lead",
      "zoho_crm_create_task",
      "zoho_crm_find_or_create_deal",
      "zoho_crm_get_customer",
      "zoho_crm_update_contact",
      "zoho_crm_update_deal_stage",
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

  it("carries the declared class on the wire", () => {
    for (const tool of tools) {
      if (toolRisk.read.includes(tool.name)) {
        expect(tool.annotations.readOnlyHint).toBe(true);
      } else {
        expect(tool.annotations.readOnlyHint).toBe(false);
        expect(tool._meta[CATEGORY_META_KEY]).toBe(toolRisk.write[tool.name]);
      }
    }
    const customerData = tools.find((t) => t.name === "zoho_crm_get_customer");
    expect(customerData._meta[CUSTOMER_DATA_META_KEY]).toBe(true);
  });

  it("labels every tool in en and pt-BR", () => {
    for (const name of ["en", "pt-BR"]) {
      const messages = locale(name);
      const missing = tools
        .filter((t) => !messages.tools?.[t.name]?.label || !messages.tools?.[t.name]?.description)
        .map((t) => `${name}: ${t.name}`);
      expect(missing).toEqual([]);
    }
  });
});
