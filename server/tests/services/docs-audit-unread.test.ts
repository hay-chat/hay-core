import { listUnreadPages, MAX_UNREAD_PATHS } from "../../services/docs-audit-unread";
import { documentSourceRepository } from "../../repositories/document-source.repository";

jest.mock("../../repositories/document-source.repository", () => ({
  documentSourceRepository: { findByOrganization: jest.fn() },
}));
jest.mock("../../services/web-scraper.service", () => ({ WebScraperService: jest.fn() }));

const sources = documentSourceRepository.findByOrganization as jest.Mock;
const website = (config: Record<string, unknown>) => ({ pluginId: "core:website", config });
const scraper = (urls: string[]) => ({
  getSitemapEntries: jest.fn(async () => urls.map((url) => ({ url }))),
});

describe("listUnreadPages", () => {
  beforeEach(() => sources.mockReset());

  it("lists the sitemap pages the audit did not read, as paths", async () => {
    sources.mockResolvedValue([
      website({ url: "https://acme.com/docs", pathPrefix: "/docs/", maxPages: 2 }),
    ]);
    const s = scraper([
      "https://acme.com/docs/start",
      "https://www.acme.com/docs/setup/",
      "https://acme.com/docs/billing/invoices",
      "https://acme.com/docs/ai?tab=1",
      "https://acme.com/docs/billing/invoices#top",
    ]);

    const unread = await listUnreadPages(
      "org-1",
      ["https://acme.com/docs/start/", "https://acme.com/docs/setup", null],
      s,
    );

    expect(unread).toEqual({ paths: ["/docs/billing/invoices", "/docs/ai?tab=1"], total: 2 });
    // Not capped at the audit's page limit: that is the whole point.
    expect(s.getSitemapEntries).toHaveBeenCalledWith("https://acme.com/docs", {
      pathPrefix: "/docs",
    });
  });

  it("is null when every listed page was read, or nothing is capped", async () => {
    sources.mockResolvedValue([website({ url: "https://acme.com", maxPages: 300 })]);
    expect(
      await listUnreadPages("org-1", ["https://acme.com/a"], scraper(["https://acme.com/a"])),
    ).toBeNull();

    const s = scraper(["https://acme.com/b"]);
    sources.mockResolvedValue([
      website({ url: "https://acme.com" }),
      { pluginId: "notion", config: { url: "https://acme.com", maxPages: 5 } },
    ]);
    expect(await listUnreadPages("org-1", [], s)).toBeNull();
    expect(s.getSitemapEntries).not.toHaveBeenCalled();
  });

  it("caps the paths but reports the full count", async () => {
    sources.mockResolvedValue([website({ url: "https://acme.com", maxPages: 300 })]);
    const urls = Array.from({ length: MAX_UNREAD_PATHS + 50 }, (_, i) => `https://acme.com/p/${i}`);

    const unread = await listUnreadPages("org-1", [], scraper(urls));

    expect(unread?.paths).toHaveLength(MAX_UNREAD_PATHS);
    expect(unread?.total).toBe(MAX_UNREAD_PATHS + 50);
  });

  it("never fails the audit", async () => {
    sources.mockRejectedValue(new Error("db down"));
    expect(await listUnreadPages("org-1", [], scraper([]))).toBeNull();

    sources.mockResolvedValue([website({ url: "https://acme.com", maxPages: 300 })]);
    const broken = { getSitemapEntries: jest.fn().mockRejectedValue(new Error("ssrf")) };
    expect(await listUnreadPages("org-1", [], broken)).toBeNull();
  });
});
