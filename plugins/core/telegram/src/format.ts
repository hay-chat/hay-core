/**
 * Hay's AI writes Markdown; Telegram renders its own markup. We convert to
 * Telegram's HTML style (https://core.telegram.org/bots/api#html-style) rather
 * than MarkdownV2: HTML only needs `<`, `>` and `&` escaped, while MarkdownV2
 * needs 18 characters escaped in text, others in links and code, and refuses
 * the whole message on a single miss.
 *
 * Supported: **bold** / __bold__, *italic* / _italic_ (at word edges, so
 * snake_case and URLs are left alone), ~~strike~~, `code`, ``` fences,
 * [links](https://…) (http and https only), # headings (bold), "- " bullets (•).
 */

/** sendMessage text limit: "1-4096 characters after entities parsing". */
export const TELEGRAM_TEXT_LIMIT = 4096;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

const SAFE_LINK = /^https?:\/\//i;

// `*x*` / `_x_` only at word edges (same rule as core's channel rendering).
const STAR_EMPHASIS = /(^|[\s(])\*(?!\s)([^*\n]+?)\*(?=[\s).,!?:;]|$)/gm;
const UNDERSCORE_EMPHASIS = /(^|[\s(])_(?!\s)([^_\n]+?)_(?=[\s).,!?:;]|$)/gm;

/** Markdown → Telegram HTML. Text outside the supported syntax is escaped as is. */
export function markdownToTelegramHtml(markdown: string): string {
  // Pull code out first so nothing inside it is treated as markup.
  const slots: string[] = [];
  const hold = (html: string): string => `\u0000${slots.push(html) - 1}\u0000`;

  let out = markdown.replace(
    /```([\w+-]*)[^\S\n]*\n?([\s\S]*?)```/g,
    (_m, lang: string, code: string) => {
      const body = escapeHtml(code.replace(/\n$/, ""));
      return hold(
        lang
          ? `<pre><code class="language-${escapeAttribute(lang)}">${body}</code></pre>`
          : `<pre>${body}</pre>`,
      );
    },
  );
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => hold(`<code>${escapeHtml(code)}</code>`));

  // Links before escaping (their URLs must not be touched by emphasis rules).
  out = out
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, _alt: string, url: string) =>
      hold(escapeHtml(url)),
    )
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (match, label: string, url: string) =>
      SAFE_LINK.test(url)
        ? `${hold(`<a href="${escapeAttribute(url)}">`)}${label}${hold("</a>")}`
        : match,
    );

  out = escapeHtml(out);

  out = out
    .split("\n")
    .filter((line) => !/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) // horizontal rules
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/, "<b>$1</b>")
        .replace(/^\s{0,3}&gt;\s?/, "")
        .replace(/^(\s*)[-*+]\s+/, "$1• "),
    )
    .join("\n");

  out = out
    .replace(/\*\*(?!\s)([^*\n]+?)\*\*/g, "<b>$1</b>")
    .replace(/__(?!\s)([^_\n]+?)__/g, "<b>$1</b>")
    .replace(/~~(?!\s)([^~\n]+?)~~/g, "<s>$1</s>")
    .replace(STAR_EMPHASIS, "$1<i>$2</i>")
    .replace(UNDERSCORE_EMPHASIS, "$1<i>$2</i>");

  return out.replace(/\u0000(\d+)\u0000/g, (_m, index: string) => slots[Number(index)]);
}

/** Remove tags until none are left, so removing one can't splice another together. */
function stripTags(text: string): string {
  let current = text;
  for (;;) {
    const next = current.replace(/<[^>]+>/g, "");
    if (next === current) return next;
    current = next;
  }
}

/** Telegram HTML → plain text, used when Telegram refuses the formatted version. */
export function telegramHtmlToPlain(html: string): string {
  const linked = html.replace(
    /<a href="([^"]*)">([\s\S]*?)<\/a>/g,
    (_m, href: string, label: string) => (label === href ? href : `${label} (${href})`),
  );
  return stripTags(linked)
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Split text into parts of at most `limit` UTF-16 units, preferring paragraph,
 * then line, then word boundaries, and never cutting a surrogate pair.
 *
 * Split the Markdown source, then convert each part: every supported construct
 * shows fewer characters than its source, so a source part within the limit is
 * within the limit "after entities parsing" too.
 */
export function splitText(text: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = window.lastIndexOf("\n");
    if (cut < limit / 2) cut = window.lastIndexOf(" ");
    if (cut <= 0) {
      cut = limit;
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // keep the surrogate pair together
    }
    const part = rest.slice(0, cut).trimEnd();
    if (part) parts.push(part);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Room kept in each part for closing a code fence and reopening it in the next. */
const FENCE_RESERVE = 32;

/** Longest language tag carried over when a fence is reopened (the rest of the reserve is the fences). */
const MAX_REOPENED_LANG = FENCE_RESERVE - "```\n".length - "\n```".length;

/** The fence still open at the end of `text`: its language tag, or null when none is open. */
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const match of text.matchAll(/```([\w+-]*)/g)) {
    open = open === null ? match[1] : null;
  }
  return open;
}

/**
 * splitText for Markdown: a ``` code block cut between two parts is closed at
 * the end of the first part and reopened (same language) at the start of the
 * next, so each message renders on its own and stays within `limit`.
 */
export function splitMarkdown(text: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  const parts: string[] = [];
  let carried: string | null = null;
  for (const raw of splitText(text, limit - FENCE_RESERVE)) {
    const lang = carried === null ? null : carried.length <= MAX_REOPENED_LANG ? carried : "";
    const part = lang === null ? raw : "```" + lang + "\n" + raw;
    carried = openFence(part);
    parts.push(carried === null ? part : part + "\n```");
  }
  return parts;
}
