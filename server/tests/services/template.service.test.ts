import * as fs from "fs";
import * as path from "path";
import { TemplateService } from "../../services/template.service";
import { EMAIL_SAMPLES } from "../helpers/email-samples";

const LOCALES = ["en", "pt-BR", "es", "nl"];
const CONTENT_DIR = path.join(__dirname, "../../templates/email/content");

const service = new TemplateService();
beforeAll(() => service.initialize());

const render = (template: string, variables: Record<string, unknown>, locale = "en") =>
  service.render({ template, variables, locale, stripComments: true, minify: true });

describe("every email template", () => {
  it("has a sample, so none is left unchecked", () => {
    const templates = fs.readdirSync(CONTENT_DIR).map((file) => file.replace(".mjml", ""));
    expect(new Set(EMAIL_SAMPLES.map((sample) => sample.template))).toEqual(new Set(templates));
  });

  it.each(
    EMAIL_SAMPLES.flatMap((sample) =>
      LOCALES.map((locale) => [sample.name, locale, sample] as const),
    ),
  )("%s renders in %s with nothing missing", async (_name, locale, sample) => {
    const { html, text } = await render(sample.template, sample.variables, locale);
    // A placeholder nobody filled is stripped, which leaves an empty cell or link.
    expect(html).not.toMatch(/\{\{|undefined|\[object Object\]/);
    expect(html).not.toMatch(/href=""|src=""/);
    expect(html).not.toMatch(/<td class="v"[^>]*>\s*<\/td>/);
    expect(html).not.toMatch(/class="[^"]*\bh\b[^"]*"[^>]*>\s*<\/h1>/);
    expect(html).toContain("maya@oakline.example");
    expect(text).not.toMatch(/\[if|mso|@media/);
  });
});

describe("TemplateService.render", () => {
  const notification = (variables: Record<string, unknown>, locale?: string) =>
    render(
      "notification",
      { actionButton: { url: "https://hay.chat/inbox", text: "Open" }, ...variables },
      locale,
    );

  it("resolves loops, conditions inside a loop and nested values", async () => {
    const { html } = await render("conversation-waiting", {
      title: "Ana is still waiting",
      actionButton: { url: "https://hay.chat/c/1", text: "Open the conversation" },
      messages: [
        { fromCustomer: true, text: "Where is my order?" },
        { fromCustomer: false, sender: "AI agent", text: "It ships today." },
      ],
    });
    expect(html).toContain('href="https://hay.chat/c/1"');
    expect(html).toMatch(/class="them"[^>]*>Where is my order\?/);
    expect(html).toMatch(/class="us"[^>]*>It ships today\./);
    expect(html.match(/AI agent/g)).toHaveLength(1);
  });

  it("leaves out the blocks a sender does not use", async () => {
    const { html } = await notification({ notificationTitle: "T", notificationMessage: "M" });
    expect(html).not.toMatch(/<td class="(box|l|li)"/);
  });

  it("shows customer text as text, never as HTML or a placeholder", async () => {
    const { html } = await notification({
      notificationTitle: "T",
      supportEmail: "secret@hay.chat",
      details: [
        { label: "Note", value: "<img src=x onerror=alert(1)> {{ supportEmail }} {{/if}}" },
      ],
    });
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&#123;&#123; supportEmail &#125;&#125;");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("secret@hay.chat");
  });

  it("carries a store's name instead of the Hay.chat logo when there is one", async () => {
    const branded = await render("shopper-reply", { brandName: "Oakline", title: "T" });
    expect(branded.html).toContain("Oakline");
    expect(branded.html).not.toContain("logo.png");
    const ours = await notification({ notificationTitle: "T", assetsUrl: "https://a" });
    expect(ours.html).toContain('src="https://a/logo.png"');
  });

  it("keeps the conditional comments Outlook needs for its layout", async () => {
    const { html } = await notification({ notificationTitle: "T" });
    expect(html).toContain("<!--[if mso | IE]>");
    // MJML wraps its own reset in <!--[if !mso]><!--> … <!--<![endif]-->.
    expect(html).toMatch(/body\s*\{\s*margin:\s*0/);
  });

  it("leaves no comment behind when removing one uncovers another", () => {
    const { stripHtmlComments, htmlToText } = service as unknown as Record<
      "stripHtmlComments" | "htmlToText",
      (html: string) => string
    >;
    const nested = "<p>Hi</p><!<!-- a -->-- b -->";
    expect(stripHtmlComments(nested)).toBe("<p>Hi</p>");
    expect(htmlToText(nested)).toBe("Hi");
    expect(htmlToText("<style>a{}</style><scr<script>x</script>ipt>y</script>Hi")).toBe("Hi");
    expect(htmlToText("<p>Tom &amp; Ana &amp;lt;3</p>")).toBe("Tom & Ana &lt;3");
  });

  it("only loads a headline font when one is configured", async () => {
    const without = await notification({ notificationTitle: "T" });
    expect(without.html).not.toContain("@font-face");
    const withFont = await notification({
      notificationTitle: "T",
      fontUrl: "https://fonts.example/serif.woff2",
    });
    expect(withFont.html).toContain("https://fonts.example/serif.woff2");
  });
});
