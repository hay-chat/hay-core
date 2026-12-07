import { Message } from "@server/database/entities/message.entity";
import { fenceData } from "@server/services/core/prompt-data";
import { Playbook } from "@server/database/entities/playbook.entity";
import { MIN_DOCUMENT_SIMILARITY } from "@server/services/document-similarity";
import { LLMService } from "../services/core/llm.service";
import { vectorStoreService } from "@server/services/vector-store.service";
import { PromptService } from "../services/prompt.service";
import { createLogger } from "@server/lib/logger";
import { selectPlaybookWithJev } from "./jev-steps";

const logger = createLogger("retrieval");

interface Document {
  id: string;
  similarity?: number;
}

export class RetrievalLayer {
  private llmService: LLMService;
  private promptService: PromptService;

  constructor() {
    this.llmService = new LLMService();
    this.promptService = PromptService.getInstance();
    logger.debug("RetrievalLayer initialized");
  }

  async getPlaybookCandidate(
    messages: Message[],
    playbooks: Playbook[],
    organizationId?: string,
  ): Promise<Playbook | null> {
    const log = logger.child({ organizationId });
    log.debug(
      {
        messagesCount: messages.length,
        playbooksCount: playbooks.length,
      },
      "Starting playbook candidate selection",
    );

    if (playbooks.length === 0) {
      log.debug("No playbooks available, returning null");
      return null;
    }

    // Jev first (~0.2 s). Null means off, failed or unsure: the LLM scores below.
    const fromJev = await selectPlaybookWithJev(messages, playbooks, organizationId);
    if (fromJev) return fromJev.playbook;

    const conversationContext = messages.map((msg) => msg.content).join(" ");

    // Get playbook selection prompt from PromptService
    const candidatePrompt = await this.promptService.getPrompt(
      "retrieval/playbook-selection",
      {
        conversationContext: fenceData(conversationContext),
        playbooks: playbooks.map((p) => ({
          id: p.id,
          title: p.title,
          trigger: p.trigger,
          description: p.description,
        })),
      },
      { organizationId },
    );

    const candidateSchema = {
      type: "object",
      properties: {
        candidates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              score: { type: "number", minimum: 0, maximum: 1 },
              rationale: { type: "string" },
            },
            required: ["id", "score", "rationale"],
            additionalProperties: false,
          },
        },
      },
      required: ["candidates"],
      additionalProperties: false,
    };

    log.debug("Invoking LLM for playbook selection");

    const result = await this.llmService.invoke({
      caller: "playbook-selection",
      prompt: candidatePrompt,
      jsonSchema: candidateSchema,
      // Scoring pre-fetched playbooks against a strict schema. The 0.7 threshold
      // below is the real safety net, and the planner now re-checks fit each turn
      // (see playbook-gate.ts), so a hard-tier model buys nothing here.
      tier: "medium",
      organizationId,
    });

    const parsed = JSON.parse(result) as {
      candidates: Array<{ id: string; score: number; rationale: string }>;
    };

    log.debug(
      {
        candidatesCount: parsed.candidates.length,
        candidates: parsed.candidates.map((c) => ({
          id: c.id,
          score: c.score,
          rationale: c.rationale.substring(0, 100),
        })),
      },
      "Playbook candidate analysis complete",
    );

    const topCandidate = parsed.candidates
      .filter((c) => c.score > 0.7)
      .sort((a, b) => b.score - a.score)[0];

    if (!topCandidate) {
      log.debug("No playbook candidate scored above 0.7, returning null");
      return null;
    }

    const selectedPlaybook = playbooks.find((p) => p.id === topCandidate.id) || null;

    if (selectedPlaybook) {
      log.debug(
        {
          playbookId: selectedPlaybook.id,
          playbookTitle: selectedPlaybook.title,
          score: topCandidate.score,
          rationale: topCandidate.rationale,
        },
        "Playbook selected",
      );
    } else {
      log.debug(
        { candidateId: topCandidate.id },
        "Playbook candidate ID not found in available playbooks",
      );
    }

    return selectedPlaybook;
  }

  async getRelevantDocuments(messages: Message[], organizationId: string): Promise<Document[]> {
    const log = logger.child({ organizationId });
    try {
      log.debug({ messagesCount: messages.length }, "Starting document retrieval");

      // Get customer messages for context
      const customerMessages = messages.filter((msg) => msg.type === "Customer").slice(-3);

      log.debug(
        {
          customerMessagesCount: customerMessages.length,
          totalMessagesCount: messages.length,
        },
        "Filtered customer messages",
      );

      if (customerMessages.length === 0) {
        log.debug("No customer messages found, skipping document retrieval");
        return [];
      }

      const query = customerMessages
        .map((msg) => msg.content)
        .join(" ")
        .trim();

      log.debug(
        {
          queryLength: query.length,
        },
        "Built search query",
      );

      if (!query) {
        log.debug("Empty query after trimming, skipping document retrieval");
        return [];
      }

      if (!vectorStoreService.initialized) {
        log.debug("Vector store not initialized, initializing now");
        await vectorStoreService.initialize();
      }

      log.debug({ topK: 5 }, "Searching vector store");

      // The joined history keeps follow-ups like "can you engrave it?" on topic,
      // but buries a new topic in the latest message ("and how long does US
      // shipping take?" after two tray questions). Search both and keep each
      // chunk's best score.
      const latest = customerMessages[customerMessages.length - 1].content.trim();
      const queries = latest && latest !== query ? [query, latest] : [query];
      const resultSets = await Promise.all(
        queries.map((q) => vectorStoreService.search(organizationId, q, 5)),
      );
      const bestByChunk = new Map<string, (typeof resultSets)[number][number]>();
      for (const result of resultSets.flat()) {
        const seen = bestByChunk.get(result.id);
        if (!seen || (result.similarity || 0) > (seen.similarity || 0)) {
          bestByChunk.set(result.id, result);
        }
      }
      const searchResults = [...bestByChunk.values()]
        .sort((a, b) => (b.similarity || 0) - (a.similarity || 0))
        .slice(0, 5); // top 5 most relevant chunks

      log.debug(
        {
          resultsCount: searchResults?.length || 0,
          results: searchResults?.map((r) => ({
            documentId: r.documentId,
            similarity: r.similarity,
          })),
        },
        "Vector store search complete",
      );

      if (!searchResults || searchResults.length === 0) {
        log.debug("No search results found");
        return [];
      }

      // Filter out low relevance results
      const filteredResults = searchResults.filter(
        (result) => (result.similarity || 0) >= MIN_DOCUMENT_SIMILARITY,
      );

      log.debug(
        {
          threshold: MIN_DOCUMENT_SIMILARITY,
          beforeCount: searchResults.length,
          afterCount: filteredResults.length,
          filtered: filteredResults.map((r) => ({
            documentId: r.documentId,
            similarity: r.similarity,
          })),
        },
        "Filtered documents by similarity threshold",
      );

      const documents = filteredResults.flatMap((result) =>
        result.documentId ? [{ id: result.documentId, similarity: result.similarity || 0 }] : [],
      );

      log.debug({ documentsCount: documents.length, documents }, "Document retrieval complete");

      return documents;
    } catch (error) {
      log.error({ err: error }, "Error retrieving documents");
      return [];
    }
  }
}
