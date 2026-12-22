import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  parseScriptId,
  storeHostnames,
  syncStorefrontWidget,
  widgetParams,
} from "./storefront-widget.js";

const ORG = "2c8c66a2-eb11-412a-8d9d-487f95222281";
const PARAMS = { hayOrg: ORG, hayUrl: "https://api.hay.example" };
const BODY = { script_id: 77, query_params: JSON.stringify(PARAMS) };

function api(scripts: unknown[]) {
  return {
    get: vi.fn(async () => ({ result: scripts, total: scripts.length })),
    post: vi.fn(async () => ({})),
    put: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
  };
}

describe("parseScriptId", () => {
  it("accepts a positive integer from env or config", () => {
    expect(parseScriptId("77")).toBe(77);
    expect(parseScriptId(" 77 ")).toBe(77);
    expect(parseScriptId(77)).toBe(77);
  });

  it("returns null when the script is not configured", () => {
    for (const value of [undefined, "", "abc", "0", "-3", "1.5"]) {
      expect(parseScriptId(value)).toBeNull();
    }
  });
});

describe("storeHostnames", () => {
  it("lists the Nuvemshop address and custom domains once each", () => {
    expect(
      storeHostnames({
        original_domain: "Loja.lojavirtualnuvem.com.br",
        domains: ["www.loja.com.br", "loja.lojavirtualnuvem.com.br"],
        url_with_protocol: "https://www.loja.com.br",
      }),
    ).toEqual(["loja.lojavirtualnuvem.com.br", "www.loja.com.br"]);
  });

  it("skips what is not a hostname", () => {
    expect(storeHostnames({ original_domain: "", domains: ["localhost", "not a host"] })).toEqual(
      [],
    );
    expect(storeHostnames({})).toEqual([]);
  });
});

describe("widgetParams", () => {
  it("carries the organization and the server's public origin", () => {
    expect(widgetParams(ORG, "https://api.hay.example/v1")).toEqual(PARAMS);
  });

  it("returns null when a storefront could not load the widget from this server", () => {
    expect(widgetParams(ORG, undefined)).toBeNull();
    expect(widgetParams(ORG, "http://api.hay.example")).toBeNull();
    expect(widgetParams(ORG, "https://localhost:3001")).toBeNull();
    expect(widgetParams("", "https://api.hay.example")).toBeNull();
  });
});

describe("syncStorefrontWidget", () => {
  it("associates the script with the params as a JSON string", async () => {
    const store = api([{ id: 5, params: {} }]);
    await expect(syncStorefrontWidget(store, 77, PARAMS)).resolves.toBe("created");
    expect(store.post).toHaveBeenCalledWith("/scripts", BODY);
    expect(store.put).not.toHaveBeenCalled();
  });

  it("writes nothing when the store already has it", async () => {
    const store = api([{ id: 77, params: PARAMS }]);
    await expect(syncStorefrontWidget(store, 77, PARAMS)).resolves.toBe("unchanged");
    expect(store.post).not.toHaveBeenCalled();
    expect(store.put).not.toHaveBeenCalled();
  });

  it("repoints a store that was connected to another organization", async () => {
    const store = api([{ id: 77, params: { ...PARAMS, hayOrg: "someone-else" } }]);
    await expect(syncStorefrontWidget(store, 77, PARAMS)).resolves.toBe("updated");
    expect(store.put).toHaveBeenCalledWith("/scripts/77", BODY);
  });

  it("removes the association when the widget is turned off", async () => {
    const store = api([{ id: 77, params: PARAMS }]);
    await expect(syncStorefrontWidget(store, 77, null)).resolves.toBe("removed");
    expect(store.delete).toHaveBeenCalledWith("/scripts/77");
  });

  it("has nothing to remove on a store that never had it", async () => {
    const store = api([]);
    await expect(syncStorefrontWidget(store, 77, null)).resolves.toBe("absent");
    expect(store.delete).not.toHaveBeenCalled();
  });
});

describe("storefront/widget-loader.js", () => {
  const source = readFileSync(new URL("../storefront/widget-loader.js", import.meta.url), "utf8");
  const CDN = "https://apps-scripts.tiendanube.com/hay-chat/widget/1.js?versionId=x&store=1234";

  function run(srcs: string[], window: Record<string, unknown> = {}) {
    const appended: Array<{ src?: string; async?: boolean }> = [];
    const document = {
      getElementsByTagName: () => srcs.map((src) => ({ src })),
      createElement: () => ({}),
      head: { appendChild: (el: { src?: string }) => appended.push(el) },
    };
    runInNewContext(source, { window, document, URL });
    return { window, appended };
  }

  it("configures the widget from its own script URL and loads it from Hay", () => {
    const url = `${CDN}&hayOrg=${ORG}&hayUrl=${encodeURIComponent("https://api.hay.example")}`;
    const { window, appended } = run(["https://cdn.example/theme.js", url]);
    expect(window.HayChat).toEqual({
      config: { organizationId: ORG, baseUrl: "https://api.hay.example" },
    });
    expect(appended).toEqual([
      { src: "https://api.hay.example/v1/webchat/widget.js", async: true },
    ]);
  });

  it("does nothing without valid params", () => {
    const bad = [
      CDN,
      `${CDN}&hayOrg=not-a-uuid&hayUrl=https%3A%2F%2Fapi.hay.example`,
      `${CDN}&hayOrg=${ORG}&hayUrl=http%3A%2F%2Fapi.hay.example`,
      `${CDN}&hayOrg=${ORG}&hayUrl=javascript%3Aalert(1)`,
    ];
    for (const url of bad) {
      const { window, appended } = run([url]);
      expect(appended).toEqual([]);
      expect((window.HayChat as { config?: unknown } | undefined)?.config).toBeUndefined();
    }
  });

  it("leaves a snippet the merchant already pasted in charge", () => {
    const pasted = { organizationId: "pasted", baseUrl: "https://api.hay.example" };
    const url = `${CDN}&hayOrg=${ORG}&hayUrl=https%3A%2F%2Fapi.hay.example`;
    const { window, appended } = run([url], { HayChat: { config: pasted } });
    expect(appended).toEqual([]);
    expect((window.HayChat as { config: unknown }).config).toBe(pasted);
  });
});
