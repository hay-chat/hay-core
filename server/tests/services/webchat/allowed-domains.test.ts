import { describe, it, expect, jest, beforeEach } from "@jest/globals";

const mockGetOrCreate = jest.fn<(orgId: string) => Promise<{ allowedDomains: string[] }>>();
jest.mock("@server/repositories/webchat-settings.repository", () => ({
  webchatSettingsRepository: { getOrCreate: mockGetOrCreate },
}));
jest.mock("@server/repositories/organization.repository", () => ({ organizationRepository: {} }));
jest.mock("@server/services/storage.service", () => ({ storageService: {} }));
const mockResolveWebsite = jest.fn<(orgId: string) => Promise<string | null>>();
jest.mock("@server/services/site-index.service", () => ({
  siteIndexService: { resolveWebsite: mockResolveWebsite },
}));

const mockFindStorefrontDomains = jest.fn<(orgId: string) => Promise<string[]>>();
jest.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: { findStorefrontDomains: mockFindStorefrontDomains },
}));

import {
  domainsForWebsite,
  webchatSettingsService,
} from "@server/services/webchat/webchat-settings.service";

describe("domainsForWebsite", () => {
  it("covers the site and its subdomains", () => {
    expect(domainsForWebsite("https://www.Shop.example.com/about")).toEqual([
      "shop.example.com",
      "*.shop.example.com",
    ]);
    expect(domainsForWebsite("shop.example.com")).toEqual([
      "shop.example.com",
      "*.shop.example.com",
    ]);
  });

  it("is empty without a usable website", () => {
    expect(domainsForWebsite(null)).toEqual([]);
    expect(domainsForWebsite("not a url")).toEqual([]);
  });
});

describe("isDomainAllowed", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindStorefrontDomains.mockResolvedValue([]);
  });

  it("allows a connected store's address next to the merchant's own list", async () => {
    mockGetOrCreate.mockResolvedValue({ allowedDomains: ["shop.example.com"] });
    mockFindStorefrontDomains.mockResolvedValue(["loja.lojavirtualnuvem.com.br"]);

    expect(
      await webchatSettingsService.isDomainAllowed("org-1", "loja.lojavirtualnuvem.com.br"),
    ).toBe(true);
    expect(await webchatSettingsService.isDomainAllowed("org-1", "shop.example.com")).toBe(true);
    expect(await webchatSettingsService.isDomainAllowed("org-1", "other.example.com")).toBe(false);
  });

  it("refuses when the connected store addresses cannot be read", async () => {
    mockGetOrCreate.mockResolvedValue({ allowedDomains: ["shop.example.com"] });
    mockFindStorefrontDomains.mockRejectedValue(new Error("db down"));

    expect(await webchatSettingsService.isDomainAllowed("org-1", "loja.example.com")).toBe(false);
  });

  it("an empty list allows only the organization's website", async () => {
    mockGetOrCreate.mockResolvedValue({ allowedDomains: [] });
    mockResolveWebsite.mockResolvedValue("https://shop.example.com");

    expect(await webchatSettingsService.isDomainAllowed("o", "shop.example.com")).toBe(true);
    expect(await webchatSettingsService.isDomainAllowed("o", "evil.test")).toBe(false);
  });

  it("an empty list with no website allows nothing", async () => {
    mockGetOrCreate.mockResolvedValue({ allowedDomains: [] });
    mockResolveWebsite.mockResolvedValue(null);

    expect(await webchatSettingsService.isDomainAllowed("o", "shop.example.com")).toBe(false);
  });

  it("a stored list decides on its own", async () => {
    mockGetOrCreate.mockResolvedValue({ allowedDomains: ["*"] });

    expect(await webchatSettingsService.isDomainAllowed("o", "anything.test")).toBe(true);
    expect(mockResolveWebsite).not.toHaveBeenCalled();
  });
});
