/**
 * Website Document Importer (built-in)
 *
 * Implements the same DocumentImporterContract that document_importer plugins
 * expose, but for a plain website — so a website can be a first-class
 * DocumentSource (synced, deduped, freshness-tracked) without being a plugin.
 *
 * Resolution: a website DocumentSource carries pluginId === WEBSITE_PLUGIN_ID,
 * which the sync service maps to this importer instead of a plugin router.
 *
 * Discovery strategy (decided): sitemap-first. When a sitemap exists we get the
 * full URL list plus per-page `<lastmod>`, giving cheap incremental sync. When
 * no sitemap exists we fall back to a single bounded crawl (maxPages cap) with
 * no per-page freshness — every sync refetches those pages.
 *
 * Scope (optional, from config): `pathPrefix` keeps only pages under that path
 * (e.g. "/docs" for example.com/docs), and `maxPages` caps the page count,
 * keeping the sitemap's highest-priority pages. Both are set at creation.
 *
 * Statelessness: the contract is called many times per run (cursor pagination)
 * but a fresh importer is constructed per sync run. We enumerate once and cache
 * for the lifetime of the instance; the cursor is a numeric offset into the
 * enumeration. A run that resumes from a cursor reuses the previous run's
 * enumeration (process-wide cache below), so the offset points into the same
 * list and a slow crawl is not repeated on every run. A run that starts from
 * the beginning always enumerates afresh.
 */

import { URL } from "url";
import { WebScraperService } from "@server/services/web-scraper.service";
import {
  WEBSITE_MAX_MARKDOWN_CHARS,
  isBotChallenge,
  isUnderPathPrefix,
} from "@server/utils/web-page-checks";
import { HtmlProcessor } from "@server/processors/html.processor";
import { headlessBrowserService } from "@server/services/headless-browser.service";
import { isExtractionPoor } from "@server/utils/extraction-quality";
import { validateUrlForSSRF } from "@server/utils/ssrf";
import { createLogger } from "@server/lib/logger";
import type { DocumentSource } from "@server/entities/document-source.entity";
import type {
  DocumentImporterContract,
  DocumentImporterExternalPage,
  DocumentImporterFetchedPage,
  DocumentImporterPageChange,
  DocumentImporterRoot,
} from "@server/types/plugin-sdk.types";

const logger = createLogger("website-importer");

/** Sentinel pluginId stored on website DocumentSources (they are not plugins). */
export const WEBSITE_PLUGIN_ID = "core:website";
/** sourceType stored on website DocumentSources. */
export const WEBSITE_SOURCE_TYPE = "website";

/** True when a DocumentSource is a built-in website source. */
export function isWebsiteSource(source: Pick<DocumentSource, "pluginId">): boolean {
  return source.pluginId === WEBSITE_PLUGIN_ID;
}

/**
 * How many pages to return per discover()/listChanges() call. The sync's resume cursor only moves
 * between batches, so one batch must fit well inside its 50-second budget. Pages take about 2 s
 * and the sync fetches website pages 4 at a time, so a batch of 20 takes about 10 s.
 */
const PAGE_SIZE = 20;

type EnumeratedPage = { url: string; lastmod?: string; title?: string };

/**
 * Enumerations kept between sync runs of the same source, for runs that resume from a cursor.
 * Without it every run of a no-sitemap site re-crawls the whole site (minutes), spends its
 * budget there and imports nothing — the run never advances its cursor and loops forever.
 * In-process only: after a restart a resumed run enumerates again, as before.
 */
const RESUME_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const RESUME_CACHE_MAX_ENTRIES = 200;
const resumeCache = new Map<string, { key: string; at: number; pages: EnumeratedPage[] }>();

/** Test seam: forget cached enumerations. */
export function clearWebsiteEnumerationCache(): void {
  resumeCache.clear();
}

/** Optional crawl scope stored on a website source's config. */
export type WebsiteScope = { pathPrefix?: string; maxPages?: number };

/**
 * Normalize a URL path to a scope prefix: no trailing slash, and undefined for
 * the site root (no scoping). "/docs/" -> "/docs", "/" -> undefined.
 */
export function toPathPrefix(pathname: string): string | undefined {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? undefined : trimmed;
}

export { isUnderPathPrefix };

/** Most markdown one page contributes (see WEBSITE_MAX_MARKDOWN_CHARS). */
export const MAX_PAGE_MARKDOWN_CHARS = WEBSITE_MAX_MARKDOWN_CHARS;

export class WebsiteImporter implements DocumentImporterContract {
  private readonly scraper = new WebScraperService();
  private readonly htmlProcessor = new HtmlProcessor();
  private enumeration?: EnumeratedPage[];

  /**
   * `onCrawlProgress` is called for every page a no-sitemap crawl fetches: such a crawl takes
   * minutes, and whoever waits for the sync must be able to tell it from a hung one.
   */
  constructor(
    private readonly source: DocumentSource,
    onCrawlProgress?: (progress: { discovered: number; currentUrl?: string }) => void,
  ) {
    if (onCrawlProgress) {
      this.scraper.on("discovery-progress", (p: { processed: number; currentUrl?: string }) =>
        onCrawlProgress({ discovered: p.processed, currentUrl: p.currentUrl }),
      );
    }
  }

  /** The site URL to crawl, from config.url (falls back to externalRootId). */
  private baseUrl(): string {
    const fromConfig = this.source.config?.url;
    const url = typeof fromConfig === "string" ? fromConfig : this.source.externalRootId;
    if (!url) {
      throw new Error(`Website source ${this.source.id} has no url in config or externalRootId`);
    }
    return url;
  }

  /** The page the source was added with, when it is not the scope's root (config.startUrl). */
  private startUrl(): string | undefined {
    const value = (this.source.config ?? {}).startUrl;
    return typeof value === "string" ? value : undefined;
  }

  private scope(): WebsiteScope {
    const { pathPrefix, maxPages } = (this.source.config ?? {}) as Record<string, unknown>;
    return {
      pathPrefix: typeof pathPrefix === "string" ? toPathPrefix(pathPrefix) : undefined,
      maxPages: typeof maxPages === "number" && maxPages > 0 ? maxPages : undefined,
    };
  }

  /**
   * A website has a single implicit root: the site itself. Provided for
   * contract completeness; the create flow sets externalRootId directly and
   * never needs a picker.
   */
  async listRoots(): Promise<DocumentImporterRoot[]> {
    const url = this.baseUrl();
    return [{ id: url, label: new URL(url).hostname }];
  }

  async discover(input: { cursor?: string }): Promise<{
    pages: DocumentImporterExternalPage[];
    nextCursor?: string;
    total?: number;
  }> {
    const all = await this.enumerate(!!input.cursor);
    const offset = this.parseCursor(input.cursor);
    const slice = all.slice(offset, offset + PAGE_SIZE);

    const pages: DocumentImporterExternalPage[] = slice.map((page) => ({
      externalId: page.url,
      title: page.title ?? page.url,
      // No lastmod (crawl fallback / sitemap without <lastmod>) → treat as
      // "changed now" so the page is (re)fetched. fetchPage refines this from
      // the Last-Modified header when the server provides one.
      externalUpdatedAt: this.toIso(page.lastmod) ?? new Date().toISOString(),
      externalUrl: page.url,
    }));

    const next = offset + PAGE_SIZE;
    // We enumerate the whole site up front, so the total page count is known
    // and lets the sync engine render an "X of Y" progress bar.
    return { pages, nextCursor: next < all.length ? String(next) : undefined, total: all.length };
  }

  async fetchPage(input: { externalId: string }): Promise<DocumentImporterFetchedPage> {
    const url = input.externalId;
    await validateUrlForSSRF(url);

    const page = await this.scraper.fetchPageContent(url);
    if (!page) {
      throw new Error(`Failed to fetch page: ${url}`);
    }

    const markdown = page.format === "text" ? page.content : await this.extract(url, page);

    return {
      externalId: url,
      title: page.title,
      markdown: this.capMarkdown(url, markdown),
      externalUpdatedAt: this.toIso(page.lastModified) ?? new Date().toISOString(),
      externalUrl: url,
    };
  }

  /** An HTML page's markdown, re-rendered headless when static extraction is poor. */
  private async extract(url: string, page: { html: string; title: string }): Promise<string> {
    let processed = await this.htmlProcessor.process(Buffer.from(page.html), page.title);

    // Quality fallback: re-render with a headless browser when static HTML
    // yields poor extraction (JS-heavy pages). Mirrors the previous web-import
    // pipeline so converging onto sources is not a quality regression.
    if (isExtractionPoor(processed.content, page.html)) {
      try {
        const rendered = await headlessBrowserService.renderPage(url);
        // A browser that lands on a bot-protection challenge renders the challenge, not the page.
        if (isBotChallenge(rendered)) {
          throw new Error("headless render returned a bot-protection challenge");
        }
        const reprocessed = await this.htmlProcessor.process(Buffer.from(rendered), page.title);
        if (
          !isExtractionPoor(reprocessed.content, rendered) ||
          reprocessed.content.length > processed.content.length
        ) {
          processed = reprocessed;
        }
      } catch (err) {
        logger.warn({ err, url }, "Headless fallback failed, using static extraction");
      }
    }

    return processed.content;
  }

  private capMarkdown(url: string, markdown: string): string {
    if (markdown.length <= MAX_PAGE_MARKDOWN_CHARS) return markdown;
    logger.warn(
      { url, chars: markdown.length, kept: MAX_PAGE_MARKDOWN_CHARS },
      "Page markdown over the size cap, truncated",
    );
    return markdown.slice(0, MAX_PAGE_MARKDOWN_CHARS);
  }

  async listChanges(input: { since: string; cursor?: string }): Promise<{
    changes: DocumentImporterPageChange[];
    nextCursor?: string;
  }> {
    const all = await this.enumerate(!!input.cursor);
    const sinceMs = new Date(input.since).getTime();

    // A page is "changed" when its lastmod is newer than `since`. Pages without
    // a lastmod carry no freshness signal, so we conservatively treat them as
    // changed (the upsert path dedupes by Last-Modified where available).
    // Deletions are reconciled by the weekly full sweep, not here.
    const changed = all.filter((page) => {
      const iso = this.toIso(page.lastmod);
      if (!iso) return true;
      return new Date(iso).getTime() > sinceMs;
    });

    const offset = this.parseCursor(input.cursor);
    const slice = changed.slice(offset, offset + PAGE_SIZE);

    const changes: DocumentImporterPageChange[] = slice.map((page) => ({
      externalId: page.url,
      op: "upsert",
      externalUpdatedAt: this.toIso(page.lastmod),
    }));

    const next = offset + PAGE_SIZE;
    return { changes, nextCursor: next < changed.length ? String(next) : undefined };
  }

  /**
   * Enumerate the site's pages once, cached for this importer's lifetime.
   * Sitemap-first (carries lastmod); bounded crawl fallback otherwise. Then
   * scoped to pathPrefix, deduplicated, and capped at maxPages.
   */
  private async enumerate(resuming = false): Promise<EnumeratedPage[]> {
    if (this.enumeration) return this.enumeration;
    const configured = { base: this.baseUrl(), ...this.scope() };
    const { maxPages } = configured;
    const cacheKey = JSON.stringify([
      configured.base,
      configured.pathPrefix ?? null,
      maxPages ?? null,
    ]);
    // A run resumes when it was handed a cursor, or when the source still holds one from the run
    // before (a batch cut short by the budget restarts at its first page with a skip count).
    if (resuming || !!this.source.lastSyncCursor) {
      const cached = resumeCache.get(this.source.id);
      if (cached && cached.key === cacheKey && Date.now() - cached.at < RESUME_CACHE_TTL_MS) {
        this.enumeration = cached.pages;
        return this.enumeration;
      }
    }
    // The address the source was added with may only redirect (docs.acme.com to acme.com/docs):
    // crawl where it leads, with the scope moved along.
    const site = await this.scraper.resolveSite(
      configured.base,
      configured.pathPrefix,
      this.startUrl(),
    );
    const base = site.url;
    const pathPrefix = site.pathPrefix;
    const inScope = (page: EnumeratedPage) => isUnderPathPrefix(page.url, pathPrefix);
    const startUrl = site.startUrl;

    // The scraper scopes the sitemap to pathPrefix BEFORE it prioritizes and caps, so a big
    // site's sitemap still yields every in-scope page; it comes back best-first.
    let pages: EnumeratedPage[] = (
      await this.scraper.getSitemapEntries(base, { pathPrefix, maxPages })
    )
      .map((e) => ({ url: e.url, lastmod: e.lastmod }))
      .filter(inScope);
    let from = "sitemap";

    if (pages.length === 0) {
      // No sitemap (or nothing in it under the prefix): bounded single-pass crawl
      // from the scoped path. No per-page lastmod, so every sync refetches these.
      const start = pathPrefix ? new URL(pathPrefix, base).href : base;
      // skipSitemap: the sitemap was just read and had nothing in scope; reading it again would
      // queue the whole site. The crawl only queues and counts in-scope URLs, and stops at
      // maxPages: crawling past it only burns minutes of the single sync worker.
      const crawled = await this.scraper.discoverUrls(start, {
        maxPages,
        pathPrefix,
        skipSitemap: true,
        // The scope's root is often not a page (amaro.com/pages is a 404, /pages/help is the
        // help center): also start from the page the source was added with.
        alsoStartAt: startUrl ? [startUrl] : undefined,
      });
      pages = crawled.map((p) => ({ url: p.url, title: p.title })).filter(inScope);
      from = "crawl";
    }

    const seen = new Set<string>();
    pages = pages.filter((p) => !seen.has(p.url) && seen.add(p.url));
    const found = pages.length;
    if (maxPages) pages = pages.slice(0, maxPages);

    this.enumeration = pages;
    resumeCache.delete(this.source.id);
    resumeCache.set(this.source.id, { key: cacheKey, at: Date.now(), pages });
    while (resumeCache.size > RESUME_CACHE_MAX_ENTRIES) {
      const oldest = resumeCache.keys().next().value;
      if (oldest === undefined) break;
      resumeCache.delete(oldest);
    }
    logger.info(
      { sourceId: this.source.id, from, found, kept: pages.length, pathPrefix, maxPages },
      "Enumerated website pages",
    );
    return this.enumeration;
  }

  private parseCursor(cursor?: string): number {
    if (!cursor) return 0;
    const n = parseInt(cursor, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /** Normalize a sitemap <lastmod> or Last-Modified header to an ISO string. */
  private toIso(value?: string): string | undefined {
    if (!value) return undefined;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
}
