import { describe, expect, it } from "vitest";
import {
  TELEGRAM_TEXT_LIMIT,
  markdownToTelegramHtml,
  splitMarkdown,
  splitText,
  telegramHtmlToPlain,
} from "./format.js";

describe("markdownToTelegramHtml", () => {
  it("escapes HTML special characters", () => {
    expect(markdownToTelegramHtml("5 < 6 & 7 > 3")).toBe("5 &lt; 6 &amp; 7 &gt; 3");
  });

  it("leaves MarkdownV2 reserved characters alone (no escaping needed in HTML mode)", () => {
    expect(markdownToTelegramHtml("Order #4127 costs $10.50 (incl. tax) - thanks!")).toBe(
      "Order #4127 costs $10.50 (incl. tax) - thanks!",
    );
  });

  it("converts bold, italic, strike and code", () => {
    expect(markdownToTelegramHtml("**Paid** and *shipped* ~~late~~ `ABC<1>`")).toBe(
      "<b>Paid</b> and <i>shipped</i> <s>late</s> <code>ABC&lt;1&gt;</code>",
    );
  });

  it("keeps snake_case and URLs intact", () => {
    expect(markdownToTelegramHtml("see order_id at https://x.test/a_b_c")).toBe(
      "see order_id at https://x.test/a_b_c",
    );
  });

  it("converts links and escapes their URL", () => {
    expect(markdownToTelegramHtml("[Track it](https://t.test/?a=1&b=2)")).toBe(
      '<a href="https://t.test/?a=1&amp;b=2">Track it</a>',
    );
  });

  it.each([
    ["javascript:", "[x](javascript:alert(1))"],
    ["mailto:", "[mail us](mailto:help@shop.test)"],
    ["tel:", "[call](tel:+5511999999999)"],
    ["a relative path", "[orders](/orders/1)"],
  ])("only links http(s) URLs, not %s", (_label, md) => {
    expect(markdownToTelegramHtml(md)).not.toContain("<a ");
  });

  it("converts headings, bullets and fenced code", () => {
    const md = "# Your order\n- one\n- two\n```js\nif (a < b) {}\n```";
    expect(markdownToTelegramHtml(md)).toBe(
      '<b>Your order</b>\n• one\n• two\n<pre><code class="language-js">if (a &lt; b) {}</code></pre>',
    );
  });

  it("does not format inside code", () => {
    expect(markdownToTelegramHtml("`**not bold**`")).toBe("<code>**not bold**</code>");
  });
});

describe("telegramHtmlToPlain", () => {
  it("strips tags, unescapes and inlines link targets", () => {
    const html = markdownToTelegramHtml("**Hi** [site](https://s.test) & bye");
    expect(telegramHtmlToPlain(html)).toBe("Hi site (https://s.test) & bye");
  });
});

describe("splitText", () => {
  it("returns short text as one part", () => {
    expect(splitText("hello")).toEqual(["hello"]);
  });

  it("splits long text at paragraph boundaries within the 4096 limit", () => {
    const paragraph = "a".repeat(3000);
    const parts = splitText(`${paragraph}\n\n${paragraph}\n\n${paragraph}`);
    expect(parts).toEqual([paragraph, paragraph, paragraph]);
  });

  it("falls back to word boundaries", () => {
    const words = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(" ");
    const parts = splitText(words, 100);
    expect(parts.every((part) => part.length <= 100)).toBe(true);
    expect(parts.join(" ")).toBe(words);
  });

  it("hard-cuts text with no spaces without splitting a surrogate pair", () => {
    const text = "a".repeat(TELEGRAM_TEXT_LIMIT - 1) + "😀" + "b".repeat(10);
    const parts = splitText(text);
    expect(parts.every((part) => part.length <= TELEGRAM_TEXT_LIMIT)).toBe(true);
    expect(parts[1].startsWith("😀")).toBe(true);
    expect(parts.join("")).toBe(text);
  });
});

describe("splitMarkdown", () => {
  it("leaves text without code fences as splitText would (minus the fence reserve)", () => {
    const paragraph = "a".repeat(3000);
    expect(splitMarkdown(`${paragraph}\n\n${paragraph}`)).toEqual([paragraph, paragraph]);
  });

  it("closes a code fence cut by the split and reopens it with its language", () => {
    const code = Array.from({ length: 60 }, (_, i) => `step ${i}`).join("\n");
    const parts = splitMarkdown("Here:\n```bash\n" + code + "\n```\nDone.", 200);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(200);
      expect((part.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(parts[1].startsWith("```bash\n")).toBe(true);
    expect(parts[0].endsWith("\n```")).toBe(true);
    // Every part converts to a complete <pre> block, never a stray fence.
    expect(parts.every((part) => !markdownToTelegramHtml(part).includes("```"))).toBe(true);
  });

  it("reopens without the language when the tag is too long to fit the reserve", () => {
    const lang = "x".repeat(40);
    const code = Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n");
    const parts = splitMarkdown("```" + lang + "\n" + code + "\n```", 200);
    expect(parts[1].startsWith("```\n")).toBe(true);
    expect(parts.every((part) => part.length <= 200)).toBe(true);
  });
});
