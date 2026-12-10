/**
 * The website scraper never lets axios follow redirects: each hop is
 * SSRF-checked and pinned, pages only follow same-page normalizations, and
 * hidden markup is dropped from imported content.
 */
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import type { AxiosRequestConfig } from "axios";

const mockWarn = jest.fn();
jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
  }),
}));

const mockAxiosGet = jest.fn<(url: string, config: AxiosRequestConfig) => Promise<unknown>>();
jest.mock("axios", () => ({ __esModule: true, default: { get: mockAxiosGet } }));
const mockRenderPage = jest.fn<(url: string) => Promise<string>>();
jest.mock("@server/services/headless-browser.service", () => ({
  headlessBrowserService: { renderPage: mockRenderPage },
}));

const mockValidate = jest.fn<(url: string) => Promise<void>>(async () => undefined);
jest.mock("@server/utils/ssrf", () => {
  const actual = jest.requireActual<typeof import("@server/utils/ssrf")>("@server/utils/ssrf");
  return { ...actual, validateUrlForSSRF: (url: string) => mockValidate(url) };
});

import {
  WebScraperService,
  isSamePageRedirect,
  isSiblingHost,
  isCrawlableUrl,
  isImportableUrl,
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

    // robots.txt + 5 root + 3 nested sitemap paths + the moved-site check, each at most
    // 1 request + 5 followed redirects.
    expect(mockAxiosGet.mock.calls.length).toBeLessThanOrEqual(10 * 6);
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

  it("accepts plain-text and markdown documents as they are", async () => {
    serve({
      "https://help.example/llms.txt": reply(200, "# Acme docs\n\nHow to reset a password.", {
        "content-type": "text/plain; charset=utf-8",
      }),
      "https://help.example/guide": reply(200, "Intro\n\n## Setup\nSteps.", {
        "content-type": "text/markdown",
      }),
    });

    const llms = await new WebScraperService().fetchPageContent("https://help.example/llms.txt");
    expect(llms).toMatchObject({ format: "text", title: "Acme docs" });
    expect(llms?.content).toContain("How to reset a password.");
    const guide = await new WebScraperService().fetchPageContent("https://help.example/guide");
    expect(guide).toMatchObject({ format: "text", title: "Setup" });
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

  it("does not mistake an article about captchas for a challenge", async () => {
    const article =
      "<html><head><title>Why we ask you to verify you are human</title></head><body>" +
      "<p>Performing security verification protects your account. Enable JavaScript and " +
      "cookies to continue if you see the check.</p></body></html>";
    serve({ "https://help.example/a": reply(200, article, HTML) });
    expect(await new WebScraperService().fetchPageContent("https://help.example/a")).not.toBeNull();
  });

  it("rejects a challenge page recognised by its title", async () => {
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

  it("reads <pathPrefix>/sitemap.xml when the root sitemap has nothing in scope, following an index", async () => {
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
    // The root paths are still tried first, as before.
    expect(mockAxiosGet.mock.calls[0][0]).toBe("https://site.example/sitemap.xml");
  });

  describe("WordPress media sitemaps", () => {
    const index = (subs: string[]) =>
      `<?xml version="1.0"?><sitemapindex>${subs
        .map((s) => `<sitemap><loc>${s}</loc></sitemap>`)
        .join("")}</sitemapindex>`;
    const attachmentPages = [
      "https://site.example/?attachment_id=7449",
      "https://site.example/logo-copy-2/",
      "https://site.example/a-post/header-2/",
    ];

    it("leaves attachment and image sitemaps out when the index has page sitemaps", async () => {
      serve({
        "https://site.example/sitemap.xml": reply(
          200,
          index([
            "https://site.example/attachment-sitemap.xml",
            "https://site.example/image-sitemap-index-1.xml",
            "https://site.example/page-sitemap.xml",
            "https://site.example/video-sitemap.xml",
          ]),
        ),
        "https://site.example/attachment-sitemap.xml": reply(200, urlset(attachmentPages)),
        "https://site.example/image-sitemap-index-1.xml": reply(
          200,
          index(["https://site.example/image-sitemap-1.xml"]),
        ),
        "https://site.example/image-sitemap-1.xml": reply(200, urlset(attachmentPages)),
        "https://site.example/page-sitemap.xml": reply(
          200,
          urlset(["https://site.example/pricing/", "https://site.example/faq/"]),
        ),
        "https://site.example/video-sitemap.xml": reply(
          200,
          urlset(["https://site.example/video/demo/"]),
        ),
      });

      const entries = await new WebScraperService().getSitemapEntries("https://site.example/");
      expect(entries.map((e) => e.url).sort()).toEqual([
        "https://site.example/faq/",
        "https://site.example/pricing/",
        "https://site.example/video/demo/",
      ]);
      const fetched = mockAxiosGet.mock.calls.map((call) => call[0]);
      expect(fetched).not.toContain("https://site.example/attachment-sitemap.xml");
      expect(fetched).not.toContain("https://site.example/image-sitemap-index-1.xml");
    });

    it("still reads a media sitemap when it is all the index has, minus ?attachment_id= pages", async () => {
      serve({
        "https://site.example/sitemap.xml": reply(
          200,
          index(["https://site.example/image-sitemap-1.xml"]),
        ),
        "https://site.example/image-sitemap-1.xml": reply(200, urlset(attachmentPages)),
      });

      const entries = await new WebScraperService().getSitemapEntries("https://site.example/");
      expect(entries.map((e) => e.url).sort()).toEqual([
        "https://site.example/a-post/header-2/",
        "https://site.example/logo-copy-2/",
      ]);
    });
  });

  it("prefers the root sitemap over a partial one declared in robots.txt", async () => {
    serve({
      "https://site.example/robots.txt": reply(
        200,
        "Sitemap: https://site.example/blog-sitemap.xml",
      ),
      "https://site.example/blog-sitemap.xml": reply(200, urlset(["https://site.example/blog/1"])),
      "https://site.example/sitemap.xml": reply(
        200,
        urlset([
          "https://site.example/blog/1",
          "https://site.example/help/a",
          "https://site.example/help/b",
        ]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/");
    expect(entries).toHaveLength(3);
    expect(mockAxiosGet.mock.calls.map(([url]) => url)).not.toContain(
      "https://site.example/robots.txt",
    );
  });

  it("merges robots.txt sitemaps with the help-center paths instead of stopping at the first", async () => {
    serve({
      "https://site.example/robots.txt": reply(
        200,
        "Sitemap: https://site.example/blog-sitemap.xml",
      ),
      "https://site.example/blog-sitemap.xml": reply(200, urlset(["https://site.example/blog/1"])),
      "https://site.example/hc/sitemap.xml": reply(
        200,
        urlset([
          "https://site.example/hc/en-us/articles/1",
          "https://site.example/hc/en-us/articles/2",
        ]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/");
    expect(entries.map((e) => e.url).sort()).toEqual([
      "https://site.example/blog/1",
      "https://site.example/hc/en-us/articles/1",
      "https://site.example/hc/en-us/articles/2",
    ]);
  });

  it("keeps a listing page out of the sitemap set but keeps a ?page= route", async () => {
    serve({
      "https://site.example/sitemap.xml": reply(
        200,
        urlset([
          "https://site.example/index.php?page=faq",
          "https://site.example/blog?page=2",
          "https://site.example/blog?sort_by=date",
        ]),
      ),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://site.example/");
    expect(entries.map((e) => e.url)).toEqual(["https://site.example/index.php?page=faq"]);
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
    expect(requested.some((u) => u.includes("sort_by"))).toBe(false);
    expect(requested.some((u) => u.includes("article_attachments"))).toBe(false);
  });

  it("follows ?page=2 listings to find articles, without importing the listing itself", async () => {
    serve({
      "https://help.example/hc/en-us": page(["/hc/en-us/articles/1", "/hc/en-us/sections?page=2"]),
      "https://help.example/hc/en-us/articles/1": page([]),
      "https://help.example/hc/en-us/sections?page=2": page(["/hc/en-us/articles/2"]),
      "https://help.example/hc/en-us/articles/2": page([]),
    });

    const pages = await new WebScraperService().discoverUrls("https://help.example/hc/en-us", {
      pathPrefix: "/hc/en-us",
      skipSitemap: true,
    });

    expect(pages.map((p) => p.url)).toEqual([
      "https://help.example/hc/en-us",
      "https://help.example/hc/en-us/articles/1",
      "https://help.example/hc/en-us/articles/2",
    ]);
  });

  it("starts from where the start page redirects to on the same site", async () => {
    serve({
      "https://help.example/": reply(302, "", { location: "/en/" }),
      "https://help.example/en/": page(["/en/articles/1", "/en/articles/moved"]),
      "https://help.example/en/articles/1": page([]),
      // Only the start page's redirect is followed.
      "https://help.example/en/articles/moved": reply(301, "", { location: "/en/other" }),
      "https://help.example/en/other": page([]),
    });

    const pages = await new WebScraperService().discoverUrls("https://help.example/", {
      skipSitemap: true,
    });
    expect(pages.map((p) => p.url)).toEqual([
      "https://help.example/en/",
      "https://help.example/en/articles/1",
    ]);
  });

  it.each([
    ["another host", "https://evil.example/en/"],
    ["a login page", "/docs/login"],
    ["a page out of scope", "/marketing"],
  ])("does not follow the start page's redirect to %s", async (_name, location) => {
    serve({ "https://help.example/docs": reply(302, "", { location }) });

    const pages = await new WebScraperService().discoverUrls("https://help.example/docs", {
      pathPrefix: "/docs",
      skipSitemap: true,
    });
    expect(pages).toEqual([]);
    expect(mockAxiosGet.mock.calls.map(([url]) => url)).toEqual(["https://help.example/docs"]);
  });

  it("imports a ?page= route like index.php?page=faq", async () => {
    serve({
      "https://php.example/": page(["/index.php?page=faq", "/index.php?page=contact"]),
      "https://php.example/index.php?page=faq": page([]),
      "https://php.example/index.php?page=contact": page([]),
    });

    const pages = await new WebScraperService().discoverUrls("https://php.example/", {
      skipSitemap: true,
    });
    expect(pages.map((p) => p.url)).toEqual([
      "https://php.example/",
      "https://php.example/index.php?page=faq",
      "https://php.example/index.php?page=contact",
    ]);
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

describe("WebScraperService follows a site that moved to a sibling host", () => {
  const moved = (to: string) => reply(301, "", { location: to });
  const link = (href: string) =>
    reply(
      200,
      `<html><head><title>T</title></head><body><a href="${href}">x</a></body></html>`,
      HTML,
    );

  it("reads the new host's sitemap when the old host redirects to it", async () => {
    const sitemap = urlset(["https://docs.example.com/a", "https://docs.example.com/b"]);
    serve({
      // The old host serves the new host's sitemap: every entry is off-site.
      "https://help.example.com/sitemap.xml": reply(200, sitemap),
      "https://help.example.com": moved("https://docs.example.com/"),
      "https://docs.example.com/": link("/a"),
      "https://docs.example.com/sitemap.xml": reply(200, sitemap),
    });

    const entries = await new WebScraperService().getSitemapEntries("https://help.example.com");

    expect(entries.map((e) => e.url)).toEqual([
      "https://docs.example.com/a",
      "https://docs.example.com/b",
    ]);
  });

  it("crawls the new host when there is no sitemap", async () => {
    serve({
      "https://help.example.com": moved("https://docs.example.com/"),
      "https://docs.example.com/": link("/a"),
      "https://docs.example.com/a": link("/"),
    });

    const pages = await new WebScraperService().discoverUrls("https://help.example.com", {
      skipSitemap: true,
    });

    expect(pages.map((p) => p.url)).toEqual([
      "https://docs.example.com/",
      "https://docs.example.com/a",
    ]);
  });

  it("does not follow a redirect to an unrelated host", async () => {
    serve({
      "https://help.example.com": moved("https://login.other.com/"),
      "https://login.other.com/": link("/a"),
      "https://login.other.com/a": link("/"),
    });

    const scraper = new WebScraperService();
    expect(await scraper.getSitemapEntries("https://help.example.com")).toEqual([]);
    expect(await scraper.discoverUrls("https://help.example.com", { skipSitemap: true })).toEqual(
      [],
    );
    const fetchedHosts = mockAxiosGet.mock.calls.map((call) => new URL(call[0] as string).hostname);
    expect(fetchedHosts).not.toContain("login.other.com");
    // The empty crawl says why: a help center that moved off-site is a list problem, not a block.
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        firstSkip: {
          url: "https://help.example.com",
          reason: "redirect not followed",
          status: 301,
          location: "https://login.other.com/",
        },
      }),
      expect.stringContaining("no pages found"),
    );
  });

  it("says why a crawl came back empty when the page is not HTML", async () => {
    serve({
      "https://help.example.com": reply(200, "%PDF-1.7", { "content-type": "application/pdf" }),
    });

    const pages = await new WebScraperService().discoverUrls("https://help.example.com", {
      skipSitemap: true,
    });

    expect(pages).toEqual([]);
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        firstSkip: { url: "https://help.example.com", reason: "not HTML or text", status: 200 },
      }),
      expect.stringContaining("no pages found"),
    );
  });

  it("knows sibling hosts from unrelated ones", () => {
    expect(isSiblingHost("help.acme.com", "docs.acme.com")).toBe(true);
    expect(isSiblingHost("acme.com", "www.acme.com")).toBe(true);
    expect(isSiblingHost("www.acme.com", "acme.com")).toBe(true);
    expect(isSiblingHost("help.acme.co.uk", "docs.acme.co.uk")).toBe(true);
    expect(isSiblingHost("help.acme.com", "help.other.com")).toBe(false);
    expect(isSiblingHost("acme.co.uk", "other.co.uk")).toBe(false);
    expect(isSiblingHost("acme.com.br", "other.com.br")).toBe(false);
    expect(isSiblingHost("acme.com", "other.com")).toBe(false);
    expect(isSiblingHost("10.0.0.1", "11.0.0.1")).toBe(false);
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
    // Pagination is followed (crawlable) but never imported.
    expect(isCrawlableUrl("https://h.example/hc/en-us/sections/1?page=3")).toBe(true);
    expect(isImportableUrl("https://h.example/hc/en-us/sections/1?page=3")).toBe(false);
    expect(isImportableUrl("https://h.example/index.php?page=faq")).toBe(true);
  });
});

describe("WebScraperService.resolveSite follows the address a site was added with", () => {
  const moved = (to: string) => reply(301, "", { location: to });
  const page = reply(200, "<html><head><title>T</title></head><body>hi</body></html>", HTML);
  const resolve = (url: string, pathPrefix?: string) =>
    new WebScraperService().resolveSite(url, pathPrefix);

  it("leaves a site that answers where it is alone", async () => {
    serve({ "https://docs.example.com": page });
    expect(await resolve("https://docs.example.com")).toEqual({
      url: "https://docs.example.com",
      pathPrefix: undefined,
      startUrl: undefined,
      moved: false,
    });
  });

  it("scopes to the path when a docs host moved under the main site", async () => {
    serve({
      "https://docs.example.com": moved("https://example.com/docs"),
      "https://example.com/docs": page,
    });
    expect(await resolve("https://docs.example.com")).toEqual({
      url: "https://example.com/docs",
      pathPrefix: "/docs",
      moved: true,
    });
  });

  it("follows a help center to a different domain", async () => {
    serve({
      "https://help.oldname.com": moved("https://help.newname.com/en/"),
      "https://help.newname.com/en/": page,
    });
    expect(await resolve("https://help.oldname.com")).toEqual({
      url: "https://help.newname.com/en",
      pathPrefix: "/en",
      moved: true,
    });
  });

  it("moves the scope when the section was renamed on the same site", async () => {
    serve({
      "https://example.com/customer-support": moved(
        "https://www.example.com/why/customer-support/",
      ),
      "https://www.example.com/why/customer-support/": page,
    });
    expect(await resolve("https://example.com", "/customer-support")).toEqual({
      url: "https://www.example.com/why/customer-support",
      pathPrefix: "/why/customer-support",
      moved: true,
    });
  });

  it("keeps the whole site when its home page only sends visitors to a locale", async () => {
    serve({
      "https://example.com": moved("https://example.com/en/"),
      "https://example.com/en/": page,
    });
    expect((await resolve("https://example.com")).moved).toBe(false);
  });

  it("keeps the whole site when it moved between its bare and www host", async () => {
    serve({
      "https://example.com": moved("https://www.example.com/home"),
      "https://www.example.com/home": page,
    });
    expect(await resolve("https://example.com")).toEqual({
      url: "https://www.example.com",
      pathPrefix: undefined,
      moved: true,
    });
  });

  it("keeps the scope when its root redirects to a page inside it", async () => {
    serve({
      "https://example.com/docs": moved("https://example.com/docs/intro"),
      "https://example.com/docs/intro": page,
    });
    expect((await resolve("https://example.com", "/docs")).moved).toBe(false);
  });

  it("moves the scope to the start page's new folder when the scope's root is gone", async () => {
    serve({
      "https://example.com/help/en/articles": reply(404, "nope", HTML),
      "https://example.com/help/en/articles/11-earn": moved(
        "https://example.com/help/articles/11-earn",
      ),
      "https://example.com/help/articles/11-earn": page,
      "https://example.com/pages/faq": moved("https://example.com/blog/posts/how-to-measure/"),
      "https://example.com/pages": reply(404, "nope", HTML),
      "https://example.com/blog/posts/how-to-measure/": page,
    });
    expect(
      await new WebScraperService().resolveSite(
        "https://example.com",
        "/help/en/articles",
        "https://example.com/help/en/articles/11-earn",
      ),
    ).toEqual({
      url: "https://example.com/help/articles",
      pathPrefix: "/help/articles",
      startUrl: "https://example.com/help/articles/11-earn",
      moved: true,
    });
    // A retired page redirected to something else is not a renamed section.
    const retired = await new WebScraperService().resolveSite(
      "https://example.com",
      "/pages",
      "https://example.com/pages/faq",
    );
    expect(retired.moved).toBe(false);
  });

  it("does not treat a sign-in redirect or an error as a move", async () => {
    serve({
      "https://app.example.com": moved("https://accounts.example.com/login?next=/"),
      "https://accounts.example.com/login?next=/": page,
      "https://gone.example.com": moved("https://example.com/404"),
      "https://example.com/404": reply(404, "nope", HTML),
    });
    expect((await resolve("https://app.example.com")).moved).toBe(false);
    expect((await resolve("https://gone.example.com")).moved).toBe(false);
  });
});

describe("WebScraperService asks for pages the way a browser does", () => {
  it("sends an HTML Accept header", async () => {
    serve({ "https://site.example/": reply(200, "<html><body>hi</body></html>", HTML) });
    await new WebScraperService().discoverUrls("https://site.example/", { skipSitemap: true });
    const headers = (
      (mockAxiosGet.mock.calls[0] as unknown[])[1] as { headers: Record<string, string> }
    ).headers;
    expect(headers.Accept).toMatch(/^text\/html/);
  });
});

describe("WebScraperService.discoverUrls with extra start pages", () => {
  const link = (href: string) =>
    reply(
      200,
      `<html><head><title>T</title></head><body><a href="${href}">x</a></body></html>`,
      HTML,
    );

  it("crawls from the given page when the scope's root is not a page", async () => {
    serve({
      "https://shop.example/pages": reply(404, "nope", HTML),
      "https://shop.example/pages/help": link("/pages/returns"),
      "https://shop.example/pages/returns": link("/pages/help"),
    });
    const pages = await new WebScraperService().discoverUrls("https://shop.example/pages", {
      skipSitemap: true,
      pathPrefix: "/pages",
      alsoStartAt: ["https://shop.example/pages/help", "https://other.example/x"],
    });
    expect(pages.map((p) => p.url).sort()).toEqual([
      "https://shop.example/pages/help",
      "https://shop.example/pages/returns",
    ]);
  });
});

describe("WebScraperService crawls a site drawn by JavaScript", () => {
  const shell = reply(
    200,
    '<html><head><title>App</title></head><body><div id="root"></div></body></html>',
    HTML,
  );
  const drawn = (title: string, hrefs: string[]) =>
    `<html><head><title>${title}</title></head><body>${hrefs
      .map((h) => `<a href="${h}">x</a>`)
      .join("")}</body></html>`;
  const crawl = (url: string) => new WebScraperService().discoverUrls(url, { skipSitemap: true });

  beforeEach(() => mockRenderPage.mockReset());

  it("reads links and titles from the rendered page when the HTML has none", async () => {
    serve({
      "https://help.example/": shell,
      "https://help.example/a": shell,
      "https://help.example/b": shell,
    });
    mockRenderPage.mockImplementation(async (url) =>
      url === "https://help.example/"
        ? drawn("Help", ["/a", "/b", "https://other.example/x"])
        : drawn(`Article ${url.slice(-1)}`, ["/"]),
    );

    const pages = await crawl("https://help.example/");

    expect(pages.map((p) => [p.url, p.title])).toEqual([
      ["https://help.example/", "Help"],
      ["https://help.example/a", "Article a"],
      ["https://help.example/b", "Article b"],
    ]);
  });

  it("does not render a page whose HTML already has links", async () => {
    serve({
      "https://site.example/": reply(200, drawn("Home", ["/a"]), HTML),
      "https://site.example/a": reply(200, drawn("A", ["/"]), HTML),
    });
    await crawl("https://site.example/");
    expect(mockRenderPage).not.toHaveBeenCalled();
  });

  it("stops rendering after three renders in a row find nothing", async () => {
    const leaves = ["/1", "/2", "/3", "/4", "/5"];
    serve({
      "https://site.example/": reply(200, drawn("Home", leaves), HTML),
      ...Object.fromEntries(leaves.map((l) => [`https://site.example${l}`, shell])),
    });
    mockRenderPage.mockResolvedValue(drawn("Leaf", []));

    const pages = await crawl("https://site.example/");

    expect(pages).toHaveLength(6);
    expect(mockRenderPage).toHaveBeenCalledTimes(3);
  });

  it("carries on when rendering fails or meets a bot challenge", async () => {
    serve({ "https://help.example/": shell });
    mockRenderPage.mockRejectedValue(new Error("browser gone"));
    expect((await crawl("https://help.example/")).map((p) => p.title)).toEqual(["App"]);
  });
});
