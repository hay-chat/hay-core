/**
 * Documentation Quality Audit Service
 *
 * Analyzes an organization's document collection across multiple quality dimensions.
 * Each dimension produces a score (0-100), findings, and recommendations.
 *
 * Phase 1 dimensions: Coverage & Gaps, Content Quality, Information Architecture
 * Phase 2 dimensions: Consistency, User Experience, Freshness, Readability
 *
 * @module services/docs-audit
 */

import { documentRepository } from "@server/repositories/document.repository";
import { jobRepository } from "@server/repositories/job.repository";
import { JobStatus } from "@server/entities/job.entity";
import { Document } from "@server/entities/document.entity";
import { Organization } from "@server/entities/organization.entity";
import { LLMService } from "@server/services/core/llm.service";
import { documentSummaryService } from "@server/services/document-summary.service";
import { AppDataSource } from "@server/database/data-source";
import { createLogger } from "@server/lib/logger";
import {
  docsAuditCopy,
  type AuditLanguage,
  type DimensionKey,
  type DocsAuditCopy,
} from "@server/services/docs-audit.copy";

import { listUnreadPages, type UnreadPages } from "@server/services/docs-audit-unread";

export { AUDIT_LANGUAGES, type AuditLanguage } from "@server/services/docs-audit.copy";

const logger = createLogger("docs-audit");

// ─── Types ───────────────────────────────────────────────────────────────────

export interface Finding {
  type: "positive" | "negative" | "suggestion";
  title: string;
  detail: string;
  /** Affected document URLs or titles */
  affectedDocs?: string[];
}

export interface DimensionResult {
  /** Stable identifier; `dimension` is the display name and follows the audit language. */
  key?: DimensionKey;
  dimension: string;
  score: number;
  weight: number;
  findings: Finding[];
  recommendations: string[];
}

export interface AuditResult {
  overallScore: number;
  dimensions: DimensionResult[];
  summary: string;
  documentCount: number;
  /**
   * Pages the site's sitemap lists that this audit did not read (absent when it read them
   * all, or the site has no sitemap). Coverage does not call their topics missing.
   */
  pagesNotRead?: number;
  companyContext?: CompanyContext;
  auditedAt: string;
  /** Language of every human-readable string in this result. */
  language?: AuditLanguage;
}

// ─── Dimension Weights ───────────────────────────────────────────────────────

const DIMENSION_WEIGHTS = {
  coverage: 0.25,
  contentQuality: 0.25,
  informationArchitecture: 0.2,
  consistency: 0.1,
  userExperience: 0.08,
  freshness: 0.07,
  readability: 0.05,
};

// ─── Vertical-Specific Required Topics ───────────────────────────────────────

const VERTICAL_REQUIRED_TOPICS: Record<string, string[]> = {
  E_COMMERCE: [
    "Return/refund policy",
    "Shipping information",
    "Order tracking",
    "Payment methods",
    "Product catalog or search help",
    "Account management",
  ],
  SAAS: [
    "Getting started / Quick start",
    "Pricing and billing",
    "User management / Team setup",
    "Privacy policy / Data handling",
    "API documentation or integrations",
    "Account settings",
  ],
  INSURANCE: [
    "Claims process",
    "Policy details / Coverage explanation",
    "Contact information",
    "Renewal process",
  ],
  HEALTH: [
    "Appointment booking",
    "Patient portal guide",
    "Insurance/billing information",
    "Privacy (HIPAA) information",
  ],
  MANUFACTURING: [
    "Product specifications",
    "Safety data sheets",
    "Warranty information",
    "Order/quote process",
  ],
  PROFESSIONAL_SERVICES: ["Service offerings", "Engagement process", "Pricing/rates information"],
  AI_CUSTOMER_SUPPORT_OR_CHATBOTS: [
    "Setup / Installation guide",
    "Configuration / Customization",
    "Integration guides",
    "Analytics / Reporting",
  ],
  MEDIA: ["Content guidelines", "Subscription information", "Advertising / Partnership info"],
  _ALL: ["FAQ or Troubleshooting", "Contact / Support information"],
};

// ─── Company Context Type ────────────────────────────────────────────────────

interface CompanyContext {
  productDescription: string;
  vertical: string;
  capabilities: string[];
}

// ─── Service ─────────────────────────────────────────────────────────────────

class DocsAuditService {
  private llm: LLMService;

  constructor() {
    this.llm = new LLMService();
  }

  /**
   * Run a full audit for an organization's documents.
   * Updates the job with progress and final results.
   *
   * `language` sets the language of all human-readable text in the result (findings,
   * recommendations, summary, company context, dimension names). Scores, keys and enum
   * values are the same in every language.
   */
  async runAudit(
    organizationId: string,
    jobId: string,
    language: AuditLanguage = "en",
  ): Promise<AuditResult> {
    const copy = docsAuditCopy(language);
    try {
      // Fetch organization for context
      const orgRepo = AppDataSource.getRepository(Organization);
      const organization = await orgRepo.findOne({ where: { id: organizationId } });

      // Fetch all documents for the org
      let documents = await documentRepository.findByOrganization(organizationId);

      if (documents.length === 0) {
        const emptyResult: AuditResult = {
          overallScore: 0,
          dimensions: [],
          summary: copy.emptySummary,
          documentCount: 0,
          auditedAt: new Date().toISOString(),
          language,
        };
        await jobRepository.update(jobId, organizationId, {
          status: JobStatus.COMPLETED,
          result: emptyResult as unknown as Record<string, unknown>,
        });
        return emptyResult;
      }

      // Step 1: Ensure all documents have summaries
      await jobRepository.update(jobId, organizationId, {
        data: { stage: "summarizing", documentCount: documents.length, language },
      });

      await documentSummaryService.summarizeAllForOrg(organizationId);

      // Re-fetch documents to get the newly generated descriptions
      documents = await documentRepository.findByOrganization(organizationId);

      // Update job: analyzing
      await jobRepository.update(jobId, organizationId, {
        data: { stage: "analyzing", documentCount: documents.length, language },
      });

      // Step 2: Extract company context from summaries
      const companyContext = await this.extractCompanyContext(
        organizationId,
        documents,
        organization || undefined,
        copy,
      );

      // Pages the site lists but the audit did not read (page cap, failed fetches): their
      // topics exist, so coverage must not report them as gaps.
      const unread = await listUnreadPages(
        organizationId,
        documents.map((d) => d.sourceUrl),
      );

      // Step 3: Run dimensions — coverage uses context, others run in parallel
      const [coverage, contentQuality, infoArch] = await Promise.all([
        this.analyzeCoverage(organizationId, documents, companyContext, copy, unread),
        this.analyzeContentQuality(documents, copy),
        this.analyzeInformationArchitecture(documents, copy),
      ]);

      const dimensions = [coverage, contentQuality, infoArch];

      // Calculate weighted overall score
      const totalWeight = dimensions.reduce((sum, d) => sum + d.weight, 0);
      const overallScore = Math.round(
        dimensions.reduce((sum, d) => sum + d.score * d.weight, 0) / totalWeight,
      );

      const result: AuditResult = {
        overallScore,
        dimensions,
        summary: this.generateSummary(overallScore, dimensions, copy),
        documentCount: documents.length,
        ...(unread ? { pagesNotRead: unread.total } : {}),
        companyContext,
        auditedAt: new Date().toISOString(),
        language,
      };

      // Update job with results
      await jobRepository.update(jobId, organizationId, {
        status: JobStatus.COMPLETED,
        result: result as unknown as Record<string, unknown>,
      });

      logger.info(
        {
          organizationId,
          overallScore,
          documentCount: documents.length,
          pagesNotRead: unread?.total ?? 0,
        },
        "Audit completed",
      );
      return result;
    } catch (error) {
      logger.error({ organizationId, jobId, error }, "Audit failed");
      await jobRepository.update(jobId, organizationId, {
        status: JobStatus.FAILED,
        data: { error: error instanceof Error ? error.message : "Unknown error", language },
      });
      throw error;
    }
  }

  // ─── Company Context Extraction ──────────────────────────────────────────

  private async extractCompanyContext(
    organizationId: string,
    documents: Document[],
    organization?: Organization,
    copy: DocsAuditCopy = docsAuditCopy(),
  ): Promise<CompanyContext> {
    const summaryList = documents
      .map((d) => `- "${d.title || "Untitled"}" — ${d.description || "(no summary)"}`)
      .join("\n");

    const orgInfo = [
      organization?.name ? `Organization: ${organization.name}` : "",
      organization?.about ? `About: ${organization.about}` : "",
      organization?.description ? `Description: ${organization.description}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const prompt = `Based on the document summaries below, determine what this company/product is, its business vertical, and its specific capabilities.

${orgInfo}

Document summaries (${documents.length} total):
${summaryList}

Verticals: E_COMMERCE, SAAS, MANUFACTURING, INSURANCE, HEALTH, PROFESSIONAL_SERVICES, AI_CUSTOMER_SUPPORT_OR_CHATBOTS, MEDIA, OTHER${copy.llmInstruction(["productDescription", "capabilities"], ["vertical"])}`;

    const schema = {
      type: "object" as const,
      properties: {
        productDescription: {
          type: "string" as const,
          description: "1-2 sentence description of what this product/company does",
        },
        vertical: {
          type: "string" as const,
          enum: [
            "E_COMMERCE",
            "SAAS",
            "MANUFACTURING",
            "INSURANCE",
            "HEALTH",
            "PROFESSIONAL_SERVICES",
            "AI_CUSTOMER_SUPPORT_OR_CHATBOTS",
            "MEDIA",
            "OTHER",
          ],
        },
        capabilities: {
          type: "array" as const,
          items: { type: "string" as const },
          description: "Specific product capabilities/features inferred from the documentation",
        },
      },
      required: ["productDescription", "vertical", "capabilities"] as const,
      additionalProperties: false,
    };

    try {
      const responseText = await this.llm.invoke({
        prompt,
        jsonSchema: schema,
        tier: "medium",
        organizationId,
        temperature: 0.3,
        max_tokens: 1000,
      });

      const result = JSON.parse(responseText as string);
      logger.info(
        { vertical: result.vertical, capabilities: result.capabilities.length },
        "Company context extracted",
      );
      return result;
    } catch (error) {
      logger.error({ error }, "Company context extraction failed, using defaults");
      return {
        productDescription: organization?.about || organization?.name || copy.unknownProduct,
        vertical: "OTHER",
        capabilities: [],
      };
    }
  }

  // ─── Coverage & Gaps (Context-Aware) ────────────────────────────────────

  async analyzeCoverage(
    organizationId: string,
    documents: Document[],
    companyContext: CompanyContext,
    copy: DocsAuditCopy = docsAuditCopy(),
    unread: UnreadPages | null = null,
  ): Promise<DimensionResult> {
    // Build required topics from vertical rules + universal rules
    const verticalTopics = VERTICAL_REQUIRED_TOPICS[companyContext.vertical] || [];
    const universalTopics = VERTICAL_REQUIRED_TOPICS._ALL;
    const requiredTopics = [...verticalTopics, ...universalTopics];

    // Build summary list for the prompt
    const summaryList = documents
      .map((d) => `- "${d.title || "Untitled"}" — ${d.description || "(no summary)"}`)
      .join("\n");

    const prompt = `You are a documentation quality analyst. Given a product's capabilities and actual documentation, identify coverage gaps.

Product: ${companyContext.productDescription}
Vertical: ${companyContext.vertical}

Product capabilities (inferred from documentation):
${companyContext.capabilities.map((c) => `- ${c}`).join("\n")}

Required topics for this type of product:
${requiredTopics.map((t) => `- ${t}`).join("\n")}

Existing documentation (${documents.length} pages):
${summaryList}
${
  unread
    ? `
Pages that exist on the site but were NOT read for this analysis (${unread.total} pages${
        unread.total > unread.paths.length ? `, the first ${unread.paths.length} listed` : ""
      }; URL paths only, their content is unknown):
${unread.paths.join("\n")}

A capability or topic that one of these unread pages clearly covers, judging by its path, is NOT missing: never list it in missingTopics. List it in coveredTopics with adequacy "not_read" and up to 3 matching paths in coveredBy. Use "not_read" only when no page from the existing documentation covers the topic. Do not lower the score for "not_read" topics.
`
    : ""
}
For each product capability, determine if there is adequate documentation covering it.
For each required topic, determine if it is covered by any existing page. List at most 3 covering pages per topic.
Also identify any additional topics that SHOULD be documented given this specific product's nature but are currently missing.

Score from 0-100 based on how well the documentation covers the product's features and expected topics.${copy.llmInstruction(
      [
        "coveredTopics[].topic",
        "missingTopics[].topic",
        "missingTopics[].reason",
        "recommendations",
      ],
      ["adequacy", "importance"],
    )}`;

    const schema = {
      type: "object" as const,
      properties: {
        score: { type: "number" as const, description: "Coverage score 0-100" },
        coveredTopics: {
          type: "array" as const,
          items: {
            type: "object" as const,
            properties: {
              topic: { type: "string" as const },
              coveredBy: {
                type: "array" as const,
                items: { type: "string" as const },
                description: "Titles of up to 3 docs that cover this topic",
              },
              adequacy: {
                type: "string" as const,
                enum: unread
                  ? ["well_covered", "partially_covered", "not_read"]
                  : ["well_covered", "partially_covered"],
              },
            },
            required: ["topic", "coveredBy", "adequacy"] as const,
            additionalProperties: false,
          },
        },
        missingTopics: {
          type: "array" as const,
          items: {
            type: "object" as const,
            properties: {
              topic: { type: "string" as const },
              importance: {
                type: "string" as const,
                enum: ["critical", "important", "nice_to_have"],
              },
              reason: { type: "string" as const },
            },
            required: ["topic", "importance", "reason"] as const,
            additionalProperties: false,
          },
        },
        recommendations: {
          type: "array" as const,
          items: { type: "string" as const },
        },
      },
      required: ["score", "coveredTopics", "missingTopics", "recommendations"] as const,
      additionalProperties: false,
    };

    try {
      const responseText = await this.llm.invoke({
        prompt,
        jsonSchema: schema,
        tier: "medium",
        organizationId,
        temperature: 0.3,
        // Topics × covering titles grows with the site: 3000 truncated the JSON
        // for a 58-page site.
        max_tokens: 8000,
      });

      const response = JSON.parse(responseText as string);

      const findings: Finding[] = [
        // Covered topics
        ...response.coveredTopics.map(
          (t: { topic: string; coveredBy: string[]; adequacy: string }) =>
            t.adequacy === "not_read"
              ? {
                  type: "positive" as const,
                  title: copy.coverage.wellCoveredTitle(t.topic),
                  detail: copy.coverage.notReadDetail,
                  affectedDocs: t.coveredBy,
                }
              : {
                  type: (t.adequacy === "well_covered" ? "positive" : "suggestion") as
                    "positive" | "suggestion",
                  title:
                    t.adequacy === "well_covered"
                      ? copy.coverage.wellCoveredTitle(t.topic)
                      : copy.coverage.partialTitle(t.topic),
                  detail:
                    t.adequacy === "well_covered"
                      ? copy.coverage.wellCoveredDetail(t.coveredBy.length)
                      : copy.coverage.partialDetail,
                  affectedDocs: t.coveredBy,
                },
        ),
        // Missing topics
        ...response.missingTopics.map(
          (t: { topic: string; importance: string; reason: string }) => ({
            type: "negative" as const,
            title: copy.coverage.missingTitle(t.topic),
            detail: copy.coverage.missingDetail(t.reason, t.importance),
          }),
        ),
      ];

      return {
        key: "coverage",
        dimension: copy.dimensions.coverage,
        score: Math.max(0, Math.min(100, response.score)),
        weight: DIMENSION_WEIGHTS.coverage,
        findings,
        recommendations: response.recommendations,
      };
    } catch (error) {
      logger.error({ error }, "Coverage analysis failed");
      return this.fallbackDimensionResult("coverage", DIMENSION_WEIGHTS.coverage, copy);
    }
  }

  // ─── Content Quality ─────────────────────────────────────────────────────

  async analyzeContentQuality(
    documents: Document[],
    copy: DocsAuditCopy = docsAuditCopy(),
  ): Promise<DimensionResult> {
    const findings: Finding[] = [];

    // Per-document heuristic analysis
    const docStats = documents.map((doc) => {
      const content = doc.content || "";
      const wordCount = content.split(/\s+/).filter(Boolean).length;
      const hasImages = /!\[[^\]\n]{0,300}\]\([^)\n]{0,2000}\)/.test(content);
      const codeBlockCount = (content.match(/```/g) || []).length / 2;
      const headingCount = (content.match(/^#{1,6}\s/gm) || []).length;
      const hasLists = /^[\s]*[-*+]\s|^\s*\d+\.\s/m.test(content);
      const linkCount = (content.match(/\[[^\]\n]{0,300}\]\([^)\n]{0,2000}\)/g) || []).length;

      return {
        title: doc.title || copy.untitled,
        url: doc.sourceUrl || "",
        wordCount,
        hasImages,
        codeBlockCount: Math.floor(codeBlockCount),
        headingCount,
        hasLists,
        linkCount,
      };
    });

    // Aggregate statistics
    const avgWordCount = docStats.reduce((sum, d) => sum + d.wordCount, 0) / docStats.length;
    const docsWithImages = docStats.filter((d) => d.hasImages).length;
    const docsWithCode = docStats.filter((d) => d.codeBlockCount > 0).length;
    const docsWithHeadings = docStats.filter((d) => d.headingCount >= 2).length;
    const docsWithLists = docStats.filter((d) => d.hasLists).length;

    const imageRatio = docsWithImages / documents.length;
    const codeRatio = docsWithCode / documents.length;
    const headingRatio = docsWithHeadings / documents.length;
    const listRatio = docsWithLists / documents.length;

    // Score components (each 0-25, totaling 0-100)
    const structureScore = Math.min(25, headingRatio * 25 + (listRatio > 0.3 ? 5 : 0));
    const richnessScore = Math.min(25, imageRatio * 15 + codeRatio * 10);
    const depthScore = Math.min(25, avgWordCount >= 300 ? 25 : (avgWordCount / 300) * 25);
    const linkScore = Math.min(
      25,
      Math.min(docStats.reduce((sum, d) => sum + d.linkCount, 0) / documents.length / 3, 1) * 25,
    );

    const totalScore = Math.round(structureScore + richnessScore + depthScore + linkScore);

    // Generate findings
    if (headingRatio >= 0.7) {
      findings.push({
        type: "positive",
        title: copy.content.structured.title,
        detail: copy.content.structured.detail(Math.round(headingRatio * 100)),
      });
    } else {
      findings.push({
        type: "negative",
        title: copy.content.unstructured.title,
        detail: copy.content.unstructured.detail(Math.round(headingRatio * 100)),
      });
    }

    if (imageRatio >= 0.3) {
      findings.push({
        type: "positive",
        title: copy.content.visual.title,
        detail: copy.content.visual.detail(Math.round(imageRatio * 100)),
      });
    } else {
      findings.push({
        type: "negative",
        title: copy.content.fewVisual.title,
        detail: copy.content.fewVisual.detail(Math.round(imageRatio * 100)),
      });
    }

    if (codeRatio >= 0.3) {
      findings.push({
        type: "positive",
        title: copy.content.code.title,
        detail: copy.content.code.detail(Math.round(codeRatio * 100)),
      });
    } else if (codeRatio > 0) {
      findings.push({
        type: "suggestion",
        title: copy.content.limitedCode.title,
        detail: copy.content.limitedCode.detail(Math.round(codeRatio * 100)),
      });
    }

    if (avgWordCount < 150) {
      findings.push({
        type: "negative",
        title: copy.content.thin.title,
        detail: copy.content.thin.detail(Math.round(avgWordCount)),
      });
    } else if (avgWordCount > 2000) {
      findings.push({
        type: "suggestion",
        title: copy.content.lengthy.title,
        detail: copy.content.lengthy.detail(Math.round(avgWordCount)),
      });
    } else {
      findings.push({
        type: "positive",
        title: copy.content.goodDepth.title,
        detail: copy.content.goodDepth.detail(Math.round(avgWordCount)),
      });
    }

    // Short docs that may need expansion
    const thinDocs = docStats.filter((d) => d.wordCount < 100);
    if (thinDocs.length > 0) {
      findings.push({
        type: "negative",
        title: copy.content.stubs.title(thinDocs.length),
        detail: copy.content.stubs.detail,
        affectedDocs: thinDocs.map((d) => d.title),
      });
    }

    const recommendations: string[] = [];
    if (imageRatio < 0.3) recommendations.push(copy.content.recImages);
    if (headingRatio < 0.7) recommendations.push(copy.content.recHeadings);
    if (listRatio < 0.3) recommendations.push(copy.content.recLists);
    if (codeRatio < 0.2) recommendations.push(copy.content.recCode);
    if (thinDocs.length > 0) recommendations.push(copy.content.recStubs(thinDocs.length));

    return {
      key: "contentQuality",
      dimension: copy.dimensions.contentQuality,
      score: totalScore,
      weight: DIMENSION_WEIGHTS.contentQuality,
      findings,
      recommendations,
    };
  }

  // ─── Information Architecture ────────────────────────────────────────────

  analyzeInformationArchitecture(
    documents: Document[],
    copy: DocsAuditCopy = docsAuditCopy(),
  ): DimensionResult {
    const findings: Finding[] = [];
    const docsWithUrls = documents.filter((d) => d.sourceUrl);

    if (docsWithUrls.length === 0) {
      return {
        key: "informationArchitecture",
        dimension: copy.dimensions.informationArchitecture,
        score: 50,
        weight: DIMENSION_WEIGHTS.informationArchitecture,
        findings: [
          {
            type: "suggestion",
            title: copy.architecture.noUrls.title,
            detail: copy.architecture.noUrls.detail,
          },
        ],
        recommendations: [],
      };
    }

    // 1. URL depth analysis
    const depths = docsWithUrls.map((d) => {
      const url = new URL(d.sourceUrl!);
      return url.pathname.split("/").filter(Boolean).length;
    });
    const avgDepth = depths.reduce((a, b) => a + b, 0) / depths.length;
    const maxDepth = Math.max(...depths);

    // 2. Grouping analysis — how many distinct top-level sections
    const topLevelPaths = new Set(
      docsWithUrls.map((d) => {
        const url = new URL(d.sourceUrl!);
        const segments = url.pathname.split("/").filter(Boolean);
        return segments[0] || copy.rootSection;
      }),
    );

    // 3. Cross-linking density — count how many docs reference other doc URLs
    // Build a set of URL paths (without protocol/host) for flexible matching,
    // since content may use relative links, omit trailing slashes, etc.
    const docPathMap = new Map<string, string>(); // path → sourceUrl
    for (const d of docsWithUrls) {
      try {
        const path = new URL(d.sourceUrl!).pathname.replace(/\/$/, "");
        if (path) docPathMap.set(path, d.sourceUrl!);
      } catch {
        /* skip invalid URLs */
      }
    }

    let crossLinkCount = 0;
    for (const doc of documents) {
      if (!doc.content) continue;
      for (const [path, sourceUrl] of docPathMap) {
        if (sourceUrl === doc.sourceUrl) continue; // skip self-references
        // Check for full URL, path-only, or relative link
        if (doc.content.includes(sourceUrl) || doc.content.includes(path)) {
          crossLinkCount++;
        }
      }
    }
    const crossLinkRatio = documents.length > 1 ? crossLinkCount / documents.length : 0;

    // 4. Naming consistency — check if URLs use consistent separators
    const urlPaths = docsWithUrls.map((d) => new URL(d.sourceUrl!).pathname);
    const usesDashes = urlPaths.filter((p) => p.includes("-")).length;
    const usesUnderscores = urlPaths.filter((p) => p.includes("_")).length;
    const namingConsistent = usesDashes === 0 || usesUnderscores === 0;

    // Score components
    let score = 0;

    // Depth score (0-25): ideal avg depth 2-3
    if (avgDepth >= 1.5 && avgDepth <= 3.5) {
      score += 25;
      findings.push({
        type: "positive",
        title: copy.architecture.goodDepth.title,
        detail: copy.architecture.goodDepth.detail(avgDepth),
      });
    } else if (avgDepth > 3.5) {
      score += 10;
      findings.push({
        type: "negative",
        title: copy.architecture.deep.title,
        detail: copy.architecture.deep.detail(avgDepth),
      });
    } else {
      score += 15;
      findings.push({
        type: "suggestion",
        title: copy.architecture.flat.title,
        detail: copy.architecture.flat.detail(avgDepth),
      });
    }

    // Grouping score (0-25): having multiple sections is good
    if (topLevelPaths.size >= 3 && topLevelPaths.size <= 8) {
      score += 25;
      findings.push({
        type: "positive",
        title: copy.architecture.sections.title,
        detail: copy.architecture.sections.detail(
          topLevelPaths.size,
          Array.from(topLevelPaths).join(", "),
        ),
      });
    } else if (topLevelPaths.size < 3) {
      score += 10;
      findings.push({
        type: "suggestion",
        title: copy.architecture.fewSections.title,
        detail: copy.architecture.fewSections.detail(topLevelPaths.size),
      });
    } else {
      score += 15;
      findings.push({
        type: "suggestion",
        title: copy.architecture.manySections.title,
        detail: copy.architecture.manySections.detail(topLevelPaths.size),
      });
    }

    // Cross-linking score (0-25)
    if (crossLinkRatio >= 1.5) {
      score += 25;
      findings.push({
        type: "positive",
        title: copy.architecture.goodLinks.title,
        detail: copy.architecture.goodLinks.detail(crossLinkRatio),
      });
    } else if (crossLinkRatio >= 0.5) {
      score += 15;
      findings.push({
        type: "suggestion",
        title: copy.architecture.moderateLinks.title,
        detail: copy.architecture.moderateLinks.detail(crossLinkRatio),
      });
    } else {
      score += 5;
      findings.push({
        type: "negative",
        title: copy.architecture.lowLinks.title,
        detail: copy.architecture.lowLinks.detail(crossLinkRatio),
      });
    }

    // Naming consistency score (0-25)
    if (namingConsistent) {
      score += 25;
      findings.push({
        type: "positive",
        title: copy.architecture.consistentNaming.title,
        detail: copy.architecture.consistentNaming.detail,
      });
    } else {
      score += 10;
      findings.push({
        type: "negative",
        title: copy.architecture.inconsistentNaming.title,
        detail: copy.architecture.inconsistentNaming.detail(usesDashes, usesUnderscores),
      });
    }

    const recommendations: string[] = [];
    if (avgDepth > 3.5) recommendations.push(copy.architecture.recFlatten);
    if (crossLinkRatio < 0.5) recommendations.push(copy.architecture.recLinks);
    if (!namingConsistent) recommendations.push(copy.architecture.recNaming);
    if (topLevelPaths.size < 3) recommendations.push(copy.architecture.recSections);
    if (maxDepth > 5) recommendations.push(copy.architecture.recMaxDepth(maxDepth));

    return {
      key: "informationArchitecture",
      dimension: copy.dimensions.informationArchitecture,
      score: Math.min(100, score),
      weight: DIMENSION_WEIGHTS.informationArchitecture,
      findings,
      recommendations,
    };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private generateSummary(
    overallScore: number,
    dimensions: DimensionResult[],
    copy: DocsAuditCopy,
  ): string {
    const best = dimensions.reduce((a, b) => (a.score > b.score ? a : b));
    const worst = dimensions.reduce((a, b) => (a.score < b.score ? a : b));

    return copy.summary(
      overallScore,
      copy.grade(overallScore),
      { name: best.dimension, score: best.score },
      { name: worst.dimension, score: worst.score },
    );
  }

  private fallbackDimensionResult(
    key: DimensionKey,
    weight: number,
    copy: DocsAuditCopy,
  ): DimensionResult {
    return {
      key,
      dimension: copy.dimensions[key],
      score: 50,
      weight,
      findings: [
        {
          type: "suggestion",
          title: copy.fallback.title,
          detail: copy.fallback.detail,
        },
      ],
      recommendations: [],
    };
  }
}

export const docsAuditService = new DocsAuditService();
