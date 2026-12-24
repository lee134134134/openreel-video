import { describe, expect, it, vi } from "vitest";
import {
  TaskAbortedError,
  TaskPriorityScheduler,
} from "./task-priority";

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("TaskPriorityScheduler (M4)", () => {
  it("defers background work while a preview lease is active", async () => {
    const scheduler = new TaskPriorityScheduler();
    const task = vi.fn(() => "bg");
    const lease = scheduler.beginForeground("preview");

    const pending = scheduler.run("background", task);
    expect(task).not.toHaveBeenCalled();
    expect(scheduler.stats()).toMatchObject({
      foregroundActive: true,
      foregroundLeases: 1,
      waitingBackground: 1,
      backgroundWaited: 1,
    });

    scheduler.releaseLease(lease);
    await expect(pending).resolves.toBe("bg");
    expect(task).toHaveBeenCalledTimes(1);
    expect(scheduler.stats()).toMatchObject({
      foregroundActive: false,
      foregroundLeases: 0,
      waitingBackground: 0,
      backgroundActive: 0,
      completed: 1,
    });
  });

  it("runs foreground interactive work immediately during preview", async () => {
    const scheduler = new TaskPriorityScheduler();
    const lease = scheduler.beginForeground("preview");
    const task = vi.fn(() => "interactive");
    await expect(scheduler.run("interactive", task)).resolves.toBe("interactive");
    expect(task).toHaveBeenCalledTimes(1);
    expect(scheduler.canRun("interactive")).toBe(true);
    expect(scheduler.canRun("background")).toBe(false);
    scheduler.releaseLease(lease);
    expect(scheduler.canRun("background")).toBe(true);
  });

  it("runs background work synchronously when no foreground is active", async () => {
    const scheduler = new TaskPriorityScheduler();
    const task = vi.fn(() => "now");
    const result = scheduler.run("background", task);
    expect(task).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toBe("now");
    expect(scheduler.stats().backgroundWaited).toBe(0);
  });

  it("rejects a waiting background task when its signal aborts", async () => {
    const scheduler = new TaskPriorityScheduler();
    const lease = scheduler.beginForeground("preview");
    const controller = new AbortController();
    const task = vi.fn(() => "never");
    const pending = scheduler.run("background", task, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(TaskAbortedError);
    expect(task).not.toHaveBeenCalled();
    expect(scheduler.stats().waitingBackground).toBe(0);
    scheduler.releaseLease(lease);
    await flush();
    expect(task).not.toHaveBeenCalled();
  });

  it("ignores stale lease releases and supports multiple foreground leases", () => {
    const scheduler = new TaskPriorityScheduler();
    const first = scheduler.beginForeground("preview");
    const second = scheduler.beginForeground("interactive");
    scheduler.releaseLease(first);
    expect(scheduler.isForegroundActive()).toBe(true);
    // Releasing a stale lease twice must not drop the remaining lease.
    scheduler.releaseLease(first);
    expect(scheduler.isForegroundActive()).toBe(true);
    scheduler.releaseLease(second);
    expect(scheduler.isForegroundActive()).toBe(false);
    scheduler.releaseLease(null);
  });
});
