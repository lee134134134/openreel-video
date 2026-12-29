import { Injectable, Logger, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Machine-wide, cross-runtime mutex for accelerators that share Apple Silicon
 * unified memory (ComfyUI, FastMetal/MLX, indexTTS2).
 *
 * The on-disk contract is documented in `docs/gpu-resource-lock-protocol.md` and
 * is implemented independently by `packages/comfyui-mcp/src/gpu/lock.ts` (ESM),
 * so every field written here must stay compatible with that implementation.
 * The lock is advisory: workers acquire it before submitting heavy work and
 * release it in `finally`.
 */

export interface GpuLockOptions {
  /** Human-readable holder name; defaults to `GPU_LOCK_OWNER` or `<hostname>:<pid>`. */
  owner?: string;
  /** Workload kind for diagnostics; defaults to `"gpu"`. */
  kind?: string;
  /** Maximum time to wait for a live holder before failing. Defaults to `GPU_LOCK_WAIT_MS` (900000). */
  waitMs?: number;
  /** Lease duration; renew ed by the heartbeat. Defaults to `GPU_LOCK_LEASE_MS` (600000). */
  leaseMs?: number;
  /** Advisory priority, stored in `owner.json` for diagnostics only. */
  priority?: number;
}

/** Exact shape of `<GPU_LOCK_DIR>/gpu.lock/owner.json`. */
export interface GpuOwnerRecord {
  token: string;
  owner: string;
  kind: string;
  pid: number;
  host: string;
  priority?: number;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export interface GpuLease {
  token: string;
  owner: string;
  kind: string;
  acquiredAt: number;
  /** Refreshed by the heartbeat while the lease is held. */
  expiresAt: number;
  /** Idempotent; only removes the lock directory while it still holds our token. */
  release(): void;
}

export interface GpuLockStatus {
  locked: boolean;
  owner?: GpuOwnerRecord;
  stale?: boolean;
}

const DEFAULT_WAIT_MS = 900_000;
const DEFAULT_LEASE_MS = 600_000;
const DEFAULT_KIND = "gpu";
const MIN_HEARTBEAT_MS = 1_000;
const MIN_SLEEP_MS = 10;
const MAX_SLEEP_MS = 1_000;
const MIN_JITTER_MS = 250;

function resolveRootDir(rootDir?: string): string {
  if (rootDir && rootDir.trim()) return rootDir;
  const fromEnv = process.env.GPU_LOCK_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".openreel", "gpu-lock");
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === code;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeHolder(record: GpuOwnerRecord | undefined): string {
  if (!record) return "unknown owner (no readable owner.json)";
  const remaining = Math.max(0, record.expiresAt - Date.now());
  const priority = typeof record.priority === "number" ? `, priority ${record.priority}` : "";
  return (
    `owner "${String(record.owner)}" (kind "${String(record.kind)}", ` +
    `pid ${String(record.pid)}, host ${String(record.host)}${priority}, ` +
    `lease expires in ${remaining}ms, token ${String(record.token)})`
  );
}

@Injectable()
export class GpuResourceLockService {
  private readonly logger = new Logger(GpuResourceLockService.name);
  private readonly rootDir: string;
  private readonly lockDir: string;
  private readonly ownerPath: string;

  constructor(@Optional() rootDir?: string) {
    this.rootDir = resolveRootDir(rootDir);
    this.lockDir = path.join(this.rootDir, "gpu.lock");
    this.ownerPath = path.join(this.lockDir, "owner.json");
  }

  /**
   * Acquire the machine-wide GPU mutex. Creates `<root>/gpu.lock` atomically,
   * publishes `owner.json`, and keeps the lease alive with an unref'd timer.
   * Stale holders (expired lease, unreadable owner.json, or a dead pid on this
   * host) are moved aside and removed before retrying.
   */
  async acquire(options: GpuLockOptions = {}): Promise<GpuLease> {
    const ownerName = options.owner ?? (process.env.GPU_LOCK_OWNER?.trim() || `${os.hostname()}:${process.pid}`);
    const kind = options.kind ?? DEFAULT_KIND;
    const waitMs = options.waitMs ?? envNumber("GPU_LOCK_WAIT_MS", DEFAULT_WAIT_MS);
    const leaseMs = options.leaseMs ?? envNumber("GPU_LOCK_LEASE_MS", DEFAULT_LEASE_MS);
    const priority = options.priority ?? 0;
    const host = os.hostname();
    const token = `${host}:${process.pid}:${randomUUID()}`;
    const waitStartedAt = Date.now();
    const deadline = waitStartedAt + Math.max(0, waitMs);

    fs.mkdirSync(this.rootDir, { recursive: true });

    for (;;) {
      let created = false;
      try {
        // Atomic and exclusive: fails with EEXIST when another holder owns it.
        fs.mkdirSync(this.lockDir);
        created = true;
      } catch (err) {
        if (!isErrno(err, "EEXIST")) throw err;
      }

      if (created) {
        const now = Date.now();
        const record: GpuOwnerRecord = {
          token,
          owner: ownerName,
          kind,
          pid: process.pid,
          host,
          priority,
          acquiredAt: now,
          heartbeatAt: now,
          expiresAt: now + leaseMs,
        };
        try {
          this.writeOwner(record);
        } catch (err) {
          this.removeIfOurs(token);
          throw err;
        }
        const waited = Math.max(0, now - waitStartedAt);
        this.logger.log(
          `GPU lock acquired kind=${kind} owner=${ownerName} waited=${waited}ms lease=${leaseMs}ms priority=${priority}`,
        );
        return this.createLease(record, leaseMs);
      }

      const held = this.readOwner();
      if (this.isStale(held)) {
        this.discardStaleLock();
        continue;
      }

      const now = Date.now();
      if (now >= deadline) {
        throw new Error(`GPU lock is busy: held by ${describeHolder(held)}; gave up after waiting ${Math.max(0, waitMs)}ms`);
      }

      const jitter = MIN_JITTER_MS + Math.floor(Math.random() * (MAX_SLEEP_MS - MIN_JITTER_MS));
      await sleep(Math.max(MIN_SLEEP_MS, Math.min(jitter, deadline - now)));
    }
  }

  /** Acquire, run `fn`, and always release (even when `fn` throws). */
  async withLock<T>(options: GpuLockOptions, fn: () => Promise<T>): Promise<T> {
    const lease = await this.acquire(options);
    try {
      return await fn();
    } finally {
      lease.release();
    }
  }

  /** Read-only view of the mutex; never creates, renews, or removes anything. */
  status(): GpuLockStatus {
    const record = this.readOwner();
    if (!record) {
      if (fs.existsSync(this.lockDir)) return { locked: true, stale: true };
      return { locked: false };
    }
    return { locked: true, owner: record, stale: this.isStale(record) };
  }

  private createLease(record: GpuOwnerRecord, leaseMs: number): GpuLease {
    const token = record.token;
    let released = false;
    let timer: NodeJS.Timeout | undefined;

    const release = (): void => {
      if (released) return;
      released = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      // Never remove a lock directory whose token is not ours.
      this.removeIfOurs(token);
    };

    const lease: GpuLease = {
      token,
      owner: record.owner,
      kind: record.kind,
      acquiredAt: record.acquiredAt,
      expiresAt: record.expiresAt,
      release,
    };

    const heartbeatMs = Math.max(MIN_HEARTBEAT_MS, Math.floor(leaseMs / 3));
    timer = setInterval(() => {
      if (released) return;
      const current = this.readOwner();
      if (!current || current.token !== token) {
        // Someone else owns the directory now (stale takeover); stop renewing.
        if (timer) clearInterval(timer);
        timer = undefined;
        return;
      }
      const now = Date.now();
      const renewed: GpuOwnerRecord = { ...current, heartbeatAt: now, expiresAt: now + leaseMs };
      try {
        this.writeOwner(renewed);
        lease.expiresAt = renewed.expiresAt;
      } catch {
        // A transient filesystem error must not silently disable renewal for
        // the remainder of a long-running GPU task. Retry on the next beat.
      }
    }, heartbeatMs);
    timer.unref?.();

    return lease;
  }

  private isStale(record: GpuOwnerRecord | undefined): boolean {
    if (!record) return true; // unreadable / missing owner.json is stale by contract
    if (!Number.isFinite(record.expiresAt) || record.expiresAt <= Date.now()) return true;
    if (record.host === os.hostname() && Number.isFinite(record.pid)) {
      try {
        process.kill(record.pid, 0);
      } catch (err) {
        if (isErrno(err, "ESRCH")) return true;
        // EPERM means the process exists but belongs to another user: still live.
      }
    }
    return false;
  }

  /** Move the lock dir aside, then delete it, so a waiter can immediately mkdir. */
  private discardStaleLock(): void {
    const staleDir = `${this.lockDir}.stale.${randomUUID()}`;
    try {
      fs.renameSync(this.lockDir, staleDir);
    } catch (err) {
      if (isErrno(err, "ENOENT")) return; // another waiter cleaned it up: just retry
      throw err;
    }
    fs.rmSync(staleDir, { recursive: true, force: true });
  }

  private readOwner(): GpuOwnerRecord | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(this.ownerPath, "utf8");
    } catch {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as Partial<GpuOwnerRecord>;
    if (typeof record.token !== "string" || record.token.length === 0) return undefined;
    if (typeof record.expiresAt !== "number") return undefined;
    return {
      token: record.token,
      owner: typeof record.owner === "string" ? record.owner : "unknown",
      kind: typeof record.kind === "string" ? record.kind : DEFAULT_KIND,
      pid: typeof record.pid === "number" ? record.pid : -1,
      host: typeof record.host === "string" ? record.host : "",
      priority: typeof record.priority === "number" ? record.priority : undefined,
      acquiredAt: typeof record.acquiredAt === "number" ? record.acquiredAt : 0,
      heartbeatAt: typeof record.heartbeatAt === "number" ? record.heartbeatAt : 0,
      expiresAt: record.expiresAt,
    };
  }

  /** Atomic publish: temp file inside the lock dir, then rename over owner.json. */
  protected writeOwner(record: GpuOwnerRecord): void {
    const tmp = path.join(this.lockDir, `.owner.${randomUUID()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
    try {
      fs.renameSync(tmp, this.ownerPath);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // best effort
      }
      throw err;
    }
  }

  private removeIfOurs(token: string): void {
    const current = this.readOwner();
    if (!current || current.token !== token) return;
    try {
      fs.rmSync(this.lockDir, { recursive: true, force: true });
    } catch {
      // Another process may already have removed it; the lease still expires.
    }
  }
}
