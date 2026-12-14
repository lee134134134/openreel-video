import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireGpuLock, gpuLockStatus } from "../src/gpu/lock.ts";
import { sleep } from "../src/util/json.ts";

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gpu-lock-test-"));
}

test("GPU lock is mutually exclusive and times out with the holder named", async () => {
  const root = tempRoot();
  try {
    const first = await acquireGpuLock({ rootDir: root, owner: "first", kind: "comfyui", waitMs: 1_000, leaseMs: 5_000 });
    await assert.rejects(
      acquireGpuLock({ rootDir: root, owner: "second", kind: "fastmetal", waitMs: 200, leaseMs: 5_000 }),
      (error: Error) => error.message.includes("GPU 资源忙") && error.message.includes("first"),
    );
    assert.equal(gpuLockStatus(root).owner?.owner, "first");
    first.release();
    assert.equal(gpuLockStatus(root).locked, false);
    const second = await acquireGpuLock({ rootDir: root, owner: "second", waitMs: 1_000, leaseMs: 5_000 });
    assert.equal(second.owner, "second");
    second.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an expired lease is taken over", async () => {
  const root = tempRoot();
  try {
    const lockDir = path.join(root, "gpu.lock");
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({
      token: "dead:1:x",
      owner: "crashed",
      kind: "comfyui",
      pid: 999999,
      host: "elsewhere",
      priority: 5,
      acquiredAt: Date.now() - 60_000,
      heartbeatAt: Date.now() - 60_000,
      expiresAt: Date.now() - 1_000,
    }));
    const lease = await acquireGpuLock({ rootDir: root, owner: "next", waitMs: 1_000, leaseMs: 5_000 });
    assert.equal(lease.owner, "next");
    assert.equal(gpuLockStatus(root).owner?.owner, "next");
    lease.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("releasing a stolen lock never deletes the new owner's lock", async () => {
  const root = tempRoot();
  try {
    const lease = await acquireGpuLock({ rootDir: root, owner: "old", waitMs: 1_000, leaseMs: 5_000 });
    // Simulate a takeover: someone rewrote owner.json with another token.
    const lockDir = path.join(root, "gpu.lock");
    const ownerFile = path.join(lockDir, "owner.json");
    const current = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(ownerFile, JSON.stringify({ ...current, token: "someone:else:new", owner: "new" }));
    lease.release();
    assert.equal(fs.existsSync(lockDir), true);
    assert.equal(gpuLockStatus(root).owner?.owner, "new");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("heartbeat extends the lease expiry", async () => {
  const root = tempRoot();
  try {
    const lease = await acquireGpuLock({ rootDir: root, owner: "beating", waitMs: 1_000, leaseMs: 5_000 });
    const initial = lease.expiresAt;
    await sleep(2_000);
    const owner = gpuLockStatus(root).owner;
    assert.ok(owner);
    assert.ok(owner!.expiresAt > initial, `expected heartbeat > ${initial}, got ${owner!.expiresAt}`);
    lease.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
