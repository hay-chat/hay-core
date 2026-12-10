import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import * as cheerio from "cheerio";
import type { Element } from "domhandler";
import { URL } from "url";
import { EventEmitter } from "events";
import { createLogger } from "@server/lib/logger";
import { headlessBrowserService } from "@server/services/headless-browser.service";
import { removeHiddenElements } from "@server/utils/strip-hidden-html";
import { ssrfSafeHttpAgent, ssrfSafeHttpsAgent, validateUrlForSSRF } from "@server/utils/ssrf";
import {
  isBotChallenge,
  isCrawlableUrl,
  isHtmlResponse,
  isImportableUrl,
  isMediaSitemapUrl,
  isPaginationUrl,
  isUnderPathPrefix,
  responseKind,
} from "@server/utils/web-page-checks";

export { isBotChallenge, isCrawlableUrl, isHtmlResponse, isImportableUrl, isUnderPathPrefix };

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
  /**
   * "text" for a plain-text or markdown document (llms.txt, a raw .md doc): `content` is the
   * document as served and `html` is empty. Absent for HTML pages.
   */
  format?: "text";
}

/** A URL discovered via sitemap, carrying its `<lastmod>` when present. */
export interface SitemapEntry {
  url: string;
  lastmod?: string;
}

const HAY_USER_AGENT = "Mozilla/5.0 (compatible; HayDocumentImporter/1.0)";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * What a browser asks for. Without it axios sends `Accept: application/json, text/plain, *\/*`,
 * and some help centers negotiate on it: docs.wetransact.io answered the home page as JSON and
 * its sitemap with a 404, so a site with 198 pages came back empty.
 */
const PAGE_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7";
const MAX_REDIRECTS = 5;
/**
 * How many pages one crawl may render in a browser to find links. On a site drawn by
 * JavaScript every page needs it, and a render costs seconds of CPU, so this is also about
 * how many pages such a site can yield.
 */
const MAX_RENDERED_DISCOVERY_PAGES = 150;
/** Renders in a row that found no links before a crawl stops rendering. */
const MAX_FRUITLESS_RENDERS = 3;
/** Longest one response may take from request to last byte. */
const MAX_RESPONSE_MS = 60_000;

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
 * Two hosts of one site: apex and www, or two subdomains of the same parent
 * (help.acme.com and docs.acme.com). There is no public-suffix list here, so a two-label
 * parent that looks like a country suffix (co.uk, com.br) does not count.
 */
export function isSiblingHost(a: string, b: string): boolean {
  if (a === b || /^[\d.]+$/.test(a) || a.includes(":")) return false;
  const bare = (host: string) => host.replace(/^www\./, "");
  if (bare(a) === bare(b)) return true;
  const parent = (host: string) => host.split(".").slice(1);
  const labels = parent(a);
  if (labels.join(".") !== parent(b).join(".") || labels.length < 2) return false;
  return !(labels.length === 2 && labels[1].length === 2 && labels[0].length <= 3);
}

/**
 * The document's own <title>. `$("title")` alone also matches the <title>
 * elements inside inline SVG icons and concatenates them all ("Sketchicon-close").
 */
export function pageTitle($: cheerio.CheerioAPI): string {
  return $("head > title").first().text().trim() || $("h1").first().text().trim() || "Untitled";
}

/** A text document's title: its first markdown heading, else the last segment of its URL. */
export function textTitle(text: string, url: string): string {
  const heading = /^\s*#{1,6}\s+(.+)$/m.exec(text.slice(0, 5000));
  if (heading) return heading[1].trim();
  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    return segments[segments.length - 1] ?? url;
  } catch {
    return url;
  }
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

/** Where to crawl a site from, after following the redirects of the address it was added with. */
export interface DiscoveryStart {
  url: string;
  pathPrefix?: string;
  /** A page to also start the crawl from, when the scope's root may not be a page. */
  startUrl?: string;
  /** True when the address redirected somewhere else and `url`/`pathPrefix` were replaced. */
  moved: boolean;
}

/** A redirect that lands here asks for an account; it is not where the site moved to. */
const SIGN_IN_PATH = /\/(login|log-in|signin|sign-in|sso|auth|oauth|access)(\/|$)/i;

/** One sitemap discovery: its scope, its cap, and the sitemap fetches it has left. */
interface SitemapContext {
  pathPrefix?: string;
  limit: number;
  fetches: number;
}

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
  private rendersLeft = 0; // Pages this crawl may still render to find links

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
    opts: DiscoveryScope & { skipSitemap?: boolean; alsoStartAt?: string[] } = {},
  ): Promise<DiscoveredPage[]> {
    // Validate the base URL against SSRF before proceeding
    await validateUrlForSSRF(url);
    this.maxPages = this.pageLimit(opts.maxPages);
    this.pathPrefix = opts.pathPrefix;
    this.rendersLeft = MAX_RENDERED_DISCOVERY_PAGES;

    this.baseUrl = new URL(url);
    this.visitedUrls.clear();
    // `alsoStartAt`: more places to start from, for when `url` (a scope's root) is not itself
    // a page. Out-of-scope or off-site ones are dropped like any other link.
    const extraStarts = (opts.alsoStartAt ?? []).filter((u) => u !== url && this.shouldQueue(u));
    this.urlQueue = [url, ...extraStarts];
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
      this.firstSkip = null;
      await this.discoverPages();

      if (this.discoveredPages.length === 0) {
        logger.warn(
          { url, visitedUrls: this.visitedUrls.size, firstSkip: this.firstSkip },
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

  /** True when a crawl URL is on this site, inside the scope, and worth fetching (to import or to follow). */
  private inScope(url: string, pathPrefix: string | undefined): boolean {
    return this.isSameDomain(url) && isUnderPathPrefix(url, pathPrefix) && isCrawlableUrl(url);
  }

  /** True when a sitemap entry is a page to import: in scope, not a file or a listing page. */
  private isImportableEntry(url: string, pathPrefix: string | undefined): boolean {
    return this.isSameDomain(url) && isUnderPathPrefix(url, pathPrefix) && isImportableUrl(url);
  }

  /**
   * Find the site's sitemap and return its in-scope pages, best first, capped.
   *
   * The root paths come first (`/sitemap.xml`, `/sitemap_index.xml`, ...), as they always did,
   * and the first one with any page in scope wins: an existing source keeps reading the sitemap
   * it read before. Only when none has a page in scope are the other candidates read, all
   * together, their pages merged: `<pathPrefix>/sitemap.xml`, every `Sitemap:` line of
   * robots.txt, and the help-center paths (`/hc/sitemap.xml`, ...). Merging means a partial
   * robots.txt sitemap (blog only, images) cannot hide the one with the pages.
   *
   * Entries are scoped (pathPrefix, files, listing pages) while each sitemap is parsed, BEFORE
   * the cap, so a 6000-URL sitemap with 2 pages under the prefix yields those 2 pages, not the
   * 1500 shallowest pages of the site. Each sitemap document is capped on its own and an index
   * caps the union again, as before, which also bounds memory.
   */
  private async discoverSitemap(scope: DiscoveryScope = {}): Promise<SitemapEntry[]> {
    const ctx: SitemapContext = {
      pathPrefix: scope.pathPrefix,
      limit: this.pageLimit(scope.maxPages),
      fetches: MAX_SITEMAP_FETCHES,
    };
    const tried = new Set<string>();
    const resolve = (candidates: string[]): string[] => {
      const urls: string[] = [];
      for (const candidate of candidates) {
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
      return urls;
    };
    const read = async (urls: string[]): Promise<SitemapEntry[] | null> => {
      const lists: SitemapEntry[][] = [];
      for (const url of urls) {
        if (ctx.fetches <= 0) break;
        lists.push(await this.readSitemap(url, ctx, 0));
      }
      const merged = this.mergeEntries(lists, ctx.limit);
      if (merged.length === 0) return null;
      logger.info(
        { sitemaps: urls, inScope: merged.length, pathPrefix: ctx.pathPrefix },
        "Using sitemap",
      );
      return merged;
    };

    for (const path of ROOT_SITEMAP_PATHS) {
      const found = await read(resolve([path]));
      if (found) return found;
    }

    const more: string[] = [];
    if (ctx.pathPrefix) more.push(`${ctx.pathPrefix}/sitemap.xml`);
    if (ctx.fetches > 0) more.push(...(await this.robotsSitemaps(ctx)));
    more.push(...NESTED_SITEMAP_PATHS);
    return (await read(resolve(more))) ?? [];
  }

  /** Union of sitemap entry lists, first occurrence of a URL kept, best first, capped. */
  private mergeEntries(lists: SitemapEntry[][], limit: number): SitemapEntry[] {
    const seen = new Set<string>();
    const merged: SitemapEntry[] = [];
    for (const list of lists) {
      for (const entry of list) {
        if (!seen.has(entry.url)) {
          seen.add(entry.url);
          merged.push(entry);
        }
      }
    }
    return this.prioritizeEntries(merged, limit);
  }

  /** The `Sitemap:` URLs a site's robots.txt declares. */
  private async robotsSitemaps(ctx: SitemapContext): Promise<string[]> {
    try {
      ctx.fetches -= 1;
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
    ctx: SitemapContext,
    depth: number,
  ): Promise<SitemapEntry[]> {
    if (ctx.fetches <= 0 || depth > MAX_SITEMAP_DEPTH) return [];
    ctx.fetches -= 1;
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
      return await this.parseSitemap(response.data, sitemapUrl, ctx, depth);
    } catch (error) {
      logger.debug({ err: error, sitemapUrl }, "Failed to read sitemap");
      return [];
    }
  }

  /**
   * Parse a sitemap, a sitemap index (recursing into its sub-sitemaps) or a
   * text sitemap. Returns its in-scope, importable entries, best first, capped
   * at the limit: scoped while parsing, so out-of-scope entries are never kept.
   */
  private async parseSitemap(
    content: string,
    sitemapUrl: string,
    ctx: SitemapContext,
    depth: number,
  ): Promise<SitemapEntry[]> {
    const $ = cheerio.load(content, { xmlMode: true });
    const keep = (url: string) => !!url && this.isImportableEntry(url, ctx.pathPrefix);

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
      const hints = (ctx.pathPrefix ?? "").split("/").filter((s) => s.length > 1);
      const relevance = (url: string) => (hints.some((h) => url.includes(h)) ? 0 : 1);
      subSitemapUrls.sort((a, b) => relevance(a) - relevance(b));

      // Process sub-sitemaps in parallel (but limit concurrency)
      const readAll = async (urls: string[]): Promise<SitemapEntry[]> => {
        const lists: SitemapEntry[][] = [];
        const concurrencyLimit = 5;
        for (let i = 0; i < urls.length && ctx.fetches > 0; i += concurrencyLimit) {
          const batch = urls.slice(i, i + concurrencyLimit);
          lists.push(
            ...(await Promise.all(batch.map((sub) => this.readSitemap(sub, ctx, depth + 1)))),
          );
        }
        return this.mergeEntries(lists, ctx.limit);
      };
      // Media sitemaps (WordPress attachment pages) are read only when the page sitemaps gave
      // nothing: their entries do not load as pages, outnumber the real ones, and a sync run
      // made only of them ends the whole pass as "every page failed".
      const mediaSitemaps = subSitemapUrls.filter(isMediaSitemapUrl);
      let entries = await readAll(subSitemapUrls.filter((sub) => !isMediaSitemapUrl(sub)));
      if (entries.length === 0 && mediaSitemaps.length > 0) {
        entries = await readAll(mediaSitemaps);
      } else if (mediaSitemaps.length > 0) {
        logger.info({ sitemapUrl, skipped: mediaSitemaps }, "Skipped media sitemaps");
      }
      if (entries.length > 0) {
        logger.info({ count: entries.length }, "Total URLs from sitemap index");
        return entries;
      }
    }

    const entries: SitemapEntry[] = [];
    // Parse regular sitemap (contains <url> elements with optional <lastmod>)
    const urlElements = $("url");
    if (urlElements.length > 0) {
      logger.info({ count: urlElements.length, sitemapUrl }, "Found regular sitemap");
      urlElements.each((_: number, element: Element) => {
        const url = $(element).children("loc").first().text().trim();
        if (keep(url)) {
          const lastmod = $(element).children("lastmod").first().text().trim() || undefined;
          entries.push({ url, lastmod });
        }
      });
    }

    // Parse text sitemap (one URL per line — no lastmod available)
    if (urlElements.length === 0 && !content.includes("<")) {
      for (const line of content.split("\n")) {
        const url = line.trim();
        if (url.startsWith("http") && keep(url)) {
          entries.push({ url });
        }
      }
    }

    logger.debug({ count: entries.length, sitemapUrl }, "Returning URLs from sitemap");
    return this.prioritizeEntries(entries, ctx.limit);
  }

  /**
   * Fetch a page and return the full HTML for Readability processing.
   * Handles 429 rate limiting by respecting Retry-After headers.
   */
  private async scrapePage(url: string): Promise<ScrapedPage | null> {
    try {
      const response = await this.fetchWithRetryAfter(url, {
        timeout: 15000,
        maxContentLength: 10 * 1024 * 1024, // 10MB limit
        headers: {
          "User-Agent": HAY_USER_AGENT,
        },
      });

      // A redirect to a different page comes back as its 3xx and is skipped here.
      if (response.status !== 200) {
        logger.debug({ url, status: response.status }, "Skipping scrape: non-200 status");
        return null;
      }

      // Only HTML pages and text documents are documents. A PDF or spreadsheet behind an
      // extension-less URL (Zendesk article_attachments) would otherwise be stored as megabytes
      // of "markdown".
      const kind = responseKind(response);
      if (!kind) {
        logger.debug(
          { url, contentType: response.headers?.["content-type"] },
          "Skipping scrape: not an HTML page or text document",
        );
        return null;
      }

      const lastModifiedHeader = response.headers["last-modified"];
      const lastModified = typeof lastModifiedHeader === "string" ? lastModifiedHeader : undefined;

      if (kind === "text") {
        const text: string = response.data;
        return {
          url,
          title: textTitle(text, url),
          content: text,
          html: "",
          crawledAt: new Date(),
          lastModified,
          format: "text",
        };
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

      return {
        url,
        title: title.trim(),
        content: textContent,
        html, // Full HTML minus hidden elements — Readability handles content extraction
        crawledAt: new Date(),
        lastModified,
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
    const entries = await this.discoverSitemap(scope);
    if (entries.length > 0 || !(await this.followSiteMove(siteUrl))) return entries;
    return this.discoverSitemap(scope);
  }

  /**
   * Where a site really lives. The address a site is added with often just redirects:
   * `docs.acme.com` to `acme.com/docs`, `help.oldname.com` to `help.newname.com/en/`,
   * `acme.com/support` to `www.acme.com/company/support/`. Every sitemap entry and every link
   * is then on the new address, so nothing is "on this site, under this path" and the import
   * comes back empty. This follows the redirects of that one address, as a browser would, and
   * returns the address and scope to crawl instead.
   *
   * Only the entry address is followed across hosts; links inside pages still are not. Each
   * hop is SSRF-checked by `get`. The scope moves with it:
   *  - same page (trailing slash, http to https): nothing changes;
   *  - same host, and the new path is still inside the scope (or there is none): unchanged,
   *    so "/" to "/en/" still imports the whole site;
   *  - the whole site, moved between its bare and www host: still the whole site;
   *  - otherwise the scope becomes the path it landed on, so a help center that moved under
   *    a marketing site does not import the marketing site.
   * A redirect to a sign-in page, or to an error, is not a move.
   */
  async resolveSite(url: string, pathPrefix?: string, startUrl?: string): Promise<DiscoveryStart> {
    const start = pathPrefix ? new URL(pathPrefix, url).href : url;
    const same: DiscoveryStart = { url, pathPrefix, startUrl, moved: false };
    try {
      const from = new URL(start);
      const root = await this.followAddress(start);
      if (root.status >= 400 && startUrl) return await this.resolveFromStartPage(same, startUrl);
      const target = root.target;
      if (!target || root.status >= 300 || isSamePageRedirect(from, target)) return same;
      if (SIGN_IN_PATH.test(target.pathname)) return same;
      if (target.hostname === from.hostname && isUnderPathPrefix(target.href, pathPrefix)) {
        return same;
      }
      const landed = target.pathname.replace(/\/+$/, "");
      // The whole site was asked for and it only moved between its bare and www host:
      // still the whole site, wherever its home page sends visitors (/en/, /home).
      const bare = (host: string) => host.replace(/^www\./, "");
      const wholeSite =
        landed === "" || (!pathPrefix && bare(target.hostname) === bare(from.hostname));
      const moved: DiscoveryStart = {
        url: wholeSite ? target.origin : target.origin + landed,
        pathPrefix: wholeSite ? undefined : landed,
        moved: true,
      };
      logger.info(
        { from: start, to: moved.url, pathPrefix: moved.pathPrefix },
        "Site address redirects; crawling where it leads",
      );
      return moved;
    } catch (error) {
      logger.debug({ err: error, url: start }, "Could not check where the site address leads");
      return same;
    }
  }

  /**
   * The scope's root is gone but the page the source was added with still answers: when that
   * page is the same page at a new address (same last path segment, same host), the section
   * was renamed, so the scope is the folder it now sits in. linktr.ee/help/en/articles/<id>
   * redirects to /help/articles/<id>, and nothing lives under /help/en/articles any more.
   * A redirect to some other page (a retired FAQ sent to a blog post) is not followed.
   */
  private async resolveFromStartPage(
    same: DiscoveryStart,
    startUrl: string,
  ): Promise<DiscoveryStart> {
    const from = new URL(startUrl);
    const { target, status } = await this.followAddress(startUrl);
    const lastSegment = (u: URL) => u.pathname.replace(/\/+$/, "").split("/").pop();
    if (
      !target ||
      status >= 300 ||
      target.hostname !== from.hostname ||
      isUnderPathPrefix(target.href, same.pathPrefix) ||
      lastSegment(target) !== lastSegment(from)
    ) {
      return same;
    }
    const folder = target.pathname.replace(/\/+$/, "").split("/").slice(0, -1).join("/");
    const moved: DiscoveryStart = {
      url: folder ? target.origin + folder : target.origin,
      pathPrefix: folder || undefined,
      startUrl: target.href,
      moved: true,
    };
    logger.info(
      { from: startUrl, to: target.href, pathPrefix: moved.pathPrefix },
      "Start page moved; crawling the folder it moved to",
    );
    return moved;
  }

  /** Fetch an address following every redirect: where it ended up (if it moved) and how. */
  private async followAddress(address: string): Promise<{ target?: URL; status: number }> {
    const hop: { last?: URL } = {};
    const response = await this.get(
      address,
      {
        timeout: 10000,
        maxContentLength: 5 * 1024 * 1024,
        headers: { "User-Agent": HAY_USER_AGENT },
      },
      (_from, to) => {
        hop.last = to;
        return true;
      },
    );
    return { target: hop.last, status: response.status };
  }

  /**
   * A help center that moved to a sibling host (help.acme.com redirects to docs.acme.com)
   * has every sitemap entry and every link on the new host, so nothing is "on this site" and
   * the site comes back empty. When `url` redirects to a sibling host, that host becomes the
   * site: returns the URL it redirects to, else null. Each hop is SSRF-checked by `get`.
   */
  private async followSiteMove(url: string): Promise<string | null> {
    const hop: { last?: URL } = {};
    try {
      const response = await this.get(
        url,
        {
          timeout: 10000,
          maxContentLength: 5 * 1024 * 1024,
          headers: { "User-Agent": HAY_USER_AGENT },
        },
        (from, to) => {
          if (isSamePageRedirect(from, to)) return true;
          if (!isSiblingHost(from.hostname, to.hostname)) return false;
          hop.last = to;
          return true;
        },
      );
      const target = hop.last;
      if (!target || target.hostname === this.baseUrl.hostname || response.status >= 400) {
        return null;
      }
      logger.info(
        { from: this.baseUrl.hostname, to: target.hostname },
        "Site moved to another host",
      );
      this.baseUrl = target;
      return target.href;
    } catch (error) {
      logger.debug({ err: error, url }, "Could not check whether the site moved");
      return null;
    }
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
      const response = await axios.get(current, {
        ...config,
        headers: { Accept: PAGE_ACCEPT, ...(config.headers as Record<string, string> | undefined) },
        ...PINNED_REQUEST_CONFIG,
        // `timeout` only bounds idle time; this bounds the whole response.
        signal: AbortSignal.timeout(MAX_RESPONSE_MS),
      });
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
    // Score each URL once; scoring parses the URL.
    const sorted = entries
      .map((entry, index) => ({ entry, index, score: this.scoreUrl(entry.url) }))
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map(({ entry }) => entry);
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
          if (this.shouldQueue(absoluteUrl)) {
            urls.push(absoluteUrl);
          }
        } catch {
          // Invalid URL, skip
        }
      }
    });

    return urls;
  }

  /**
   * In the crawl scope, and not an anchor or a common non-content page (files, attachments and
   * sort/filter variants are already dropped by inScope; listing pages like ?page=2 are kept so
   * their links are followed).
   */
  private shouldQueue(url: string): boolean {
    return (
      this.inScope(url, this.pathPrefix) &&
      !url.includes("#") &&
      !url.includes("/login") &&
      !url.includes("/register") &&
      !url.includes("/signup") &&
      !url.includes("/signin")
    );
  }

  /** Where an unfollowed redirect points, when the crawl may go there; else null. */
  private redirectTarget(url: string, response: AxiosResponse): string | null {
    const location: unknown = response.headers["location"];
    if (response.status < 300 || response.status >= 400 || typeof location !== "string") {
      return null;
    }
    try {
      const target = new URL(location, url).href;
      return this.shouldQueue(target) ? target : null;
    } catch {
      return null;
    }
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

  /**
   * Why the first URL of a crawl was dropped. The per-URL skips are mostly debug logs, so an
   * empty crawl reports this one at warn level: it tells a moved site from a blocked one.
   */
  private firstSkip: { url: string; reason: string; status?: number; location?: string } | null =
    null;

  private noteSkip(url: string, reason: string, status?: number, location?: unknown): void {
    this.firstSkip ??= {
      url,
      reason,
      ...(status === undefined ? {} : { status }),
      ...(typeof location === "string" ? { location } : {}),
    };
  }

  private async discoverPages(): Promise<void> {
    const initialQueueSize = this.urlQueue.length;
    let processedCount = 0;
    // Listing pages (?page=2) are fetched only to follow their links and do not count as
    // discovered pages; this bounds how many of them one crawl fetches.
    let listingPagesLeft = this.maxPages;
    // The page a crawl starts from, and where it redirects to ("/" → "/en/").
    let entryUrl = this.hasSitemap ? null : this.urlQueue[0];
    let entryRedirectsLeft = MAX_REDIRECTS;
    let fruitlessRenders = 0;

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
      const listingOnly = isPaginationUrl(url);
      if (listingOnly && listingPagesLeft-- <= 0) {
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
          this.noteSkip(url, "error status", response.status);
          continue;
        }

        // A redirect to a different page comes back as its 3xx and is skipped, except from the
        // page the crawl starts at: help centers send "/" to "/en/", and with the only queued
        // URL skipped the whole site would come back empty.
        let redirectFollowed = false;
        if (url === entryUrl) {
          // A site that moved to a sibling host (help.acme.com → docs.acme.com) is crawled there.
          const location: unknown = response.headers["location"];
          if (response.status >= 300 && response.status < 400 && typeof location === "string") {
            try {
              const moved = new URL(location, url);
              if (isSiblingHost(new URL(url).hostname, moved.hostname)) this.baseUrl = moved;
            } catch {
              // Not a URL: redirectTarget ignores it too.
            }
          }
          const target = this.redirectTarget(url, response);
          if (target && entryRedirectsLeft-- > 0) {
            entryUrl = target;
            this.urlQueue.push(target);
            redirectFollowed = true;
          }
        }
        if (response.status >= 300 && response.status < 400 && !redirectFollowed) {
          this.noteSkip(
            url,
            "redirect not followed",
            response.status,
            response.headers["location"],
          );
        }

        if (response.status === 200) {
          const html = response.data;
          const kind = responseKind(response);

          if (!kind || isBotChallenge(html, response.headers)) {
            logger.debug({ url }, "Skipping URL: not an HTML page or text document");
            this.noteSkip(url, kind ? "bot-protection challenge" : "not HTML or text", 200);
            continue;
          }

          // A text document (llms.txt, raw markdown) is a page, but has no links to follow.
          if (kind === "text") {
            if (!listingOnly) {
              this.discoveredPages.push({
                url,
                title: textTitle(html, url),
                description: "",
                discoveredAt: new Date(),
                selected: true,
              });
            }
            continue;
          }

          // Skip client-side redirects (meta refresh, "Redirecting..." pages)
          if (this.isClientSideRedirect(html)) {
            logger.debug({ url }, "Skipping URL: client-side redirect detected");
            this.noteSkip(url, "client-side redirect", 200);
            continue;
          }

          // A page drawn by JavaScript has no links in its HTML, so the crawl would stop here:
          // read the links (and the title) from the rendered page instead.
          let newUrls = this.extractUrls(html, url);
          let pageHtml: string = html;
          if (newUrls.length === 0 && !this.hasSitemap && this.rendersLeft > 0) {
            this.rendersLeft--;
            const rendered = await this.renderForLinks(url);
            if (rendered) {
              pageHtml = rendered;
              newUrls = this.extractUrls(rendered, url);
            }
            // Rendering that keeps finding nothing is a site whose pages really have no links
            // in scope (plain leaf pages), not one drawn by JavaScript: stop paying for it.
            fruitlessRenders = newUrls.length === 0 ? fruitlessRenders + 1 : 0;
            if (fruitlessRenders >= MAX_FRUITLESS_RENDERS) this.rendersLeft = 0;
          }

          const $ = cheerio.load(pageHtml);

          // Extract page metadata
          const title = pageTitle($);
          const description =
            $('meta[name="description"]').attr("content") ||
            $('meta[property="og:description"]').attr("content") ||
            "";

          if (!listingOnly) {
            this.discoveredPages.push({
              url,
              title: title.trim(),
              description: description.trim(),
              discoveredAt: new Date(),
              selected: true, // Default to selected
            });
          }

          // Queue the new URLs found on the page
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
        this.noteSkip(url, error instanceof Error ? error.message : "fetch failed");
      }

      // Delay between pages to avoid rate limiting
      await this.delay(100);
    }
  }

  /**
   * The page as a browser draws it, for a page whose HTML has no links to follow. Undefined
   * when rendering fails or lands on a bot challenge; the crawl then carries on without it.
   */
  private async renderForLinks(url: string): Promise<string | undefined> {
    try {
      const rendered = await headlessBrowserService.renderPage(url);
      if (isBotChallenge(rendered)) return undefined;
      logger.debug({ url }, "No links in the page's HTML; read them from the rendered page");
      return rendered;
    } catch (error) {
      logger.debug({ err: error, url }, "Could not render page to find its links");
      return undefined;
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
