import { describe, it, expect, vi } from "vitest";
import { createStorefrontRuntime } from "./storefront-runtime";

describe("createStorefrontRuntime", () => {
  it("posts the domains to core with the worker's token", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const storefront = createStorefrontRuntime({
      apiUrl: "http://core:3001/",
      apiToken: "token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await storefront.setDomains(["shop.example.com"]);

    expect(fetchImpl).toHaveBeenCalledWith("http://core:3001/v1/pluginApi.storefront.setDomains", {
      method: "POST",
      headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
      body: JSON.stringify({ domains: ["shop.example.com"] }),
    });
  });

  it("throws with the status when core refuses", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 403 }));
    const storefront = createStorefrontRuntime({
      apiUrl: "http://core:3001",
      apiToken: "token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(storefront.setDomains([])).rejects.toThrow("storefront.setDomains HTTP 403: nope");
  });
});
