/**
 * The core runs one queue worker. A slow source must not hold it: each run is bounded by the
 * sync budget, and its continuation is queued behind every job already waiting, so sources
 * (and the audits that wait on them) take turns instead of one source draining first.
 */
import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { v4 as uuidv4 } from "uuid";
import { AppDataSource } from "@server/database/data-source";
import { jobQueueService } from "@server/services/job-queue.service";
import { documentSourceSyncService } from "@server/services/document-source-sync.service";
import type { Job } from "@server/entities/job.entity";

const ORG_A = uuidv4();
const ORG_B = uuidv4();

const insertSource = async (orgId: string) => {
  const id = uuidv4();
  await AppDataSource.query(
    `INSERT INTO document_sources
       (id, organization_id, plugin_id, source_type, display_name, external_root_id, enabled, config)
     VALUES ($1::uuid, $2, 'core:website', 'website', 'Site', $1::text, true, '{}')`,
    [id, orgId],
  );
  return id;
};

type Claimer = { claimNextBackgroundJob: () => Promise<Job | null> };
const claim = () => (jobQueueService as unknown as Claimer).claimNextBackgroundJob();

const sourceOf = (job: Job | null) => job?.data?.documentSourceId as string | undefined;

describe("job queue fairness between sources", () => {
  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    for (const id of [ORG_A, ORG_B]) {
      await AppDataSource.query(`INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)`, [
        id,
        "Fairness test",
        `fairness-${id}`,
      ]);
    }
    // Other tests' leftovers must not be claimed here.
    await AppDataSource.query(`UPDATE jobs SET status = 'completed' WHERE status = 'queued'`);
  });

  afterAll(async () => {
    await AppDataSource.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [
      [ORG_A, ORG_B],
    ]);
    await AppDataSource.destroy();
  });

  it("runs a waiting source before the slow source's continuation", async () => {
    const slow = await insertSource(ORG_A);
    const waiting = await insertSource(ORG_B);

    await documentSourceSyncService.enqueueSync(slow);
    await documentSourceSyncService.enqueueSync(waiting);

    // The slow source's first run is claimed and hits its budget with work left...
    const first = await claim();
    expect(sourceOf(first)).toBe(slow);
    await AppDataSource.query(`UPDATE jobs SET status = 'completed' WHERE id = $1`, [first!.id]);
    // ...so dispatchBackgroundJob queues its continuation (continueNow).
    await documentSourceSyncService.enqueueSync(slow);

    // The source that was already waiting goes next, then the continuation.
    const second = await claim();
    expect(sourceOf(second)).toBe(waiting);
    await AppDataSource.query(`UPDATE jobs SET status = 'completed' WHERE id = $1`, [second!.id]);

    const third = await claim();
    expect(sourceOf(third)).toBe(slow);
  });
});
