import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GpuOwnerRecord, GpuResourceLockService } from "./gpu-resource-lock.service";

function readOwner(root: string): GpuOwnerRecord {
  return JSON.parse(fs.readFileSync(path.join(root, "gpu.lock", "owner.json"), "utf8")) as GpuOwnerRecord;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("GpuResourceLockService", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gpu-resource-lock-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("excludes a second acquirer while the first lease is held", async () => {
    const lock = new GpuResourceLockService(root);
    const lease = await lock.acquire({ owner: "test-a", kind: "comfyui", leaseMs: 60_000 });
    try {
      const started = Date.now();
      await expect(lock.acquire({ owner: "test-b", kind: "fastmetal", waitMs: 100 })).rejects.toThrow(/busy/i);
      await expect(lock.acquire({ owner: "test-b", kind: "fastmetal", waitMs: 100 })).rejects.toThrow(/test-a/);
      expect(Date.now() - started).toBeLessThan(5_000);

      const status = lock.status();
      expect(status.locked).toBe(true);
      expect(status.stale).toBe(false);
      expect(status.owner?.owner).toBe("test-a");
      expect(status.owner?.kind).toBe("comfyui");
    } finally {
      lease.release();
    }
  });

  it("acquires after the first lease is released", async () => {
    const lock = new GpuResourceLockService(root);
    const first = await lock.acquire({ owner: "test-first", kind: "comfyui", leaseMs: 60_000 });
    expect(lock.status().locked).toBe(true);

    first.release();
    expect(lock.status().locked).toBe(false);
    expect(fs.existsSync(path.join(root, "gpu.lock"))).toBe(false);

    const second = await lock.acquire({ owner: "test-second", kind: "index-tts", waitMs: 1_000, leaseMs: 60_000 });
    try {
      expect(second.owner).toBe("test-second");
      expect(second.token).not.toBe(first.token);
      expect(readOwner(root).owner).toBe("test-second");
    } finally {
      second.release();
    }
  });

  it("takes over a stale lock whose lease already expired", async () => {
    const lockDir = path.join(root, "gpu.lock");
    fs.mkdirSync(lockDir, { recursive: true });
    const now = Date.now();
    const stale: GpuOwnerRecord = {
      token: "dead-host:999999:stale-token",
      owner: "crashed-worker",
      kind: "comfyui",
      pid: 999_999,
      host: os.hostname(),
      priority: 5,
      acquiredAt: now - 60_000,
      heartbeatAt: now - 60_000,
      expiresAt: now - 30_000,
    };
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify(stale), "utf8");

    const lock = new GpuResourceLockService(root);
    const lease = await lock.acquire({ owner: "test-takeover", kind: "fastmetal", waitMs: 2_000, leaseMs: 60_000 });
    try {
      expect(lease.owner).toBe("test-takeover");
      expect(readOwner(root).token).toBe(lease.token);
      expect(readOwner(root).owner).toBe("test-takeover");
      const leftovers = fs.readdirSync(root).filter((entry) => entry.includes(".stale."));
      expect(leftovers).toEqual([]);
    } finally {
      lease.release();
    }
  });

  it("renews expiresAt with the heartbeat", async () => {
    const lock = new GpuResourceLockService(root);
    const lease = await lock.acquire({ owner: "test-heartbeat", kind: "gpu", leaseMs: 3_000 });
    try {
      const before = readOwner(root);
      expect(before.token).toBe(lease.token);
      expect(before.expiresAt).toBe(lease.expiresAt);

      // Heartbeat cadence is max(1000, leaseMs / 3) = 1000ms.
      await sleep(1_300);

      const after = readOwner(root);
      expect(after.token).toBe(lease.token);
      expect(after.heartbeatAt).toBeGreaterThan(before.heartbeatAt);
      expect(after.expiresAt).toBeGreaterThan(before.expiresAt);
      expect(lease.expiresAt).toBe(after.expiresAt);
    } finally {
      lease.release();
    }
  });

  it("retries a transient heartbeat owner-file write failure", async () => {
    class TransientWriteFailureLock extends GpuResourceLockService {
      private writeCount = 0;

      protected override writeOwner(record: GpuOwnerRecord): void {
        this.writeCount += 1;
        if (this.writeCount === 2) throw new Error("transient owner write failure");
        super.writeOwner(record);
      }
    }

    const lock = new TransientWriteFailureLock(root);
    const lease = await lock.acquire({ owner: "test-transient-heartbeat", kind: "gpu", leaseMs: 3_000 });
    const before = readOwner(root);
    try {
      await sleep(2_200);
      const after = readOwner(root);
      expect(after.token).toBe(lease.token);
      expect(after.heartbeatAt).toBeGreaterThan(before.heartbeatAt);
      expect(after.expiresAt).toBeGreaterThan(before.expiresAt);
      expect(lease.expiresAt).toBe(after.expiresAt);
    } finally {
      lease.release();
    }
  });

  it("does not delete another owner's lock when the old lease is released", async () => {
    const lock = new GpuResourceLockService(root);
    const lease = await lock.acquire({ owner: "test-old", kind: "gpu", leaseMs: 60_000 });
    const lockDir = path.join(root, "gpu.lock");

    // Simulate a takeover: someone else now owns the directory.
    const now = Date.now();
    const other: GpuOwnerRecord = {
      token: "other-host:4242:new-token",
      owner: "test-new",
      kind: "comfyui",
      pid: process.pid,
      host: os.hostname(),
      priority: 0,
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: now + 60_000,
    };
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify(other), "utf8");

    lease.release();
    lease.release(); // idempotent

    expect(fs.existsSync(lockDir)).toBe(true);
    expect(readOwner(root).token).toBe(other.token);
    expect(readOwner(root).owner).toBe("test-new");
  });
});
