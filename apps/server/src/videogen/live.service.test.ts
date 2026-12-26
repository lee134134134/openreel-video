import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LiveService, loadDigitalHumanPresets, resolvePresetsPath } from "./live.service";
import type { ScriptService } from "./script.service";
import type { StorageService } from "../storage/storage.service";

const tempDirs: string[] = [];
const originalPresetsEnv = process.env.LIVE_PRESETS_JSON;

function makeStorage(dataDir: string): StorageService {
  return {
    uploadDir: () => path.join(dataDir, "uploads"),
  } as unknown as StorageService;
}

afterEach(() => {
  if (originalPresetsEnv === undefined) delete process.env.LIVE_PRESETS_JSON;
  else process.env.LIVE_PRESETS_JSON = originalPresetsEnv;
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("LiveService digital-human presets & reference faces (P1-4)", () => {
  it("loads personas/outfits/scenes from the configurable JSON file", () => {
    const file = JSON.parse(fs.readFileSync(resolvePresetsPath(), "utf8"));
    expect(Object.keys(file.personas)).toContain("pro-host-f");
    expect(Object.keys(file.outfits)).toContain("business");
    expect(Object.keys(file.scenes)).toContain("tech-desk");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "live-presets-"));
    tempDirs.push(tmp);
    const presetsFile = path.join(tmp, "custom.json");
    fs.writeFileSync(
      presetsFile,
      JSON.stringify({
        defaults: { person: "custom-host", outfit: "custom-fit", scene: "custom-room" },
        personas: { "custom-host": { label: "自定义主播", name: "自定义主播", appearance: "custom appearance", voiceId: "v1", scene: "custom-room" } },
        outfits: { "custom-fit": { label: "自定义服装", prompt: "custom outfit prompt" } },
        scenes: { "custom-room": { label: "自定义场景", prompt: "custom scene prompt" } },
      }),
    );
    process.env.LIVE_PRESETS_JSON = presetsFile;
    expect(loadDigitalHumanPresets().defaults?.person).toBe("custom-host");

    const service = new LiveService({} as unknown as ScriptService, makeStorage(path.join(tmp, "data")));
    const catalog = service.presets();
    expect(catalog.defaults).toEqual({ person: "custom-host", outfit: "custom-fit", scene: "custom-room" });
    expect(catalog.personas).toEqual([{ id: "custom-host", label: "自定义主播", voiceId: "v1", scene: "custom-room" }]);
    expect(catalog.outfits).toEqual([{ id: "custom-fit", label: "自定义服装" }]);
    expect(catalog.scenes).toEqual([{ id: "custom-room", label: "自定义场景" }]);
    expect(service.outfitPrompt()).toBe("custom outfit prompt");
    expect(service.outfitPrompt("unknown-outfit")).toBe("unknown-outfit");
    expect(service.scenePrompt()).toBe("custom scene prompt");
    expect(service.scenePrompt("free text scene")).toBe("free text scene");
  });

  it("persists uploaded reference faces locally and reuses identical content", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "live-faces-"));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, "data");
    const uploads = path.join(dataDir, "uploads");
    fs.mkdirSync(uploads, { recursive: true });
    const source = path.join(uploads, "face.png");
    fs.writeFileSync(source, Buffer.from("fake-face-image-bytes"));
    const service = new LiveService({} as unknown as ScriptService, makeStorage(dataDir));

    const first = service.saveReferenceFace(source, "主播脸.png");
    expect(first.id).toMatch(/^[0-9a-f]{12}$/);
    expect(first.url).toMatch(/^\/api\/files\/avatars\/faces\//);
    expect(fs.existsSync(path.join(dataDir, "avatars", "faces", first.file))).toBe(true);

    const second = service.saveReferenceFace(source, "另一个名字.png");
    expect(second.id).toBe(first.id);
    expect(second.file).toBe(first.file);
    expect(service.listReferenceFaces()).toHaveLength(1);

    const other = path.join(uploads, "face-2.png");
    fs.writeFileSync(other, Buffer.from("another-face-image"));
    service.saveReferenceFace(other, "face-2.png");
    expect(service.listReferenceFaces()).toHaveLength(2);
    expect(fs.existsSync(path.join(dataDir, "avatars", "faces", "index.json"))).toBe(true);
  });

  it("auto-saves the face reference and applies preset persona/outfit/scene in buildPlan", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "live-plan-"));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, "data");
    const uploads = path.join(dataDir, "uploads");
    fs.mkdirSync(uploads, { recursive: true });
    fs.writeFileSync(path.join(uploads, "face.png"), Buffer.from("face-bytes"));
    const adaptArticle = vi.fn(async () => ({
      plan: {
        options: { title: "", ttsVoiceId: "default", aspectRatio: "9:16", resolution: 480 },
        characters: [],
        scenes: [{ narration: "你好", visualPrompt: "base prompt" }],
        estimatedDurationSec: 12,
      },
    }));
    const service = new LiveService({ adaptArticle } as unknown as ScriptService, makeStorage(dataDir));
    const plan = (await service.buildPlan({
      text: "测试口播",
      faceImage: "/api/files/uploads/face.png",
      person: "tech-reviewer",
      outfit: "business",
      scene: "tech-desk",
    })) as any;

    expect(plan.scenes[0].referenceImage).toBeUndefined();
    expect(plan.scenes[0].shotSpec?.referenceImage).toMatch(/^\/api\/files\/avatars\/faces\//);
    expect(plan.scenes[0].shotSpec?.referenceRole).toBe("character");
    expect(plan.characters[0].name).toBe("科技测评博主");
    expect(plan.characters[0].appearance).toContain("same person as reference face");
    expect(plan.characters[0].appearance).toContain("professional business suit");
    expect(plan.scenes[0].visualPrompt).toContain("RGB accent light");
    expect(service.listReferenceFaces()).toHaveLength(1);
    expect(adaptArticle).toHaveBeenCalledOnce();
  });
});
