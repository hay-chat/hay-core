import { describe, it, expect, jest } from "@jest/globals";

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

import { HtmlProcessor } from "@server/processors/html.processor";

const process = async (html: string) =>
  (await new HtmlProcessor().process(Buffer.from(html))).content;

describe("HtmlProcessor", () => {
  it("drops images without an http(s) source and keeps the others", async () => {
    const content = await process(
      `<html><body><article><h1>Guide</h1><p>${"Reset your password from Settings. ".repeat(20)}</p>` +
        '<img src="data:image/png;base64,AAAA"><img src="/local.png">' +
        '<img src="https://cdn.example/a.png"></article></body></html>',
    );
    expect(content).toContain("https://cdn.example/a.png");
    expect(content).not.toContain("data:image");
    expect(content).not.toContain("local.png");
  });

  it.each(["<img ", "<script ", "<style ", "<a "])(
    "takes linear time on repeated unterminated %s tags",
    async (tag) => {
      const started = Date.now();
      await process(tag.repeat(50_000));
      expect(Date.now() - started).toBeLessThan(2_000);
    },
    60_000,
  );
});
