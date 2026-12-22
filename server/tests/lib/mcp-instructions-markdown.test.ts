import { describe, it, expect } from "@jest/globals";
import {
  markdownToPlaybookInstructions,
  playbookInstructionsToMarkdown,
} from "../../mcp/instructions-markdown";
import { analyzeTiptapInstructions } from "../../utils/tiptap-formatter";

const references = {
  actions: [
    { id: "shopify:get_order", name: "Get order", pluginId: "shopify", pluginName: "Shopify" },
  ],
  documents: [{ id: "2f1c6a1e-0000-4000-8000-000000000001", title: "Returns policy" }],
};

describe("playbook instructions as markdown", () => {
  it("turns tool, document and handoff tokens into mentions the AI can use", () => {
    const { document, unknownReferences } = markdownToPlaybookInstructions(
      [
        "# Order status",
        "",
        "1. Look the order up with <<action:shopify:get_order>>",
        "2. Quote <<document:2f1c6a1e-0000-4000-8000-000000000001>> if they want to return it",
        "3. <<handoff>>",
      ].join("\n"),
      references,
    );

    expect(unknownReferences).toEqual([]);
    const analysis = analyzeTiptapInstructions(document as never);
    expect(analysis.actions).toEqual(["shopify:get_order"]);
    expect(analysis.documents).toEqual(["2f1c6a1e-0000-4000-8000-000000000001"]);
    expect(analysis.hasHandoff).toBe(true);
  });

  it("reads back what it wrote", () => {
    const markdown = [
      "# Refunds",
      "## When",
      "Only within **30 days**, and never for *gift cards* or `SALE` items.",
      "- Check the order with <<action:shopify:get_order>>\n- Follow <<document:2f1c6a1e-0000-4000-8000-000000000001>>",
      "1. Confirm the amount\n2. <<handoff>>",
    ].join("\n\n");

    const { document } = markdownToPlaybookInstructions(markdown, references);
    expect(playbookInstructionsToMarkdown(document)).toBe(markdown);
  });

  it("keeps an unknown reference as text and reports it", () => {
    const { document, unknownReferences } = markdownToPlaybookInstructions(
      "Call <<action:stripe:refund>> now.",
      references,
    );
    expect(unknownReferences).toEqual(["<<action:stripe:refund>>"]);
    expect(analyzeTiptapInstructions(document as never).actions).toEqual([]);
    expect(playbookInstructionsToMarkdown(document)).toBe("Call stripe:refund now.");
  });

  it("joins wrapped lines into one paragraph and separates blocks on blank lines", () => {
    const { document } = markdownToPlaybookInstructions("one\ntwo\n\nthree", references);
    expect(playbookInstructionsToMarkdown(document)).toBe("one two\n\nthree");
  });

  it("stays fast on hostile input", () => {
    const started = Date.now();
    markdownToPlaybookInstructions(
      `${"*".repeat(50_000)}\n${"<<action:".repeat(10_000)}`,
      references,
    );
    markdownToPlaybookInstructions(`${"**a*".repeat(20_000)}`, references);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
