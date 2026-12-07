/**
 * Pages a Help Score audit did not read.
 *
 * An audit's website source imports at most `maxPages` pages (and some fetches fail), so on
 * a large help center the coverage analysis used to call a topic "missing" when its page
 * simply was not among the ones read: GitLab's billing pages, Customer.io's AI page. The
 * site's sitemap lists those pages for the price of a few requests and no page fetch, so
 * the analysis can tell "not documented" from "documented on a page we did not read".
 *
 * @module services/docs-audit-unread
 */

import { documentSourceRepository } from "@server/repositories/document-source.repository";
import { WebScraperService } from "@server/services/web-scraper.service";
import { isWebsiteSource, toPathPrefix } from "@server/services/importers/website-importer";
import { createLogger } from "@server/lib/logger";

const logger = createLogger("docs-audit");

/** Most unread paths handed to the coverage prompt (about 10 tokens each). */
export const MAX_UNREAD_PATHS = 2000;
/** The sitemap is a nice-to-have: an audit never waits longer than this for it. */
const LISTING_TIMEOUT_MS = 30_000;

export interface UnreadPages {
  /** URL paths (with query) the site lists and the audit did not read, best first, capped. */
  paths: string[];
  /** How many unread pages the sitemap lists in all (paths may be capped below this). */
  total: number;
}

/** Same page, however it was written: no fragment, no trailing slash, lower-case host. */
function pageKey(raw: string): string | null {
  try {
    const url = new URL(raw);
    return `${url.host.toLowerCase().replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}${url.search}`;
  } catch {
    return null;
  }
}

function timeout<T>(ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(fallback), ms).unref());
}

/**
 * The pages of the organization's capped website sources that their sitemaps list and
 * `readUrls` (the source URLs of the documents analysed) do not include. Null when there is
 * nothing to add: no capped website source, no sitemap, or every listed page was read.
 * Never throws and never takes longer than LISTING_TIMEOUT_MS per source.
 */
export async function listUnreadPages(
  organizationId: string,
  readUrls: (string | null | undefined)[],
  scraper: Pick<WebScraperService, "getSitemapEntries"> = new WebScraperService(),
): Promise<UnreadPages | null> {
  try {
    const read = new Set(readUrls.map((u) => (u ? pageKey(u) : null)).filter(Boolean));
    const seen = new Set<string>();
    const paths: string[] = [];

    const sources = await documentSourceRepository.findByOrganization(organizationId);
    for (const source of sources) {
      if (!isWebsiteSource(source)) continue;
      const config = (source.config ?? {}) as Record<string, unknown>;
      const url = typeof config.url === "string" ? config.url : source.externalRootId;
      // Only a capped source leaves listed pages unread on purpose.
      if (!url || typeof config.maxPages !== "number") continue;
      const pathPrefix =
        typeof config.pathPrefix === "string" ? toPathPrefix(config.pathPrefix) : undefined;

      // No maxPages: the scraper's own ceiling applies, well above an audit's cap.
      const entries = await Promise.race([
        scraper.getSitemapEntries(url, { pathPrefix }),
        timeout(LISTING_TIMEOUT_MS, []),
      ]);
      for (const entry of entries) {
        const key = pageKey(entry.url);
        if (!key || read.has(key) || seen.has(key)) continue;
        seen.add(key);
        const parsed = new URL(entry.url);
        paths.push(`${parsed.pathname}${parsed.search}`);
      }
    }

    if (paths.length === 0) return null;
    return { paths: paths.slice(0, MAX_UNREAD_PATHS), total: paths.length };
  } catch (error) {
    logger.warn({ error, organizationId }, "Could not list the pages the audit did not read");
    return null;
  }
}
