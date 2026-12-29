import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig } from "../src/config.ts";
import { gpuLockStatus } from "../src/gpu/lock.ts";
import type { ToolDeps } from "../src/tools/common.ts";
import { composeAndRunTool } from "../src/tools/compose-and-run.ts";

test("compose-and-run always acquires the global GPU lock", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "compose-lock-test-"));
  const lockDir = path.join(root, "gpu-lock");
  let observedLock = false;
  const config = loadConfig({
    GPU_LOCK_DIR: lockDir,
    COMFYUI_OUTPUT_DIR: path.join(root, "outputs"),
    GPU_LOCK_WAIT_MS: "1000",
    GPU_LOCK_LEASE_MS: "5000",
  });
  const client = {
    health: async () => true,
    queuePrompt: async () => {
      observedLock = gpuLockStatus(lockDir).locked;
      return "prompt-test";
    },
    waitForPrompt: async () => ({
      outputs: { "1": { images: [{ filename: "fixture.png", type: "output" }] } },
    }),
    downloadOutputs: async (_files: unknown, base: string) => ({
      primary: `${base}.png`,
      files: [`${base}.png`],
      kind: "image" as const,
    }),
  } as unknown as ToolDeps["client"];
  const tool = composeAndRunTool({ config, client, log: () => undefined });

  try {
    const schema = tool.inputSchema as { properties?: Record<string, unknown> };
    assert.equal("acquireGpuLock" in (schema.properties ?? {}), false);

    // A caller sending the former bypass flag is ignored; the handler still
    // acquires the same machine-wide mutex before queueing work.
    const result = await tool.handler({
      workflow: { "1": { class_type: "SaveImage", inputs: {} } },
      acquireGpuLock: false,
    });
    assert.equal(observedLock, true);
    assert.equal(gpuLockStatus(lockDir).locked, false);
    assert.equal((result as { ok?: boolean }).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
