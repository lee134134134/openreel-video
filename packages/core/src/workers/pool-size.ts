/**
 * Worker pool sizing for heavy media pipelines.
 *
 * The pool must leave room for the main thread (UI, compositor submit, GPU
 * driver), and on unified-memory machines it should not grow so large that
 * decoders compete for RAM. Callers can pass the device memory to cap it.
 */

export interface WorkerPoolSizeOptions {
  /** Hard cap on pool size. Default 8. */
  maxWorkers?: number;
  /** Cores kept free for the main thread / GPU driver. Default 1. */
  reserveCores?: number;
  /** Optional memory cap: roughly one heavy decoder per 2 GB. */
  memoryGb?: number;
}

export function resolveWorkerCount(
  hardwareConcurrency: number = 4,
  options: WorkerPoolSizeOptions = {},
): number {
  const cores = Math.max(1, Math.floor(hardwareConcurrency) || 1);
  const maxWorkers = Math.max(1, Math.floor(options.maxWorkers ?? 8));
  const reserveCores = Math.max(0, Math.floor(options.reserveCores ?? 1));

  let count = Math.min(maxWorkers, Math.max(1, cores - reserveCores));

  const memoryGb = options.memoryGb;
  if (memoryGb !== undefined && Number.isFinite(memoryGb) && memoryGb > 0) {
    count = Math.min(count, Math.max(1, Math.floor(memoryGb / 2)));
  }

  return count;
}
