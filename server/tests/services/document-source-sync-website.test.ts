/**
 * Website sources: pages are fetched in parallel, and a run that hits the time
 * budget after making progress asks to be continued right away.
 */
import { describe, it, expect, beforeEach, jest } from "@jest/globals";

const mockFindById = jest.fn();
const mockMarkRunning = jest.fn();
const mockRecordSyncResult = jest.fn();
const mockFindByExternalId = jest.fn();
const mockCreateDocument = jest.fn();
const mockUpdateDocument = jest.fn();
const mockFindExternalIds = jest.fn();
const mockDiscover = jest.fn();
const mockFetchPage = jest.fn();
const mockListChanges = jest.fn();
const mockIsWebsite = jest.fn(() => true);

jest.mock("@server/repositories/document-source.repository", () => ({
  documentSourceRepository: {
    findByIdInternal: (...args: unknown[]) => mockFindById(...args),
    markRunning: (...args: unknown[]) => mockMarkRunning(...args),
    recordSyncResult: (...args: unknown[]) => mockRecordSyncResult(...args),
  },
}));
jest.mock("@server/repositories/document.repository", () => ({
  documentRepository: {
    findByExternalId: (...args: unknown[]) => mockFindByExternalId(...args),
    create: (...args: unknown[]) => mockCreateDocument(...args),
    update: (...args: unknown[]) => mockUpdateDocument(...args),
    findExternalIdsForSource: (...args: unknown[]) => mockFindExternalIds(...args),
  },
}));
jest.mock("@server/repositories/job.repository", () => ({
  jobRepository: { update: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("@server/services/vector-store.service", () => ({
  vectorStoreService: {
    initialized: true,
    deleteByDocumentId: jest.fn().mockResolvedValue(undefined),
    addChunks: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: { ensurePluginRouterRegistered: jest.fn() },
}));
jest.mock("@server/services/plugin-router-registry.service", () => ({
  pluginRouterRegistry: { getRouter: () => undefined },
}));
jest.mock("@server/services/importers/website-importer", () => ({
  WebsiteImporter: jest.fn().mockImplementation(() => ({
    discover: (...args: unknown[]) => mockDiscover(...args),
    fetchPage: (...args: unknown[]) => mockFetchPage(...args),
    listChanges: (...args: unknown[]) => mockListChanges(...args),
  })),
  isWebsiteSource: () => mockIsWebsite(),
}));

import type { Job } from "@server/entities/job.entity";
import {
  DocumentSourceSyncService,
  decodeResumeState,
  encodeResumeState,
} from "@server/services/document-source-sync.service";
import { WEBSITE_MAX_CHUNKS_PER_PAGE } from "@server/utils/web-page-checks";
import { DocumentationStatus } from "@server/entities/document.entity";

const pages = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    externalId: `https://docs.test/p${i}`,
    title: `p${i}`,
    externalUrl: `https://docs.test/p${i}`,
    externalUpdatedAt: "2026-01-01T00:00:00.000Z",
  }));

const job = {
  id: "job-1",
  data: { documentSourceId: "src-1", forceFullSweep: true },
} as unknown as Job;

/** Fake clock: `ms` is what the sync service reads as elapsed time. */
let ms = 0;
let running = 0;
let maxRunning = 0;

function service(): DocumentSourceSyncService {
  const s = new DocumentSourceSyncService();
  s.setClock(() => ms);
  return s;
}

beforeEach(() => {
  jest.clearAllMocks();
  ms = 0;
  running = 0;
  maxRunning = 0;
  mockFindById.mockResolvedValue({
    id: "src-1",
    organizationId: "org-1",
    pluginId: "core:website",
    enabled: true,
    externalRootId: "https://docs.test",
    lastSyncCursor: null,
  });
  mockMarkRunning.mockResolvedValue(true);
  mockFindByExternalId.mockResolvedValue(null);
  mockFindExternalIds.mockResolvedValue([]);
  mockCreateDocument.mockImplementation(async (d: { externalId: string }) => ({
    id: d.externalId,
    title: d.externalId,
  }));
  mockUpdateDocument.mockResolvedValue(null);
  mockFetchPage.mockImplementation(async ({ externalId }: { externalId: string }) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => setTimeout(resolve, 2));
    running -= 1;
    return { externalId, title: externalId, markdown: "hello world" };
  });
});

describe("website source sync", () => {
  it("fetches pages 4 at a time and finishes without asking to continue", async () => {
    mockDiscover.mockResolvedValue({ pages: pages(10), total: 10 });

    const outcome = await service().processSyncJob(job);

    expect(mockFetchPage).toHaveBeenCalledTimes(10);
    expect(maxRunning).toBe(4);
    expect(mockRecordSyncResult).toHaveBeenCalledWith(
      "src-1",
      expect.objectContaining({ status: "success" }),
    );
    expect(outcome).toEqual({ continueNow: false });
  });

  it("stores each page's address as its public sourceUrl", async () => {
    mockDiscover.mockResolvedValue({ pages: pages(1), total: 1 });

    await service().processSyncJob(job);

    expect(mockCreateDocument).toHaveBeenCalledWith(
      expect.objectContaining({ sourceUrl: "https://docs.test/p0" }),
    );
    expect(mockUpdateDocument).toHaveBeenCalledWith(
      "https://docs.test/p0",
      "org-1",
      expect.objectContaining({ sourceUrl: "https://docs.test/p0" }),
    );
  });

  it("keeps the stored documents when a full sweep finds no pages", async () => {
    mockDiscover.mockResolvedValue({ pages: [], total: 0 });
    mockFindExternalIds.mockResolvedValue(["https://docs.test/p0"]);
    mockFindByExternalId.mockResolvedValue({
      id: "doc-0",
      status: DocumentationStatus.PUBLISHED,
    });

    await service().processSyncJob(job);

    expect(mockUpdateDocument).not.toHaveBeenCalled();
    expect(mockRecordSyncResult).toHaveBeenCalledWith(
      "src-1",
      expect.objectContaining({ status: "error", isFullSweep: false }),
    );
  });

  it("ends the pass with an error when the budget runs out and every page failed", async () => {
    mockDiscover.mockResolvedValue({ pages: pages(20), nextCursor: "20", total: 700 });
    // A site that refuses every page, slowly (a 429 and its retry): 10 s per page.
    mockFetchPage.mockImplementation(async ({ externalId }: { externalId: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      ms += 10_000;
      throw new Error(`Failed to fetch page: ${externalId}`);
    });

    const outcome = await service().processSyncJob(job);

    expect(mockCreateDocument).not.toHaveBeenCalled();
    const [, recorded] = mockRecordSyncResult.mock.calls[0] as [
      string,
      { status: string; error: string; cursor: string; stats: { failed: number } },
    ];
    expect(recorded.status).toBe("error");
    expect(recorded.error).toContain(`all ${recorded.stats.failed} pages`);
    expect(recorded.stats.failed).toBeGreaterThanOrEqual(8);
    // The cursor is kept, so the next scheduled sync resumes instead of starting over.
    expect(decodeResumeState(recorded.cursor)).toEqual({
      mode: "full",
      cursor: undefined,
      skip: recorded.stats.failed,
    });
    // Not continued: the 700-page pass does not hold the single sync worker.
    expect(outcome).toEqual({ continueNow: false });
  });

  it("ends the pass when every fetched page failed, even with unchanged pages skipped in between", async () => {
    // A daily re-sync: most pages are current and skipped without a fetch, and the site
    // refuses (429) every page that does need fetching.
    mockDiscover.mockResolvedValue({ pages: pages(20), nextCursor: "20", total: 700 });
    const isCurrent = (externalId: string) => Number(externalId.split("/p")[1]) % 2 === 0;
    mockFindByExternalId.mockImplementation(async (_src: string, externalId: string) =>
      isCurrent(externalId)
        ? {
            id: externalId,
            title: externalId,
            externalUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
            status: DocumentationStatus.PUBLISHED,
          }
        : null,
    );
    mockFetchPage.mockImplementation(async ({ externalId }: { externalId: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      ms += 10_000;
      throw new Error(`Failed to fetch page: ${externalId}`);
    });

    const outcome = await service().processSyncJob(job);

    const [, recorded] = mockRecordSyncResult.mock.calls[0] as [
      string,
      { status: string; error: string; stats: { failed: number; skipped: number } },
    ];
    expect(recorded.stats.skipped).toBeGreaterThan(0);
    expect(recorded.stats.failed).toBeGreaterThanOrEqual(8);
    expect(recorded.status).toBe("error");
    expect(recorded.error).toContain(`all ${recorded.stats.failed} pages`);
    expect(outcome).toEqual({ continueNow: false });
  });

  it("keeps going when some pages of a budget-cut run failed and others imported", async () => {
    mockDiscover.mockResolvedValue({ pages: pages(20), nextCursor: "20", total: 700 });
    const fetchPage = mockFetchPage.getMockImplementation()!;
    let n = 0;
    mockFetchPage.mockImplementation(async (input: { externalId: string }) => {
      ms += 5_000;
      if (n++ === 0) return fetchPage(input);
      await new Promise((resolve) => setTimeout(resolve, 2));
      throw new Error(`Failed to fetch page: ${input.externalId}`);
    });

    const outcome = await service().processSyncJob(job);

    expect(mockRecordSyncResult).toHaveBeenCalledWith(
      "src-1",
      expect.objectContaining({ status: "partial" }),
    );
    expect(outcome).toEqual({ continueNow: true });
  });

  it("stops mid-batch when the budget runs out, and the next run resumes at the first unstarted page", async () => {
    mockDiscover.mockImplementation(async ({ cursor }: { cursor?: string }) =>
      cursor
        ? { pages: pages(20).slice(10), total: 30 } // second batch
        : { pages: pages(20), nextCursor: "20", total: 30 },
    );
    // Each fetched page costs 20 s of budget: two pages finish inside the 50 s budget (their
    // runners start pages 4 and 5), the third crosses it and no further page starts.
    const fetchPage = mockFetchPage.getMockImplementation()!;
    mockFetchPage.mockImplementation(async (input: { externalId: string }) => {
      const result = await fetchPage(input);
      ms += 20_000;
      return result;
    });

    const outcome = await service().processSyncJob(job);

    // The budget bounds the first batch too: 6 of its 20 pages ran, nothing after them.
    expect(mockFetchPage).toHaveBeenCalledTimes(6);
    expect(mockDiscover).toHaveBeenCalledTimes(1);
    expect(mockRecordSyncResult).toHaveBeenCalledWith(
      "src-1",
      expect.objectContaining({ status: "partial" }),
    );
    const stored = mockRecordSyncResult.mock.calls[0][1] as { cursor: string };
    expect(decodeResumeState(stored.cursor)).toEqual({ mode: "full", cursor: undefined, skip: 6 });
    expect(outcome).toEqual({ continueNow: true });

    // Next run: same batch (no importer cursor yet), pages 0-5 are skipped, not refetched.
    jest.clearAllMocks();
    ms = 0;
    mockFindById.mockResolvedValue({
      id: "src-1",
      organizationId: "org-1",
      pluginId: "core:website",
      enabled: true,
      externalRootId: "https://docs.test",
      lastSyncCursor: stored.cursor,
    });
    mockFetchPage.mockImplementation(async ({ externalId }: { externalId: string }) => ({
      externalId,
      title: externalId,
      markdown: "hello",
    }));
    await service().processSyncJob(job);

    expect(mockDiscover.mock.calls[0][0]).toMatchObject({ cursor: undefined });
    const fetched = mockFetchPage.mock.calls.map(
      ([input]) => (input as { externalId: string }).externalId,
    );
    expect(fetched).not.toContain("https://docs.test/p0");
    expect(fetched).not.toContain("https://docs.test/p5");
    expect(fetched).toContain("https://docs.test/p6");
    expect(fetched).toHaveLength(14 + 10);
    expect(mockRecordSyncResult).toHaveBeenCalledWith(
      "src-1",
      expect.objectContaining({ status: "success" }),
    );
  });

  it("still imports one wave of pages when enumerating used up the whole budget", async () => {
    // A slow crawl: the budget is gone before discover() returns. Such a run must still make
    // progress, or it keeps its cursor at the start and is re-dispatched forever.
    mockDiscover.mockImplementation(async () => {
      ms = 600_000;
      return { pages: pages(5), nextCursor: "5" };
    });

    const outcome = await service().processSyncJob(job);

    expect(mockFetchPage).toHaveBeenCalledTimes(4);
    expect(mockRecordSyncResult).toHaveBeenCalledWith(
      "src-1",
      expect.objectContaining({ status: "partial" }),
    );
    const { cursor } = mockRecordSyncResult.mock.calls[0][1] as { cursor: string };
    expect(decodeResumeState(cursor)).toMatchObject({ mode: "full", skip: 4 });
    expect(outcome).toEqual({ continueNow: true });
  });

  it("reports progress while a slow crawl is still enumerating", async () => {
    const { WebsiteImporter } = jest.requireMock("@server/services/importers/website-importer") as {
      WebsiteImporter: jest.Mock;
    };
    const { jobRepository } = jest.requireMock("@server/repositories/job.repository") as {
      jobRepository: { update: jest.Mock };
    };
    mockDiscover.mockImplementation(async () => {
      const onCrawlProgress = WebsiteImporter.mock.calls[0][1] as (p: unknown) => void;
      ms += 60_000;
      onCrawlProgress({ discovered: 42, currentUrl: "https://docs.test/p42" });
      return { pages: [], total: 0 };
    });

    await service().processSyncJob(job);

    expect(jobRepository.update).toHaveBeenCalledWith("job-1", "org-1", {
      data: expect.objectContaining({
        progress: expect.objectContaining({
          phase: "discovering",
          discovered: 42,
          currentUrl: "https://docs.test/p42",
          updatedAt: expect.any(String),
        }),
      }),
    });
  });

  it("gives up on a page that hangs instead of holding the worker", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
    try {
      mockDiscover.mockResolvedValue({ pages: pages(2), total: 2 });
      mockFetchPage.mockImplementation(({ externalId }: { externalId: string }) =>
        externalId.endsWith("p0")
          ? new Promise(() => undefined) // never settles
          : Promise.resolve({ externalId, title: externalId, markdown: "ok" }),
      );

      const done = service().processSyncJob(job);
      await jest.advanceTimersByTimeAsync(46_000);
      await done;

      expect(mockRecordSyncResult).toHaveBeenCalledWith(
        "src-1",
        expect.objectContaining({
          status: "success",
          stats: expect.objectContaining({ created: 1, failed: 1 }),
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not create a document for a page that fails to fetch", async () => {
    mockDiscover.mockResolvedValue({ pages: pages(1), total: 1 });
    mockFetchPage.mockRejectedValue(new Error("Failed to fetch page: not HTML"));

    await service().processSyncJob(job);

    // No PROCESSING placeholder left behind for the retry job to re-scrape.
    expect(mockCreateDocument).not.toHaveBeenCalled();
  });

  it("embeds at most WEBSITE_MAX_CHUNKS_PER_PAGE chunks of one website page", async () => {
    mockDiscover.mockResolvedValue({ pages: pages(1), total: 1 });
    // ~1 MB of text: about 1300 chunks before the cap.
    const huge = Array.from(
      { length: 20_000 },
      (_, i) => `Sentence number ${i} of a data dump.`,
    ).join(" ");
    mockFetchPage.mockResolvedValue({ externalId: "x", title: "x", markdown: huge });

    await service().processSyncJob(job);

    const { vectorStoreService } = jest.requireMock("@server/services/vector-store.service") as {
      vectorStoreService: { addChunks: jest.Mock };
    };
    const chunks = vectorStoreService.addChunks.mock.calls[0][2] as unknown[];
    expect(chunks).toHaveLength(WEBSITE_MAX_CHUNKS_PER_PAGE);
  });

  it("does not cap the chunks of a plugin source's page", async () => {
    mockIsWebsite.mockReturnValue(false);
    try {
      mockDiscover.mockResolvedValue({ pages: pages(1), total: 1 });
      const huge = Array.from({ length: 20_000 }, (_, i) => `Sentence ${i} of a long doc.`).join(
        " ",
      );
      mockFetchPage.mockResolvedValue({ externalId: "x", title: "x", markdown: huge });

      // Plugin sources resolve through the plugin registry; reuse the website importer mock.
      const s = service() as unknown as { resolveImporter: () => Promise<unknown> };
      const { WebsiteImporter } = jest.requireMock(
        "@server/services/importers/website-importer",
      ) as {
        WebsiteImporter: new () => unknown;
      };
      s.resolveImporter = async () => new WebsiteImporter();
      await (s as unknown as DocumentSourceSyncService).processSyncJob(job);

      const { vectorStoreService } = jest.requireMock("@server/services/vector-store.service") as {
        vectorStoreService: { addChunks: jest.Mock };
      };
      const chunks = vectorStoreService.addChunks.mock.calls[0][2] as unknown[];
      expect(chunks.length).toBeGreaterThan(WEBSITE_MAX_CHUNKS_PER_PAGE);
    } finally {
      mockIsWebsite.mockReturnValue(true);
    }
  });

  it("re-fetches a page whose stored copy never got published, even if it looks current", async () => {
    // A row left PROCESSING by an earlier failed or crashed run, with the same timestamp.
    mockDiscover.mockResolvedValue({ pages: pages(2), total: 2 });
    mockFindByExternalId.mockImplementation(async (_src: string, externalId: string) => ({
      id: externalId,
      title: externalId,
      externalUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
      status: externalId.endsWith("p0")
        ? DocumentationStatus.PROCESSING
        : DocumentationStatus.PUBLISHED,
    }));

    await service().processSyncJob(job);

    const fetched = mockFetchPage.mock.calls.map(
      ([input]) => (input as { externalId: string }).externalId,
    );
    expect(fetched).toEqual(["https://docs.test/p0"]); // p1 is published and current: skipped
    expect(mockUpdateDocument).toHaveBeenCalledWith(
      "https://docs.test/p0",
      "org-1",
      expect.objectContaining({ status: DocumentationStatus.PUBLISHED }),
    );
  });
});

describe("resuming an unfinished pass", () => {
  const sourceWith = (extra: Record<string, unknown>) =>
    mockFindById.mockResolvedValue({
      id: "src-1",
      organizationId: "org-1",
      pluginId: "core:website",
      enabled: true,
      externalRootId: "https://docs.test",
      lastSyncCursor: null,
      ...extra,
    });
  const incrementalJob = {
    id: "job-2",
    data: { documentSourceId: "src-1" },
  } as unknown as Job;

  it("keeps an incremental pass's change window across runs cut by the budget", async () => {
    const lastSyncedAt = new Date("2026-03-01T00:00:00.000Z");
    sourceWith({ lastSyncedAt, lastFullSweepAt: new Date() });
    mockListChanges.mockResolvedValue({
      changes: pages(8).map((p) => ({ externalId: p.externalId, op: "upsert" })),
    });
    const fetchPage = mockFetchPage.getMockImplementation()!;
    mockFetchPage.mockImplementation(async (input: { externalId: string }) => {
      const result = await fetchPage(input);
      ms += 30_000;
      return result;
    });

    await service().processSyncJob(incrementalJob);
    const first = mockRecordSyncResult.mock.calls[0][1] as { status: string; cursor: string };
    expect(first.status).toBe("partial");
    const state = decodeResumeState(first.cursor);
    expect(state).toMatchObject({ mode: "incremental", since: lastSyncedAt.toISOString() });
    expect(state.skip).toBeGreaterThan(0);

    // The repository moved lastSyncedAt on the partial run; the window must not move with it.
    jest.clearAllMocks();
    ms = 0;
    sourceWith({
      lastSyncedAt: new Date("2026-03-01T00:05:00.000Z"),
      lastFullSweepAt: new Date(),
      lastSyncCursor: first.cursor,
    });
    mockFetchPage.mockImplementation(async ({ externalId }: { externalId: string }) => ({
      externalId,
      title: externalId,
      markdown: "x",
    }));
    await service().processSyncJob(incrementalJob);

    expect(mockListChanges.mock.calls[0][0]).toMatchObject({ since: lastSyncedAt.toISOString() });
    expect(mockFetchPage).toHaveBeenCalledTimes(8 - state.skip);
    expect(mockRecordSyncResult).toHaveBeenCalledWith(
      "src-1",
      expect.objectContaining({ status: "success", cursor: null }),
    );
  });

  it("continues an unfinished full sweep even when the schedule would run an incremental sync", async () => {
    sourceWith({
      lastSyncedAt: new Date(),
      lastFullSweepAt: new Date(),
      lastSyncCursor: encodeResumeState({ mode: "full", cursor: "20", skip: 0 }),
    });
    mockDiscover.mockResolvedValue({ pages: pages(2), total: 22 });

    await service().processSyncJob(incrementalJob);

    expect(mockListChanges).not.toHaveBeenCalled();
    expect(mockDiscover.mock.calls[0][0]).toMatchObject({ cursor: "20" });
  });

  it("starts a forced full sweep from scratch over an unfinished incremental pass", async () => {
    sourceWith({
      lastSyncedAt: new Date(),
      lastFullSweepAt: new Date(),
      lastSyncCursor: encodeResumeState({ mode: "incremental", cursor: "40", skip: 3 }),
    });
    mockDiscover.mockResolvedValue({ pages: pages(2), total: 2 });

    await service().processSyncJob(job); // forceFullSweep: true

    expect(mockDiscover.mock.calls[0][0]).toMatchObject({ cursor: undefined });
    expect(mockFetchPage).toHaveBeenCalledTimes(2);
  });
});

describe("resume state encoding", () => {
  it("round-trips mode, cursor, skip and since", () => {
    const state = {
      mode: "incremental" as const,
      cursor: "a:b:c",
      skip: 3,
      since: "2026-01-01T00:00:00.000Z",
    };
    expect(decodeResumeState(encodeResumeState(state))).toEqual(state);
    expect(decodeResumeState(encodeResumeState({ mode: "full", skip: 0 }))).toEqual({
      mode: "full",
      cursor: undefined,
      skip: 0,
      since: undefined,
    });
  });

  it("reads a plain cursor written by older code as a bare importer cursor", () => {
    expect(decodeResumeState("opaque-plugin-cursor")).toEqual({
      cursor: "opaque-plugin-cursor",
      skip: 0,
    });
    expect(decodeResumeState(null)).toEqual({ skip: 0 });
  });

  it("starts over instead of failing on an unreadable state", () => {
    expect(decodeResumeState("hay-resume:{not json")).toEqual({ skip: 0 });
  });
});
