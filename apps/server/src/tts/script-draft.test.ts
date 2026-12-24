import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { TtsController } from "./tts.module";
import type { DatabaseService } from "../database/database.module";
import type { StorageService } from "../storage/storage.service";
import { createTestDatabase } from "../database/testing";

function makeController(db: DatabaseService, storage: Partial<StorageService> = {}): TtsController {
  return new TtsController(null as never, storage as StorageService, null as never, db, null as never);
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("口播稿 draft persistence", () => {
  let db: DatabaseService;
  let controller: TtsController;

  beforeEach(() => {
    db = createTestDatabase();
    controller = makeController(db);
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("returns an empty draft before anything was saved", async () => {
    expect(await controller.scriptDraft("p1")).toEqual({
      script: "",
      docName: null,
      docSource: null,
      audio: null,
      updatedAt: "",
    });
  });

  it("round-trips the saved script and source document", async () => {
    await controller.saveScriptDraft({ projectId: "p1", script: "第一段口播", docName: "a.md", docSource: "# 文档" });

    const draft = (await controller.scriptDraft("p1")) as {
      script: string;
      docName: string | null;
      docSource: string | null;
      updatedAt: string;
    };
    expect(draft.script).toBe("第一段口播");
    expect(draft.docName).toBe("a.md");
    expect(draft.docSource).toBe("# 文档");
    expect(draft.updatedAt).toBeTruthy();
  });

  it("overwrites the previous draft for the same project", async () => {
    await controller.saveScriptDraft({ projectId: "p1", script: "旧稿" });
    await controller.saveScriptDraft({ projectId: "p1", script: "新稿" });

    expect(((await controller.scriptDraft("p1")) as { script: string }).script).toBe("新稿");
    expect(Number((await db.get<{ c?: number }>("SELECT COUNT(*) AS c FROM tts_script_drafts"))?.c)).toBe(1);
  });

  it("keeps drafts isolated per project", async () => {
    await controller.saveScriptDraft({ projectId: "p1", script: "项目一" });
    await controller.saveScriptDraft({ projectId: "p2", script: "项目二" });

    expect(((await controller.scriptDraft("p1")) as { script: string }).script).toBe("项目一");
    expect(((await controller.scriptDraft("p2")) as { script: string }).script).toBe("项目二");
  });

  it("shares one bucket when no project id is provided", async () => {
    await controller.saveScriptDraft({ script: "无项目" });
    expect(((await controller.scriptDraft(undefined)) as { script: string }).script).toBe("无项目");
  });

  it("keeps the audio link when the script draft is saved again", async () => {
    await controller.saveScriptDraft({ projectId: "p1", script: "第一版" });
    await controller.saveScriptAudio({ projectId: "p1", url: "/api/files/uploads/a.mp3", uploadId: "up1" });
    await controller.saveScriptDraft({ projectId: "p1", script: "第二版" });

    const draft = (await controller.scriptDraft("p1")) as {
      script: string;
      audio: { uploadId: string; url: string } | null;
    };
    expect(draft.script).toBe("第二版");
    expect(draft.audio).toMatchObject({ uploadId: "up1", url: "/api/files/uploads/a.mp3" });
  });

  it("resolves the audio url from the uploads table when only uploadId is sent", async () => {
    const storage = {
      get: async (id: string) => ({ id, path: `/data/uploads/${id}.mp3` }),
    } as unknown as StorageService;
    const withStorage = makeController(db, storage);

    await withStorage.saveScriptAudio({ projectId: "p1", uploadId: "up-42" });

    const draft = (await withStorage.scriptDraft("p1")) as { audio: { url: string } | null };
    expect(draft.audio?.url).toBe("/api/files/uploads/up-42.mp3");
  });

  it("clears the audio link without touching the script", async () => {
    await controller.saveScriptDraft({ projectId: "p1", script: "保留的稿子" });
    await controller.saveScriptAudio({ projectId: "p1", url: "/api/files/uploads/a.mp3" });

    expect(await controller.clearScriptAudio("p1")).toEqual({ ok: true });

    const draft = (await controller.scriptDraft("p1")) as { script: string; audio: unknown };
    expect(draft.script).toBe("保留的稿子");
    expect(draft.audio).toBeNull();
  });

  it("keeps the newest audio when an older job finishes late", async () => {
    // The stored mapping is newer than any arriving job; an older mapping
    // arriving afterwards must not win.
    await controller.saveScriptAudio({ projectId: "p1", url: "/api/files/uploads/new.mp3" });
    await db.run(
      "UPDATE tts_script_drafts SET audio_updated_at = ? WHERE project_id = ?",
      ["2999-01-01T00:00:00.000Z", "p1"],
    );

    await controller.saveScriptAudio({ projectId: "p1", url: "/api/files/uploads/old.mp3" });

    const draft = (await controller.scriptDraft("p1")) as { audio: { url: string } | null };
    expect(draft.audio?.url).toBe("/api/files/uploads/new.mp3");
  });

  it("snapshots draft versions on changes and restores an older version", async () => {
    await controller.saveScriptDraft({ projectId: "p1", script: "第一版口播稿", docName: "a.md", docSource: "docs" });
    await controller.saveScriptDraft({ projectId: "p1", script: "第二版口播稿", docName: "b.md", docSource: "docs2" });
    // Unchanged save must not create a duplicate version.
    await controller.saveScriptDraft({ projectId: "p1", script: "第二版口播稿", docName: "b.md", docSource: "docs2" });

    const versions = (await controller.scriptDraftVersions("p1")) as Array<{
      id: string;
      chars: number;
      preview: string;
    }>;
    expect(versions).toHaveLength(2);
    expect(versions[0].preview).toBe("第二版口播稿");
    expect(versions[1].preview).toBe("第一版口播稿");

    const restored = (await controller.restoreScriptDraftVersion(versions[1].id, { projectId: "p1" })) as {
      script: string;
      docName: string | null;
    };
    expect(restored.script).toBe("第一版口播稿");
    expect(restored.docName).toBe("a.md");
  });
});

describe("TTS job completion links its audio to the project draft", () => {
  let db: DatabaseService;

  beforeEach(() => {
    db = createTestDatabase();
  });

  afterEach(async () => {
    await db.onModuleDestroy();
  });

  it("attaches the finished job's audio so a refresh finds it", async () => {
    const controller = makeController(db);
    const internals = controller as unknown as {
      synthesizeSpeech: () => Promise<unknown>;
      queue: Promise<void>;
    };
    internals.synthesizeSpeech = async () => ({
      audioPath: "uploads/job.mp3",
      url: "/api/files/uploads/job.mp3",
      durationSec: 12,
      voiceId: "女声1",
      text: "你好",
      chars: 2,
      uploadId: "up-job",
    });

    const { id } = await controller.createJob({ text: "你好", projectId: "p1" });
    await internals.queue;
    await flush();

    const draft = (await controller.scriptDraft("p1")) as {
      audio: { uploadId: string; url: string; voiceId: string; jobId: string } | null;
    };
    expect(draft.audio).toMatchObject({
      uploadId: "up-job",
      url: "/api/files/uploads/job.mp3",
      voiceId: "女声1",
      jobId: id,
    });
  });
});
