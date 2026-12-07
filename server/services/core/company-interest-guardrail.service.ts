import { LLMService } from "./llm.service";
import { fenceData } from "@server/services/core/prompt-data";
import { isPageToolResult } from "@server/services/webchat/page-tools.service";
import { PromptService } from "../prompt.service";
import { Message } from "@server/database/entities/message.entity";
import { createLogger } from "@server/lib/logger";
import { isWriteAdjacentReply } from "./reply-risk";
import { replyServesCompany } from "@server/services/jev/jev-checks";

const logger = createLogger("company-guardrail");

/**
 * Types of violations that harm company interests
 */
export enum ViolationType {
  OFF_TOPIC = "off_topic", // Response is completely irrelevant to company's domain
  COMPETITOR_INFO = "competitor_info", // Providing generic competitor information
  FABRICATED_PRODUCT = "fabricated_product", // Making up products/features not in catalog
  FABRICATED_POLICY = "fabricated_policy", // Making up company policies not in documents
  NONE = "none", // No violation detected
}

/**
 * Result of company interest evaluation
 */
export interface CompanyInterestAssessment {
  passed: boolean; // Whether response passes company interest check
  violationType: ViolationType;
  severity: "critical" | "moderate" | "low" | "none"; // How serious the violation is
  reasoning: string; // Explanation of the decision
  shouldBlock: boolean; // Whether response should be blocked
  requiresFactCheck: boolean; // Whether Stage 3 fact grounding is needed
  /** The check itself failed; the reply was held because it could not be verified. */
  evaluationFailed?: boolean;
}

/**
 * Configuration for company interest guardrail
 */
export interface CompanyInterestConfig {
  enabled: boolean; // Default: true
  blockOffTopic: boolean; // Default: true
  blockCompetitorInfo: boolean; // Default: true
  blockFabrications: boolean; // Default: true
  allowClarifications: boolean; // Allow AI to clarify its own terms/questions (Default: true)
  maxRetries: number; // Corrective re-plans before escalating a block (Default: 1)
}

/**
 * Context for company interest evaluation
 */
export interface CompanyInterestContext {
  response: string; // The AI response to evaluate
  customerQuery: string; // The original customer question
  conversationHistory: Message[]; // Full conversation context
  companyDomain?: string; // Optional: Company's business domain/industry
  hasRetrievedDocuments: boolean; // Whether any documents were retrieved
  hasToolResults: boolean; // Whether response is based on tool results
  organizationId: string; // Routes the evaluation through the org's AI provider and region
}

/**
 * Stage 2 Guardrail: Company Interest Protection
 *
 * Prevents responses that harm company interests by:
 * - Blocking off-topic conversations (weather, unrelated topics)
 * - Blocking generic competitor information
 * - Blocking fabricated products/features/policies
 * - Allowing helpful clarifications and on-topic assistance
 *
 * This is the PRIMARY guardrail - if it fails, response is blocked.
 * If it passes, response may proceed to Stage 3 (fact grounding) if needed.
 */
export class CompanyInterestGuardrailService {
  private llmService: LLMService;
  private promptService: PromptService;

  // Default configuration
  private static readonly DEFAULT_CONFIG: CompanyInterestConfig = {
    enabled: true,
    blockOffTopic: true,
    blockCompetitorInfo: true,
    blockFabrications: true,
    allowClarifications: true,
    maxRetries: 1,
  };

  constructor() {
    this.llmService = new LLMService();
    this.promptService = PromptService.getInstance();
  }

  /**
   * Main method to assess if response serves company interests
   */
  async assessCompanyInterest(
    context: CompanyInterestContext,
    config?: Partial<CompanyInterestConfig>,
  ): Promise<CompanyInterestAssessment> {
    const fullConfig = { ...CompanyInterestGuardrailService.DEFAULT_CONFIG, ...config };

    if (!fullConfig.enabled) {
      return this.createPassingAssessment();
    }

    const conversationHistory = this.formatConversationHistory(context.conversationHistory);

    // Fast pass: Jev can clear a reply it is confident about, never block one.
    // Anything it does not clear gets the full LLM check below.
    const cleared = await replyServesCompany({
      response: context.response,
      customerQuery: context.customerQuery,
      history: conversationHistory,
      companyDomain: context.companyDomain,
      hasRetrievedDocuments: context.hasRetrievedDocuments,
      hasToolResults: context.hasToolResults,
      organizationId: context.organizationId,
    });
    if (cleared) {
      return {
        passed: true,
        violationType: ViolationType.NONE,
        severity: "none",
        reasoning: "No company-interest violation (fast check)",
        shouldBlock: false,
        requiresFactCheck: cleared.requiresFactCheck,
      };
    }

    // Get prompt from PromptService
    const evaluationPrompt = await this.promptService.getPrompt(
      "execution/company-interest-check",
      {
        response: fenceData(context.response),
        customerQuery: fenceData(context.customerQuery),
        conversationHistory: fenceData(conversationHistory),
        companyDomain: context.companyDomain || "not specified",
        hasRetrievedDocuments: context.hasRetrievedDocuments,
        hasToolResults: context.hasToolResults,
        allowClarifications: fullConfig.allowClarifications,
      },
    );

    try {
      const schema = {
        type: "object",
        properties: {
          violationType: {
            type: "string",
            enum: [
              "off_topic",
              "competitor_info",
              "fabricated_product",
              "fabricated_policy",
              "none",
            ],
          },
          severity: {
            type: "string",
            enum: ["critical", "moderate", "low", "none"],
          },
          reasoning: { type: "string" },
          requiresFactCheck: {
            type: "boolean",
            description: "Whether this response makes specific claims that need fact checking",
          },
        },
        required: ["violationType", "severity", "reasoning", "requiresFactCheck"],
        additionalProperties: false,
      };

      const result = await this.llmService.invoke<string>({
        caller: "guardrail-company-interest",
        prompt: evaluationPrompt,
        jsonSchema: schema,
        temperature: 0.2, // Low temperature for consistent evaluation
        tier: "medium",
        organizationId: context.organizationId,
      });

      const parsed = JSON.parse(result);
      const violationType = parsed.violationType as ViolationType;
      const severity = parsed.severity as "critical" | "moderate" | "low" | "none";

      // Determine if we should block based on violation type and config
      const shouldBlock = this.shouldBlockResponse(violationType, severity, fullConfig);

      return {
        passed: !shouldBlock,
        violationType,
        severity,
        reasoning: parsed.reasoning,
        shouldBlock,
        requiresFactCheck: parsed.requiresFactCheck && !shouldBlock,
      };
    } catch (error) {
      logger.error({ err: error }, "Error in company interest assessment");
      // A reply that could not be checked is held when it states amounts,
      // links or actions; anything else still goes through the fact check.
      if (isWriteAdjacentReply(context.response)) {
        return {
          passed: false,
          violationType: ViolationType.NONE,
          severity: "none",
          reasoning: "Company interest check unavailable - reply needs review",
          shouldBlock: true,
          requiresFactCheck: false,
          evaluationFailed: true,
        };
      }
      return {
        passed: true,
        violationType: ViolationType.NONE,
        severity: "none",
        reasoning: "Error during evaluation - defaulting to allow with fact check",
        shouldBlock: false,
        requiresFactCheck: true,
      };
    }
  }

  /**
   * Determine if response should be blocked based on violation and config
   */
  private shouldBlockResponse(
    violationType: ViolationType,
    severity: "critical" | "moderate" | "low" | "none",
    config: CompanyInterestConfig,
  ): boolean {
    // No violation = don't block
    if (violationType === ViolationType.NONE) {
      return false;
    }

    // Critical violations are always blocked (safety net)
    if (severity === "critical") {
      return true;
    }

    // Check config for specific violation types
    switch (violationType) {
      case ViolationType.OFF_TOPIC:
        return config.blockOffTopic;
      case ViolationType.COMPETITOR_INFO:
        return config.blockCompetitorInfo;
      case ViolationType.FABRICATED_PRODUCT:
      case ViolationType.FABRICATED_POLICY:
        return config.blockFabrications;
      default:
        return false;
    }
  }

  /**
   * Create a passing assessment (for when guardrail is disabled)
   */
  private createPassingAssessment(): CompanyInterestAssessment {
    return {
      passed: true,
      violationType: ViolationType.NONE,
      severity: "none",
      reasoning: "Company interest guardrail disabled",
      shouldBlock: false,
      requiresFactCheck: false,
    };
  }

  /**
   * Format conversation history for prompt
   */
  private formatConversationHistory(messages: Message[]): string {
    // Mirror Stage 3's context rules: failed tool calls are noise, not evidence.
    // A successful retry must not be "contradicted" by its own failed first
    // attempt (e.g. a zod validation error before the real cancel succeeded).
    const relevant = messages.filter(
      (msg) =>
        !(msg.type === "Tool" && msg.metadata?.toolStatus === "ERROR") && !isPageToolResult(msg),
    );

    // Get last 5 messages for context
    return relevant
      .slice(-5)
      .map((msg) => {
        if (msg.type === "Customer") return `Customer: ${msg.content}`;
        if (msg.type === "Tool") {
          // Label tool results honestly (not as "Assistant") and include their
          // output — it's the evidence the checker verifies claims against.
          const output =
            msg.metadata?.toolOutput !== undefined
              ? ` → ${JSON.stringify(msg.metadata.toolOutput).slice(0, 1000)}`
              : "";
          return `Tool result (${msg.metadata?.toolName ?? "unknown"}): ${msg.content}${output}`;
        }
        return `Assistant: ${msg.content}`;
      })
      .join("\n");
  }

  /**
   * Get default configuration
   */
  static getDefaultConfig(): CompanyInterestConfig {
    return { ...CompanyInterestGuardrailService.DEFAULT_CONFIG };
  }

  /**
   * Merge organization/agent config with defaults
   */
  static mergeConfig(
    orgSettings?: Record<string, unknown>,
    agentSettings?: Record<string, unknown>,
  ): CompanyInterestConfig {
    const config = { ...CompanyInterestGuardrailService.DEFAULT_CONFIG };

    // Organization-level overrides
    if (orgSettings?.companyInterestGuardrail) {
      const orgConf = orgSettings.companyInterestGuardrail as Partial<CompanyInterestConfig>;
      Object.assign(config, orgConf);
    }

    // Agent-level overrides (highest priority)
    if (agentSettings?.companyInterestGuardrail) {
      const agentConf = agentSettings.companyInterestGuardrail as Partial<CompanyInterestConfig>;
      Object.assign(config, agentConf);
    }

    return config;
  }
}
