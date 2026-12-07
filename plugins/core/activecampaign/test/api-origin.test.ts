import { describe, it, expect } from "vitest";
import { apiOrigin } from "../src/index";

describe("apiOrigin", () => {
  it("accepts the Developer page URL, with or without /api/3", () => {
    expect(apiOrigin("https://Acme.api-us1.com")).toBe("https://acme.api-us1.com");
    expect(apiOrigin(" https://acme.api-us1.com/api/3/ ")).toBe("https://acme.api-us1.com");
    expect(apiOrigin("acme.api-us1.com")).toBe("https://acme.api-us1.com");
  });

  it("accepts a bare account name", () => {
    expect(apiOrigin("acme")).toBe("https://acme.api-us1.com");
  });

  it("refuses the login address and other hosts", () => {
    expect(() => apiOrigin("https://acme.activehosted.com")).toThrow(/Settings → Developer/);
    expect(() => apiOrigin("https://evil.example.com")).toThrow(/not an ActiveCampaign API URL/);
    expect(() => apiOrigin("")).toThrow(/API URL/);
  });
});
