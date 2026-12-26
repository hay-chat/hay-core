/**
 * Vector Store Service
 *
 * This service provides vector embedding storage and similarity search using pgvector.
 * Embeddings go through the org's managed embedding provider, so an EU-only org's
 * documents and queries are embedded on the EU endpoint.
 *
 * @module services/vector-store
 */

import { randomUUID } from "crypto";
import { AppDataSource } from "../database/data-source";
import { config } from "../config/env";
import type { EntityManager } from "typeorm";
import { createLogger } from "@server/lib/logger";
import { llmProviderFactory } from "@server/services/llm/llm-provider.factory";
import { emitUsage } from "@server/services/llm/usage-sink";
import type { EmbeddingProvider } from "@server/services/llm/provider.types";
import type { AiRegion } from "@server/services/llm/ai-region";

const logger = createLogger("vector-store");

const EMBEDDING_BATCH_SIZE = 100;
/** Rows per multi-row INSERT in addChunks (5 parameters each, far below Postgres's 65535). */
const INSERT_BATCH_SIZE = 100;
// OpenAI allows max 300K tokens per embedding request.
// Conservative estimate: ~3 chars per token → 900K char budget per batch.
const MAX_CHARS_PER_BATCH = 900_000;
// HNSW candidate pool for searchDocuments: top-N chunks the index returns
// before aggregating by document. Must be ≥ the largest expected k × a few
// chunks per doc; 100 covers k ≤ 10 comfortably.
const SEARCH_DOCUMENTS_CANDIDATE_POOL = 100;

export interface VectorChunk {
  content: string;
  metadata?: Record<string, unknown>;
}

export interface SearchResult {
  id: string;
  documentId: string | null;
  content: string;
  metadata?: Record<string, unknown>;
  similarity?: number;
}

/** Rows per statement when an organization's vectors are deleted in batches. */
const ORG_DELETE_BATCH_SIZE = 2000;

export class VectorStoreService {
  private readonly model: string;
  private readonly dimensions: number;
  private _initialized: boolean = false;

  constructor() {
    this.model = config.openai.models.embedding.model || "text-embedding-3-small";
    this.dimensions = parseInt(process.env.EMBEDDING_DIM || "1536");
  }

  /** The org's managed embedding provider; its region follows the org's AI region. */
  private async getEmbeddingProvider(
    organizationId: string,
  ): Promise<{ provider: EmbeddingProvider; region: AiRegion }> {
    const bundle = await llmProviderFactory.forOrganization(organizationId);
    return { provider: bundle.embedding, region: bundle.region };
  }

  /**
   * Guard against a misconfigured embedding model silently writing wrong-dimension
   * vectors, which would corrupt the pgvector(1536) + HNSW index. Fail loudly instead.
   */
  private assertDimensions(actual: number): void {
    if (actual !== this.dimensions) {
      throw new Error(
        `Embedding dimension mismatch: provider returned ${actual}, expected ${this.dimensions}. ` +
          `Embeddings are pinned to ${this.dimensions} dims (pgvector + HNSW index).`,
      );
    }
  }

  get initialized(): boolean {
    return this._initialized;
  }

  /**
   * Initialize the vector store
   * Must be called after DataSource is initialized
   */
  async initialize(): Promise<void> {
    if (!AppDataSource.isInitialized) {
      throw new Error("DataSource must be initialized before VectorStore");
    }

    this._initialized = true;
  }

  /**
   * Embed an array of texts, batching by both count and total character size
   * to stay within OpenAI API limits (100 texts AND 300K tokens per request).
   * Returns one vector per input text, in the same order.
   */
  private async embedTexts(organizationId: string, texts: string[]): Promise<number[][]> {
    // Build batches respecting both count and character limits
    const batches: string[][] = [];
    let currentBatch: string[] = [];
    let currentBatchChars = 0;

    for (const text of texts) {
      const wouldExceedChars = currentBatchChars + text.length > MAX_CHARS_PER_BATCH;
      const wouldExceedCount = currentBatch.length >= EMBEDDING_BATCH_SIZE;

      if ((wouldExceedChars || wouldExceedCount) && currentBatch.length > 0) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBatchChars = 0;
      }

      currentBatch.push(text);
      currentBatchChars += text.length;
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    const totalChars = texts.reduce((sum, t) => sum + t.length, 0);
    logger.debug(
      { textCount: texts.length, totalChars, batchCount: batches.length },
      "Embedding texts",
    );

    const { provider, region } = await this.getEmbeddingProvider(organizationId);
    const allVectors: number[][] = [];

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      const batchChars = batch.reduce((sum, t) => sum + t.length, 0);
      logger.debug(
        { batch: i + 1, totalBatches: batches.length, textCount: batch.length, batchChars },
        "Processing batch",
      );
      const result = await provider.embed({
        model: this.model,
        input: batch,
        dimensions: this.dimensions,
      });

      this.assertDimensions(result.dimensions);
      emitUsage({
        kind: "embedding",
        usage: result.usage,
        model: result.model,
        provider: result.provider,
        organizationId,
        region,
      });
      allVectors.push(...result.embeddings);
    }

    return allVectors;
  }

  /**
   * Embed a single query string.
   */
  private async embedQuery(organizationId: string, text: string): Promise<number[]> {
    const { provider, region } = await this.getEmbeddingProvider(organizationId);
    const result = await provider.embed({
      model: this.model,
      input: text,
      dimensions: this.dimensions,
    });

    this.assertDimensions(result.dimensions);
    emitUsage({
      kind: "embedding",
      usage: result.usage,
      model: result.model,
      provider: result.provider,
      organizationId,
      region,
    });
    return result.embeddings[0];
  }

  /**
   * Add text chunks to the vector store
   *
   * @param organizationId - Organization ID for multi-tenancy
   * @param docId - Optional document ID for linking embeddings to documents
   * @param chunks - Array of text chunks with optional metadata
   * @returns Array of embedding IDs
   */
  async addChunks(
    organizationId: string,
    docId: string | null,
    chunks: VectorChunk[],
  ): Promise<string[]> {
    const texts = chunks.map((chunk) => chunk.content);
    const vectors = await this.embedTexts(organizationId, texts);

    // One multi-row INSERT per batch instead of one round trip per chunk: a large document
    // used to cost thousands of sequential INSERTs. Ids are generated here, so the returned ids
    // match `chunks` by position without relying on the order RETURNING reports rows in.
    const ids = chunks.map(() => randomUUID());
    for (let start = 0; start < chunks.length; start += INSERT_BATCH_SIZE) {
      const batch = chunks.slice(start, start + INSERT_BATCH_SIZE);
      const params: unknown[] = [];
      const rows = batch.map((chunk, i) => {
        const p = params.length;
        params.push(
          ids[start + i],
          organizationId,
          docId,
          chunk.content,
          chunk.metadata || {},
          `[${vectors[start + i].join(",")}]`,
        );
        return `($${p + 1}::uuid, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5}, $${p + 6}::vector)`;
      });
      await AppDataSource.query(
        `INSERT INTO embeddings (
          id,
          "organization_id",
          "document_id",
          "page_content",
          metadata,
          embedding
        )
        VALUES ${rows.join(", ")}`,
        params,
      );
    }

    return ids;
  }

  /**
   * Search for similar content filtered by organization
   *
   * @param organizationId - Organization ID to filter results
   * @param query - Search query text
   * @param k - Number of results to return (default: 10)
   * @returns Array of search results with similarity scores
   */
  async search(organizationId: string, query: string, k: number = 10): Promise<SearchResult[]> {
    if (!this._initialized) {
      throw new Error("VectorStore not initialized. Call initialize() first.");
    }

    const queryVector = await this.embedQuery(organizationId, query);

    const searchQuery = `
      SELECT
        id,
        "document_id" as "documentId",
        "page_content" as content,
        metadata,
        1 - (embedding <=> $1::vector) as similarity
      FROM embeddings
      WHERE "organization_id" = $2
        AND "document_id" IS NOT NULL
      ORDER BY embedding <=> $1::vector
      LIMIT $3
    `;

    const results = await AppDataSource.query(searchQuery, [
      `[${queryVector.join(",")}]`,
      organizationId,
      k,
    ]);

    interface SearchResultRow {
      id: string;
      documentId: string | null;
      metadata: Record<string, unknown>;
      content: string;
      similarity: number;
    }

    // The document comes from the row's document_id column, never from chunk metadata.
    return results.map((row: SearchResultRow) => ({
      id: row.id,
      documentId: row.documentId,
      content: row.content,
      metadata: row.metadata,
      similarity: row.similarity,
    }));
  }

  /**
   * Search for documents by vector similarity, grouped by document.
   * Returns the best similarity score per document (deduplicates chunks).
   *
   * @param organizationId - Organization ID to filter results
   * @param query - Search query text
   * @param k - Number of documents to return (default: 10)
   * @returns Array of { documentId, similarity } sorted by similarity descending
   */
  async searchDocuments(
    organizationId: string,
    query: string,
    k: number = 10,
  ): Promise<Array<{ documentId: string; similarity: number }>> {
    if (!this._initialized) {
      throw new Error("VectorStore not initialized. Call initialize() first.");
    }

    const queryVector = await this.embedQuery(organizationId, query);

    // Subquery pulls top-N nearest chunks via HNSW, then aggregates by document.
    // Without the inner LIMIT, a GROUP BY over the full org partition would
    // force a sequential scan and bypass the index entirely.
    const searchQuery = `
      SELECT "documentId", MAX(similarity) AS similarity
      FROM (
        SELECT
          "document_id" AS "documentId",
          1 - (embedding <=> $1::vector) AS similarity
        FROM embeddings
        WHERE "organization_id" = $2
          AND "document_id" IS NOT NULL
        ORDER BY embedding <=> $1::vector
        LIMIT $3
      ) candidates
      GROUP BY "documentId"
      ORDER BY similarity DESC
      LIMIT $4
    `;

    const results = await AppDataSource.query(searchQuery, [
      `[${queryVector.join(",")}]`,
      organizationId,
      SEARCH_DOCUMENTS_CANDIDATE_POOL,
      k,
    ]);

    return results.map((row: { documentId: string; similarity: number }) => ({
      documentId: row.documentId,
      similarity: parseFloat(String(row.similarity)),
    }));
  }

  /**
   * Delete embeddings by document ID
   *
   * @param organizationId - Organization ID for additional security
   * @param docId - Document ID whose embeddings should be deleted
   * @param manager - Optional transaction manager for atomic operations
   * @returns Number of deleted embeddings
   */
  async deleteByDocumentId(orgId: string, docId: string, manager?: EntityManager): Promise<number> {
    // Validate UUIDs
    const { validateUuid } = await import("../lib/validation/uuid");
    validateUuid(orgId, "organizationId");
    validateUuid(docId, "documentId");

    // Use transaction manager if provided, otherwise use AppDataSource
    const queryRunner = manager?.queryRunner || AppDataSource;

    const result = await queryRunner.query(
      `DELETE FROM embeddings WHERE "organization_id" = $1 AND "document_id" = $2`,
      [orgId, docId],
    );

    return result[1]; // Returns affected row count
  }

  /**
   * Delete every embeddings row of an organization in batches, each its own short
   * statement outside any transaction, so a large organization never needs
   * one statement longer than the connection's statement timeout.
   * Returns the number of rows deleted.
   */
  async deleteByOrganizationIdInBatches(
    organizationId: string,
    batchSize = ORG_DELETE_BATCH_SIZE,
  ): Promise<number> {
    const { validateUuid } = await import("../lib/validation/uuid");
    validateUuid(organizationId, "organizationId");
    let total = 0;
    for (;;) {
      const result: [unknown[], number] = await AppDataSource.query(
        `DELETE FROM embeddings WHERE id IN (
           SELECT id FROM embeddings WHERE "organization_id" = $1 LIMIT $2
         )`,
        [organizationId, batchSize],
      );
      const deleted = result[1] || 0;
      total += deleted;
      if (deleted === 0) return total;
    }
  }

  /**
   * Delete embeddings by organization ID
   * Use with caution - this deletes all embeddings for an organization
   *
   * @param orgId - Organization ID whose embeddings should be deleted
   * @param manager - Optional transaction manager for atomic operations
   * @returns Number of deleted embeddings
   */
  async deleteByOrganizationId(orgId: string, manager?: EntityManager): Promise<number> {
    // Validate UUID
    const { validateUuid } = await import("../lib/validation/uuid");
    validateUuid(orgId, "organizationId");

    // Use transaction manager if provided, otherwise use AppDataSource
    const queryRunner = manager?.queryRunner || AppDataSource;

    const result = await queryRunner.query(`DELETE FROM embeddings WHERE "organization_id" = $1`, [
      orgId,
    ]);

    return result[1]; // Returns affected row count
  }

  /**
   * Delete embeddings by conversation IDs (GDPR erasure)
   * Searches for embeddings where metadata contains any of the given conversation IDs
   *
   * @param orgId - Organization ID for security filtering
   * @param conversationIds - Array of conversation IDs whose embeddings should be deleted
   * @param manager - Optional transaction manager for atomic operations
   * @returns Number of deleted embeddings
   */
  async deleteByConversationIds(
    orgId: string,
    conversationIds: string[],
    manager?: EntityManager,
  ): Promise<number> {
    if (!conversationIds.length) {
      return 0;
    }

    // Validate UUIDs
    const { validateUuid, validateUuidArray } = await import("../lib/validation/uuid");
    validateUuid(orgId, "organizationId");
    const validIds = validateUuidArray(conversationIds, "conversationIds");

    if (!validIds.length) {
      return 0;
    }

    // Use transaction manager if provided, otherwise use AppDataSource
    const queryRunner = manager?.queryRunner || AppDataSource;

    const result = await queryRunner.query(
      `DELETE FROM embeddings
       WHERE "organization_id" = $1
       AND metadata->>'conversationId' = ANY($2::text[])`,
      [orgId, validIds],
    );

    return result[1] || 0;
  }

  /**
   * Delete embeddings by message IDs (GDPR erasure)
   * Searches for embeddings where metadata contains any of the given message IDs
   *
   * @param orgId - Organization ID for security filtering
   * @param messageIds - Array of message IDs whose embeddings should be deleted
   * @param manager - Optional transaction manager for atomic operations
   * @returns Number of deleted embeddings
   */
  async deleteByMessageIds(
    orgId: string,
    messageIds: string[],
    manager?: EntityManager,
  ): Promise<number> {
    if (!messageIds.length) {
      return 0;
    }

    // Validate UUIDs
    const { validateUuid, validateUuidArray } = await import("../lib/validation/uuid");
    validateUuid(orgId, "organizationId");
    const validIds = validateUuidArray(messageIds, "messageIds");

    if (!validIds.length) {
      return 0;
    }

    // Use transaction manager if provided, otherwise use AppDataSource
    const queryRunner = manager?.queryRunner || AppDataSource;

    const result = await queryRunner.query(
      `DELETE FROM embeddings
       WHERE "organization_id" = $1
       AND metadata->>'messageId' = ANY($2::text[])`,
      [orgId, validIds],
    );

    return result[1] || 0;
  }

  /**
   * Find embeddings by conversation IDs (for GDPR export)
   *
   * @param orgId - Organization ID for security filtering
   * @param conversationIds - Array of conversation IDs
   * @returns Array of embeddings with their metadata
   */
  async findByConversationIds(
    orgId: string,
    conversationIds: string[],
  ): Promise<
    Array<{ id: string; pageContent: string; metadata: Record<string, unknown>; createdAt?: Date }>
  > {
    if (!conversationIds.length) {
      return [];
    }

    const results = await AppDataSource.query(
      `SELECT id, page_content as "pageContent", metadata, created_at as "createdAt"
       FROM embeddings
       WHERE "organization_id" = $1
       AND metadata->>'conversationId' = ANY($2::text[])`,
      [orgId, conversationIds],
    );

    return results || [];
  }

  /**
   * Find embeddings by message IDs (for GDPR export)
   *
   * @param orgId - Organization ID for security filtering
   * @param messageIds - Array of message IDs
   * @returns Array of embeddings with their metadata
   */
  async findByMessageIds(
    orgId: string,
    messageIds: string[],
  ): Promise<
    Array<{ id: string; pageContent: string; metadata: Record<string, unknown>; createdAt?: Date }>
  > {
    if (!messageIds.length) {
      return [];
    }

    const results = await AppDataSource.query(
      `SELECT id, page_content as "pageContent", metadata, created_at as "createdAt"
       FROM embeddings
       WHERE "organization_id" = $1
       AND metadata->>'messageId' = ANY($2::text[])`,
      [orgId, messageIds],
    );

    return results || [];
  }

  /**
   * Get embedding statistics for an organization
   *
   * @param organizationId - Organization ID
   * @returns Statistics object
   */
  async getStatistics(organizationId: string): Promise<{
    totalEmbeddings: number;
    totalDocuments: number;
    avgEmbeddingsPerDocument: number;
  }> {
    const stats = await AppDataSource.query(
      `
      SELECT
        COUNT(*)::int as "totalEmbeddings",
        COUNT(DISTINCT "document_id")::int as "totalDocuments"
      FROM embeddings
      WHERE "organization_id" = $1
    `,
      [organizationId],
    );

    const result = stats[0];

    return {
      totalEmbeddings: result.totalEmbeddings || 0,
      totalDocuments: result.totalDocuments || 0,
      avgEmbeddingsPerDocument:
        result.totalDocuments > 0 ? Math.round(result.totalEmbeddings / result.totalDocuments) : 0,
    };
  }
}

// Export singleton instance
export const vectorStoreService = new VectorStoreService();
