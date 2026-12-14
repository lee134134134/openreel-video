import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sleep } from "../util/json.ts";

/**
 * Machine-wide GPU mutex shared with the NestJS `GpuResourceLockService`.
 * The on-disk contract lives in docs/gpu-resource-lock-protocol.md.
 */
export interface GpuOwnerRecord {
  token: string;
  owner: string;
  kind: string;
  pid: number;
  host: string;
  priority: number;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export interface GpuLockOptions {
  rootDir?: string;
  owner?: string;
  kind?: string;
  waitMs?: number;
  leaseMs?: number;
  priority?: number;
}

export interface GpuLease {
  token: string;
  owner: string;
  kind: string;
  acquiredAt: number;
  readonly expiresAt: number;
  release(): void;
}

export interface GpuLockStatus {
  locked: boolean;
  owner?: GpuOwnerRecord;
  stale?: boolean;
}

const LOCK_NAME = "gpu.lock";

export function defaultGpuLockDir(): string {
  return process.env.GPU_LOCK_DIR?.trim() || path.join(os.homedir(), ".openreel", "gpu-lock");
}

function lockDirOf(rootDir: string): string {
  return path.join(rootDir, LOCK_NAME);
}

function readOwner(lockDir: string): GpuOwnerRecord | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as Partial<GpuOwnerRecord>;
    if (!raw || typeof raw.token !== "string" || !raw.token) return undefined;
    return {
      token: raw.token,
      owner: String(raw.owner ?? "unknown"),
      kind: String(raw.kind ?? "gpu"),
      pid: Number(raw.pid) || 0,
      host: String(raw.host ?? ""),
      priority: Number(raw.priority) || 5,
      acquiredAt: Number(raw.acquiredAt) || 0,
      heartbeatAt: Number(raw.heartbeatAt) || 0,
      expiresAt: Number(raw.expiresAt) || 0,
    };
  } catch {
    return undefined;
  }
}

function writeOwner(lockDir: string, record: GpuOwnerRecord): void {
  const target = path.join(lockDir, "owner.json");
  const temp = path.join(lockDir, `owner.json.tmp-${process.pid}-${crypto.randomUUID()}`);
  fs.writeFileSync(temp, JSON.stringify(record, null, 2));
  fs.renameSync(temp, target);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isStale(owner: GpuOwnerRecord | undefined): boolean {
  if (!owner) return true;
  if (owner.expiresAt <= Date.now()) return true;
  if (owner.host === os.hostname() && !pidAlive(owner.pid)) return true;
  return false;
}

function steal(lockDir: string, rootDir: string): void {
  const trash = path.join(rootDir, `gpu.lock.stale.${crypto.randomUUID()}`);
  try {
    fs.renameSync(lockDir, trash);
  } catch {
    return;
  }
  try {
    fs.rmSync(trash, { recursive: true, force: true });
  } catch {
    // a leftover stale dir is harmless; the next waiter ignores it
  }
}

export function gpuLockStatus(rootDir: string = defaultGpuLockDir()): GpuLockStatus {
  const lockDir = lockDirOf(rootDir);
  if (!fs.existsSync(lockDir)) return { locked: false };
  const owner = readOwner(lockDir);
  return { locked: true, ...(owner ? { owner } : {}), stale: isStale(owner) };
}

export async function acquireGpuLock(options: GpuLockOptions = {}): Promise<GpuLease> {
  const rootDir = options.rootDir ?? defaultGpuLockDir();
  const lockDir = lockDirOf(rootDir);
  const owner =
    options.owner?.trim() ||
    process.env.GPU_LOCK_OWNER?.trim() ||
    `comfyui-mcp:${os.hostname()}:${process.pid}`;
  const kind = options.kind?.trim() || "gpu";
  const waitMs = Number.isFinite(options.waitMs) ? options.waitMs! : Number(process.env.GPU_LOCK_WAIT_MS) || 900_000;
  const leaseMs = Math.max(5_000, Number.isFinite(options.leaseMs) ? options.leaseMs! : Number(process.env.GPU_LOCK_LEASE_MS) || 600_000);
  const priority = options.priority ?? 5;
  const token = `${os.hostname()}:${process.pid}:${crypto.randomUUID()}`;
  fs.mkdirSync(rootDir, { recursive: true });
  const deadline = Date.now() + Math.max(0, waitMs);

  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      const now = Date.now();
      const record: GpuOwnerRecord = {
        token,
        owner,
        kind,
        pid: process.pid,
        host: os.hostname(),
        priority,
        acquiredAt: now,
        heartbeatAt: now,
        expiresAt: now + leaseMs,
      };
      writeOwner(lockDir, record);

      const timer = setInterval(() => {
        try {
          const current = readOwner(lockDir);
          if (current?.token !== token) {
            clearInterval(timer);
            return;
          }
          const beat = Date.now();
          record.heartbeatAt = beat;
          record.expiresAt = beat + leaseMs;
          writeOwner(lockDir, record);
        } catch {
          // transient write error: the next beat retries
        }
      }, Math.max(1_000, Math.floor(leaseMs / 3)));
      timer.unref?.();

      let released = false;
      return {
        token,
        owner,
        kind,
        acquiredAt: record.acquiredAt,
        get expiresAt() {
          return record.expiresAt;
        },
        release: () => {
          if (released) return;
          released = true;
          clearInterval(timer);
          try {
            const current = readOwner(lockDir);
            if (current?.token !== token) return;
            const trash = path.join(rootDir, `gpu.lock.released.${crypto.randomUUID()}`);
            try {
              fs.renameSync(lockDir, trash);
              fs.rmSync(trash, { recursive: true, force: true });
            } catch {
              // Someone else already moved it; never force-delete a foreign lock.
            }
          } catch {
            // best effort: lease expiry will clean up
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const holder = readOwner(lockDir);
    if (isStale(holder)) {
      steal(lockDir, rootDir);
      continue;
    }
    if (Date.now() >= deadline) {
      const heldSec = holder?.acquiredAt ? Math.round((Date.now() - holder.acquiredAt) / 1000) : undefined;
      throw new Error(
        `GPU 资源忙：${holder?.owner ?? "unknown"}（${holder?.kind ?? "gpu"}，pid ${holder?.pid ?? "?"}）` +
          `${heldSec !== undefined ? ` 已持有 ${heldSec}s` : ""}，等待 ${waitMs}ms 超时。` +
          "请等当前 ComfyUI/FastMetal/indexTTS2 任务结束或调大 GPU_LOCK_WAIT_MS",
      );
    }
    const remaining = deadline - Date.now();
    await sleep(Math.min(250 + Math.random() * 750, Math.max(50, remaining)));
  }
}

export async function withGpuLock<T>(options: GpuLockOptions, fn: () => Promise<T>): Promise<T> {
  const lease = await acquireGpuLock(options);
  try {
    return await fn();
  } finally {
    lease.release();
  }
}
