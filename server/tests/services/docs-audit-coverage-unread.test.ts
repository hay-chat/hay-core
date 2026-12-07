import { describe, it, expect, beforeEach, jest } from "@jest/globals";

/**
 * Coverage must not call a topic missing when the site has a page for it that the audit
 * did not read (page cap): it is told about those pages and reports them as "not read".
 */

const mockInvoke = jest.fn<(args: { prompt: string; jsonSchema: unknown }) => Promise<string>>();
jest.mock("../../services/core/llm.service", () => ({
  LLMService: jest.fn().mockImplementation(() => ({ invoke: mockInvoke })),
}));
jest.mock("../../repositories/document.repository", () => ({ documentRepository: {} }));
jest.mock("../../repositories/job.repository", () => ({ jobRepository: {} }));
jest.mock("../../services/document-summary.service", () => ({ documentSummaryService: {} }));
jest.mock("../../database/data-source", () => ({ AppDataSource: {} }));
jest.mock("../../services/docs-audit-unread", () => ({ listUnreadPages: jest.fn() }));

import { docsAuditService } from "../../services/docs-audit.service";
import { docsAuditCopy } from "../../services/docs-audit.copy";

const docs = [{ title: "Install", description: "How to install", sourceUrl: "https://a.test/i" }];
const context = { productDescription: "Acme", vertical: "SAAS", capabilities: ["Billing"] };
const analyze = (unread: { paths: string[]; total: number } | null, lang: "en" | "pt" = "en") =>
  docsAuditService.analyzeCoverage("org-1", docs as never, context, docsAuditCopy(lang), unread);

describe("coverage with pages the audit did not read", () => {
  beforeEach(() => {
    mockInvoke.mockReset().mockResolvedValue(
      JSON.stringify({
        score: 70,
        coveredTopics: [
          { topic: "Installation", coveredBy: ["Install"], adequacy: "well_covered" },
          { topic: "Billing", coveredBy: ["/docs/billing/invoices"], adequacy: "not_read" },
        ],
        missingTopics: [{ topic: "SSO", importance: "important", reason: "No page" }],
        recommendations: [],
      }),
    );
  });

  it("lists the unread paths in the prompt and allows the not_read verdict", async () => {
    await analyze({ paths: ["/docs/billing/invoices", "/docs/ai"], total: 900 });

    const { prompt, jsonSchema } = mockInvoke.mock.calls[0][0];
    expect(prompt).toContain("NOT read for this analysis (900 pages, the first 2 listed");
    expect(prompt).toContain("/docs/billing/invoices\n/docs/ai");
    expect(prompt).toContain("never list it in missingTopics");
    expect(JSON.stringify(jsonSchema)).toContain('"not_read"');
  });

  it("reports a not_read topic as found on the site, not as a gap", async () => {
    const result = await analyze({ paths: ["/docs/billing/invoices"], total: 1 });

    expect(result.findings).toEqual([
      expect.objectContaining({ type: "positive", title: "Installation" }),
      {
        type: "positive",
        title: "Billing",
        detail: "Found on your site, on a page this report did not read. Not counted as a gap.",
        affectedDocs: ["/docs/billing/invoices"],
      },
      expect.objectContaining({ type: "negative", title: "Missing: SSO" }),
    ]);
    expect((await analyze({ paths: ["/x"], total: 1 }, "pt")).findings[1].detail).toMatch(
      /página que este relatório não leu/,
    );
  });

  it("leaves the prompt and schema as they were when every page was read", async () => {
    await analyze(null);

    const { prompt, jsonSchema } = mockInvoke.mock.calls[0][0];
    expect(prompt).not.toContain("NOT read");
    expect(JSON.stringify(jsonSchema)).not.toContain("not_read");
  });
});
