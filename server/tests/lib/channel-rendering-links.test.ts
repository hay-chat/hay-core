import { describe, it, expect } from "@jest/globals";
import { markdownToWhatsApp, stripMarkdown } from "../../lib/channel-rendering";

/** Link and image rendering, and how long it takes on unfinished link syntax. */
describe("channel rendering: links and images", () => {
  // [input, rendered]; the same for "plain" and "whatsapp" channels.
  it.each([
    [
      'see [docs](https://x.y/z "t") and ![i](http://a/b.png)',
      "see docs (https://x.y/z) and http://a/b.png",
    ],
    ['[a](https://x "t")', "a (https://x)"],
    ["![](http://a/b.png)", "http://a/b.png"],
    ['![a photo](http://a/b.png "A title")', "http://a/b.png"],
    ["[https://x.y](https://x.y)", "https://x.y"],
    ["[ https://x.y ](https://x.y)", "https://x.y"],
    [
      "[one](http://a) [two](http://b), [three](/c?d=1&e=2#f).",
      "one (http://a) two (http://b), three (/c?d=1&e=2#f).",
    ],
    ["[![logo](http://a/l.png)](http://a)", "http://a/l.png (http://a)"],
    ["[mail us](mailto:a@b.c)\n[call](tel:+351000)", "mail us (mailto:a@b.c)\ncall (tel:+351000)"],
    ["[spaced](http://a  'single' )", "spaced (http://a)"],
    ["[unfinished](http://a", "[unfinished](http://a"],
    ["[no url]() and [] (x) and [a] (http://b)", "[no url]() and [] (x) and [a] (http://b)"],
  ])("renders %j", (input, rendered) => {
    expect(stripMarkdown(input)).toBe(rendered);
    expect(markdownToWhatsApp(input)).toBe(rendered);
  });

  it.each([
    ["stripMarkdown", "[a](", stripMarkdown],
    ["stripMarkdown", "![](", stripMarkdown],
    ["markdownToWhatsApp", "![](", markdownToWhatsApp],
    ["markdownToWhatsApp", "[a](", markdownToWhatsApp],
  ])("%s handles 1,000 repeats of %j quickly", (_name, fragment, render) => {
    const input = fragment.repeat(1000);
    const started = performance.now();
    expect(render(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
