import { describe, expect, it } from "vitest";
import { MIN_FASTMETAL_MEMORY_GB, resolveDeviceProfile } from "./device-route";

const GiB = 1024 ** 3;

describe("hardware auto-detection", () => {
  it("routes M6 32GB Apple Silicon to the local ComfyUI + LTX video scheme", () => {
    const profile = resolveDeviceProfile({
      platform: "darwin",
      arch: "arm64",
      totalMemBytes: 32 * GiB,
      chip: "Apple M6",
      env: {},
    });
    expect(profile.id).toBe("m6-32gb");
    expect(profile.route).toBe("comfyui");
    expect(profile.realVideo).toBe(true);
    expect(profile.videoEngines).toEqual(["comfyui"]);
    expect(profile.reason).toContain("ComfyUI");
    expect(profile.reason).toContain("LTX");
  });

  it("routes the Intel dev machine to legacy without local video diffusion", () => {
    const profile = resolveDeviceProfile({
      platform: "darwin",
      arch: "x64",
      totalMemBytes: 32 * GiB,
      chip: "Intel(R) Core(TM) i5-1038NG7 CPU @ 2.00GHz",
      env: {},
    });
    expect(profile.id).toBe("intel-mac");
    expect(profile.route).toBe("legacy");
    expect(profile.realVideo).toBe(false);
    expect(profile.videoEngines).toEqual([]);
  });

  it("keeps lower-memory Apple Silicon on the existing ComfyUI path", () => {
    const profile = resolveDeviceProfile({
      platform: "darwin",
      arch: "arm64",
      totalMemBytes: 24 * GiB,
      chip: "Apple M4",
      env: {},
    });
    expect(profile.route).toBe("comfyui");
    expect(profile.realVideo).toBe(true);
    expect(profile.videoEngines).toEqual(["comfyui"]);
  });

  it("treats any >=30GB Apple Silicon as the local ComfyUI scheme, even without an M6 chip string", () => {
    const profile = resolveDeviceProfile({
      platform: "darwin",
      arch: "arm64",
      totalMemBytes: MIN_FASTMETAL_MEMORY_GB * GiB + 1,
      chip: "Apple M5",
      env: {},
    });
    expect(profile.id).toBe("apple-silicon-32gb");
    expect(profile.route).toBe("comfyui");
    expect(profile.videoEngines).toEqual(["comfyui"]);
  });

  it("honors VIDEOGEN_ROUTE overrides for testing/forcing", () => {
    const m6 = {
      platform: "darwin" as const,
      arch: "arm64",
      totalMemBytes: 32 * GiB,
      chip: "Apple M6",
    };
    expect(resolveDeviceProfile({ ...m6, env: { VIDEOGEN_ROUTE: "legacy" } }).route).toBe("legacy");
    expect(resolveDeviceProfile({ ...m6, env: { VIDEOGEN_ROUTE: "legacy" } }).realVideo).toBe(false);
    expect(
      resolveDeviceProfile({
        platform: "darwin",
        arch: "x64",
        totalMemBytes: 32 * GiB,
        chip: "Intel",
        env: { VIDEOGEN_ROUTE: "comfyui" },
      }).videoEngines,
    ).toEqual(["comfyui"]);
    expect(
      resolveDeviceProfile({ ...m6, env: { VIDEOGEN_ROUTE: "fastmetal" } }).route,
    ).toBe("fastmetal");
    // Unknown values fall back to hardware detection.
    expect(resolveDeviceProfile({ ...m6, env: { VIDEOGEN_ROUTE: "bogus" } }).route).toBe("comfyui");
  });
});
