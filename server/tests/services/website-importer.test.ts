import { describe, it, expect, beforeEach, jest } from "@jest/globals";

/**
 * Unit tests for the built-in WebsiteImporter. All I/O collaborators
 * (web scraper, parse worker, headless browser, SSRF guard) are mocked so
 * these tests exercise only the importer's own logic: cursor pagination,
 * lastmod -> externalUpdatedAt mapping, sitemap-first vs crawl fallback, and
 * listChanges freshness filtering.
 */

// --- Mocks for the importer's collaborators -------------------------------

const mockGetSitemapEntries = jest.fn();
const mockFetchPageContent = jest.fn();
const mockDiscoverUrls = jest.fn();
const mockResolveSite = jest.fn();

jest.mock("@server/services/web-scraper.service", () => ({
  WebScraperService: jest.fn().mockImplementation(() => ({
    getSitemapEntries: mockGetSitemapEntries,
    fetchPageContent: mockFetchPageContent,
    discoverUrls: mockDiscoverUrls,
    resolveSite: mockResolveSite,
  })),
}));

const mockProcess = jest.fn();
// HTML parsing runs in the parse worker thread.
jest.mock("@server/processors/run-worker", () => ({
  runWorker: (_entry: string, data: { bytes: Uint8Array; fileName?: string }) =>
    mockProcess(Buffer.from(data.bytes), data.fileName),
}));

const mockRenderPage = jest.fn();
jest.mock("@server/services/headless-browser.service", () => ({
  headlessBrowserService: { renderPage: mockRenderPage },
}));

const mockIsExtractionPoor = jest.fn();
jest.mock("@server/utils/extraction-quality", () => ({
  isExtractionPoor: (...args: unknown[]) => mockIsExtractionPoor(...args),
}));

const mockValidateUrlForSSRF = jest.fn();
jest.mock("@server/utils/ssrf", () => ({
  validateUrlForSSRF: (...args: unknown[]) => mockValidateUrlForSSRF(...args),
}));

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
}));

import {
  WebsiteImporter,
  MAX_PAGE_MARKDOWN_CHARS,
  clearWebsiteEnumerationCache,
} from "@server/services/importers/website-importer";
import type { DocumentSource } from "@server/entities/document-source.entity";

function makeSource(url = "https://docs.example.com"): DocumentSource {
  return {
    id: "src-1",
    organizationId: "org-1",
    config: { url },
    externalRootId: url,
  } as unknown as DocumentSource;
}

beforeEach(() => {
  jest.clearAllMocks();
  clearWebsiteEnumerationCache();
  mockValidateUrlForSSRF.mockResolvedValue(undefined);
  mockIsExtractionPoor.mockReturnValue(false);
  mockResolveSite.mockImplementation(
    async (url: unknown, pathPrefix: unknown, startUrl: unknown) => ({
      url,
      pathPrefix,
      startUrl,
      moved: false,
    }),
  );
});

describe("WebsiteImporter follows the address the source was added with", () => {
  it("reads the sitemap of where the address leads, with the scope moved along", async () => {
    mockResolveSite.mockResolvedValue({
      url: "https://example.com/docs",
      pathPrefix: "/docs",
      moved: true,
    });
    mockGetSitemapEntries.mockResolvedValue([
      { url: "https://example.com/docs/a" },
      { url: "https://example.com/pricing" },
    ]);

    const result = await new WebsiteImporter(makeSource()).discover({ cursor: undefined });

    expect(mockResolveSite).toHaveBeenCalledWith("https://docs.example.com", undefined, undefined);
    expect(mockGetSitemapEntries).toHaveBeenCalledWith("https://example.com/docs", {
      pathPrefix: "/docs",
      maxPages: undefined,
    });
    expect(result.pages.map((p) => p.externalId)).toEqual(["https://example.com/docs/a"]);
  });

  it("also crawls from the stored start page, unless the site moved", async () => {
    const source = {
      ...makeSource("https://shop.example"),
      config: {
        url: "https://shop.example",
        pathPrefix: "/pages",
        startUrl: "https://shop.example/pages/help",
      },
    } as unknown as DocumentSource;
    mockGetSitemapEntries.mockResolvedValue([]);
    mockDiscoverUrls.mockResolvedValue([{ url: "https://shop.example/pages/help", title: "Help" }]);

    await new WebsiteImporter(source).discover({ cursor: undefined });
    expect(mockDiscoverUrls).toHaveBeenCalledWith("https://shop.example/pages", {
      maxPages: undefined,
      pathPrefix: "/pages",
      skipSitemap: true,
      alsoStartAt: ["https://shop.example/pages/help"],
    });

    clearWebsiteEnumerationCache();
    mockDiscoverUrls.mockClear();
    mockResolveSite.mockResolvedValue({
      url: "https://new.example/help",
      pathPrefix: "/help",
      moved: true,
    });
    await new WebsiteImporter(source).discover({ cursor: undefined });
    expect(mockDiscoverUrls).toHaveBeenCalledWith("https://new.example/help", {
      maxPages: undefined,
      pathPrefix: "/help",
      skipSitemap: true,
      alsoStartAt: undefined,
    });
  });
});

describe("WebsiteImporter.discover", () => {
  it("paginates sitemap entries with an offset cursor and maps lastmod to externalUpdatedAt", async () => {
    const entries = Array.from({ length: 25 }, (_, i) => ({
      url: `https://docs.example.com/page-${i}`,
      lastmod: "2026-01-15T10:00:00.000Z",
    }));
    mockGetSitemapEntries.mockResolvedValue(entries);

    const importer = new WebsiteImporter(makeSource());

    const first = await importer.discover({ cursor: undefined });
    expect(first.pages).toHaveLength(20);
    expect(first.nextCursor).toBe("20");
    expect(first.total).toBe(25); // full enumeration count, for "X of Y" progress
    expect(first.pages[0]).toMatchObject({
      externalId: "https://docs.example.com/page-0",
      externalUrl: "https://docs.example.com/page-0",
      externalUpdatedAt: "2026-01-15T10:00:00.000Z",
    });

    const second = await importer.discover({ cursor: first.nextCursor });
    expect(second.pages).toHaveLength(5);
    expect(second.nextCursor).toBeUndefined();

    // Enumeration is cached for the importer's lifetime: the sitemap is fetched once.
    expect(mockGetSitemapEntries).toHaveBeenCalledTimes(1);
  });

  it("falls back to a bounded crawl when no sitemap is present", async () => {
    mockGetSitemapEntries.mockResolvedValue([]);
    mockDiscoverUrls.mockResolvedValue([
      { url: "https://docs.example.com/a", title: "A" },
      { url: "https://docs.example.com/b", title: "B" },
    ]);

    const importer = new WebsiteImporter(makeSource());
    const result = await importer.discover({ cursor: undefined });

    expect(mockDiscoverUrls).toHaveBeenCalledWith("https://docs.example.com", {
      maxPages: undefined,
      pathPrefix: undefined,
      skipSitemap: true,
    });
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]).toMatchObject({ externalId: "https://docs.example.com/a", title: "A" });
    // No lastmod available from a crawl, so externalUpdatedAt is a valid ISO timestamp.
    expect(() => new Date(result.pages[0].externalUpdatedAt).toISOString()).not.toThrow();
  });
});

describe("WebsiteImporter scope", () => {
  const scoped = (config: Record<string, unknown>) =>
    new WebsiteImporter({
      ...makeSource("https://example.com"),
      config: { url: "https://example.com", ...config },
    } as unknown as DocumentSource);

  it("keeps only sitemap pages under pathPrefix", async () => {
    mockGetSitemapEntries.mockResolvedValue([
      { url: "https://example.com/" },
      { url: "https://example.com/docs" },
      { url: "https://example.com/docs/setup" },
      { url: "https://example.com/docsearch" },
      { url: "https://example.com/pricing" },
    ]);

    const result = await scoped({ pathPrefix: "/docs" }).discover({});

    // The scraper is asked to scope before it caps.
    expect(mockGetSitemapEntries).toHaveBeenCalledWith("https://example.com", {
      pathPrefix: "/docs",
      maxPages: undefined,
    });
    expect(result.pages.map((p) => p.externalId)).toEqual([
      "https://example.com/docs",
      "https://example.com/docs/setup",
    ]);
    expect(result.total).toBe(2);
  });

  it("crawls from the prefix when the sitemap has nothing under it", async () => {
    mockGetSitemapEntries.mockResolvedValue([{ url: "https://example.com/pricing" }]);
    mockDiscoverUrls.mockResolvedValue([
      { url: "https://example.com/docs/a", title: "A" },
      { url: "https://example.com/blog/b", title: "B" },
    ]);

    const result = await scoped({ pathPrefix: "/docs" }).discover({});

    // Scoped crawl, and it must not re-read the sitemap that just came back empty in scope.
    expect(mockDiscoverUrls).toHaveBeenCalledWith("https://example.com/docs", {
      maxPages: undefined,
      pathPrefix: "/docs",
      skipSitemap: true,
    });
    expect(result.pages.map((p) => p.externalId)).toEqual(["https://example.com/docs/a"]);
  });

  it("caps at maxPages, keeping the sitemap order, and drops duplicate URLs", async () => {
    mockGetSitemapEntries.mockResolvedValue([
      { url: "https://example.com/a" },
      { url: "https://example.com/a" },
      { url: "https://example.com/b" },
      { url: "https://example.com/c" },
    ]);

    const result = await scoped({ maxPages: 2 }).discover({});

    expect(result.pages.map((p) => p.externalId)).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
    expect(result.total).toBe(2);
    expect(result.nextCursor).toBeUndefined();
  });
});

describe("WebsiteImporter.fetchPage", () => {
  it("converts HTML to markdown and derives externalUpdatedAt from the Last-Modified header", async () => {
    mockFetchPageContent.mockResolvedValue({
      url: "https://docs.example.com/page-1",
      title: "Page One",
      html: "<html><body><h1>Hi</h1></body></html>",
      lastModified: "Wed, 15 Jan 2026 10:00:00 GMT",
    });
    mockProcess.mockResolvedValue({ content: "# Hi", metadata: {} });

    const importer = new WebsiteImporter(makeSource());
    const fetched = await importer.fetchPage({
      externalId: "https://docs.example.com/page-1",
    });

    expect(mockValidateUrlForSSRF).toHaveBeenCalledWith("https://docs.example.com/page-1");
    expect(fetched.markdown).toBe("# Hi");
    expect(fetched.title).toBe("Page One");
    expect(fetched.externalUpdatedAt).toBe(new Date("Wed, 15 Jan 2026 10:00:00 GMT").toISOString());
    expect(mockRenderPage).not.toHaveBeenCalled();
    // Extraction goes through the parse worker, not the main thread.
    expect(mockProcess).toHaveBeenCalledWith(expect.any(Buffer), "Page One");
  });

  it("re-renders with the headless browser when static extraction is poor", async () => {
    mockFetchPageContent.mockResolvedValue({
      url: "https://docs.example.com/spa",
      title: "SPA",
      html: "<html><body></body></html>",
    });
    // First extraction poor, second (rendered) good.
    mockIsExtractionPoor.mockReturnValueOnce(true).mockReturnValueOnce(false);
    mockProcess
      .mockResolvedValueOnce({ content: "", metadata: {} })
      .mockResolvedValueOnce({ content: "# Rendered", metadata: {} });
    mockRenderPage.mockResolvedValue("<html><body><h1>Rendered</h1></body></html>");

    const importer = new WebsiteImporter(makeSource());
    const fetched = await importer.fetchPage({
      externalId: "https://docs.example.com/spa",
    });

    expect(mockRenderPage).toHaveBeenCalledWith("https://docs.example.com/spa");
    expect(fetched.markdown).toBe("# Rendered");
  });
});

describe("WebsiteImporter.fetchPage limits", () => {
  it("imports a text document as it is, without HTML extraction", async () => {
    mockFetchPageContent.mockResolvedValue({
      url: "u",
      title: "Acme docs",
      content: "# Acme docs\n\nReset a password from Settings.",
      html: "",
      format: "text",
    });

    const fetched = await new WebsiteImporter(makeSource()).fetchPage({
      externalId: "https://docs.example.com/llms.txt",
    });
    expect(fetched.markdown).toBe("# Acme docs\n\nReset a password from Settings.");
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it("truncates a page's markdown at MAX_PAGE_MARKDOWN_CHARS", async () => {
    mockFetchPageContent.mockResolvedValue({ url: "u", title: "Big", html: "<p>x</p>" });
    mockProcess.mockResolvedValue({
      content: "x".repeat(MAX_PAGE_MARKDOWN_CHARS * 3),
      metadata: {},
    });

    const fetched = await new WebsiteImporter(makeSource()).fetchPage({
      externalId: "https://docs.example.com/big",
    });
    expect(fetched.markdown).toHaveLength(MAX_PAGE_MARKDOWN_CHARS);
  });

  it("keeps the static extraction when the headless render is a bot challenge", async () => {
    mockFetchPageContent.mockResolvedValue({ url: "u", title: "T", html: "<p>short</p>" });
    mockIsExtractionPoor.mockReturnValue(true);
    mockProcess.mockResolvedValue({ content: "short", metadata: {} });
    mockRenderPage.mockResolvedValue(
      "<html><head><title>Just a moment...</title></head><body>Performing security verification</body></html>",
    );

    const fetched = await new WebsiteImporter(makeSource()).fetchPage({
      externalId: "https://docs.example.com/p",
    });
    expect(fetched.markdown).toBe("short");
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });
});

describe("WebsiteImporter.listChanges", () => {
  it("returns only entries modified after `since`, plus entries with no lastmod", async () => {
    mockGetSitemapEntries.mockResolvedValue([
      { url: "https://docs.example.com/old", lastmod: "2026-01-01T00:00:00.000Z" },
      { url: "https://docs.example.com/new", lastmod: "2026-02-01T00:00:00.000Z" },
      { url: "https://docs.example.com/unknown" }, // no lastmod -> always considered changed
    ]);

    const importer = new WebsiteImporter(makeSource());
    const result = await importer.listChanges({
      since: "2026-01-15T00:00:00.000Z",
    });

    const ids = result.changes.map((c) => c.externalId);
    expect(ids).toContain("https://docs.example.com/new");
    expect(ids).toContain("https://docs.example.com/unknown");
    expect(ids).not.toContain("https://docs.example.com/old");
    expect(result.changes.every((c) => c.op === "upsert")).toBe(true);
  });
});

describe("WebsiteImporter enumeration across runs", () => {
  const crawled = Array.from({ length: 30 }, (_, i) => ({
    url: `https://docs.example.com/p${i}`,
    title: `P${i}`,
  }));

  it("a run resuming from a cursor reuses the previous run's crawl", async () => {
    mockGetSitemapEntries.mockResolvedValue([]);
    mockDiscoverUrls.mockResolvedValue(crawled);

    const first = await new WebsiteImporter(makeSource()).discover({ cursor: undefined });
    expect(first.nextCursor).toBe("20");

    // A new run (new importer) resumes from the cursor: no second crawl, same list.
    const second = await new WebsiteImporter(makeSource()).discover({ cursor: first.nextCursor });
    expect(second.pages.map((p) => p.externalId)).toEqual(crawled.slice(20).map((p) => p.url));
    expect(mockDiscoverUrls).toHaveBeenCalledTimes(1);
  });

  it("a run starting from the beginning enumerates afresh", async () => {
    mockGetSitemapEntries.mockResolvedValue([]);
    mockDiscoverUrls.mockResolvedValue(crawled);

    await new WebsiteImporter(makeSource()).discover({ cursor: undefined });
    await new WebsiteImporter(makeSource()).discover({ cursor: undefined });
    expect(mockDiscoverUrls).toHaveBeenCalledTimes(2);
  });

  it("does not reuse an enumeration made under a different scope", async () => {
    mockGetSitemapEntries.mockResolvedValue([]);
    mockDiscoverUrls.mockResolvedValue(crawled);

    await new WebsiteImporter(makeSource()).discover({ cursor: undefined });
    const rescoped = {
      ...makeSource(),
      config: { url: "https://docs.example.com", maxPages: 10 },
    } as unknown as DocumentSource;
    await new WebsiteImporter(rescoped).discover({ cursor: "20" });
    expect(mockDiscoverUrls).toHaveBeenCalledTimes(2);
  });

  it("stops the crawl at the source's maxPages", async () => {
    mockGetSitemapEntries.mockResolvedValue([]);
    mockDiscoverUrls.mockResolvedValue(crawled.slice(0, 5));
    const capped = {
      ...makeSource(),
      config: { url: "https://docs.example.com", maxPages: 5 },
    } as unknown as DocumentSource;

    await new WebsiteImporter(capped).discover({ cursor: undefined });
    expect(mockDiscoverUrls).toHaveBeenCalledWith("https://docs.example.com", {
      maxPages: 5,
      pathPrefix: undefined,
      skipSitemap: true,
    });
  });
});
