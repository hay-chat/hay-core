import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import fs from "fs";
import path from "path";

/**
 * The docs audit (Help Score) can write its analysis in Brazilian Portuguese.
 *
 * English is the default and must not change: the fixture
 * `docs-audit-language.en.fixture.json` was recorded from the service as it was
 * before the language option existed, and every English run below is compared
 * with it field by field.
 */

const mockInvoke = jest.fn<(args: { prompt: string }) => Promise<string>>();
jest.mock("../../services/core/llm.service", () => ({
  LLMService: jest.fn().mockImplementation(() => ({ invoke: mockInvoke })),
}));

const mockFindByOrganization = jest.fn<() => Promise<unknown[]>>();
jest.mock("../../repositories/document.repository", () => ({
  documentRepository: { findByOrganization: () => mockFindByOrganization() },
}));

const mockJobUpdate = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.mock("../../repositories/job.repository", () => ({
  jobRepository: { update: (...args: unknown[]) => mockJobUpdate(...args) },
}));

jest.mock("../../services/document-summary.service", () => ({
  documentSummaryService: { summarizeAllForOrg: jest.fn(async () => undefined) },
}));

// No capped website source here: nothing unread to tell the analysis about.
jest.mock("../../services/docs-audit-unread", () => ({ listUnreadPages: async () => null }));

jest.mock("../../database/data-source", () => ({
  AppDataSource: {
    getRepository: () => ({
      findOne: async () => ({ id: "org-1", name: "Acme", about: "Acme sells widgets" }),
    }),
  },
}));

import { docsAuditService, type AuditResult } from "../../services/docs-audit.service";

const FIXTURE = path.join(__dirname, "docs-audit-language.en.fixture.json");

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

// A site that hits the "good" branches: headings, lists, images, code, links, depth 2.
const goodDocs = [
  "getting-started/install",
  "getting-started/setup",
  "billing/plans",
  "billing/refunds",
  "api/auth",
  "api/webhooks",
].map((p, i, all) => ({
  id: `d${i}`,
  title: `Page ${i}`,
  description: `About page ${i}`,
  sourceUrl: `https://docs.acme.test/${p}`,
  content: [
    "# Title",
    "## Section",
    words(320),
    "- item one",
    "![shot](https://img.test/a.png)",
    "```js\nconsole.log(1)\n```",
    `[next](https://docs.acme.test/${all[(i + 1) % all.length]})`,
    `[prev](/${all[(i + 2) % all.length]})`,
    `[more](https://x.test/a) [more](https://x.test/b)`,
  ].join("\n\n"),
}));

// A site that hits the "bad" branches: flat/deep mixes, no headings, thin pages,
// mixed dash/underscore URLs, no cross links.
const poorDocs = [
  "a/b/c/d/e/f/deep-page",
  "x/y/z/w/v/other_page",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
].map((p, i) => ({
  id: `p${i}`,
  title: i === 0 ? null : `Thin ${i}`,
  description: null,
  sourceUrl: `https://help.acme.test/${p}`,
  content: words(40),
}));

// Deeply nested, one section, one page in four with code, one cross-link per page.
const deepDocs = [0, 1, 2, 3].map((i) => ({
  id: `n${i}`,
  title: `Deep ${i}`,
  description: "d",
  sourceUrl: `https://kb.acme.test/docs/a/b/c/page-${i}`,
  content: [
    "## One",
    "## Two",
    words(200),
    i === 0 ? "```\ncode\n```" : "",
    `[next](/docs/a/b/c/page-${(i + 1) % 4})`,
  ].join("\n\n"),
}));

// Flat: two top-level pages.
const flatDocs = ["alpha", "beta"].map((p, i) => ({
  id: `f${i}`,
  title: p,
  description: "f",
  sourceUrl: `https://kb.acme.test/${p}`,
  content: `# ${p}\n\n## more\n\n${words(500)}\n\n- a\n\n![i](x.png)`,
}));

const uploadedDocs = [
  { id: "u1", title: "Uploaded", description: "x", sourceUrl: null, content: words(2500) },
];

const CONTEXT = {
  productDescription: "Acme sells widgets online.",
  vertical: "E_COMMERCE",
  capabilities: ["Checkout", "Returns"],
};
const COVERAGE = {
  score: 64,
  coveredTopics: [
    { topic: "Shipping information", coveredBy: ["Page 1", "Page 2"], adequacy: "well_covered" },
    { topic: "Payment methods", coveredBy: ["Page 3"], adequacy: "partially_covered" },
  ],
  missingTopics: [
    {
      topic: "Return/refund policy",
      importance: "critical",
      reason: "Customers ask about returns.",
    },
    { topic: "Order tracking", importance: "nice_to_have", reason: "Saves tickets." },
  ],
  recommendations: ["Write a returns page."],
};

/** Answers the two LLM calls (company context, then coverage) by prompt content. */
function answerLLM(opts: { failCoverage?: boolean; failContext?: boolean } = {}) {
  mockInvoke.mockImplementation(async ({ prompt }) => {
    if (prompt.startsWith("Based on the document summaries")) {
      if (opts.failContext) throw new Error("llm down");
      return JSON.stringify(CONTEXT);
    }
    if (opts.failCoverage) throw new Error("llm down");
    return JSON.stringify(COVERAGE);
  });
}

const SCENARIOS: Record<string, { docs: unknown[]; llm?: Parameters<typeof answerLLM>[0] }> = {
  good: { docs: goodDocs },
  poor: { docs: poorDocs },
  deep: { docs: deepDocs },
  flat: { docs: flatDocs },
  uploaded: { docs: uploadedDocs },
  llmFailure: { docs: poorDocs, llm: { failCoverage: true, failContext: true } },
  empty: { docs: [] },
};

async function run(name: string, language?: "en" | "pt"): Promise<AuditResult> {
  const s = SCENARIOS[name];
  mockFindByOrganization.mockResolvedValue(s.docs);
  mockInvoke.mockClear();
  answerLLM(s.llm);
  return language === undefined
    ? docsAuditService.runAudit("org-1", "job-1")
    : (docsAuditService.runAudit as (...a: unknown[]) => Promise<AuditResult>)(
        "org-1",
        "job-1",
        language,
      );
}

/** Strip the fields that are not text (timestamps) or did not exist before the option. */
function comparable(result: AuditResult) {
  const {
    auditedAt: _auditedAt,
    language: _language,
    ...rest
  } = result as AuditResult & {
    language?: string;
  };
  return {
    ...rest,
    dimensions: rest.dimensions.map(
      ({ key: _key, ...d }: { key?: string } & Record<string, unknown>) => d,
    ),
  };
}

/** Prompts sent to the LLM in the last run, in call order (order varies, so sorted). */
const prompts = () => mockInvoke.mock.calls.map(([args]) => args.prompt).sort();

beforeEach(() => {
  mockInvoke.mockReset();
  mockJobUpdate.mockReset();
  mockJobUpdate.mockResolvedValue(null);
});

describe("docs audit language", () => {
  if (process.env.RECORD_DOCS_AUDIT_FIXTURE === "1") {
    it("records the English fixture", async () => {
      const out: Record<string, unknown> = {};
      for (const name of Object.keys(SCENARIOS)) {
        out[name] = comparable(await run(name));
        out[`${name}:prompts`] = prompts();
      }
      fs.writeFileSync(FIXTURE, JSON.stringify(out, null, 2) + "\n");
    });
    return;
  }

  const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;

  describe.each(Object.keys(SCENARIOS))("English is unchanged (%s)", (name) => {
    it("without a language", async () => {
      expect(comparable(await run(name))).toEqual(fixture[name]);
    });
    it('with language "en"', async () => {
      expect(comparable(await run(name, "en"))).toEqual(fixture[name]);
    });
    it("sends the same prompts to the LLM", async () => {
      await run(name, "en");
      expect(prompts()).toEqual(fixture[`${name}:prompts`]);
    });
  });

  describe("Brazilian Portuguese", () => {
    it("asks the LLM for pt-BR text and keeps the JSON schema and enums as they are", async () => {
      await run("good", "en");
      const enCalls = mockInvoke.mock.calls.map(([args]) => args as Record<string, unknown>);
      await run("good", "pt");
      const ptCalls = mockInvoke.mock.calls.map(([args]) => args as Record<string, unknown>);

      expect(ptCalls).toHaveLength(2);
      for (const call of ptCalls) {
        const prompt = call.prompt as string;
        expect(prompt).toMatch(/Brazilian Portuguese \(pt-BR\)/);
        expect(prompt).toMatch(
          /Keep the JSON keys and these enum values \(.+\) exactly as specified, in English/,
        );
        // Same prompt as English plus the instruction appended at the end.
        const en = enCalls.find((c) => prompt.startsWith(c.prompt as string));
        expect(en).toBeDefined();
        expect(call.jsonSchema).toEqual(en!.jsonSchema);
      }
      const context = ptCalls.find((c) => (c.prompt as string).startsWith("Based on"))!;
      expect(context.prompt).toMatch(/productDescription, capabilities/);
      expect(context.prompt).toMatch(/enum values \(vertical\)/);
      const coverage = ptCalls.find((c) => c !== context)!;
      expect(coverage.prompt).toMatch(/missingTopics\[\]\.reason, recommendations/);
      expect(coverage.prompt).toMatch(/enum values \(adequacy, importance\)/);
    });

    it("writes the templated text in Portuguese and echoes the language", async () => {
      const result = await run("good", "pt");
      expect(result.language).toBe("pt");
      expect(result.summary).toBe(
        "A sua documentação tem nota 87/100 (excelente). Ponto mais forte: Arquitetura da informação (100/100). Onde há mais para melhorar: Cobertura e lacunas (64/100).",
      );
      expect(result.dimensions.map((d) => [d.key, d.dimension])).toEqual([
        ["coverage", "Cobertura e lacunas"],
        ["contentQuality", "Qualidade do conteúdo"],
        ["informationArchitecture", "Arquitetura da informação"],
      ]);
      // Scores and weights do not depend on the language.
      const en = fixture.good as AuditResult;
      expect(result.overallScore).toBe(en.overallScore);
      expect(result.dimensions.map((d) => [d.score, d.weight])).toEqual(
        en.dimensions.map((d) => [d.score, d.weight]),
      );

      const coverage = result.dimensions[0];
      expect(coverage.findings.map((f) => [f.type, f.title, f.detail])).toEqual([
        ["positive", "Shipping information", "Bem documentado em 2 páginas."],
        [
          "suggestion",
          "Payment methods (parcial)",
          "Coberto só em parte. Vale ampliar a cobertura.",
        ],
        // The report page and the PDF parse these two markers, so they stay in English.
        ["negative", "Missing: Return/refund policy", "Customers ask about returns. (critical)"],
        ["negative", "Missing: Order tracking", "Saves tickets. (nice_to_have)"],
      ]);
      expect(result.dimensions[1].findings[0]).toEqual({
        type: "positive",
        title: "Conteúdo bem estruturado",
        detail: "100% das páginas usam títulos para organizar o conteúdo.",
      });
    });

    it("uses Brazilian number formats and plurals", async () => {
      const poor = await run("poor", "pt");
      const content = poor.dimensions.find((d) => d.key === "contentQuality")!;
      expect(content.findings.map((f) => f.title)).toContain(
        "10 páginas com menos de 100 palavras",
      );
      expect(
        content.findings.find((f) => f.title === "10 páginas com menos de 100 palavras")!
          .affectedDocs,
      ).toContain("Sem título");
      const arch = poor.dimensions.find((d) => d.key === "informationArchitecture")!;
      expect(arch.findings.find((f) => f.title === "Boa profundidade de URLs")!.detail).toMatch(
        /^As URLs têm em média 2,1 níveis\./,
      );

      const deep = await run("deep", "pt");
      const deepArch = deep.dimensions.find((d) => d.key === "informationArchitecture")!;
      expect(deepArch.findings.find((f) => f.title === "Poucas seções de conteúdo")!.detail).toBe(
        "Só 1 seção principal encontrada. Vale agrupar o conteúdo em mais categorias.",
      );

      const uploaded = await run("uploaded", "pt");
      expect(
        uploaded.dimensions[1].findings.find((f) => f.title === "Páginas longas")!.detail,
      ).toBe(
        "As páginas têm em média 2.500 palavras. Vale dividir as páginas longas em temas menores e mais focados.",
      );
    });

    it.each(Object.keys(SCENARIOS))("leaves no English template text behind (%s)", async (name) => {
      const pt = await run(name, "pt");
      const en = fixture[name] as AuditResult;
      // Text the service writes itself: everything except the coverage findings and
      // recommendations, which come from the (mocked, English) LLM.
      const templated = (r: AuditResult) => [
        r.summary,
        ...r.dimensions.flatMap((d) => [
          d.dimension,
          ...(d.findings.length && d.dimension.match(/Coverage|Cobertura/) && d.score !== 50
            ? []
            : d.findings.flatMap((f) => [f.title, f.detail])),
          ...(d.dimension.match(/Coverage|Cobertura/) ? [] : d.recommendations),
        ]),
      ];
      const enStrings = templated(en);
      const ptStrings = templated(pt);
      expect(ptStrings).toHaveLength(enStrings.length);
      ptStrings.forEach((s, i) => expect(s).not.toBe(enStrings[i]));
      expect(pt.language).toBe("pt");
    });

    it("keeps the language on every job update", async () => {
      await run("good", "pt");
      const updates = mockJobUpdate.mock.calls.map((c) => c[2] as { data?: { language?: string } });
      for (const u of updates.filter((u) => u.data)) expect(u.data!.language).toBe("pt");
    });

    it("falls back to Portuguese text when the LLM fails", async () => {
      const result = await run("llmFailure", "pt");
      expect(result.dimensions[0]).toMatchObject({
        key: "coverage",
        dimension: "Cobertura e lacunas",
        findings: [{ type: "suggestion", title: "Análise incompleta" }],
      });
      expect(result.companyContext!.productDescription).toBe("Acme sells widgets");
    });
  });

  it("insights still file Portuguese coverage gaps as knowledge_add", async () => {
    const { findingsFromAudit } =
      await import("../../services/insights/docs-audit-insight.service");
    const result = await run("poor", "pt");
    const byArea = new Map(findingsFromAudit(result).map((f) => [f.area, f.actionType]));
    expect(byArea.get("Cobertura e lacunas")).toBe("knowledge_add");
    expect(byArea.get("Qualidade do conteúdo")).toBe("knowledge_edit");
  });
});
