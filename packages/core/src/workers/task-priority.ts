/**
 * Lightweight task-priority scheduler (M4).
 *
 * Preview playback holds a foreground lease while it is playing. Background
 * analysis (Whisper transcription, segmentation, thumbnails) waits for
 * foreground work to go idle before dispatching to workers/GPU, so background
 * jobs do not steal CPU/GPU time from the preview loop.
 */

export type TaskPriority = "preview" | "interactive" | "background";

export const TASK_PRIORITY_RANK: Record<TaskPriority, number> = {
  preview: 0,
  interactive: 1,
  background: 2,
};

export interface TaskPriorityLease {
  readonly id: number;
  readonly priority: Exclude<TaskPriority, "background">;
}

export interface TaskPriorityStats {
  foregroundLeases: number;
  foregroundActive: boolean;
  backgroundActive: number;
  waitingBackground: number;
  backgroundWaited: number;
  completed: number;
}

export interface TaskRunOptions {
  signal?: AbortSignal;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export class TaskAbortedError extends Error {
  constructor(message = "Task aborted while waiting for foreground idle") {
    super(message);
    this.name = "TaskAbortedError";
  }
}

export class TaskPriorityScheduler {
  private readonly leases = new Map<number, TaskPriorityLease>();
  private nextLeaseId = 1;
  private readonly waiters = new Set<Waiter>();
  private backgroundActive = 0;
  private backgroundWaited = 0;
  private completed = 0;

  beginForeground(priority: Exclude<TaskPriority, "background"> = "preview"): TaskPriorityLease {
    const lease: TaskPriorityLease = { id: this.nextLeaseId++, priority };
    this.leases.set(lease.id, lease);
    return lease;
  }

  releaseLease(lease: TaskPriorityLease | null | undefined): void {
    if (!lease) return;
    if (!this.leases.delete(lease.id)) return;
    if (this.hasForeground()) return;
    this.flushWaiters();
  }

  isForegroundActive(): boolean {
    return this.hasForeground();
  }

  canRun(priority: TaskPriority): boolean {
    return priority !== "background" || !this.hasForeground();
  }

  waitUntilForegroundIdle(signal?: AbortSignal): Promise<void> {
    if (!this.hasForeground()) {
      if (signal?.aborted) return Promise.reject(new TaskAbortedError());
      return Promise.resolve();
    }
    if (signal?.aborted) return Promise.reject(new TaskAbortedError());
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.removeWaiter(waiter);
        reject(new TaskAbortedError());
      };
      const waiter: Waiter = {
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  /**
   * Run `task` respecting priority. Foreground tasks start synchronously (so
   * existing callers keep their timing); background tasks wait while any
   * foreground lease is active.
   */
  run<T>(priority: TaskPriority, task: () => T | Promise<T>, options: TaskRunOptions = {}): Promise<T> {
    if (priority === "background" && this.hasForeground()) {
      this.backgroundWaited += 1;
      return this.waitUntilForegroundIdle(options.signal).then(() => this.execute(priority, task));
    }
    if (priority === "background" && options.signal?.aborted) {
      return Promise.reject(new TaskAbortedError());
    }
    return this.execute(priority, task);
  }

  stats(): TaskPriorityStats {
    return {
      foregroundLeases: this.leases.size,
      foregroundActive: this.hasForeground(),
      backgroundActive: this.backgroundActive,
      waitingBackground: this.waiters.size,
      backgroundWaited: this.backgroundWaited,
      completed: this.completed,
    };
  }

  private execute<T>(priority: TaskPriority, task: () => T | Promise<T>): Promise<T> {
    const isBackground = priority === "background";
    if (isBackground) this.backgroundActive += 1;
    let result: T | Promise<T>;
    try {
      result = task();
    } catch (error) {
      if (isBackground) this.backgroundActive -= 1;
      return Promise.reject(error);
    }
    return Promise.resolve(result).finally(() => {
      if (isBackground) this.backgroundActive -= 1;
      this.completed += 1;
    });
  }

  private hasForeground(): boolean {
    return this.leases.size > 0;
  }

  private flushWaiters(): void {
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const waiter of pending) {
      waiter.cleanup();
      waiter.resolve();
    }
  }

  private removeWaiter(waiter: Waiter): void {
    if (!this.waiters.delete(waiter)) return;
    waiter.cleanup();
  }
}

let defaultScheduler: TaskPriorityScheduler | null = null;

export function getDefaultTaskPriorityScheduler(): TaskPriorityScheduler {
  if (!defaultScheduler) defaultScheduler = new TaskPriorityScheduler();
  return defaultScheduler;
}

/** Test helper: replace the shared scheduler so tests stay isolated. */
export function resetDefaultTaskPriorityScheduler(): void {
  defaultScheduler = null;
}
