import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import * as cheerio from "cheerio";
import type { Element } from "domhandler";
import { URL } from "url";
import { EventEmitter } from "events";
import { createLogger } from "@server/lib/logger";
import { removeHiddenElements } from "@server/utils/strip-hidden-html";
import { ssrfSafeHttpAgent, ssrfSafeHttpsAgent, validateUrlForSSRF } from "@server/utils/ssrf";
import {
  isBotChallenge,
  isCrawlableUrl,
  isHtmlResponse,
  isUnderPathPrefix,
} from "@server/utils/web-page-checks";

export { isBotChallenge, isCrawlableUrl, isHtmlResponse, isUnderPathPrefix };

const logger = createLogger("web-scraper");

export interface ScrapeProgress {
  status: "discovering" | "crawling" | "processing" | "completed" | "error";
  totalPages: number;
  processedPages: number;
  currentUrl?: string;
  error?: string;
}

export interface DiscoveredPage {
  url: string;
  title?: string;
  description?: string;
  discoveredAt: Date;
  selected?: boolean;
}

export interface ScrapedPage {
  url: string;
  title: string;
  content: string;
  html: string;
  crawledAt: Date;
  /** Value of the HTTP `Last-Modified` response header, if the server sent one. */
  lastModified?: string;
}

/** A URL discovered via sitemap, carrying its `<lastmod>` when present. */
export interface SitemapEntry {
  url: string;
  lastmod?: string;
}

const HAY_USER_AGENT = "Mozilla/5.0 (compatible; HayDocumentImporter/1.0)";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_REDIRECTS = 5;

/** Every scraper request: pinned to checked addresses, no env proxy, redirects handled by `get`. */
const PINNED_REQUEST_CONFIG: AxiosRequestConfig = {
  maxRedirects: 0,
  proxy: false,
  httpAgent: ssrfSafeHttpAgent,
  httpsAgent: ssrfSafeHttpsAgent,
  validateStatus: () => true,
};

/** Sitemaps may move anywhere (another host, a CDN); each hop is still SSRF-checked. */
const followAnyRedirect = () => true;

/** Pages: follow only normalizations of the same page (http→https, trailing slash). */
export function isSamePageRedirect(from: URL, to: URL): boolean {
  const normalizePath = (p: string) => p.replace(/\/+$/, "");
  return (
    from.hostname === to.hostname &&
    normalizePath(from.pathname) === normalizePath(to.pathname) &&
    from.search === to.search
  );
}

/**
 * The document's own <title>. `$("title")` alone also matches the <title>
 * elements inside inline SVG icons and concatenates them all ("Sketchicon-close").
 */
export function pageTitle($: cheerio.CheerioAPI): string {
  return $("head > title").first().text().trim() || $("h1").first().text().trim() || "Untitled";
}

/** Most pages one discovery pass collects. */
const MAX_DISCOVERY_PAGES = 1500;

/** Most sitemap documents (robots.txt candidates, indexes and sub-sitemaps) one discovery fetches. */
const MAX_SITEMAP_FETCHES = 60;
/** Sitemap indexes nest; deeper than this is a loop or a misconfiguration. */
const MAX_SITEMAP_DEPTH = 3;

/** Where to look for a sitemap, in order, before robots.txt adds its own. */
const ROOT_SITEMAP_PATHS = [
  "/sitemap.xml",
  "/sitemap_index.xml",
  "/sitemap.xml.gz",
  "/sitemap",
  "/sitemap.txt",
];
/** Help centers keep their sitemap below the site root (Zendesk `/hc`, Freshdesk `/support`). */
const NESTED_SITEMAP_PATHS = ["/hc/sitemap.xml", "/support/sitemap.xml", "/docs/sitemap.xml"];

/** Scope for sitemap and crawl discovery. */
export interface DiscoveryScope {
  /** Keep only pages at or below this path ("/docs"). */
  pathPrefix?: string;
  /** Keep at most this many pages (capped at MAX_DISCOVERY_PAGES). */
  maxPages?: number;
}

export class WebScraperService extends EventEmitter {
  private visitedUrls = new Set<string>();
  private urlQueue: string[] = [];
  private scrapedPages: ScrapedPage[] = [];
  private discoveredPages: DiscoveredPage[] = [];
  private baseUrl!: URL;
  private maxPages = MAX_DISCOVERY_PAGES; // Safety limit; discoverUrls can lower it per call
  private totalUrlsDiscovered = 0; // Track total URLs found (sitemap + crawled)
  private hasSitemap = false; // Track if we found a sitemap
  private pathPrefix?: string; // Crawl scope: only URLs under this path are queued

  constructor() {
    super();
  }

  /**
   * Discover a site's pages: sitemap first, then a crawl from `url`. With a
   * `pathPrefix` only pages under it are queued, fetched and counted. Pass
   * `skipSitemap` when the caller already read the sitemap and found nothing in
   * scope; reading it again would queue the whole site.
   */
  async discoverUrls(
    url: string,
    opts: DiscoveryScope & { skipSitemap?: boolean } = {},
  ): Promise<DiscoveredPage[]> {
    // Validate the base URL against SSRF before proceeding
    await validateUrlForSSRF(url);
    this.maxPages = this.pageLimit(opts.maxPages);
    this.pathPrefix = opts.pathPrefix;

    this.baseUrl = new URL(url);
    this.visitedUrls.clear();
    this.urlQueue = [url];
    this.discoveredPages = [];
    this.totalUrlsDiscovered = 0; // Reset counter
    this.hasSitemap = false; // Reset flag

    try {
      // Step 1: Try to find sitemap
      this.emitProgress("discovering", 0, 0);
      const sitemapEntries = opts.skipSitemap
        ? []
        : await this.discoverSitemap({ pathPrefix: opts.pathPrefix, maxPages: opts.maxPages });
      const sitemapUrls = sitemapEntries.map((e) => e.url);

      if (sitemapUrls.length > 0) {
        this.urlQueue = sitemapUrls;
        this.totalUrlsDiscovered = sitemapUrls.length; // Set initial count from sitemap
        this.hasSitemap = true; // Mark that we have a sitemap
        logger.info({ count: sitemapUrls.length }, "Found URLs from sitemap(s)");

        // Immediately emit progress showing all URLs found in sitemap
        this.emit("discovery-progress", {
          status: "discovering",
          found: this.totalUrlsDiscovered, // All URLs from sitemap
          processed: 0, // None processed yet
          total: this.totalUrlsDiscovered, // Total expected
          currentUrl: "Processing sitemap URLs...",
          discoveredPages: [], // Initial empty array
        });
      } else {
        // Step 2: Crawl the website to discover URLs
        this.totalUrlsDiscovered = 1; // Starting with just the base URL
        this.hasSitemap = false;
        logger.info("No sitemap found, crawling from base URL");
      }

      // Step 3: Discover all URLs with basic metadata
      await this.discoverPages();

      if (this.discoveredPages.length === 0) {
        logger.warn(
          { url, visitedUrls: this.visitedUrls.size },
          "Discovery completed with no pages found. The site may be blocking automated requests or requires JavaScript rendering.",
        );
      }

      this.emitProgress("completed", this.discoveredPages.length, this.discoveredPages.length);
      return this.discoveredPages;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      this.emitProgress("error", 0, 0, undefined, errorMessage);
      throw error;
    }
  }

  async scrapeSelectedPages(pages: DiscoveredPage[]): Promise<ScrapedPage[]> {
    this.scrapedPages = [];
    const selectedPages = pages.filter((p) => p.selected !== false);

    try {
      this.emitProgress("crawling", selectedPages.length, 0);

      for (let i = 0; i < selectedPages.length; i++) {
        const page = selectedPages[i];
        this.emitProgress("crawling", selectedPages.length, i + 1, page.url);

        const scrapedPage = await this.scrapePage(page.url);
        if (scrapedPage) {
          this.scrapedPages.push(scrapedPage);
        }

        // Delay between pages to avoid rate limiting
        await this.delay(200);
      }

      this.emitProgress("completed", this.scrapedPages.length, this.scrapedPages.length);
      return this.scrapedPages;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      this.emitProgress("error", 0, 0, undefined, errorMessage);
      throw error;
    }
  }

  private emitProgress(
    status: ScrapeProgress["status"],
    totalPages: number,
    processedPages: number,
    currentUrl?: string,
    error?: string,
  ) {
    const progress: ScrapeProgress = {
      status,
      totalPages,
      processedPages,
      currentUrl,
      error,
    };
    this.emit("progress", progress);
  }

  private pageLimit(maxPages?: number): number {
    return maxPages && maxPages > 0 ? Math.min(maxPages, MAX_DISCOVERY_PAGES) : MAX_DISCOVERY_PAGES;
  }

  /** True when a sitemap/crawl URL is on this site, inside the scope, and can be a page. */
  private inScope(url: string, pathPrefix: string | undefined): boolean {
    return this.isSameDomain(url) && isUnderPathPrefix(url, pathPrefix) && isCrawlableUrl(url);
  }

  /**
   * Find the site's sitemap and return its in-scope pages, best first, capped.
   *
   * Candidates, in order: `<pathPrefix>/sitemap.xml`, every `Sitemap:` line in
   * robots.txt, the usual root paths, then the nested help-center paths
   * (`/hc/sitemap.xml`, ...). The first candidate with any page in scope wins.
   * Scope is applied BEFORE the cap, so a 6000-URL sitemap with 2 pages under
   * the prefix yields those 2 pages, not the 1500 shallowest pages of the site.
   */
  private async discoverSitemap(scope: DiscoveryScope = {}): Promise<SitemapEntry[]> {
    const { pathPrefix } = scope;
    const limit = this.pageLimit(scope.maxPages);
    const budget = { fetches: MAX_SITEMAP_FETCHES };
    const tried = new Set<string>();

    // robots.txt is only fetched when the scoped sitemap did not answer.
    const groups: Array<() => Promise<string[]>> = [];
    if (pathPrefix) groups.push(async () => [`${pathPrefix}/sitemap.xml`]);
    groups.push(() => this.robotsSitemaps(budget));
    for (const path of [...ROOT_SITEMAP_PATHS, ...NESTED_SITEMAP_PATHS]) {
      groups.push(async () => [path]);
    }

    for (const group of groups) {
      if (budget.fetches <= 0) break;
      const urls: string[] = [];
      for (const candidate of await group()) {
        let href: string;
        try {
          href = new URL(candidate, this.baseUrl).href;
        } catch {
          continue;
        }
        if (!tried.has(href)) {
          tried.add(href);
          urls.push(href);
        }
      }
      if (urls.length === 0) continue;

      const entries: SitemapEntry[] = [];
      for (const url of urls) {
        entries.push(...(await this.readSitemap(url, pathPrefix, budget, 0)));
      }
      const seen = new Set<string>();
      const inScope = entries.filter(
        (e) => this.inScope(e.url, pathPrefix) && !seen.has(e.url) && !!seen.add(e.url),
      );
      if (inScope.length > 0) {
        logger.info(
          { sitemaps: urls, found: entries.length, inScope: inScope.length, pathPrefix },
          "Using sitemap",
        );
        return this.prioritizeEntries(inScope, limit);
      }
    }

    return [];
  }

  /** The `Sitemap:` URLs a site's robots.txt declares. */
  private async robotsSitemaps(budget: { fetches: number }): Promise<string[]> {
    try {
      budget.fetches -= 1;
      const response = await this.get(
        new URL("/robots.txt", this.baseUrl).href,
        { timeout: 10000, maxContentLength: 512 * 1024, headers: { "User-Agent": HAY_USER_AGENT } },
        followAnyRedirect,
      );
      if (response.status !== 200 || typeof response.data !== "string") return [];
      const urls: string[] = [];
      for (const line of response.data.split(/\r?\n/)) {
        const match = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
        if (match) urls.push(match[1]);
      }
      return urls.slice(0, 20);
    } catch {
      return [];
    }
  }

  /** Fetch one sitemap document (retrying a 403 with a browser User-Agent) and parse it. */
  private async readSitemap(
    sitemapUrl: string,
    pathPrefix: string | undefined,
    budget: { fetches: number },
    depth: number,
  ): Promise<SitemapEntry[]> {
    if (budget.fetches <= 0 || depth > MAX_SITEMAP_DEPTH) return [];
    budget.fetches -= 1;
    try {
      const fetchConfig = {
        timeout: 10000,
        maxContentLength: 5 * 1024 * 1024, // 5MB limit
        headers: { "User-Agent": HAY_USER_AGENT },
      };
      let response = await this.get(sitemapUrl, fetchConfig, followAnyRedirect);
      if (response.status === 403) {
        logger.debug({ sitemapUrl }, "Sitemap returned 403, retrying with browser User-Agent");
        response = await this.get(
          sitemapUrl,
          { ...fetchConfig, headers: { "User-Agent": BROWSER_USER_AGENT } },
          followAnyRedirect,
        );
      }
      if (response.status !== 200 || typeof response.data !== "string") return [];
      return await this.parseSitemap(response.data, sitemapUrl, pathPrefix, budget, depth);
    } catch (error) {
      logger.debug({ err: error, sitemapUrl }, "Failed to read sitemap");
      return [];
    }
  }

  /**
   * Parse a sitemap, a sitemap index (recursing into its sub-sitemaps) or a
   * text sitemap. Returns every same-site entry, unscoped and uncapped: the
   * caller scopes first and caps after.
   */
  private async parseSitemap(
    content: string,
    sitemapUrl: string,
    pathPrefix: string | undefined,
    budget: { fetches: number },
    depth: number,
  ): Promise<SitemapEntry[]> {
    const entries: SitemapEntry[] = [];
    const $ = cheerio.load(content, { xmlMode: true });

    // Check if this is a sitemap index file (contains <sitemap> elements)
    const sitemapElements = $("sitemap > loc");
    if (sitemapElements.length > 0) {
      logger.info(
        { count: sitemapElements.length, sitemapUrl },
        "Found sitemap index with sub-sitemaps",
      );

      const subSitemapUrls: string[] = [];
      sitemapElements.each((_: number, element: Element) => {
        const url = $(element).text().trim();
        if (url) {
          subSitemapUrls.push(url);
        }
      });
      // With a scope, read the sub-sitemaps that name it first ("/hc/en-us" → "en-us"),
      // so a fetch budget spent on a big index goes to the ones that can hold pages in scope.
      const hints = (pathPrefix ?? "").split("/").filter((s) => s.length > 1);
      const relevance = (url: string) => (hints.some((h) => url.includes(h)) ? 0 : 1);
      subSitemapUrls.sort((a, b) => relevance(a) - relevance(b));

      // Process sub-sitemaps in parallel (but limit concurrency)
      const concurrencyLimit = 5;
      for (let i = 0; i < subSitemapUrls.length && budget.fetches > 0; i += concurrencyLimit) {
        const batch = subSitemapUrls.slice(i, i + concurrencyLimit);
        const batchResults = await Promise.all(
          batch.map((subSitemapUrl) =>
            this.readSitemap(subSitemapUrl, pathPrefix, budget, depth + 1),
          ),
        );
        for (const subEntries of batchResults) {
          entries.push(...subEntries);
        }
      }

      if (entries.length > 0) {
        logger.info({ count: entries.length }, "Total URLs from sitemap index");
        return entries;
      }
    }

    // Parse regular sitemap (contains <url> elements with optional <lastmod>)
    const urlElements = $("url");
    if (urlElements.length > 0) {
      logger.info({ count: urlElements.length, sitemapUrl }, "Found regular sitemap");
      urlElements.each((_: number, element: Element) => {
        const url = $(element).children("loc").first().text().trim();
        // Always check if URL is from same domain
        if (url && this.isSameDomain(url)) {
          const lastmod = $(element).children("lastmod").first().text().trim() || undefined;
          entries.push({ url, lastmod });
        }
      });
    }

    // Parse text sitemap (one URL per line — no lastmod available)
    if (entries.length === 0 && !content.includes("<")) {
      const lines = content.split("\n");
      for (const line of lines) {
        const url = line.trim();
        if (url && url.startsWith("http") && this.isSameDomain(url)) {
          entries.push({ url });
        }
      }
    }

    logger.debug({ count: entries.length, sitemapUrl }, "Returning URLs from sitemap");
    return entries;
  }

  /**
   * Fetch a page and return the full HTML for Readability processing.
   * Handles 429 rate limiting by respecting Retry-After headers.
   */
  private async scrapePage(url: string): Promise<ScrapedPage | null> {
    try {
      const response = await this.fetchWithRetryAfter(url, {
        timeout: 15000,
        maxContentLength: 5 * 1024 * 1024, // 5MB limit
        headers: {
          "User-Agent": HAY_USER_AGENT,
        },
      });

      // A redirect to a different page comes back as its 3xx and is skipped here.
      if (response.status !== 200) {
        logger.debug({ url, status: response.status }, "Skipping scrape: non-200 status");
        return null;
      }

      // Only HTML pages are documents. A PDF or spreadsheet behind an extension-less URL
      // (Zendesk article_attachments) would otherwise be stored as megabytes of "markdown".
      if (!isHtmlResponse(response)) {
        logger.debug(
          { url, contentType: response.headers?.["content-type"] },
          "Skipping scrape: not an HTML page",
        );
        return null;
      }

      const fullHtml = response.data;

      if (isBotChallenge(fullHtml, response.headers)) {
        logger.warn({ url }, "Skipping scrape: bot-protection challenge instead of the page");
        return null;
      }

      // Skip client-side redirects (meta refresh, "Redirecting..." pages)
      if (this.isClientSideRedirect(fullHtml)) {
        logger.debug({ url }, "Skipping scrape: client-side redirect detected");
        return null;
      }

      const $ = cheerio.load(fullHtml);

      // Extract title from the page
      const title = pageTitle($);

      // Only text a visitor can see goes into the knowledge base.
      removeHiddenElements($);
      const html = $.html();

      // Get plain text for the content field
      $("script, style").remove();
      const textContent = $.text().replace(/\s+/g, " ").trim();

      const lastModifiedHeader = response.headers["last-modified"];

      return {
        url,
        title: title.trim(),
        content: textContent,
        html, // Full HTML minus hidden elements — Readability handles content extraction
        crawledAt: new Date(),
        lastModified: typeof lastModifiedHeader === "string" ? lastModifiedHeader : undefined,
      };
    } catch (error) {
      logger.error({ err: error, url }, "Error scraping URL");
      return null;
    }
  }

  /**
   * Public, stateless primitives used by the website document-source importer.
   * Unlike discoverUrls these do not crawl the whole site or
   * emit progress events — they fetch exactly what is asked for.
   */

  /**
   * Fetch the sitemap entries (with `<lastmod>`) for a site, or [] if none.
   * Entries are scoped to `pathPrefix` before they are prioritized and capped.
   */
  async getSitemapEntries(siteUrl: string, scope: DiscoveryScope = {}): Promise<SitemapEntry[]> {
    await validateUrlForSSRF(siteUrl);
    this.baseUrl = new URL(siteUrl);
    return this.discoverSitemap(scope);
  }

  /** Fetch a single page's HTML + title + Last-Modified header. Returns null on failure. */
  async fetchPageContent(url: string): Promise<ScrapedPage | null> {
    return this.scrapePage(url);
  }

  /**
   * Fetch a URL with automatic retry on 429 (Too Many Requests).
   * Respects the Retry-After header from the server.
   */
  private async fetchWithRetryAfter(
    url: string,
    config: AxiosRequestConfig,
  ): Promise<AxiosResponse> {
    let response = await this.get(url, config, isSamePageRedirect);

    // Handle 429 with single retry respecting Retry-After header
    if (response.status === 429) {
      const retryAfter = response.headers["retry-after"];
      const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : 2000;
      const clampedWaitMs = Math.min(waitMs, 10000); // Cap at 10 seconds

      logger.debug({ url, waitMs: clampedWaitMs }, "Rate limited (429), retrying");
      await this.delay(clampedWaitMs);

      response = await this.get(url, config, isSamePageRedirect);
    }

    // Handle 403 by retrying with a browser-like User-Agent (bot protection fallback)
    if (response.status === 403) {
      const currentUA = (config.headers as Record<string, string>)?.["User-Agent"] ?? "";
      if (currentUA !== BROWSER_USER_AGENT) {
        logger.debug({ url }, "Got 403, retrying with browser User-Agent");
        const fallbackConfig = {
          ...config,
          headers: {
            ...((config.headers as Record<string, string>) || {}),
            "User-Agent": BROWSER_USER_AGENT,
          },
        };
        response = await this.get(url, fallbackConfig, isSamePageRedirect);
      }
    }

    return response;
  }

  /**
   * GET with SSRF protection on every hop: the connection is pinned to a
   * checked public address, redirects are followed manually (up to
   * MAX_REDIRECTS) and only when `follow` allows it. A redirect that is not
   * followed is returned as its 3xx response. Never throws on HTTP status.
   */
  private async get(
    url: string,
    config: AxiosRequestConfig,
    follow: (from: URL, to: URL) => boolean,
  ): Promise<AxiosResponse> {
    let current = url;
    for (let hop = 0; ; hop++) {
      await validateUrlForSSRF(current);
      const response = await axios.get(current, { ...config, ...PINNED_REQUEST_CONFIG });
      const location: unknown = response.headers["location"];
      if (response.status < 300 || response.status >= 400 || typeof location !== "string") {
        return response;
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return response;
      }
      if (hop >= MAX_REDIRECTS || !follow(new URL(current), next)) {
        logger.debug({ url, location: next.href }, "Not following redirect");
        return response;
      }
      current = next.href;
    }
  }

  /**
   * Score a URL for priority sorting. Lower score = higher priority.
   * Prioritizes root locale, shorter paths, and non-blog content.
   */
  private scoreUrl(url: string): number {
    try {
      const parsed = new URL(url);
      const pathSegments = parsed.pathname.split("/").filter(Boolean);
      let score = 0;

      // Locale-prefixed paths are lower priority (e.g., /en-be/, /de-ch/)
      // These are typically duplicates of the default locale content
      const localePattern = /^[a-z]{2}(-[a-z]{2})?$/i;
      if (pathSegments.length > 0 && localePattern.test(pathSegments[0])) {
        score += 100;
      }

      // Blog/article pages are lower priority (high volume, less useful for knowledge bases)
      const lowPriorityPatterns =
        /\/(blog|blogs|articles?|news|press|tag|tags|category|categories)\//i;
      if (lowPriorityPatterns.test(parsed.pathname)) {
        score += 50;
      }

      // Prefer shallower pages (depth penalty)
      score += pathSegments.length * 2;

      return score;
    } catch {
      return 1000; // Invalid URLs go last
    }
  }

  /**
   * Sort sitemap entries by priority (scoreUrl) and keep the top N. Deterministic sort
   * (by scoreUrl) so callers paginating by offset get a stable ordering across
   * runs — important for the document-source importer's resumable cursor.
   */
  private prioritizeEntries(entries: SitemapEntry[], limit: number): SitemapEntry[] {
    const sorted = [...entries].sort((a, b) => this.scoreUrl(a.url) - this.scoreUrl(b.url));
    if (entries.length <= limit) {
      return sorted;
    }
    const dropped = entries.length - limit;
    logger.info(
      { total: entries.length, kept: limit, dropped },
      "Prioritized sitemap entries: dropped lowest-priority pages to stay within limit",
    );
    return sorted.slice(0, limit);
  }

  private extractUrls(html: string, baseUrl: string): string[] {
    const urls: string[] = [];
    const $ = cheerio.load(html);

    $("a[href]").each((_: number, element: Element) => {
      const href = $(element).attr("href");
      if (href) {
        try {
          const absoluteUrl = new URL(href, baseUrl).href;

          // Only include URLs from the same domain, inside the crawl scope
          if (this.inScope(absoluteUrl, this.pathPrefix)) {
            // Skip anchors and common non-content pages (files, attachments and
            // sort/filter/page variants are already dropped by inScope)
            if (
              !absoluteUrl.includes("#") &&
              !absoluteUrl.includes("/login") &&
              !absoluteUrl.includes("/register") &&
              !absoluteUrl.includes("/signup") &&
              !absoluteUrl.includes("/signin")
            ) {
              urls.push(absoluteUrl);
            }
          }
        } catch {
          // Invalid URL, skip
        }
      }
    });

    return urls;
  }

  private isSameDomain(url: string): boolean {
    try {
      const urlObj = new URL(url);
      return urlObj.hostname === this.baseUrl.hostname;
    } catch {
      return false;
    }
  }

  /**
   * Detect client-side redirects in HTML content.
   * Catches meta refresh tags and near-empty "Redirecting..." placeholder pages.
   */
  private isClientSideRedirect(html: string): boolean {
    const $ = cheerio.load(html);

    // Meta refresh redirect: <meta http-equiv="refresh" content="0;url=...">
    const metaRefresh = $('meta[http-equiv="refresh"]').attr("content");
    if (metaRefresh && /url\s*=/i.test(metaRefresh)) {
      return true;
    }

    // Near-empty pages with redirect-like language
    $("script, style, noscript").remove();
    const bodyText = $.text().replace(/\s+/g, " ").trim();

    if (bodyText.length < 200) {
      const redirectPatterns =
        /\b(redirecting|you are being redirected|moved permanently|page has moved|click here if not redirected)\b/i;
      if (redirectPatterns.test(bodyText)) {
        return true;
      }
    }

    return false;
  }

  private async discoverPages(): Promise<void> {
    const initialQueueSize = this.urlQueue.length;
    let processedCount = 0;

    // Emit initial progress with total URLs found from sitemap or initial crawl
    this.emitProgress("discovering", initialQueueSize, 0, this.baseUrl.href);

    // Don't emit initial progress here if we already have URLs in queue (from sitemap)
    // Only emit if this is the first URL (no sitemap found)
    if (initialQueueSize === 1) {
      this.emit("discovery-progress", {
        status: "discovering",
        found: this.totalUrlsDiscovered, // Total URLs discovered
        processed: 0, // Successfully fetched and validated pages
        total: this.totalUrlsDiscovered, // Expected total
        currentUrl: this.baseUrl.href,
        discoveredPages: [], // Initial empty array
      });
    }

    while (this.urlQueue.length > 0 && this.discoveredPages.length < this.maxPages) {
      const url = this.urlQueue.shift()!;

      if (this.visitedUrls.has(url)) {
        continue;
      }

      this.visitedUrls.add(url);
      processedCount++;

      // Emit detailed progress with discovered count and pages
      this.emit("discovery-progress", {
        status: "discovering",
        found: this.totalUrlsDiscovered, // Use stable counter
        processed: this.discoveredPages.length, // Successfully processed pages with metadata
        total: this.totalUrlsDiscovered, // Total remains stable for sitemap case
        currentUrl: url,
        discoveredPages: [...this.discoveredPages], // Include discovered pages so far
      });

      this.emitProgress(
        "discovering",
        initialQueueSize + this.urlQueue.length,
        processedCount,
        url,
      );

      try {
        // Fetch page to get title and discover more URLs
        const response = await this.fetchWithRetryAfter(url, {
          timeout: 10000,
          maxContentLength: 5 * 1024 * 1024, // 5MB for discovery
          headers: {
            "User-Agent": HAY_USER_AGENT,
          },
        });

        // Skip error pages (4xx, 5xx)
        if (response.status >= 400) {
          logger.warn({ url, status: response.status }, "Skipping URL: error status");
          continue;
        }

        // A redirect to a different page comes back as its 3xx and is skipped here.
        if (response.status === 200) {
          const html = response.data;

          if (!isHtmlResponse(response) || isBotChallenge(html, response.headers)) {
            logger.debug({ url }, "Skipping URL: not an HTML page");
            continue;
          }

          // Skip client-side redirects (meta refresh, "Redirecting..." pages)
          if (this.isClientSideRedirect(html)) {
            logger.debug({ url }, "Skipping URL: client-side redirect detected");
            continue;
          }

          const $ = cheerio.load(html);

          // Extract page metadata
          const title = pageTitle($);
          const description =
            $('meta[name="description"]').attr("content") ||
            $('meta[property="og:description"]').attr("content") ||
            "";

          this.discoveredPages.push({
            url,
            title: title.trim(),
            description: description.trim(),
            discoveredAt: new Date(),
            selected: true, // Default to selected
          });

          // Extract and queue new URLs from the page
          const newUrls = this.extractUrls(html, url);
          let newUrlsAdded = 0;
          for (const newUrl of newUrls) {
            if (!this.visitedUrls.has(newUrl) && !this.urlQueue.includes(newUrl)) {
              this.urlQueue.push(newUrl);
              newUrlsAdded++;
            }
          }

          // Update total count if we found new URLs (only for crawling mode, not sitemap)
          if (newUrlsAdded > 0 && !this.hasSitemap) {
            this.totalUrlsDiscovered += newUrlsAdded;
          }
        }
      } catch (error) {
        // Network errors, timeouts, etc. — skip entirely
        logger.error({ err: error, url }, "Failed to discover URL");
      }

      // Delay between pages to avoid rate limiting
      await this.delay(100);
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
