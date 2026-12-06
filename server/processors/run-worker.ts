import { Worker } from "node:worker_threads";
import { DocumentRejectedError } from "./base.processor";

export interface WorkerLimits {
  /** Wall-clock budget; the thread is terminated when it runs out. */
  timeoutMs: number;
  /** V8 heap cap for the thread; exceeding it ends the thread. */
  maxOldGenerationSizeMb: number;
}

/**
 * Worker threads running at once in this process. Each may hold its heap cap
 * plus the input buffer, so further jobs wait their turn here.
 */
export const MAX_CONCURRENT_WORKERS = 4;
/** Jobs that may wait for a thread; beyond this a job is refused rather than held in memory. */
export const MAX_QUEUED_WORKERS = 32;

/** One pool per worker entry file, so one kind of job cannot starve another. */
const pools = new Map<string, { running: number; queue: Array<() => void> }>();

async function withWorkerSlot<T>(filename: string, work: () => Promise<T>): Promise<T> {
  let pool = pools.get(filename);
  if (!pool) {
    pool = { running: 0, queue: [] };
    pools.set(filename, pool);
  }
  if (pool.running >= MAX_CONCURRENT_WORKERS) {
    if (pool.queue.length >= MAX_QUEUED_WORKERS) {
      throw new DocumentRejectedError("Too many documents are being processed, try again shortly");
    }
    const waiting = pool.queue;
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    pool.running++;
  }
  try {
    return await work();
  } finally {
    // Hand the slot straight to the next waiter, or free it.
    const next = pool.queue.shift();
    if (next) next();
    else pool.running--;
  }
}

/**
 * Run `filename` in a worker thread and resolve with the first message it
 * posts. The thread is always terminated once settled, so a parser stuck in a
 * loop or growing without bound stops using CPU and memory.
 *
 * TypeScript entries (dev, tests) are loaded through tsx; the build runs the
 * compiled .js entry directly.
 *
 * At most MAX_CONCURRENT_WORKERS threads per entry file run at once; the time budget starts
 * when the thread does.
 */
export function runWorker<T>(
  filename: string,
  workerData: unknown,
  limits: WorkerLimits,
): Promise<T> {
  return withWorkerSlot(filename, () => startWorker<T>(filename, workerData, limits));
}

function startWorker<T>(filename: string, workerData: unknown, limits: WorkerLimits): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const typescript = filename.endsWith(".ts");
    const worker = new Worker(
      typescript ? `require("tsx/cjs"); require(${JSON.stringify(filename)});` : filename,
      {
        eval: typescript,
        workerData,
        resourceLimits: { maxOldGenerationSizeMb: limits.maxOldGenerationSizeMb },
      },
    );

    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().then(outcome, outcome);
    };

    const timer = setTimeout(
      () => settle(() => reject(new DocumentRejectedError("Document took too long to process"))),
      limits.timeoutMs,
    );
    worker.once("message", (result: T) => settle(() => resolve(result)));
    worker.once("error", (error: Error & { code?: string }) =>
      settle(() =>
        reject(
          error.code === "ERR_WORKER_OUT_OF_MEMORY"
            ? new DocumentRejectedError("Document needs too much memory to process")
            : error,
        ),
      ),
    );
    worker.once("exit", (code) =>
      settle(() => reject(new Error(`Document parser stopped unexpectedly (exit code ${code})`))),
    );
  });
}
