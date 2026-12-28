import { describe, it, expect, jest } from "@jest/globals";

jest.mock("../../services/core/llm.service", () => ({
  LLMService: jest.fn().mockImplementation(() => ({ invoke: jest.fn() })),
}));

import { docsAuditService } from "../../services/docs-audit.service";
import type { Document } from "../../entities/document.entity";

const analyze = (content: string) =>
  docsAuditService.analyzeContentQuality([{ title: "t", content } as Document]);

describe("docs audit content quality", () => {
  it.each([
    // Two links in a short document: 2/3 of the link score plus the depth score.
    ["[a](http://x) and [b c](http://y/z_(1))", 17],
    // An image also counts as a link.
    ["![shot](https://img.test/a.png) [a](http://x)", 32],
    // Brackets across lines are not links.
    ["[a\n](http://x) [b](\nhttp://y)", 0],
    ["[] () [a] (b) [](", 0],
  ])("scores the links and images in %j", async (content, score) => {
    expect((await analyze(content)).score).toBe(score);
  });

  it.each(["[](", "![]("])("reads many unclosed %j quickly", async (piece) => {
    const content = piece.repeat(3_000);
    const start = performance.now();
    await analyze(content);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
