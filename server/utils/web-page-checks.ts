/**
 * Pure checks the website scraper and importer use to decide what is a page
 * worth importing. No I/O, so they stay real when tests mock the scraper.
 */
import { URL } from "url";
import type { AxiosResponse } from "axios";

/** Response types a page fetch accepts. Anything else (PDF, xlsx, images, JSON) is not a page. */
const HTML_CONTENT_TYPES = ["text/html", "application/xhtml+xml"];

/**
 * Paths that serve files even though they carry no file extension: Zendesk
 * `/hc/<locale>/article_attachments/<id>`, Freshdesk/Zendesk `/attachments/<id>`.
 */
const ATTACHMENT_PATH = /\/(article_attachments|attachments)(\/|$)/i;
const FILE_EXTENSION =
  /\.(pdf|doc|docx|xls|xlsx|csv|ppt|pptx|zip|gz|tar|rar|7z|png|jpe?g|gif|svg|webp|ico|mp3|mp4|mov|avi|webm|exe|dmg|msi|apk|iso)$/i;
/** Listing-page variants that multiply one page into hundreds (sorting, filtering, pagination). */
const VARIANT_QUERY_PARAMS = ["sort_by", "sort_order", "filter_by", "page", "per_page"];

/**
 * True when a URL can be a content page worth importing: not an obvious file
 * download, not an attachment endpoint, not a sort/filter/pagination variant.
 */
export function isCrawlableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (FILE_EXTENSION.test(parsed.pathname) || ATTACHMENT_PATH.test(parsed.pathname)) {
    return false;
  }
  for (const param of VARIANT_QUERY_PARAMS) {
    if (parsed.searchParams.has(param)) return false;
  }
  return true;
}

/** True when `url` is the prefix path itself or below it ("/docs" matches "/docs/a", not "/docsx"). */
export function isUnderPathPrefix(url: string, pathPrefix: string | undefined): boolean {
  if (!pathPrefix) return true;
  let pathname: string;
  try {
    pathname = new URL(url).pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
  return pathname === pathPrefix || pathname.startsWith(pathPrefix + "/");
}

function headerValue(headers: AxiosResponse["headers"] | undefined, name: string): string {
  const value: unknown = headers?.[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  return "";
}

/**
 * True when a response is an HTML page: `text/html` or `application/xhtml+xml`,
 * not served as a download. A missing Content-Type is accepted when the body is text.
 */
export function isHtmlResponse(response: Pick<AxiosResponse, "headers" | "data">): boolean {
  if (/^\s*attachment/i.test(headerValue(response.headers, "content-disposition"))) {
    return false;
  }
  const contentType = headerValue(response.headers, "content-type")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!contentType) return typeof response.data === "string";
  return HTML_CONTENT_TYPES.includes(contentType);
}

const CHALLENGE_MARKERS = [
  /performing security verification/i,
  /checking (if the site connection is secure|your browser before accessing)/i,
  /enable javascript and cookies to continue/i,
  /verify you are human/i,
  /<title>\s*just a moment\.\.\.\s*<\/title>/i,
];

/**
 * True when a response is a bot-protection challenge (Cloudflare and similar)
 * instead of the page: the `cf-mitigated: challenge` header, or a short page
 * that carries one of the challenge texts. Such a page is a failed fetch,
 * never a document.
 */
export function isBotChallenge(html: unknown, headers?: AxiosResponse["headers"]): boolean {
  if (/challenge/i.test(headerValue(headers, "cf-mitigated"))) return true;
  if (typeof html !== "string") return false;
  // Real pages can mention these words, but a challenge page is small; skip big pages.
  if (html.length > 200_000) return false;
  return CHALLENGE_MARKERS.some((marker) => marker.test(html));
}
