import { describe, expect, it } from "vitest";
import {
  emptyProjectTtsState,
  projectTtsAssetId,
  recordProjectTtsLocalAsset,
  recordProjectTtsTake,
  sha256Blob,
  validateProjectTtsAssetManifest,
} from "./tts-project-ledger";

const firstTake = {
  segmentId: "segment-1",
  sourceRevision: "revision-1",
  takeId: "take-1",
  jobId: "job-1",
  reviewStatus: "accepted" as const,
  reviewedAt: 10,
  uploadId: "upload-1",
  url: "/api/files/uploads/upload-1.mp3",
  durationSec: 2.5,
};

describe("project TTS ledger", () => {
  it("keeps the accepted pointer when a new current take is still pending", () => {
    const accepted = recordProjectTtsTake(emptyProjectTtsState(), firstTake);
    const next = recordProjectTtsTake(accepted, {
      ...firstTake,
      takeId: "take-2",
      jobId: "job-2",
      reviewStatus: "pending",
      reviewedAt: 20,
      uploadId: "upload-2",
    });

    expect(next.segments[0]).toMatchObject({
      currentTakeId: "take-2",
      acceptedTakeId: "take-1",
    });
    expect(next.takes.map((take) => take.takeId)).toEqual(["take-1", "take-2"]);
    expect(next.assets.map((asset) => asset.assetId)).toEqual([
      projectTtsAssetId("take-1"),
      projectTtsAssetId("take-2"),
    ]);
  });

  it("updates the accepted pointer only after acceptance and preserves media manifest identity", () => {
    let state = recordProjectTtsTake(emptyProjectTtsState(), {
      ...firstTake,
      reviewStatus: "pending",
    });
    state = recordProjectTtsLocalAsset(state, {
      take: { ...firstTake, reviewStatus: "pending" },
      mediaId: "media-1",
      sha256: "a".repeat(64),
      byteSize: 123,
      mimeType: "audio/mpeg",
      durationSec: 2.5,
      updatedAt: 11,
    });
    state = recordProjectTtsTake(state, firstTake);

    expect(state.segments[0]?.acceptedTakeId).toBe("take-1");
    expect(state.assets[0]).toMatchObject({
      assetId: "tts:take-1",
      uploadId: "upload-1",
      mediaId: "media-1",
      sha256: "a".repeat(64),
      byteSize: 123,
    });
  });

  it("computes a SHA-256 digest when Web Crypto is available", async () => {
    const hash = await sha256Blob(new Blob(["abc"]));
    if (globalThis.crypto?.subtle) {
      expect(hash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    } else {
      expect(hash).toBeUndefined();
    }
  });

  it("reports size-mismatched and hash-mismatched local media without changing the manifest", async () => {
    let state = recordProjectTtsLocalAsset(emptyProjectTtsState(), {
      take: firstTake,
      mediaId: "media-1",
      byteSize: 99,
      mimeType: "audio/mpeg",
    });
    const secondTake = {
      ...firstTake,
      segmentId: "segment-2",
      takeId: "take-2",
      jobId: "job-2",
    };
    state = recordProjectTtsLocalAsset(state, {
      take: secondTake,
      mediaId: "media-2",
      sha256: "0".repeat(64),
      byteSize: 3,
      mimeType: "audio/mpeg",
    });
    const issues = await validateProjectTtsAssetManifest(state, [
      { id: "media-1", blob: new Blob(["abc"]), isPlaceholder: false },
      { id: "media-2", blob: new Blob(["abc"]), isPlaceholder: false },
    ]);

    expect(issues).toEqual(expect.arrayContaining([
      { assetId: "tts:take-1", mediaId: "media-1", reason: "size-mismatch" },
      { assetId: "tts:take-2", mediaId: "media-2", reason: "hash-mismatch" },
    ]));
    expect(state.assets.find((asset) => asset.takeId === "take-2")?.sha256).toBe("0".repeat(64));
  });

  it("reports a missing local blob and ignores remote-only manifests", async () => {
    const state = recordProjectTtsTake(emptyProjectTtsState(), firstTake);
    const withLocalAsset = recordProjectTtsLocalAsset(state, {
      take: firstTake,
      mediaId: "media-missing",
      sha256: "a".repeat(64),
      byteSize: 3,
      mimeType: "audio/mpeg",
    });

    await expect(validateProjectTtsAssetManifest(withLocalAsset, [
      { id: "media-placeholder", blob: null, isPlaceholder: true },
    ])).resolves.toEqual([
      { assetId: "tts:take-1", mediaId: "media-missing", reason: "missing-media" },
    ]);
    await expect(validateProjectTtsAssetManifest(state, [])).resolves.toEqual([]);
  });

  it("reports a placeholder media item with no restored blob", async () => {
    const state = recordProjectTtsLocalAsset(emptyProjectTtsState(), {
      take: firstTake,
      mediaId: "media-1",
      byteSize: 3,
      mimeType: "audio/mpeg",
    });

    await expect(validateProjectTtsAssetManifest(state, [
      { id: "media-1", blob: null, isPlaceholder: true },
    ])).resolves.toEqual([
      { assetId: "tts:take-1", mediaId: "media-1", reason: "missing-blob" },
    ]);
  });
});
