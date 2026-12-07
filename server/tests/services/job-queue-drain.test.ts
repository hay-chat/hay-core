import { afterEach, describe, it, expect, jest } from "@jest/globals";

jest.mock("@server/services/redis.service", () => ({ redisService: {} }));
jest.mock("@server/repositories/job.repository", () => ({ jobRepository: {} }));

import { JobQueueService, backgroundJobConcurrency } from "@server/services/job-queue.service";

type Internals = { claimNextBackgroundJob: () => Promise<null> };

const withClaim = (claim: () => Promise<null>) => {
  const service = new JobQueueService();
  (service as unknown as Internals).claimNextBackgroundJob = claim;
  return service;
};

describe("JobQueueService shutdown", () => {
  it("waits for the running job and claims no more", async () => {
    let finish = (): void => undefined;
    const claim = jest.fn(
      () =>
        new Promise<null>((resolve) => {
          finish = () => resolve(null);
        }),
    );
    const service = withClaim(claim);
    const running = service.processNextJob();

    let stopped = false;
    const shutdown = service.shutdown(5000).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);

    finish();
    await Promise.all([running, shutdown]);
    expect(stopped).toBe(true);

    await service.processNextJob();
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("stops waiting at the timeout", async () => {
    const service = withClaim(() => new Promise<null>(() => undefined));
    void service.processNextJob();

    await expect(service.shutdown(10)).resolves.toBeUndefined();
  });
});

describe("JobQueueService concurrency (JOB_QUEUE_CONCURRENCY)", () => {
  const pendingClaims = () => {
    const finishers: Array<() => void> = [];
    const claim = jest.fn(
      () =>
        new Promise<null>((resolve) => {
          finishers.push(() => resolve(null));
        }),
    );
    return { claim, finishAll: () => finishers.splice(0).forEach((finish) => finish()) };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  afterEach(() => {
    delete process.env.JOB_QUEUE_CONCURRENCY;
  });

  it("runs one job at a time unless told otherwise", async () => {
    const { claim, finishAll } = pendingClaims();
    const service = withClaim(claim);

    const first = service.processNextJob();
    await service.processNextJob(); // slot taken: returns without claiming
    expect(claim).toHaveBeenCalledTimes(1);

    finishAll();
    await first;
  });

  it("fills every slot without waiting for the jobs, and refills freed ones", async () => {
    process.env.JOB_QUEUE_CONCURRENCY = "3";
    const { claim, finishAll } = pendingClaims();
    const service = withClaim(claim);

    await service.processNextJob(); // returns while all three still run
    expect(claim).toHaveBeenCalledTimes(3);
    await service.processNextJob();
    expect(claim).toHaveBeenCalledTimes(3);

    finishAll();
    await settle();
    await service.processNextJob();
    expect(claim).toHaveBeenCalledTimes(6);

    finishAll();
    await service.shutdown(1000);
  });

  it("ignores junk and caps the setting", () => {
    process.env.JOB_QUEUE_CONCURRENCY = "abc";
    expect(backgroundJobConcurrency()).toBe(1);
    process.env.JOB_QUEUE_CONCURRENCY = "0";
    expect(backgroundJobConcurrency()).toBe(1);
    process.env.JOB_QUEUE_CONCURRENCY = "50";
    expect(backgroundJobConcurrency()).toBe(8);
  });
});
