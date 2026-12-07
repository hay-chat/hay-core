/**
 * HTML-to-text: nested or broken markup must not leave a tag behind (CodeQL
 * "incomplete multi-character sanitization"), and `&amp;` is decoded last.
 */
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { htmlToText } = require("../lib/format");

describe("htmlToText", () => {
  it("leaves no script tag behind from nested markup", () => {
    for (const html of [
      "<scr<script>x</script>ipt>alert(1)</script>",
      "<<b>script>alert(1)<</b>/script>",
      "<script>a</script><scr<script>b</script>ipt>c</script>",
      "<style>p{}</style><sty<style>x</style>le>y</style>ok",
    ]) {
      const text = htmlToText(html);
      expect(text).not.toMatch(/<\s*\/?\s*(script|style)/i);
      expect(text).not.toMatch(/<[a-z/][^>]*>/i);
    }
  });

  it("keeps line breaks and text", () => {
    expect(htmlToText("<p>Hello <b>Ana</b></p><div>Line&nbsp;2<br/>Line 3</div>")).toBe(
      "Hello Ana\nLine 2\nLine 3",
    );
  });

  it("decodes &amp; last, so an escaped entity stays literal", () => {
    expect(htmlToText("Tom &amp; Jerry: &amp;lt;b&amp;gt;")).toBe("Tom & Jerry: &lt;b&gt;");
  });
});
