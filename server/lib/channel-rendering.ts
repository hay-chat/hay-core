/**
 * Channel-aware rendering (D13-12).
 *
 * The AI writes Markdown and the web chat shows product cards. Channels that
 * can't show either declare it in their package.json `hay-plugin.rendering`:
 *
 *   "rendering": { "markdown": "plain" | "whatsapp", "productRecommendations": "text" }
 *
 * - markdown "plain": Markdown is stripped (links become "text (url)").
 * - markdown "whatsapp": converted to WhatsApp's own *bold* / _italic_ / ~strike~.
 * - productRecommendations "text": product cards go out as a text list with links.
 *   Without it, product cards are not sent to the channel (the AI's reply is).
 *
 * Core never checks plugin ids: only the declaration.
 */

export interface ChannelRendering {
  markdown?: "markdown" | "plain" | "whatsapp";
  productRecommendations?: "text";
}

/** The product fields the text list reads (a `recommend_products` result item). */
export interface RecommendedProductLike {
  title?: unknown;
  sourceUrl?: unknown;
  available?: unknown;
  topVariant?: { price?: unknown; currency?: unknown; buyUrl?: unknown } | null;
}

/** Most products listed in one message (the tool already caps its results). */
const MAX_LISTED_PRODUCTS = 10;

function formatPrice(price: unknown, currency: unknown, language: string | null): string | null {
  if (typeof price !== "string" && typeof price !== "number") return null;
  const amount = typeof price === "number" ? price : parseFloat(price);
  if (!Number.isFinite(amount)) return null;
  if (typeof currency === "string" && /^[A-Z]{3}$/.test(currency)) {
    try {
      return new Intl.NumberFormat(language || "en", { style: "currency", currency }).format(
        amount,
      );
    } catch {
      return `${amount} ${currency}`;
    }
  }
  return String(price);
}

function httpUrl(value: unknown): string | null {
  const url = typeof value === "string" ? value.trim() : "";
  return /^https?:\/\//i.test(url) ? url : null;
}

/**
 * Product cards as plain text, one product per block:
 *   • Blue running shoe · R$ 299,90
 *   https://store.example/products/blue-shoe
 *   🛒 https://store.example/cart/123:1
 * The cart line is only there when the product has a buy link.
 * No translated words, so it reads the same in every language.
 */
export function renderProductList(
  products: RecommendedProductLike[],
  language: string | null,
): string {
  return products
    .filter((product) => typeof product.title === "string" && product.title.trim())
    .slice(0, MAX_LISTED_PRODUCTS)
    .map((product) => {
      const price = formatPrice(product.topVariant?.price, product.topVariant?.currency, language);
      const head = `• ${(product.title as string).trim()}${price ? ` · ${price}` : ""}`;
      const lines = [head];
      const url = httpUrl(product.sourceUrl);
      if (url) lines.push(url);
      const buyUrl = httpUrl(product.topVariant?.buyUrl);
      if (buyUrl) lines.push(`🛒 ${buyUrl}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

/**
 * "[text](url)" → "text (url)", or just the url when the text is the url.
 * Every part is bounded: message text is untrusted and can be very long.
 */
function inlineLinks(text: string): string {
  return text
    .replace(
      /!\[([^\]\n]{0,1000})\]\(([^)\s]{1,2048})(?:\s[^)]{0,1000})?\)/g,
      (_m, _alt: string, url: string) => url,
    )
    .replace(
      /\[([^\]\n]{1,1000})\]\(([^)\s]{1,2048})(?:\s[^)]{0,1000})?\)/g,
      (_m, label: string, url: string) => (label.trim() === url ? url : `${label} (${url})`),
    );
}

/**
 * Removes code fences, keeping the code. An opening fence pairs with the next one
 * after its first line, else with the last one on that line (the code is dropped).
 * Scans with indexOf so that it stays linear when a fence is never closed.
 */
function stripCodeFences(text: string): string {
  let out = "";
  let done = 0;
  for (let open = text.indexOf("```"); open >= 0; open = text.indexOf("```", done)) {
    const newline = text.indexOf("\n", open + 3);
    const lineEnd = newline < 0 ? text.length : newline;
    const bodyStart = newline < 0 ? text.length : newline + 1;
    let close = text.indexOf("```", bodyStart);
    let code = "";
    if (close >= 0) {
      code = text.slice(bodyStart, close).trimEnd();
    } else {
      close = text.lastIndexOf("```", lineEnd);
      if (close < open + 3) break;
    }
    out += text.slice(done, open) + code;
    done = close + 3;
  }
  return out + text.slice(done);
}

/**
 * "## Title ##" → heading("Title"); any other line is returned unchanged.
 * Parsed in steps because one pattern for the whole line is super-linear.
 */
function renderHeading(line: string, heading: (title: string) => string): string {
  const marker = /^\s{0,3}#{1,6}\s+(?=\S)/.exec(line);
  if (!marker) return line;
  const rest = line.slice(marker[0].length).trimEnd();
  // A title made only of "#" keeps one of them.
  const title = rest.replace(/(?<!#)#+$/, "").trimEnd() || "#";
  return /[\r\u2028\u2029]/.test(title) ? line : heading(title);
}

/** Line-level Markdown: headings, quotes, rules and bullets. */
function stripBlocks(text: string, heading: (title: string) => string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) // horizontal rules
    .map((line) =>
      renderHeading(line, heading)
        .replace(/^\s{0,3}>\s?/, "")
        .replace(/^(\s*)[-*+]\s+/, "$1• "),
    )
    .join("\n");
}

// `*x*` / `_x_` only at word edges, so snake_case and URLs are left alone.
const STAR_EMPHASIS = /(^|[\s(])\*(?!\s)([^*\n]+?)\*(?=[\s).,!?:;]|$)/gm;
const UNDERSCORE_EMPHASIS = /(^|[\s(])_(?!\s)([^_\n]+?)_(?=[\s).,!?:;]|$)/gm;

/** Markdown → plain text. */
export function stripMarkdown(text: string): string {
  let out = inlineLinks(stripCodeFences(text));
  out = stripBlocks(out, (title) => title);
  out = out
    .replace(/\*\*(?!\s)([^*\n]+?)\*\*/g, "$1")
    .replace(/__(?!\s)([^_\n]+?)__/g, "$1")
    .replace(/~~(?!\s)([^~\n]+?)~~/g, "$1")
    .replace(STAR_EMPHASIS, "$1$2")
    .replace(UNDERSCORE_EMPHASIS, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1");
  return out;
}

/** Markdown → WhatsApp formatting (*bold*, _italic_, ~strike~; code is native). */
export function markdownToWhatsApp(text: string): string {
  const BOLD = "\u0000B\u0000";
  let out = inlineLinks(text);
  out = stripBlocks(out, (title) => `${BOLD}${title}${BOLD}`);
  out = out
    .replace(/\*\*(?!\s)([^*\n]+?)\*\*/g, `${BOLD}$1${BOLD}`)
    .replace(/__(?!\s)([^_\n]+?)__/g, `${BOLD}$1${BOLD}`)
    .replace(/~~(?!\s)([^~\n]+?)~~/g, "~$1~")
    .replace(STAR_EMPHASIS, "$1_$2_");
  return out.split(BOLD).join("*");
}

/** Text as the channel can show it. */
export function renderForChannel(text: string, rendering: ChannelRendering | undefined): string {
  if (!text) return text;
  switch (rendering?.markdown) {
    case "plain":
      return stripMarkdown(text);
    case "whatsapp":
      return markdownToWhatsApp(text);
    default:
      return text;
  }
}
