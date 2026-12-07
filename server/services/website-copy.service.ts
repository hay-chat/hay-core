import { randomUUID } from "crypto";
import { AppDataSource } from "@server/database/data-source";
import { runAsSystem } from "@server/database/organization-context";
import { DocumentSource, DocumentSourceSyncStatus } from "@server/entities/document-source.entity";
import { createLogger } from "@server/lib/logger";
import { documentSourceRepository } from "@server/repositories/document-source.repository";
import { WEBSITE_PLUGIN_ID } from "@server/services/importers/website-importer";
import {
  WEBSITE_DEFAULT_SYNC_INTERVAL_MS,
  findWebsiteSource,
} from "@server/services/website-source.service";

const logger = createLogger("website-copy");

/** Pages per transaction: small, so one batch stays well inside the statement timeout. */
const BATCH_SIZE = 10;

const COPYABLE_SQL = `document_source_id = $1 AND organization_id = $2
  AND status = 'published' AND NOT excluded_from_sync`;

export interface WebsiteCopy {
  source: DocumentSource;
  /** Pages the copy will bring over; 0 when the organization already had this website. */
  pages: number;
  /** Settles when every page is copied. Never rejects. */
  done: Promise<void>;
}

/**
 * Give an organization its own copy of a website another organization already imported, so
 * it starts with the pages and their embeddings instead of waiting for a crawl. The copy then
 * re-syncs daily like any website. Returns null when there is nothing to copy.
 *
 * Pages are copied in the background. Until that finishes the new source is marked as
 * syncing, and any way it can go wrong ends in a normal crawl that fetches what is missing:
 * a failed or short copy is marked partial, and one cut off by a restart goes stale.
 */
export async function copyWebsite(input: {
  fromOrganizationId: string;
  sourceId: string;
  toOrganizationId: string;
  /** Keep syncing only the section the original imported (the default), or the whole site. */
  wholeSite?: boolean;
}): Promise<WebsiteCopy | null> {
  const original = await documentSourceRepository.findById(
    input.sourceId,
    input.fromOrganizationId,
  );
  if (!original || original.pluginId !== WEBSITE_PLUGIN_ID || !original.externalRootId) return null;

  const origin = original.externalRootId;
  const existing = await findWebsiteSource(input.toOrganizationId, origin);
  if (existing) return { source: existing, pages: 0, done: Promise.resolve() };

  const [{ pages }]: Array<{ pages: number }> = await AppDataSource.query(
    `SELECT count(*)::int AS pages FROM documents WHERE ${COPYABLE_SQL}`,
    [original.id, original.organizationId],
  );
  if (pages === 0) return null;

  const pathPrefix = input.wholeSite ? undefined : original.config?.pathPrefix;
  const source = await documentSourceRepository.create({
    organizationId: input.toOrganizationId,
    pluginId: WEBSITE_PLUGIN_ID,
    sourceType: original.sourceType,
    displayName: pathPrefix ? original.displayName : (original.externalRootLabel ?? origin),
    externalRootId: origin,
    externalRootLabel: original.externalRootLabel,
    // Without the original's page cap: the next sync fetches the pages it left out.
    config: { url: origin, ...(pathPrefix ? { pathPrefix } : {}) },
    syncIntervalMs: WEBSITE_DEFAULT_SYNC_INTERVAL_MS,
    lastSyncStatus: DocumentSourceSyncStatus.RUNNING,
    lastSyncStartedAt: new Date(),
  });

  const done = runAsSystem("copying a website between organizations", () =>
    copyPages(original, source, pages),
  );
  return { source, pages, done };
}

async function copyPages(
  original: DocumentSource,
  source: DocumentSource,
  expected: number,
): Promise<void> {
  const log = { documentSourceId: source.id, orgId: source.organizationId };
  const startedAt = Date.now();
  let copied = 0;
  let failure: unknown;

  try {
    let after = "00000000-0000-0000-0000-000000000000";
    for (;;) {
      const rows: Array<{ id: string }> = await AppDataSource.query(
        `SELECT id FROM documents WHERE ${COPYABLE_SQL} AND id > $3 ORDER BY id LIMIT $4`,
        [original.id, original.organizationId, after, BATCH_SIZE],
      );
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.id);
      copied += await copyBatch(ids, source);
      after = ids[ids.length - 1];
      // Still alive: the sync dispatcher takes over a source that has been quiet too long.
      await documentSourceRepository.update(source.id, source.organizationId, {
        lastSyncStartedAt: new Date(),
      });
    }
  } catch (error) {
    failure = error;
  }

  const complete = !failure && copied >= expected;
  if (complete) {
    logger.info({ ...log, copied, durationMs: Date.now() - startedAt }, "Website copied");
  } else {
    logger.error({ ...log, err: failure, copied, expected }, "Website copy incomplete; crawling");
  }
  try {
    await documentSourceRepository.update(source.id, source.organizationId, {
      lastSyncStatus: complete
        ? DocumentSourceSyncStatus.SUCCESS
        : DocumentSourceSyncStatus.PARTIAL,
      // The pages are as old as the original's last sync, so the next one is due from then.
      lastSyncedAt: complete ? (original.lastSyncedAt ?? new Date()) : undefined,
      lastSyncStats: { created: copied },
    });
  } catch (error) {
    logger.error({ ...log, err: error }, "Could not record the website copy");
  }
}

/** Copy some documents with their embeddings, all or nothing. Returns how many. */
async function copyBatch(ids: string[], source: DocumentSource): Promise<number> {
  const newIds = ids.map(() => randomUUID());
  return AppDataSource.transaction(async (manager) => {
    const inserted: Array<{ id: string }> = await manager.query(
      `INSERT INTO documents (
         id, organization_id, document_source_id, external_id, external_url, external_updated_at,
         source_url, title, description, type, status, visibility, tags, categories, content,
         content_json, embedding_metadata, import_method, last_crawled_at)
       SELECT copy.new_id, $3, $4, d.external_id, d.external_url, d.external_updated_at,
         d.source_url, d.title, d.description, d.type, d.status, d.visibility, d.tags,
         d.categories, d.content, d.content_json, d.embedding_metadata, d.import_method,
         d.last_crawled_at
       FROM unnest($1::uuid[], $2::uuid[]) AS copy(old_id, new_id)
       JOIN documents d ON d.id = copy.old_id
       RETURNING id`,
      [ids, newIds, source.organizationId, source.id],
    );
    await manager.query(
      `INSERT INTO embeddings (organization_id, document_id, page_content, metadata, embedding)
       SELECT $3, copy.new_id, e.page_content,
         COALESCE(e.metadata, '{}') || jsonb_build_object(
           'documentId', copy.new_id::text, 'documentSourceId', $4::text),
         e.embedding
       FROM unnest($1::uuid[], $2::uuid[]) AS copy(old_id, new_id)
       JOIN embeddings e ON e.document_id = copy.old_id`,
      [ids, newIds, source.organizationId, source.id],
    );
    return inserted.length;
  });
}
