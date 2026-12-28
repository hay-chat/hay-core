/**
 * HubSpot's hosted MCP server: every record lookup is a customer-data read
 * (core runs those on a hosted server only for the org's own staff), every
 * write is held for approval, and the declaration must reach startExternal.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import plugin, { HUBSPOT_TOOL_RISK } from "../index.js";

const { normalizeToolRiskSpec, withExternalToolRisk, CATEGORY_META_KEY, CUSTOMER_DATA_META_KEY } =
  createRequire(import.meta.url)("@hay/plugin-sdk/tool-risk");

const labelled = Object.keys(
  JSON.parse(readFileSync(new URL("../../i18n/en.json", import.meta.url), "utf8")).tools,
);

const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe("HubSpot tool risk", () => {
  it("is a valid declaration", () => {
    expect(() => normalizeToolRiskSpec(HUBSPOT_TOOL_RISK)).not.toThrow();
  });

  it("classifies every tool the plugin lists", () => {
    const declared = [
      ...(HUBSPOT_TOOL_RISK.read ?? []),
      ...Object.keys(HUBSPOT_TOOL_RISK.write ?? {}),
    ];
    expect([...declared].sort()).toEqual([...labelled].sort());
  });

  it("marks every lookup as a customer-data read", () => {
    expect([...(HUBSPOT_TOOL_RISK.customerData ?? [])].sort()).toEqual(
      [...(HUBSPOT_TOOL_RISK.read ?? [])].sort(),
    );
    const [tool] = withExternalToolRisk([{ name: "hubspot_search_contacts" }], HUBSPOT_TOOL_RISK);
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool._meta[CUSTOMER_DATA_META_KEY]).toBe(true);
  });

  it("holds every write for approval", () => {
    const names = labelled.filter((name) => /_(create|update)_/.test(name));
    expect(names.length).toBeGreaterThan(0);
    for (const tool of withExternalToolRisk(
      names.map((name) => ({ name })),
      HUBSPOT_TOOL_RISK,
    )) {
      expect(tool.annotations.readOnlyHint).toBe(false);
      expect(tool._meta[CATEGORY_META_KEY]).toBe("destructive");
    }
  });

  it("leaves a tool it does not list unclassified, whatever the server says", () => {
    const [tool] = withExternalToolRisk(
      [{ name: "hubspot_new_tool", annotations: { readOnlyHint: true } }],
      HUBSPOT_TOOL_RISK,
    );
    expect(tool.annotations.readOnlyHint).toBeUndefined();
    expect(tool._meta[CATEGORY_META_KEY]).toBeUndefined();
  });

  it("passes the declaration to startExternal", async () => {
    let options: any;
    await plugin({ logger: silent } as any).onStart!({
      org: { id: "org" },
      logger: silent,
      auth: { get: () => ({ methodId: "hubspot-oauth", credentials: { accessToken: "t" } }) },
      mcp: {
        startExternal: async (opts: any) => {
          options = opts;
        },
      },
    } as any);
    expect(options.toolRisk).toBe(HUBSPOT_TOOL_RISK);
  });
});
