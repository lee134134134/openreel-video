import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ComfyUiEnvironmentService } from "./environment";
import { ComfyUiInstallerService } from "./installer";

let root = "";
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["COMFYUI_DIR", "COMFYUI_CUSTOM_NODES_DIR", "COMFYUI_GIT_BIN", "COMFYUI_INSTALL_ALLOWLIST", "FAKE_GIT_LOG", "FAKE_GIT_EXIT"];

interface Harness {
  service: ComfyUiInstallerService;
  comfyDir: string;
  customNodes: string;
  sourcesFile: string;
  gitLog: string;
}

function setup(options: { sources?: unknown[]; reachable?: boolean } = {}): Harness {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-install-"));
  const comfyDir = path.join(root, "ComfyUI");
  const customNodes = path.join(comfyDir, "custom_nodes");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(customNodes, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const gitLog = path.join(root, "git.log");
  const fakeGit = path.join(root, "fake-git.sh");
  fs.writeFileSync(
    fakeGit,
    [
      "#!/bin/sh",
      'target=""',
      'for arg in "$@"; do target="$arg"; done',
      'mkdir -p "$target"',
      'echo "$@" >> "$FAKE_GIT_LOG"',
      'exit "${FAKE_GIT_EXIT:-0}"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.COMFYUI_DIR = comfyDir;
  process.env.COMFYUI_GIT_BIN = fakeGit;
  process.env.FAKE_GIT_LOG = gitLog;

  const sourcesFile = path.join(dataDir, "comfyui-node-sources.json");
  fs.writeFileSync(
    sourcesFile,
    JSON.stringify(
      options.sources ?? [
        { name: "ComfyUI-FakeNodes", repo: "https://example.com/fake/nodes", nodeClasses: ["FakeNode", "OtherNode"] },
      ],
    ),
  );

  const comfy = {
    config: () => ({ baseUrl: "http://127.0.0.1:1" }),
    isAvailable: async () => options.reachable ?? true,
    objectInfo: async () => ({}),
  };
  const settings = { settings: { dataDir } } as never;
  const environment = new ComfyUiEnvironmentService(comfy as never);
  return { service: new ComfyUiInstallerService(settings, comfy as never, environment), comfyDir, customNodes, sourcesFile, gitLog };
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("ComfyUiInstallerService", () => {
  it("plans a whitelisted install with a one-time token", async () => {
    const harness = setup();
    const plan = await harness.service.plan({ nodeClasses: ["FakeNode", "KSampler"] });
    expect(plan.confirmationToken).toMatch(/^[0-9a-f]{32}$/);
    expect(plan.executable).toBe(true);
    expect(plan.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeClass: "FakeNode", action: "install", targetDir: path.join(harness.customNodes, "ComfyUI-FakeNodes") }),
        expect.objectContaining({ nodeClass: "KSampler", action: "blocked" }),
      ]),
    );
    expect(plan.missingNodeClasses).toContain("FakeNode");
  });

  it("rejects a wrong confirmation token and keeps the plan", async () => {
    const harness = setup();
    const plan = await harness.service.plan({ nodeClasses: ["FakeNode"] });
    await expect(harness.service.execute({ planId: plan.id, confirmationToken: "nope" })).rejects.toThrow(/令牌不匹配/);
    const report = await harness.service.execute({ planId: plan.id, confirmationToken: plan.confirmationToken });
    expect(report.installed).toHaveLength(1);
  });

  it("clones into custom_nodes and writes an audit log", async () => {
    const harness = setup();
    const plan = await harness.service.plan({ nodeClasses: ["FakeNode"] });
    const report = await harness.service.execute({ planId: plan.id, confirmationToken: plan.confirmationToken });
    expect(report.installed).toEqual([{ nodeClass: "FakeNode", dir: path.join(harness.customNodes, "ComfyUI-FakeNodes") }]);
    expect(report.restartRequired).toBe(true);
    expect(report.rolledBack).toEqual([]);
    expect(fs.existsSync(path.join(harness.customNodes, "ComfyUI-FakeNodes"))).toBe(true);
    expect(fs.readFileSync(harness.gitLog, "utf8")).toContain("clone --depth 1 https://example.com/fake/nodes");
    expect(fs.readFileSync(report.logFile, "utf8")).toContain("install FakeNode");
  });

  it("removes only the partial clone after a failed install", async () => {
    const harness = setup();
    process.env.FAKE_GIT_EXIT = "1";
    const plan = await harness.service.plan({ nodeClasses: ["FakeNode"] });
    const report = await harness.service.execute({ planId: plan.id, confirmationToken: plan.confirmationToken });
    expect(report.installed).toEqual([]);
    expect(report.failed[0].nodeClass).toBe("FakeNode");
    expect(fs.existsSync(path.join(harness.customNodes, "ComfyUI-FakeNodes"))).toBe(false);
  });

  it("never touches a directory that already exists", async () => {
    const harness = setup();
    const existing = path.join(harness.customNodes, "ComfyUI-FakeNodes");
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, "user-file.txt"), "keep me");
    const plan = await harness.service.plan({ nodeClasses: ["FakeNode"] });
    const report = await harness.service.execute({ planId: plan.id, confirmationToken: plan.confirmationToken });
    expect(report.skipped).toContain("FakeNode");
    expect(fs.readFileSync(path.join(existing, "user-file.txt"), "utf8")).toBe("keep me");
  });

  it("narrows sources with COMFYUI_INSTALL_ALLOWLIST", async () => {
    const harness = setup();
    process.env.COMFYUI_INSTALL_ALLOWLIST = "https://other.example.com/";
    const plan = await harness.service.plan({ nodeClasses: ["FakeNode"] });
    expect(plan.entries[0]).toMatchObject({ action: "blocked", reason: expect.stringContaining("白名单") });
    expect(plan.executable).toBe(false);
  });

  it("plans from a workflow file by diffing its node classes", async () => {
    const harness = setup();
    const workflow = path.join(root, "workflow.json");
    fs.writeFileSync(workflow, JSON.stringify({ "1": { class_type: "FakeNode" }, "2": { class_type: "KSampler" } }));
    const plan = await harness.service.plan({ workflowFile: workflow });
    expect(plan.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeClass: "FakeNode", action: "install" }),
        expect.objectContaining({ nodeClass: "KSampler", action: "blocked" }),
      ]),
    );
  });
});
