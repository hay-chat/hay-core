/**
 * Turns a document's stored content into the HTML of an article page.
 *
 * Document content is untrusted wherever it came from (the editor, an upload,
 * a crawled site, a plugin), so whatever the source format, the last step
 * before the page is always the editor's HTML allow-list.
 */
import path from "path";
import { ImportMethod } from "@server/entities/document.entity";
import { createLogger } from "@server/lib/logger";
import { DocumentRejectedError } from "@server/processors/base.processor";
import { runWorker } from "@server/processors/run-worker";
import { signDocumentImageUrls } from "@server/services/media-url.service";
import { sanitizeEditorHtml } from "@server/utils/sanitize-html";
import { ARTICLE_MAX_LENGTH } from "../public-content";
import { escapeHtml, raw, type SafeHtml } from "./html";

const logger = createLogger("help-center-article");

/** Same extension as this module: .ts under tsx/ts-jest, .js in the build. */
const MARKDOWN_WORKER = path.join(__dirname, `markdown.worker${path.extname(__filename)}`);

/**
 * Markdown parsing is quadratic on some inputs, and anyone who can edit a
 * document chooses the input. It therefore runs in a worker thread that is
 * stopped after this long, so one article can never hold up the server.
 */
const MARKDOWN_TIMEOUT_MS = 3_000;
const MARKDOWN_MAX_HEAP_MB = 128;
/** Larger documents are shown as plain text without trying. */
const MARKDOWN_MAX_LENGTH = 300_000;

/** Rendered bodies by document version, so a page view rarely parses anything. */
const RENDER_CACHE_MAX_ENTRIES = 300;
const RENDER_CACHE_MAX_CHARS = 50_000_000;
/** Larger bodies are rendered for each view rather than crowding out the others. */
const RENDER_CACHE_MAX_ENTRY_CHARS = 2_000_000;
/**
 * How long the plain-text fallback for a failed parse is served before trying
 * again: the failure may be passing load, or the document may always fail.
 */
const FALLBACK_HOLD_MS = 30_000;

interface CachedBody {
  html: string;
  /** Set on a fallback, which is only good for a while. */
  expiresAt?: number;
}

const renderCache = new Map<string, CachedBody>();
let cachedChars = 0;
/** Renders under way, so concurrent views of one article share one. */
const rendering = new Map<string, Promise<string>>();

/** Links the editor writes to another document of the organization. Group 1 is its id8. */
const DOCUMENT_LINK =
  /href="\/documents\/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[^"]*"/gi;

/**
 * Sanitised article HTML adjusted for its place on the page:
 *
 * - The page's own `<h1>` is the article title, so when the body has
 *   headings of level 1 every heading moves down a level (h6 stays h6).
 * - Images decode off the main thread, and all but the first, which may be in
 *   view when the page opens, load only as the visitor scrolls near them.
 *
 * Runs on sanitiser output, where `<` only ever opens a tag.
 */
export function prepareForPage(sanitized: string): string {
  const demoted = /<h1[\s>]/i.test(sanitized)
    ? sanitized.replace(
        /<(\/?)h([1-6])(?=[\s>])/gi,
        (_match, slash: string, level: string) => `<${slash}h${Math.min(Number(level) + 1, 6)}`,
      )
    : sanitized;
  let images = 0;
  return demoted.replace(/<img(?=[\s>/])/gi, () =>
    images++ === 0 ? '<img decoding="async"' : '<img loading="lazy" decoding="async"',
  );
}

/** The text as paragraphs, for content that could not be parsed as markdown. */
function plainTextHtml(content: string): string {
  return content
    .split(/\n{2,}/)
    .filter((paragraph) => paragraph.trim())
    .map((paragraph) => `<p>${escapeHtml(paragraph.trim()).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** `transient` marks a fallback that a later attempt might improve on. */
async function markdownToHtml(content: string): Promise<{ html: string; transient: boolean }> {
  if (!content) return { html: "", transient: false };
  if (content.length > MARKDOWN_MAX_LENGTH) {
    return { html: plainTextHtml(content), transient: false };
  }
  try {
    const parsed = await runWorker<string>(
      MARKDOWN_WORKER,
      { content },
      { timeoutMs: MARKDOWN_TIMEOUT_MS, maxOldGenerationSizeMb: MARKDOWN_MAX_HEAP_MB },
    );
    return { html: parsed, transient: false };
  } catch (error) {
    logger.warn({ err: error }, "Could not render an article as markdown; showing it as text");
    // A refused or stopped job: the pool was full, or time or memory ran out.
    return { html: plainTextHtml(content), transient: error instanceof DocumentRejectedError };
  }
}

async function renderSource(
  content: string,
  importMethod: string,
): Promise<{ html: string; transient: boolean }> {
  const source =
    importMethod === ImportMethod.EDITOR
      ? { html: content, transient: false }
      : await markdownToHtml(content);
  return { html: sanitizeEditorHtml(source.html), transient: source.transient };
}

/**
 * Sanitised article HTML. Editor documents already hold HTML; every other
 * import method holds markdown or plain text.
 */
export async function sanitizedArticleHtml(content: string, importMethod: string): Promise<string> {
  return (await renderSource(content, importMethod)).html;
}

/** Total length of the cached bodies. */
export function renderCacheSize(): number {
  return cachedChars;
}

function forget(key: string): void {
  cachedChars -= renderCache.get(key)?.html.length ?? 0;
  renderCache.delete(key);
}

/** Store a body, dropping the oldest ones until it fits both budgets. */
function remember(key: string, body: CachedBody): void {
  forget(key);
  if (body.html.length > RENDER_CACHE_MAX_ENTRY_CHARS) return;
  for (const oldest of renderCache.keys()) {
    const fits =
      renderCache.size < RENDER_CACHE_MAX_ENTRIES &&
      cachedChars + body.html.length <= RENDER_CACHE_MAX_CHARS;
    if (fits) break;
    forget(oldest);
  }
  renderCache.set(key, body);
  cachedChars += body.html.length;
}

async function cachedArticleHtml(article: {
  id: string;
  updatedAt: Date;
  content: string;
  importMethod: string;
}): Promise<string> {
  const key = `${article.id}:${new Date(article.updatedAt).getTime()}`;
  const cached = renderCache.get(key);
  if (cached && (cached.expiresAt === undefined || cached.expiresAt > Date.now())) {
    return cached.html;
  }
  let pending = rendering.get(key);
  if (!pending) {
    // Cut before any work on this thread; the page says that the article is cut.
    pending = renderSource(article.content.slice(0, ARTICLE_MAX_LENGTH), article.importMethod)
      .then(({ html, transient }) => {
        const body = prepareForPage(html);
        const expiresAt = transient ? Date.now() + FALLBACK_HOLD_MS : undefined;
        remember(key, { html: body, expiresAt });
        return body;
      })
      .finally(() => rendering.delete(key));
    rendering.set(key, pending);
  }
  return pending;
}

/**
 * The article body, ready for the page: sanitised, with links between
 * documents pointing at their article page (which answers 404 unless that
 * document is on the site too) and private document images signed so an
 * anonymous visitor can load them.
 */
export async function renderArticleBody(
  article: { id: string; updatedAt: Date; content: string; importMethod: string },
  organizationId: string,
  href: (path: string) => string,
): Promise<SafeHtml> {
  const sanitized = (await cachedArticleHtml(article)).replace(
    DOCUMENT_LINK,
    (_match, documentId8: string) =>
      `href="${escapeHtml(href(`/articles/${documentId8.toLowerCase()}`))}"`,
  );
  return raw(await signDocumentImageUrls(sanitized, organizationId));
}
