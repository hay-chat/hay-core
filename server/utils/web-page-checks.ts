/**
 * Pure checks the website scraper and importer use to decide what is a page
 * worth importing. No I/O, so they stay real when tests mock the scraper.
 */
import { URL } from "url";
import type { AxiosResponse } from "axios";

/** How synced pages are chunked for embedding. */
export const PAGE_CHUNK_SIZE = 1000;
export const PAGE_CHUNK_OVERLAP = 200;

/**
 * Most markdown one website page contributes. A real help-center article is a few KB; anything
 * past this is a dump (a rendered spreadsheet, every release note ever) that would cost
 * hundreds of embeddings and minutes of the single sync worker.
 */
export const WEBSITE_MAX_MARKDOWN_CHARS = 200_000;

/** The chunks WEBSITE_MAX_MARKDOWN_CHARS produces; a backstop for the embedding step. */
export const WEBSITE_MAX_CHUNKS_PER_PAGE = Math.ceil(
  WEBSITE_MAX_MARKDOWN_CHARS / (PAGE_CHUNK_SIZE - PAGE_CHUNK_OVERLAP),
);

/** Response types that are HTML pages. */
const HTML_CONTENT_TYPES = ["text/html", "application/xhtml+xml"];
/** Response types that are documents as they are (llms.txt, raw markdown docs). */
const TEXT_CONTENT_TYPES = ["text/plain", "text/markdown", "text/x-markdown"];

/**
 * Paths that serve files even though they carry no file extension: Zendesk
 * `/hc/<locale>/article_attachments/<id>`, Freshdesk/Zendesk `/attachments/<id>`.
 */
const ATTACHMENT_PATH = /\/(article_attachments|attachments)(\/|$)/i;
const FILE_EXTENSION =
  /\.(pdf|doc|docx|xls|xlsx|csv|ppt|pptx|zip|gz|tar|rar|7z|png|jpe?g|gif|svg|webp|ico|mp3|mp4|mov|avi|webm|exe|dmg|msi|apk|iso)$/i;
/** Re-orderings and filters of a listing: the same pages again, in another order. */
const VARIANT_QUERY_PARAMS = ["sort_by", "sort_order", "filter_by"];
/** Pagination of a listing. Followed to discover links, never imported. */
const PAGINATION_QUERY_PARAMS = ["page", "per_page"];

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * True when a URL can lead to content: not an obvious file download, not an
 * attachment endpoint, not a sort/filter variant of a listing. Such URLs are
 * fetched (to import them, or to follow their links).
 */
export function isCrawlableUrl(url: string): boolean {
  const parsed = parse(url);
  if (!parsed) return false;
  if (FILE_EXTENSION.test(parsed.pathname) || ATTACHMENT_PATH.test(parsed.pathname)) {
    return false;
  }
  // WordPress media-library item (`/?attachment_id=123`): a page around one uploaded file.
  if (parsed.searchParams.has("attachment_id")) return false;
  return !VARIANT_QUERY_PARAMS.some((param) => parsed.searchParams.has(param));
}

/**
 * True when a sub-sitemap lists a site's media rather than its pages, going by its file name:
 * Yoast's `attachment-sitemap.xml`, `image-sitemap-1.xml`, `image-sitemap-index-1.xml`. On
 * WordPress these list one "attachment page" per uploaded image, often many more than the site
 * has pages, and they redirect to the file.
 */
export function isMediaSitemapUrl(url: string): boolean {
  const parsed = parse(url);
  if (!parsed) return false;
  const file = parsed.pathname.split("/").pop() ?? "";
  return /(^|[-_.])(attachments?|images?|media)[-_.]sitemap/i.test(file);
}

/**
 * True for page 2, 3, ... of a listing (`?page=2`, `?per_page=50`): worth following to find the
 * articles it links to, not worth importing. A non-numeric `page` (`index.php?page=faq`) is a
 * route, not pagination, and is a real page.
 */
export function isPaginationUrl(url: string): boolean {
  const parsed = parse(url);
  if (!parsed) return false;
  return PAGINATION_QUERY_PARAMS.some((param) =>
    /^\d+$/.test(parsed.searchParams.get(param) ?? ""),
  );
}

/** True when a URL is worth importing as a document. */
export function isImportableUrl(url: string): boolean {
  return isCrawlableUrl(url) && !isPaginationUrl(url);
}

/** True when `url` is the prefix path itself or below it ("/docs" matches "/docs/a", not "/docsx"). */
export function isUnderPathPrefix(url: string, pathPrefix: string | undefined): boolean {
  if (!pathPrefix) return true;
  const parsed = parse(url);
  if (!parsed) return false;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return pathname === pathPrefix || pathname.startsWith(pathPrefix + "/");
}

function headerValue(headers: AxiosResponse["headers"] | undefined, name: string): string {
  const value: unknown = headers?.[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  return "";
}

/**
 * What a response is as a document: an HTML page, a text document (plain text or
 * markdown), or nothing importable (PDF, spreadsheet, image, JSON, a download).
 * A missing Content-Type counts as HTML when the body is text.
 */
export function responseKind(
  response: Pick<AxiosResponse, "headers" | "data">,
): "html" | "text" | null {
  if (/^\s*attachment/i.test(headerValue(response.headers, "content-disposition"))) {
    return null;
  }
  if (typeof response.data !== "string") return null;
  const contentType = headerValue(response.headers, "content-type")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!contentType || HTML_CONTENT_TYPES.includes(contentType)) return "html";
  if (TEXT_CONTENT_TYPES.includes(contentType)) return "text";
  return null;
}

/** True when a response is an HTML page (see responseKind). */
export function isHtmlResponse(response: Pick<AxiosResponse, "headers" | "data">): boolean {
  return responseKind(response) === "html";
}

/** Titles of bot-protection interstitials (Cloudflare, DDoS-Guard). */
const CHALLENGE_TITLE =
  /<title[^>]*>\s*(just a moment\.\.\.|attention required! \| cloudflare|performing security verification|ddos-guard)\s*<\/title>/i;
/** Challenge pages are small; an article that mentions captchas is not. */
const CHALLENGE_MAX_HTML = 64 * 1024;

/**
 * True when a response is a bot-protection challenge instead of the page: the
 * `cf-mitigated: challenge` header, or a small page whose <title> is a known
 * challenge title. Text in the body alone is not enough: real articles talk
 * about captchas and "verify you are human". Such a page is a failed fetch,
 * never a document.
 */
export function isBotChallenge(html: unknown, headers?: AxiosResponse["headers"]): boolean {
  if (/challenge/i.test(headerValue(headers, "cf-mitigated"))) return true;
  if (typeof html !== "string" || html.length > CHALLENGE_MAX_HTML) return false;
  return CHALLENGE_TITLE.test(html);
}
