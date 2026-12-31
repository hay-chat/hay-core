/**
 * Document Source Sync Service
 *
 * Orchestrates per-source synchronization for document_importer plugins
 * (Confluence, Notion, GDocs, etc.). One job ↔ one source. Each job claims a
 * row via DocumentSourceRepository.markRunning, runs either an incremental
 * delta or a full sweep, persists chunks/embeddings, and records the outcome.
 *
 * Wall-clock budget per invocation: 50 seconds. When exceeded, the sync
 * returns 'partial' with a resume cursor so the next scheduled tick can
 * continue. The budget bounds every batch, the first one included: once it is
 * spent no new page starts, and a page in flight is itself bounded by
 * PAGE_FETCH_TIMEOUT_MS (and, for websites, by the page size caps). A run always starts at least
 * one wave of pages, so it makes progress even when enumerating ate the budget.
 * Because the core has a single queue worker and a continuation is queued
 * behind every job already waiting, bounded runs are what let other sources
 * (and audits) take turns. Persisted timestamps still use real wall-clock dates; only
 * elapsed-time comparisons go through this.now() so tests can inject a clock.
 */

import { Job, JobPriority, JobStatus } from "@server/entities/job.entity";
import { jobRepository } from "@server/repositories/job.repository";
import { documentSourceRepository } from "@server/repositories/document-source.repository";
import { documentRepository } from "@server/repositories/document.repository";
import { DocumentSource } from "@server/entities/document-source.entity";
import { DocumentationStatus, ImportMethod, type Document } from "@server/entities/document.entity";
import { pluginRouterRegistry } from "./plugin-router-registry.service";
import { pluginManagerService } from "./plugin-manager.service";
import { WebsiteImporter, isWebsiteSource } from "./importers/website-importer";
import { vectorStoreService } from "./vector-store.service";
import { splitTextIntoChunks, createChunkMetadata } from "@server/utils/text-chunking";
import { createLogger } from "@server/lib/logger";
import { forEachConcurrently } from "@server/utils/for-each-concurrently";
import {
  PAGE_CHUNK_OVERLAP,
  PAGE_CHUNK_SIZE,
  WEBSITE_MAX_CHUNKS_PER_PAGE,
} from "@server/utils/web-page-checks";
import type {
  DocumentImporterContract,
  DocumentImporterExternalPage,
  DocumentImporterPageChange,
} from "@server/types/plugin-sdk.types";
import type { AnyRouter } from "@trpc/server";

const logger = createLogger("document-source-sync");

/** Hard ceiling per job invocation. */
const BUDGET_MS = 50_000;
/** Force a full sweep if the last one is older than this. */
const FULL_SWEEP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Don't persist live progress more often than this (keeps DB writes bounded). */
const PROGRESS_THROTTLE_MS = 750;
/**
 * Pages fetched in parallel for website sources (each page is about 2 s of
 * network + extraction + embedding). Plugin importers stay sequential: their
 * upstream APIs (Notion, Confluence, ...) have their own rate limits.
 */
const WEBSITE_PAGE_CONCURRENCY = 4;
/**
 * Most time one page's fetch (download + extraction + headless fallback) may take. Without it one
 * slow page holds the single sync worker, and every other source and audit queued behind it.
 */
const PAGE_FETCH_TIMEOUT_MS = 45_000;
/**
 * A run cut short by the budget in which at least this many pages were tried and every one
 * failed ends the pass with an error instead of asking to be continued.
 */
const MIN_FAILED_PAGES_TO_GIVE_UP = 8;
/**
 * Where an unfinished sync pass resumes. Stored in `lastSyncCursor`:
 *   - `mode`: which kind of pass is in progress, so a continuation finishes the same pass
 *     (a full sweep is not continued as an incremental sync with the sweep's cursor, or the
 *     reverse);
 *   - `cursor`: the importer cursor of the batch to run next;
 *   - `skip`: how many pages of that batch a run cut short by the budget already handled;
 *   - `since`: for an incremental pass, the change window it started with. `lastSyncedAt`
 *     moves on every run, partial ones included, so recomputing the window each run changes
 *     the list of changes under the cursor and loses some of them.
 * A plain string (written before this format) is a bare importer cursor.
 */
export type ResumeState = {
  mode?: "full" | "incremental";
  cursor?: string;
  skip: number;
  since?: string;
};

const RESUME_PREFIX = "hay-resume:";

export function encodeResumeState(state: ResumeState): string {
  return (
    RESUME_PREFIX +
    JSON.stringify({ m: state.mode, c: state.cursor, s: state.skip || undefined, t: state.since })
  );
}

export function decodeResumeState(stored: string | null | undefined): ResumeState {
  if (!stored) return { skip: 0 };
  if (!stored.startsWith(RESUME_PREFIX)) return { cursor: stored, skip: 0 };
  try {
    const raw = JSON.parse(stored.slice(RESUME_PREFIX.length)) as Record<string, unknown>;
    const skip = typeof raw.s === "number" && raw.s > 0 ? Math.floor(raw.s) : 0;
    return {
      mode: raw.m === "full" || raw.m === "incremental" ? raw.m : undefined,
      cursor: typeof raw.c === "string" ? raw.c : undefined,
      skip,
      since: typeof raw.t === "string" ? raw.t : undefined,
    };
  } catch {
    // Unreadable: start the pass over rather than fail every run.
    return { skip: 0 };
  }
}

/** Reject with a timeout error when `promise` takes longer than `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** What processSyncJob tells its caller about the run. */
export type SyncRunOutcome = {
  /**
   * The run hit the time budget after making progress and has work left:
   * the caller should queue the next run now instead of leaving it to the
   * 60 s dispatcher.
   */
  continueNow: boolean;
};

/**
 * Live, per-run progress persisted onto the job's `data.progress` so the
 * dashboard can show what a sync is doing right now (pages discovered, pages
 * imported, the page being processed) instead of just a spinner.
 */
export type SyncProgress = {
  phase: "discovering" | "importing" | "reconciling";
  /** Total pages the importer expects, when known. */
  total?: number;
  /** Distinct pages seen so far this run. */
  discovered: number;
  /** Pages handled so far (created + updated + skipped + failed). */
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  /** The page currently being processed (for a live "now importing…" line). */
  currentTitle?: string;
  currentUrl?: string;
  updatedAt?: string;
};

/** Throttled writer that streams SyncProgress onto a job's data field. */
type ProgressReporter = (progress: SyncProgress, force?: boolean) => Promise<void>;

type SyncStats = {
  created: number;
  updated: number;
  skipped: number;
  deleted: number;
  failed: number;
};

type DiscoveryResult = {
  complete: boolean;
  cursor: string | null;
  stats: SyncStats;
  liveExternalIds: Set<string>;
};

type IncrementalResult = {
  complete: boolean;
  cursor: string | null;
  stats: SyncStats;
};

type UpsertOutcome = "created" | "updated" | "skipped";

function emptyStats(): SyncStats {
  return { created: 0, updated: 0, skipped: 0, deleted: 0, failed: 0 };
}

function mergeStats(a: SyncStats, b: SyncStats): SyncStats {
  return {
    created: a.created + b.created,
    updated: a.updated + b.updated,
    skipped: a.skipped + b.skipped,
    deleted: a.deleted + b.deleted,
    failed: a.failed + b.failed,
  };
}

/**
 * `sourceUrl` is a document's public web address: the agent cites it, the site
 * index shares it with customers, and the audit reads its URL structure. Only a
 * website source's pages are public; a Notion/Confluence page URL stays in
 * `externalUrl` only.
 */
function publicUrl(source: DocumentSource, url: string | undefined): string | undefined {
  return isWebsiteSource(source) ? url : undefined;
}

export class DocumentSourceSyncService {
  /**
   * Injectable monotonic clock — tests can override. All elapsed-time
   * comparisons go through this, never through `new Date()`.
   */
  private now: () => number = () =>
    globalThis.performance?.now?.() ?? Number(process.hrtime.bigint() / 1_000_000n);

  /** Test seam: replace the elapsed-time clock. */
  setClock(clock: () => number): void {
    this.now = clock;
  }

  /**
   * Enqueue a sync run for a document source. Returns the queued job id.
   * The job is picked up by JobQueueService.processNextJob.
   */
  async enqueueSync(
    documentSourceId: string,
    opts: { forceFullSweep?: boolean } = {},
  ): Promise<{ jobId: string }> {
    const source = await documentSourceRepository.findByIdInternal(documentSourceId);
    if (!source) {
      throw new Error(`DocumentSource not found: ${documentSourceId}`);
    }

    // Idempotency: if a sync is already in flight for this source, reuse it
    // instead of queuing a duplicate. Without this, the 60s dispatcher enqueues
    // a fresh job every tick for a source whose first sync has not yet recorded
    // a result (e.g. a brand-new source with no lastSyncedAt), and the UI ends
    // up polling a duplicate that bailed at markRunning and never reports progress.
    const inFlight = await jobRepository.findActiveSyncJob(documentSourceId);
    if (inFlight) {
      logger.debug(
        { documentSourceId, jobId: inFlight.id },
        "Sync already in flight; reusing existing job",
      );
      return { jobId: inFlight.id };
    }

    const job = await jobRepository.create({
      title: `Sync ${source.displayName}`,
      description: `Sync document source ${source.displayName} (${source.pluginId})`,
      status: JobStatus.QUEUED,
      priority: JobPriority.NORMAL,
      data: {
        type: "document_source_sync",
        documentSourceId,
        forceFullSweep: opts.forceFullSweep ?? false,
      },
      organizationId: source.organizationId,
    });
    return { jobId: job.id };
  }

  /**
   * Entry point invoked by JobQueueService.dispatchBackgroundJob.
   */
  async processSyncJob(job: Job): Promise<SyncRunOutcome> {
    const data = (job.data ?? {}) as {
      documentSourceId?: string;
      forceFullSweep?: boolean;
    };
    const documentSourceId = data.documentSourceId;
    if (!documentSourceId) {
      logger.warn({ jobId: job.id }, "Sync job missing documentSourceId");
      return { continueNow: false };
    }

    const source = await documentSourceRepository.findByIdInternal(documentSourceId);
    if (!source) {
      logger.warn({ jobId: job.id, documentSourceId }, "DocumentSource not found");
      return { continueNow: false };
    }
    if (!source.enabled) {
      logger.debug({ documentSourceId }, "Source disabled, skipping sync");
      return { continueNow: false };
    }

    const locked = await documentSourceRepository.markRunning(source.id);
    if (!locked) {
      logger.debug({ documentSourceId }, "Source already running, skipping");
      return { continueNow: false };
    }

    const startedAt = this.now();
    let status: "success" | "error" | "partial" = "success";
    let errorMessage: string | null = null;
    let stats: SyncStats = emptyStats();
    let cursor: string | null = null;
    let isFullSweep = false;
    let initiallyDoingFullSweep: boolean;

    if (!vectorStoreService.initialized) {
      await vectorStoreService.initialize();
    }

    const report = this.makeProgressReporter(job, source.organizationId);

    try {
      const importer = await this.resolveImporter(source, report);

      const forced = data.forceFullSweep ?? false;
      // An unfinished pass is continued as the same kind of pass. A forced full sweep replaces
      // an unfinished incremental pass; everything else follows the schedule.
      let resume = decodeResumeState(source.lastSyncCursor);
      if (resume.mode === "full") {
        initiallyDoingFullSweep = true;
      } else if (resume.mode === "incremental" && !forced) {
        initiallyDoingFullSweep = false;
      } else {
        initiallyDoingFullSweep = this.shouldDoFullSweep(source, forced);
        if (initiallyDoingFullSweep && resume.mode === "incremental") resume = { skip: 0 };
      }

      // Seed a "discovering" state immediately so the UI shows life while the
      // importer enumerates (fetching a sitemap / first page can take a moment).
      await report({ phase: "discovering", discovered: 0, processed: 0, ...emptyStats() }, true);

      if (initiallyDoingFullSweep) {
        isFullSweep = true;
        const resumed = resume.cursor !== undefined || resume.skip > 0;
        const result = await this.fullDiscovery(source, importer, resume, startedAt, report);
        stats = mergeStats(stats, result.stats);
        cursor = result.cursor;

        if (result.complete && resumed) {
          // This run only saw the pages after the cursor, so its "live set" would archive every
          // page imported by earlier runs. Deletions wait for a sweep that runs in a single job.
          status = "success";
        } else if (
          result.complete &&
          result.liveExternalIds.size === 0 &&
          isWebsiteSource(source) &&
          (await documentRepository.findExternalIdsForSource(source.id)).length > 0
        ) {
          // A site that blocks us (403, bot challenge, outage) enumerates as empty. That is not
          // evidence its pages were removed, so keep them.
          status = "error";
          errorMessage =
            "No pages found on the site, so the existing documents were kept. The site may be blocking the importer. It will be tried again at the next scheduled sync.";
          logger.warn({ documentSourceId }, "Full sweep found no pages; not archiving");
        } else if (result.complete) {
          // Only reconcile deletions when the discovery loop ran end-to-end;
          // otherwise the "live set" is partial and would archive valid docs.
          await report(
            {
              phase: "reconciling",
              discovered: result.liveExternalIds.size,
              processed: 0,
              ...stats,
            },
            true,
          );
          const reconcile = await this.reconcileDeletions(
            source,
            result.liveExternalIds,
            startedAt,
          );
          stats = mergeStats(stats, reconcile.stats);
          status = reconcile.complete ? "success" : "partial";
        } else {
          status = "partial";
        }
      } else {
        const result = await this.incrementalSync(source, importer, resume, startedAt, report);
        stats = mergeStats(stats, result.stats);
        cursor = result.cursor;
        status = result.complete ? "success" : "partial";
      }

      // A run that spent its whole budget and got nothing but failures is not continued: the
      // site is refusing us (rate limit, bot block, outage), and walking the rest of its pages
      // would hold the single sync worker for the whole pass and still import nothing. The
      // cursor is kept, so the next scheduled sync picks up where this one stopped.
      // Skipped pages are not fetched, so they say nothing about the site: unchanged pages
      // between the failing ones must not keep the pass going.
      if (
        status === "partial" &&
        stats.failed >= MIN_FAILED_PAGES_TO_GIVE_UP &&
        stats.created + stats.updated + stats.deleted === 0
      ) {
        status = "error";
        errorMessage = `Stopped: all ${stats.failed} pages tried in this run failed to load. The site may be rate limiting or blocking the importer. It will be tried again at the next scheduled sync.`;
        logger.warn(
          { documentSourceId, failed: stats.failed },
          "Every page of the run failed; not continuing the pass",
        );
      }
    } catch (err) {
      status = "error";
      errorMessage = err instanceof Error ? err.message : String(err);
      logger.error({ err, documentSourceId }, "Sync run failed");
    } finally {
      try {
        await documentSourceRepository.recordSyncResult(source.id, {
          status,
          error: errorMessage,
          cursor: status === "success" ? null : cursor,
          stats: stats as unknown as Record<string, unknown>,
          isFullSweep: isFullSweep && status === "success",
        });
      } catch (recordErr) {
        logger.error({ err: recordErr, documentSourceId }, "Failed to record sync result");
      }
    }

    // processedCount counts skipped pages too, so a resumed sweep over unchanged
    // pages still counts as progress; a run that did nothing does not loop.
    return { continueNow: status === "partial" && this.processedCount(stats) + stats.deleted > 0 };
  }

  /**
   * True when we should run a full sweep instead of an incremental delta.
   *   - no prior sync yet, OR
   *   - caller forced it, OR
   *   - it has been > FULL_SWEEP_INTERVAL_MS since the last full sweep.
   */
  private shouldDoFullSweep(source: DocumentSource, forceFullSweep: boolean): boolean {
    if (forceFullSweep) return true;
    if (!source.lastSyncedAt) return true;
    const lastFull = source.lastFullSweepAt?.getTime();
    if (!lastFull) return true;
    return Date.now() - lastFull > FULL_SWEEP_INTERVAL_MS;
  }

  /**
   * Walk the importer's `discover` cursor end-to-end (or until budget),
   * upserting every page. Returns the set of externalIds observed this run
   * so reconcileDeletions can archive anything missing.
   */
  private async fullDiscovery(
    source: DocumentSource,
    importer: DocumentImporterContract,
    resume: ResumeState,
    startedAt: number,
    report: ProgressReporter,
  ): Promise<DiscoveryResult> {
    const liveExternalIds = new Set<string>();
    let stats = emptyStats();
    let cursor: string | undefined = resume.cursor;
    let skip = resume.skip;
    let total: number | undefined;
    if (!source.externalRootId) {
      throw new Error(`DocumentSource ${source.id} has no externalRootId; cannot discover`);
    }

    const run = this.budgetGate(source, startedAt);
    const partial = (done: number): string =>
      encodeResumeState({ mode: "full", cursor, skip: done });

    while (true) {
      if (run.overBudget()) {
        return { complete: false, cursor: partial(skip), stats, liveExternalIds };
      }

      const page = await importer.discover({
        instanceId: source.pluginInstanceId ?? "",
        rootId: source.externalRootId,
        cursor,
      });
      if (typeof page.total === "number") total = page.total;

      // Pages of this batch an earlier, cut-short run already handled.
      const todo = page.pages.slice(skip);
      let started = 0;
      const allStarted = await forEachConcurrently(
        todo,
        this.pageConcurrency(source),
        async (item) => {
          started += 1;
          run.pageStarted();
          liveExternalIds.add(item.externalId);
          await report({
            phase: "importing",
            total,
            discovered: liveExternalIds.size,
            processed: this.processedCount(stats),
            ...stats,
            currentTitle: item.title,
            currentUrl: item.externalUrl,
          });
          const outcome = await this.safeUpsert(source, importer, item, stats);
          stats = this.bumpStats(stats, outcome);
        },
        run.shouldStop,
      );
      // A cut-short batch is resumed at its first unstarted page: every started page has
      // finished (forEachConcurrently awaits them), so the done pages are a prefix.
      if (!allStarted) {
        return { complete: false, cursor: partial(skip + started), stats, liveExternalIds };
      }
      skip = 0;

      cursor = page.nextCursor;
      if (!cursor) {
        await report(
          {
            phase: "importing",
            total,
            discovered: liveExternalIds.size,
            processed: this.processedCount(stats),
            ...stats,
          },
          true,
        );
        return { complete: true, cursor: null, stats, liveExternalIds };
      }
    }
  }

  /**
   * Pull pages changed since the last sync via importer.listChanges. Each
   * change is either an upsert (refetch+rechunk) or a delete (archive).
   */
  private async incrementalSync(
    source: DocumentSource,
    importer: DocumentImporterContract,
    resume: ResumeState,
    startedAt: number,
    report: ProgressReporter,
  ): Promise<IncrementalResult> {
    if (!source.externalRootId) {
      throw new Error(`DocumentSource ${source.id} has no externalRootId; cannot sync`);
    }
    // The pass keeps the change window it started with until it completes.
    const since = resume.since ?? (source.lastSyncedAt ?? new Date(0)).toISOString();
    let stats = emptyStats();
    let cursor: string | undefined = resume.cursor;
    let skip = resume.skip;
    let discovered = 0;
    const run = this.budgetGate(source, startedAt);
    const partial = (done: number): string =>
      encodeResumeState({ mode: "incremental", cursor, skip: done, since });

    while (true) {
      if (run.overBudget()) {
        return { complete: false, cursor: partial(skip), stats };
      }

      const page = await importer.listChanges({
        instanceId: source.pluginInstanceId ?? "",
        rootId: source.externalRootId,
        since,
        cursor,
      });

      const todo = page.changes.slice(skip);
      let started = 0;
      const allStarted = await forEachConcurrently(
        todo,
        this.pageConcurrency(source),
        async (change) => {
          started += 1;
          run.pageStarted();
          discovered += 1;
          await report({
            phase: "importing",
            discovered,
            processed: this.processedCount(stats),
            ...stats,
            currentUrl: change.externalId,
          });
          try {
            if (change.op === "upsert") {
              const outcome = await this.upsertPage(source, importer, this.changeToPage(change));
              stats = this.bumpStats(stats, outcome);
            } else {
              const deleted = await this.archiveRemovedDoc(source, change.externalId);
              if (deleted) stats.deleted += 1;
            }
          } catch (err) {
            stats.failed += 1;
            logger.error(
              { err, documentSourceId: source.id, externalId: change.externalId },
              "Failed to process change",
            );
          }
        },
        run.shouldStop,
      );
      if (!allStarted) {
        return { complete: false, cursor: partial(skip + started), stats };
      }
      skip = 0;

      cursor = page.nextCursor;
      if (!cursor) {
        return { complete: true, cursor: null, stats };
      }
    }
  }

  /**
   * The run's time budget. Once it is spent no new batch and no new page starts, except that
   * every run starts at least one wave of pages (one per concurrency slot): a run whose
   * enumeration alone outlasted the budget still makes progress instead of looping forever.
   */
  private budgetGate(source: DocumentSource, startedAt: number) {
    const minPages = this.pageConcurrency(source);
    let pagesStarted = 0;
    const overBudget = () => this.elapsed(startedAt) > BUDGET_MS && pagesStarted >= minPages;
    return {
      overBudget,
      shouldStop: overBudget,
      pageStarted: () => {
        pagesStarted += 1;
      },
    };
  }

  /**
   * Idempotent insert-or-update for a single page. Returns 'skipped' when the
   * stored copy is current or has been explicitly excluded by a user.
   */
  private async upsertPage(
    source: DocumentSource,
    importer: DocumentImporterContract,
    page: DocumentImporterExternalPage,
  ): Promise<UpsertOutcome> {
    const existing = await documentRepository.findByExternalId(source.id, page.externalId);
    if (existing?.excludedFromSync) {
      return "skipped";
    }

    const incomingUpdatedAt = page.externalUpdatedAt ? new Date(page.externalUpdatedAt) : null;
    // Only a published copy can be current. A row left PROCESSING (a crashed or failed run) or
    // ARCHIVED (the page had gone and is back) is fetched again, so the next sync heals it.
    if (
      existing &&
      existing.status === DocumentationStatus.PUBLISHED &&
      existing.externalUpdatedAt &&
      incomingUpdatedAt &&
      existing.externalUpdatedAt.getTime() >= incomingUpdatedAt.getTime()
    ) {
      return "skipped";
    }

    // Fetch before creating the row: a page that fails (not HTML, a bot challenge, a timeout)
    // must not leave a PROCESSING placeholder behind for the retry job to re-scrape.
    const fetched = await withTimeout(
      importer.fetchPage({
        instanceId: source.pluginInstanceId ?? "",
        externalId: page.externalId,
      }),
      PAGE_FETCH_TIMEOUT_MS,
      `Fetching ${page.externalId}`,
    );

    let document: Document;
    let wasNew = false;
    if (!existing) {
      wasNew = true;
      document = await documentRepository.create({
        title: page.title,
        importMethod: ImportMethod.PLUGIN,
        status: DocumentationStatus.PROCESSING,
        documentSourceId: source.id,
        organizationId: source.organizationId,
        externalId: page.externalId,
        externalUpdatedAt: incomingUpdatedAt ?? undefined,
        externalUrl: page.externalUrl,
        sourceUrl: publicUrl(source, page.externalUrl),
      });
    } else {
      document = existing;
    }

    const fetchedUpdatedAt = fetched.externalUpdatedAt
      ? new Date(fetched.externalUpdatedAt)
      : (incomingUpdatedAt ?? undefined);

    const updated = await documentRepository.update(document.id, source.organizationId, {
      title: fetched.title,
      content: fetched.markdown,
      externalUpdatedAt: fetchedUpdatedAt,
      externalUrl: fetched.externalUrl ?? page.externalUrl,
      sourceUrl: publicUrl(source, fetched.externalUrl ?? page.externalUrl),
      status: DocumentationStatus.PUBLISHED,
      lastCrawledAt: new Date(),
    });

    const finalDoc = updated ?? document;

    // Re-embed: wipe old embeddings then insert new chunks.
    await vectorStoreService.deleteByDocumentId(source.organizationId, finalDoc.id);

    if (fetched.markdown && fetched.markdown.trim().length > 0) {
      let chunks = splitTextIntoChunks(fetched.markdown, {
        chunkSize: PAGE_CHUNK_SIZE,
        chunkOverlap: PAGE_CHUNK_OVERLAP,
      });
      // Website pages only: plugin pages (Notion, Confluence, ...) are real documents of any size.
      if (isWebsiteSource(source) && chunks.length > WEBSITE_MAX_CHUNKS_PER_PAGE) {
        logger.warn(
          {
            documentSourceId: source.id,
            externalId: page.externalId,
            chunks: chunks.length,
            kept: WEBSITE_MAX_CHUNKS_PER_PAGE,
          },
          "Page over the chunk cap; only its first chunks are embedded",
        );
        chunks = chunks.slice(0, WEBSITE_MAX_CHUNKS_PER_PAGE);
      }
      if (chunks.length > 0) {
        const vectorChunks = chunks.map((content, index) => ({
          content,
          metadata: createChunkMetadata(index, chunks.length, {
            documentId: finalDoc.id,
            documentTitle: finalDoc.title,
            documentSourceId: source.id,
            externalId: page.externalId,
            externalUrl: fetched.externalUrl ?? page.externalUrl,
          }),
        }));
        await vectorStoreService.addChunks(source.organizationId, finalDoc.id, vectorChunks);
      }
    }

    return wasNew ? "created" : "updated";
  }

  /**
   * Archive a doc that was removed in the source-of-truth system. Returns
   * true when an archive actually happened (so the caller can count it).
   * User-excluded docs are left alone.
   */
  private async archiveRemovedDoc(source: DocumentSource, externalId: string): Promise<boolean> {
    const doc = await documentRepository.findByExternalId(source.id, externalId);
    if (!doc) return false;
    if (doc.excludedFromSync) return false;
    if (doc.status === DocumentationStatus.ARCHIVED) {
      // Already archived — nothing to do, don't double-count.
      return false;
    }
    await documentRepository.update(doc.id, source.organizationId, {
      status: DocumentationStatus.ARCHIVED,
    });
    await vectorStoreService.deleteByDocumentId(source.organizationId, doc.id);
    return true;
  }

  /**
   * After a complete full sweep, archive any stored doc whose externalId was
   * NOT observed during discovery. Budget-bounded; returns complete=false if
   * we run out of time mid-pass.
   */
  private async reconcileDeletions(
    source: DocumentSource,
    liveExternalIds: Set<string>,
    startedAt: number,
  ): Promise<{ complete: boolean; stats: SyncStats }> {
    const stored = await documentRepository.findExternalIdsForSource(source.id);
    const stats = emptyStats();
    for (const id of stored) {
      if (this.elapsed(startedAt) > BUDGET_MS) {
        return { complete: false, stats };
      }
      if (!liveExternalIds.has(id)) {
        try {
          const archived = await this.archiveRemovedDoc(source, id);
          if (archived) stats.deleted += 1;
        } catch (err) {
          stats.failed += 1;
          logger.error(
            { err, documentSourceId: source.id, externalId: id },
            "Failed to archive removed document",
          );
        }
      }
    }
    return { complete: true, stats };
  }

  /** upsertPage wrapper that records failures into stats instead of throwing. */
  private async safeUpsert(
    source: DocumentSource,
    importer: DocumentImporterContract,
    page: DocumentImporterExternalPage,
    stats: SyncStats,
  ): Promise<UpsertOutcome | "failed"> {
    try {
      return await this.upsertPage(source, importer, page);
    } catch (err) {
      stats.failed += 1;
      logger.error(
        { err, documentSourceId: source.id, externalId: page.externalId },
        "Failed to upsert page",
      );
      return "failed";
    }
  }

  private bumpStats(stats: SyncStats, outcome: UpsertOutcome | "failed"): SyncStats {
    if (outcome === "created") stats.created += 1;
    else if (outcome === "updated") stats.updated += 1;
    else if (outcome === "skipped") stats.skipped += 1;
    // 'failed' is already counted by safeUpsert.
    return stats;
  }

  /** How many pages of this source to fetch at once. */
  private pageConcurrency(source: DocumentSource): number {
    return isWebsiteSource(source) ? WEBSITE_PAGE_CONCURRENCY : 1;
  }

  private processedCount(stats: SyncStats): number {
    return stats.created + stats.updated + stats.skipped + stats.failed;
  }

  /**
   * Build a throttled reporter that streams SyncProgress onto the job's
   * `data.progress`. The dashboard polls the job (via getSyncHistory) and
   * renders this as a live "discovering / importing page N of M" panel.
   * Writes are best-effort: a failed progress write never fails the sync.
   */
  private makeProgressReporter(job: Job, organizationId: string): ProgressReporter {
    let lastWrite = 0;
    const baseData = { ...(job.data ?? {}) };
    return async (progress, force = false) => {
      const now = this.now();
      if (!force && now - lastWrite < PROGRESS_THROTTLE_MS) return;
      lastWrite = now;
      try {
        await jobRepository.update(job.id, organizationId, {
          data: { ...baseData, progress: { ...progress, updatedAt: new Date().toISOString() } },
        });
      } catch (err) {
        logger.debug({ err, jobId: job.id }, "Failed to persist sync progress");
      }
    };
  }

  /**
   * A change-record minus the 'op' field is shaped enough like a discover()
   * page that upsertPage can consume it. fetchPage() is the source of truth
   * for title/content anyway.
   */
  private changeToPage(change: DocumentImporterPageChange): DocumentImporterExternalPage {
    return {
      externalId: change.externalId,
      title: "",
      externalUpdatedAt: change.externalUpdatedAt ?? new Date().toISOString(),
    };
  }

  private elapsed(startedAt: number): number {
    return this.now() - startedAt;
  }

  /**
   * Resolve the importer for a source. Built-in sources (websites) use a
   * native importer; everything else resolves to a document_importer plugin's
   * tRPC router. This is the single seam that lets non-plugin importers exist.
   */
  private async resolveImporter(
    source: DocumentSource,
    report: ProgressReporter,
  ): Promise<DocumentImporterContract> {
    if (isWebsiteSource(source)) {
      return new WebsiteImporter(source, (crawl) => {
        // Best-effort and throttled; never rejects.
        void report({ phase: "discovering", processed: 0, ...emptyStats(), ...crawl });
      });
    }
    // Self-heal: register the plugin's router on demand if it wasn't loaded at
    // boot (e.g. the plugin was built/installed/enabled while the server ran).
    await pluginManagerService.ensurePluginRouterRegistered(source.pluginId);
    const pluginRouter = pluginRouterRegistry.getRouter(source.pluginId);
    if (!pluginRouter) {
      throw new Error(`Plugin not registered: ${source.pluginId}`);
    }
    return this.createImporter(pluginRouter, source);
  }

  /**
   * Build a typed importer facade over a plugin's tRPC router. Plugins
   * implementing the document_importer contract must expose procedures named
   * exactly as the contract methods. We bypass tRPC's HTTP layer by using
   * the router's createCaller with a minimal admin context scoped to the
   * source's organization.
   */
  private createImporter(
    pluginRouter: AnyRouter,
    source: DocumentSource,
  ): DocumentImporterContract {
    // createCaller is attached to v11 router instances. We pass a partial
    // Context with only the org context populated — plugin importer
    // procedures are resolve records with `organizationId` and refuse any HTTP context.
    const ctx = {
      user: null,
      organizationId: source.organizationId,
      req: undefined as unknown as never,
      res: undefined as unknown as never,
    };
    const caller =
      typeof pluginRouter.createCaller === "function" ? pluginRouter.createCaller(ctx) : null;
    if (!caller) {
      throw new Error(
        `Plugin router for ${source.pluginId} does not expose createCaller; ` +
          `cannot invoke document_importer contract`,
      );
    }
    return caller as unknown as DocumentImporterContract;
  }
}

export const documentSourceSyncService = new DocumentSourceSyncService();
