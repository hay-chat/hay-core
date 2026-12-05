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
  })),
  isWebsiteSource: () => true,
}));

import type { Job } from "@server/entities/job.entity";
import {
  DocumentSourceSyncService,
  MAX_CHUNKS_PER_PAGE,
  decodeResumeCursor,
  encodeResumeCursor,
} from "@server/services/document-source-sync.service";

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
      expect.objectContaining({ status: "partial", cursor: "hay-batch:6:" }),
    );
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
      lastSyncCursor: "hay-batch:6:",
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
      expect.objectContaining({ status: "partial", cursor: "hay-batch:4:" }),
    );
    expect(outcome).toEqual({ continueNow: true });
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

  it("embeds at most MAX_CHUNKS_PER_PAGE chunks of one page", async () => {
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
    expect(chunks).toHaveLength(MAX_CHUNKS_PER_PAGE);
  });
});

describe("resume cursor encoding", () => {
  it("round-trips the importer cursor and the done count", () => {
    expect(encodeResumeCursor("40", 0)).toBe("40");
    expect(encodeResumeCursor(undefined, 0)).toBeNull();
    expect(decodeResumeCursor(encodeResumeCursor("40", 3))).toEqual({ cursor: "40", skip: 3 });
    expect(decodeResumeCursor(encodeResumeCursor(undefined, 3))).toEqual({
      cursor: undefined,
      skip: 3,
    });
    // A plugin cursor that happens to contain colons survives.
    expect(decodeResumeCursor(encodeResumeCursor("a:b:c", 2))).toEqual({
      cursor: "a:b:c",
      skip: 2,
    });
    expect(decodeResumeCursor("opaque-plugin-cursor")).toEqual({
      cursor: "opaque-plugin-cursor",
      skip: 0,
    });
  });
});
