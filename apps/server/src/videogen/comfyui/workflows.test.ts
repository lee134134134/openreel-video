import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fillWorkflow, loadWorkflow } from "./workflows";

describe("ComfyUI workflow templates", () => {
  const dir = path.resolve(__dirname, "../../../comfy-workflows");

  it("ships valid API-format templates with the documented placeholders", () => {
    for (const name of [
      "t2i-sdxl.json",
      "t2i-flux.json",
      "t2i-ref-ipadapter.json",
      "i2v-wan.json",
      "flf2v-wan.json",
      "i2v-ltx.json",
      "flf2v-ltx.json",
    ]) {
      const file = path.join(dir, name);
      expect(fs.existsSync(file), `missing ${name}`).toBe(true);
      const workflow = loadWorkflow(file);
      const classTypes = Object.values(workflow).map((node) =>
        String((node as Record<string, unknown>).class_type ?? ""),
      );
      expect(classTypes.length).toBeGreaterThan(5);
      expect(classTypes.some((type) => type === "SaveImage" || type === "SaveWEBM")).toBe(true);
      expect(JSON.stringify(workflow)).toContain("__PROMPT__");
    }
  });

  it("wires SaveWEBM with its real `images` input, not a stale `blocks` key", () => {
    for (const name of ["i2v-wan.json", "flf2v-wan.json", "i2v-ltx.json", "flf2v-ltx.json"]) {
      const workflow = loadWorkflow(path.join(dir, name));
      for (const node of Object.values(workflow)) {
        const item = node as { class_type?: string; inputs?: Record<string, unknown> };
        if (item.class_type !== "SaveWEBM") continue;
        expect(item.inputs, `${name} SaveWEBM inputs`).toHaveProperty("images");
        expect(item.inputs, `${name} SaveWEBM inputs`).not.toHaveProperty("blocks");
      }
    }
  });

  it("fillWorkflow replaces exact tokens with native types and substrings", () => {
    const template = {
      "1": {
        class_type: "X",
        inputs: {
          width: "__WIDTH__",
          text: "shot __PROMPT__ end",
          seed: "__SEED__",
          keep: "__MISSING__",
        },
      },
      arr: ["__CFG__", 7],
    };
    const filled = fillWorkflow(template, {
      WIDTH: 768,
      PROMPT: "a cat",
      SEED: 42,
      CFG: 6.5,
      MISSING: undefined,
    });
    const node = filled["1"] as Record<string, unknown>;
    const inputs = node.inputs as Record<string, unknown>;
    expect(inputs.width).toBe(768);
    expect(inputs.seed).toBe(42);
    expect(inputs.text).toBe("shot a cat end");
    expect(inputs.keep).toBe("__MISSING__");
    expect((filled.arr as unknown[])[0]).toBe(6.5);
  });

  it("loadWorkflow rejects missing and non-object files", () => {
    expect(() => loadWorkflow(path.join(os.tmpdir(), "no-such-workflow.json"))).toThrow(/不存在/);
    const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-")), "bad.json");
    fs.writeFileSync(bad, "[]");
    expect(() => loadWorkflow(bad)).toThrow(/API 格式对象/);
  });
});
