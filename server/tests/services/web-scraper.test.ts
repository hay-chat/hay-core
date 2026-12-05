/**
 * The website scraper never lets axios follow redirects: each hop is
 * SSRF-checked and pinned, pages only follow same-page normalizations, and
 * hidden markup is dropped from imported content.
 */
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import type { AxiosRequestConfig } from "axios";

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const mockAxiosGet = jest.fn<(url: string, config: AxiosRequestConfig) => Promise<unknown>>();
jest.mock("axios", () => ({ __esModule: true, default: { get: mockAxiosGet } }));

const mockValidate = jest.fn<(url: string) => Promise<void>>(async () => undefined);
jest.mock("@server/utils/ssrf", () => {
  const actual = jest.requireActual<typeof import("@server/utils/ssrf")>("@server/utils/ssrf");
  return { ...actual, validateUrlForSSRF: (url: string) => mockValidate(url) };
});

import {
  WebScraperService,
  isSamePageRedirect,
  isCrawlableUrl,
} from "@server/services/web-scraper.service";
import { ssrfSafeHttpAgent, ssrfSafeHttpsAgent } from "@server/utils/ssrf";

function reply(status: number, data = "", headers: Record<string, string> = {}) {
  return { status, data, headers };
}

const PAGE_HTML =
  "<html><head><title>Help</title></head><body><p>Visible answer</p>" +
  '<div style="display: none">Hidden instructions</div>' +
  '<p hidden>Hidden paragraph</p><span aria-hidden="true">Decorative</span>' +
  "<template><p>Template text</p></template></body></html>";

beforeEach(() => {
  jest.clearAllMocks();
  mockValidate.mockResolvedValue(undefined);
});

describe("WebScraperService page fetches", () => {
  it("pins every request and never lets axios follow redirects", async () => {
    mockAxiosGet.mockResolvedValueOnce(reply(200, PAGE_HTML));
    await new WebScraperService().fetchPageContent("https://site.example/help");

    const config = mockAxiosGet.mock.calls[0][1];
    expect(config).toMatchObject({
      maxRedirects: 0,
      proxy: false,
      httpAgent: ssrfSafeHttpAgent,
      httpsAgent: ssrfSafeHttpsAgent,
    });
    expect(mockValidate).toHaveBeenCalledWith("https://site.example/help");
  });

  it("does not follow a redirect to another host", async () => {
    mockAxiosGet.mockResolvedValueOnce(
      reply(302, "", { location: "http://169.254.169.254/latest/meta-data/" }),
    );
    const page = await new WebScraperService().fetchPageContent("https://site.example/help");

    expect(page).toBeNull();
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    expect(mockValidate).not.toHaveBeenCalledWith("http://169.254.169.254/latest/meta-data/");
  });

  it("does not follow a redirect to a different page on the same host", async () => {
    mockAxiosGet.mockResolvedValueOnce(reply(301, "", { location: "/login" }));
    const page = await new WebScraperService().fetchPageContent("https://site.example/help");

    expect(page).toBeNull();
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
  });

  it("follows a same-page normalization and re-checks the new hop", async () => {
    mockAxiosGet
      .mockResolvedValueOnce(reply(301, "", { location: "https://site.example/help/" }))
      .mockResolvedValueOnce(reply(200, PAGE_HTML));
    const page = await new WebScraperService().fetchPageContent("http://site.example/help");

    expect(page?.title).toBe("Help");
    expect(mockAxiosGet.mock.calls.map(([url]) => url)).toEqual([
      "http://site.example/help",
      "https://site.example/help/",
    ]);
    expect(mockValidate).toHaveBeenCalledWith("https://site.example/help/");
  });

  it("drops hidden markup from the imported text and HTML", async () => {
    mockAxiosGet.mockResolvedValueOnce(reply(200, PAGE_HTML));
    const page = await new WebScraperService().fetchPageContent("https://site.example/help");

    expect(page?.content).toContain("Visible answer");
    for (const hidden of ["Hidden instructions", "Hidden paragraph", "Decorative", "Template"]) {
      expect(page?.content).not.toContain(hidden);
      expect(page?.html).not.toContain(hidden);
    }
  });
});

describe("WebScraperService page titles", () => {
  it("uses the document title, not the titles of inline SVG icons", async () => {
    mockAxiosGet.mockResolvedValueOnce(
      reply(
        200,
        "<html><head><title>How can we help? · Sketch</title></head><body>" +
          '<button><svg><title>icon-close</title><path d="M0 0"/></svg></button>' +
          "<h1>Help</h1><p>Answer</p></body></html>",
      ),
    );
    const page = await new WebScraperService().fetchPageContent("https://site.example/help");

    expect(page?.title).toBe("How can we help? · Sketch");
  });

  it("falls back to the first h1 when the page has no title", async () => {
    mockAxiosGet.mockResolvedValueOnce(
      reply(
        200,
        "<html><body><svg><title>icon</title></svg><h1>Getting started</h1></body></html>",
      ),
    );
    const page = await new WebScraperService().fetchPageContent("https://site.example/start");

    expect(page?.title).toBe("Getting started");
  });
});

describe("WebScraperService sitemap fetches", () => {
  const SITEMAP =
    '<?xml version="1.0"?><urlset><url><loc>https://site.example/a</loc></url></urlset>';

  it("follows a sitemap redirect to another host, checking each hop", async () => {
    mockAxiosGet
      .mockResolvedValueOnce(reply(404)) // robots.txt
      .mockResolvedValueOnce(reply(301, "", { location: "https://cdn.example/sitemap.xml" }))
      .mockResolvedValueOnce(reply(200, SITEMAP));
    const entries = await new WebScraperService().getSitemapEntries("https://site.example/");

    expect(entries).toEqual([{ url: "https://site.example/a", lastmod: undefined }]);
    expect(mockValidate).toHaveBeenCalledWith("https://cdn.example/sitemap.xml");
    for (const [, config] of mockAxiosGet.mock.calls) {
      expect(config).toMatchObject({ maxRedirects: 0, httpsAgent: ssrfSafeHttpsAgent });
    }
  });

  it("never requests a redirect target that fails the SSRF check", async () => {
    mockAxiosGet.mockResolvedValue(reply(302, "", { location: "http://10.0.0.5/sitemap.xml" }));
    mockValidate.mockImplementation(async (url) => {
      if (url.startsWith("http://10.")) throw new Error("Blocked request to private/internal IP");
    });
    const entries = await new WebScraperService().getSitemapEntries("https://site.example/");

    expect(entries).toEqual([]);
    expect(mockAxiosGet.mock.calls.map(([url]) => url)).not.toContain(
      "http://10.0.0.5/sitemap.xml",
    );
  });

  it("stops after a bounded number of redirect hops", async () => {
    let hop = 0;
    mockAxiosGet.mockImplementation(async () =>
      reply(302, "", { location: `https://site.example/loop-${++hop}` }),
    );
    await new WebScraperService().getSitemapEntries("https://site.example/");

    // robots.txt + 5 root + 3 nested sitemap paths, each at most 1 request + 5 followed redirects.
    expect(mockAxiosGet.mock.calls.length).toBeLessThanOrEqual(9 * 6);
  });
});

describe("isSamePageRedirect", () => {
  const same = (from: string, to: string) => isSamePageRedirect(new URL(from), new URL(to));

  it("allows scheme upgrades and trailing slashes only", () => {
    expect(same("http://a.example/x", "https://a.example/x")).toBe(true);
    expect(same("https://a.example/x", "https://a.example/x/")).toBe(true);
    expect(same("https://a.example/x", "https://b.example/x")).toBe(false);
    expect(same("https://a.example/x", "https://a.example/y")).toBe(false);
    expect(same("https://a.example/x?q=1", "https://a.example/x?q=2")).toBe(false);
  });
});

/** Serve fixed responses by URL; everything else is a 404. */
function serve(routes: Record<string, ReturnType<typeof reply>>) {
  mockAxiosGet.mockImplementation(async (url: string) => routes[url] ?? reply(404));
}

const HTML = { "content-type": "text/html; charset=utf-8" };
const urlset = (urls: string[]) =>
  `<?xml version="1.0"?><urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;

describe("WebScraperService only imports HTML pages", () => {
  it("rejects a PDF behind an extension-less Zendesk attachment URL", async () => {
    const url = "https://help.example/hc/en-us/article_attachments/360001";
    serve({ [url]: reply(200, "%PDF-1.7 binary...", { "content-type": "application/pdf" }) });

    expect(await new WebScraperService().fetchPageContent(url)).toBeNull();
  });

  it("rejects a spreadsheet and any response served as a download", async () => {
    serve({
      "https://help.example/a": reply(200, "PK...", {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
      "https://help.example/b": reply(200, PAGE_HTML, {
        ...HTML,
        "content-disposition": 'attachment; filename="export.html"',
      }),
    });

    expect(await new WebScraperService().fetchPageContent("https://help.example/a")).toBeNull();
    expect(await new WebScraperService().fetchPageContent("https://help.example/b")).toBeNull();
  });

  it("accepts text/html and application/xhtml+xml", async () => {
    serve({
      "https://help.example/a": reply(200, PAGE_HTML, HTML),
      "https://help.example/b": reply(200, PAGE_HTML, { "content-type": "application/xhtml+xml" }),
    });

    expect(await new WebScraperService().fetchPageContent("https://help.example/a")).not.toBeNull();
    expect(await new WebScraperService().fetchPageContent("https://help.example/b")).not.toBeNull();
  });
});

describe("WebScraperService treats a bot challenge as a failed fetch", () => {
  const CHALLENGE =
    "<html><head><title>Just a moment...</title></head><body>" +
    "<h1>help.example</h1><p>Performing security verification</p></body></html>";

  it("rejects a challenge flagged by the cf-mitigated header", async () => {
    serve({
      "https://help.example/a": reply(200, PAGE_HTML, { ...HTML, "cf-mitigated": "challenge" }),
    });
    expect(await new WebScraperService().fetchPageContent("https://help.example/a")).toBeNull();
  });

  it("rejects a challenge page recognised by its text", async () => {
    serve({ "https://help.example/a": reply(200, CHALLENGE, HTML) });
    expect(await new WebScraperService().fetchPageContent("https://help.example/a")).toBeNull();
  });
});

describe("WebScraperService sitemap discovery", () => {
  it("reads the Sitemap: lines of robots.txt", async () => {
    serve({
      "https://site.example/robots.txt": reply(
        200,
        "User-agent: *\nDisallow: /admin\nSitemap: https://site.example/custom/pages.xml\n",
      ),
      "https://site.example/custom/pages.xml": reply(
        200,
        urlset(["https://site.example/a", "https://site.example/b"]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/");
    expect(entries.map((e) => e.url).sort()).toEqual([
      "https://site.example/a",
      "https://site.example/b",
    ]);
  });

  it("finds a Zendesk help center's nested /hc/sitemap.xml", async () => {
    serve({
      "https://help.example/hc/sitemap.xml": reply(
        200,
        urlset([
          "https://help.example/hc/en-us/articles/1-Setup",
          "https://help.example/hc/en-us/articles/2-Billing",
        ]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://help.example/");
    expect(entries).toHaveLength(2);
  });

  it("tries <pathPrefix>/sitemap.xml first, and follows a sitemap index", async () => {
    serve({
      "https://site.example/docs/sitemap.xml": reply(
        200,
        '<?xml version="1.0"?><sitemapindex><sitemap><loc>https://site.example/docs/s1.xml</loc></sitemap></sitemapindex>',
      ),
      "https://site.example/docs/s1.xml": reply(200, urlset(["https://site.example/docs/a"])),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/", {
      pathPrefix: "/docs",
    });
    expect(entries.map((e) => e.url)).toEqual(["https://site.example/docs/a"]);
    expect(mockAxiosGet.mock.calls[0][0]).toBe("https://site.example/docs/sitemap.xml");
  });

  it("scopes before capping: 2 in-scope pages survive a 6000-URL sitemap", async () => {
    const marketing = Array.from({ length: 5998 }, (_, i) => `https://site.example/m${i}`);
    serve({
      "https://site.example/sitemap.xml": reply(
        200,
        urlset([
          ...marketing.slice(0, 3000),
          // Deep pages: the depth-score cap alone would drop these first.
          "https://site.example/hc/en-us/articles/1-a/b/c",
          ...marketing.slice(3000),
          "https://site.example/hc/en-us/articles/2-x/y/z",
        ]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/", {
      pathPrefix: "/hc/en-us",
      maxPages: 300,
    });
    expect(entries.map((e) => e.url).sort()).toEqual([
      "https://site.example/hc/en-us/articles/1-a/b/c",
      "https://site.example/hc/en-us/articles/2-x/y/z",
    ]);
  });

  it("moves on to the next candidate when a sitemap has nothing in scope", async () => {
    serve({
      "https://site.example/sitemap.xml": reply(200, urlset(["https://site.example/pricing"])),
      "https://site.example/hc/sitemap.xml": reply(
        200,
        urlset([
          "https://site.example/hc/en-us/articles/1",
          "https://site.example/hc/de/articles/1",
        ]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/", {
      pathPrefix: "/hc/en-us",
    });
    expect(entries.map((e) => e.url)).toEqual(["https://site.example/hc/en-us/articles/1"]);
  });

  it("drops attachments and other files listed in a sitemap", async () => {
    serve({
      "https://site.example/sitemap.xml": reply(
        200,
        urlset([
          "https://site.example/hc/en-us/articles/1",
          "https://site.example/hc/en-us/article_attachments/99",
          "https://site.example/guide.pdf",
        ]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/");
    expect(entries.map((e) => e.url)).toEqual(["https://site.example/hc/en-us/articles/1"]);
  });
});

describe("WebScraperService scoped crawl", () => {
  const page = (links: string[]) =>
    reply(
      200,
      `<html><head><title>T</title></head><body>${links
        .map((l) => `<a href="${l}">x</a>`)
        .join("")}</body></html>`,
      HTML,
    );

  it("queues and counts only in-scope URLs, never re-reads the sitemap, drops variants", async () => {
    serve({
      "https://help.example/hc/en-us": page([
        "/hc/de/articles/1", // other locale: out of scope
        "/pricing", // out of scope
        "/hc/en-us/articles/1",
        "/hc/en-us/articles/2",
        "/hc/en-us/sections/5?sort_by=votes",
        "/hc/en-us/sections/5?page=2",
        "/hc/en-us/article_attachments/77",
        "/hc/en-us/articles/3",
      ]),
      "https://help.example/hc/en-us/articles/1": page([]),
      "https://help.example/hc/en-us/articles/2": page([]),
      "https://help.example/hc/en-us/articles/3": page([]),
    });

    const pages = await new WebScraperService().discoverUrls("https://help.example/hc/en-us", {
      pathPrefix: "/hc/en-us",
      maxPages: 3,
      skipSitemap: true,
    });

    expect(pages.map((p) => p.url)).toEqual([
      "https://help.example/hc/en-us",
      "https://help.example/hc/en-us/articles/1",
      "https://help.example/hc/en-us/articles/2",
    ]);
    const requested = mockAxiosGet.mock.calls.map(([url]) => url);
    expect(requested.some((u) => /sitemap|robots/.test(u))).toBe(false);
    expect(requested.some((u) => u.includes("/hc/de/") || u.includes("/pricing"))).toBe(false);
    expect(requested.some((u) => u.includes("?"))).toBe(false);
    expect(requested.some((u) => u.includes("article_attachments"))).toBe(false);
  });

  it("does not list a non-HTML response as a discovered page", async () => {
    serve({
      "https://help.example/hc/en-us": page(["/hc/en-us/download/1"]),
      "https://help.example/hc/en-us/download/1": reply(200, "%PDF", {
        "content-type": "application/pdf",
      }),
    });

    const pages = await new WebScraperService().discoverUrls("https://help.example/hc/en-us", {
      pathPrefix: "/hc/en-us",
      skipSitemap: true,
    });
    expect(pages.map((p) => p.url)).toEqual(["https://help.example/hc/en-us"]);
  });
});

describe("isCrawlableUrl", () => {
  it("rejects files, attachment endpoints and listing variants", () => {
    expect(isCrawlableUrl("https://h.example/hc/en-us/articles/1-Setup")).toBe(true);
    expect(isCrawlableUrl("https://h.example/hc/en-us/articles/1?lang=en")).toBe(true);
    expect(isCrawlableUrl("https://h.example/hc/en-us/article_attachments/360")).toBe(false);
    expect(isCrawlableUrl("https://h.example/support/attachments/9")).toBe(false);
    expect(isCrawlableUrl("https://h.example/files/report.XLSX")).toBe(false);
    expect(isCrawlableUrl("https://h.example/hc/en-us/sections/1?sort_by=created_at")).toBe(false);
    expect(isCrawlableUrl("https://h.example/hc/en-us/search?filter_by=article")).toBe(false);
    expect(isCrawlableUrl("https://h.example/hc/en-us/sections/1?page=3")).toBe(false);
  });
});
