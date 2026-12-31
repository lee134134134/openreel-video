import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VideogenJobDTO } from "@openreel/plugin-sdk";
import { RenderedVideoCard } from "./RenderedVideoCard";
import { useProjectStore } from "../../../stores/project-store";
import { useVideogenFavoritesStore } from "../../../stores/videogen-favorites-store";

const job: VideogenJobDTO = {
  id: "job-1",
  state: "done",
  progress: 1,
  createdAt: "2026-11-20T00:00:00.000Z",
  durationSec: 3,
  videoUrl: "/api/files/jobs/abc.mp4",
  reviewCutUrl: "/api/files/jobs/abc.mp4",
  reviewStatus: "pending",
  eval: {
    score: 86,
    passed: true,
    grade: "excellent",
    metrics: { width: 854, height: 480, fps: 30, durationSec: 3, frameCount: 90, bitrateKbps: 1500, freezeRatio: 0.01, blackRatio: 0, motionScore: 38 },
    issues: [],
    suggestions: [],
    createdAt: "2026-11-20T00:00:00.000Z",
  },
  plan: {
    options: { title: "验证画面", aspectRatio: "16:9", fps: 30, resolution: 480, language: "zh-CN", ttsVoiceId: "v", accentColorHex: "#000000" },
    scenes: [],
    estimatedDurationSec: 3,
  },
} as unknown as VideogenJobDTO;

const approvedJob = { ...job, reviewStatus: "approved" } as unknown as VideogenJobDTO;

const resolvedUrl = "http://localhost:4000/api/files/jobs/abc.mp4";

function mockFetch(extra?: (url: string, init?: RequestInit) => Response | undefined) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const custom = extra?.(url, init);
    if (custom) return custom;
    if (url === resolvedUrl) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "3" },
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function mockCanvas() {
  const toDataURL = vi.fn(() => "data:image/jpeg;base64,poster");
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage: vi.fn() }) as never,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(toDataURL);
  return toDataURL;
}

describe("RenderedVideoCard", () => {
  beforeEach(() => {
    mockFetch();
    window.localStorage.clear();
    useVideogenFavoritesStore.setState({ favoriteVideogenJobIds: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the finished video against the server url", () => {
    const { container } = render(<RenderedVideoCard job={job} />);
    const video = container.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe(resolvedUrl);
    expect(video?.hasAttribute("controls")).toBe(false);
    expect(screen.getByText("验证画面")).toBeTruthy();
  });

  it("plays muted video on hover and pauses back to the start on leave", () => {
    const { container } = render(<RenderedVideoCard job={job} />);
    const video = container.querySelector("video") as HTMLVideoElement;
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    const pause = vi.spyOn(video, "pause").mockImplementation(() => undefined);

    fireEvent.mouseEnter(video);
    expect(play).toHaveBeenCalledTimes(1);

    Object.defineProperty(video, "currentTime", { value: 2, writable: true, configurable: true });
    fireEvent.mouseLeave(video);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBe(0);
  });

  it("shows an action overlay with star, publish and download on hover", () => {
    const { container } = render(<RenderedVideoCard job={job} />);
    const overlay = container.querySelector(".group");
    expect(overlay).not.toBeNull();
    expect(screen.getByLabelText("收藏")).toBeTruthy();
    expect(screen.getByLabelText("悬浮发布")).toBeTruthy();
    expect(screen.getByLabelText("悬浮下载")).toBeTruthy();
  });

  it("toggles a job favorite and persists it", () => {
    render(<RenderedVideoCard job={job} />);
    const star = screen.getByLabelText("收藏");
    expect(star.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(star);
    expect(star.getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(localStorage.getItem("videogen-favorites") ?? "{}").state.favoriteVideogenJobIds).toContain("job-1");
    fireEvent.click(star);
    expect(star.getAttribute("aria-pressed")).toBe("false");
  });

  it("uses a captured frame as the poster so the stage is never blank", async () => {
    mockCanvas();
    const { container } = render(<RenderedVideoCard job={job} />);
    const video = container.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "videoWidth", { value: 1280 });
    Object.defineProperty(video, "videoHeight", { value: 720 });

    fireEvent.loadedData(video);

    await waitFor(() => expect(video.getAttribute("poster")).toBe("data:image/jpeg;base64,poster"));
  });

  it("replaces a dead video element with an actionable error state", async () => {
    const { container } = render(<RenderedVideoCard job={job} />);
    const video = container.querySelector("video") as HTMLVideoElement;

    fireEvent.error(video);

    expect(await screen.findByText("成片无法加载")).toBeTruthy();
    expect(screen.getByText("重新加载")).toBeTruthy();
    expect(screen.getAllByText("下载成片").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText("重新加载"));
    await waitFor(() => expect(screen.queryByText("成片无法加载")).toBeNull());
  });

  it("downloads the video as a titled file instead of the server uuid", async () => {
    let clicked: HTMLAnchorElement | null = null;
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked = this;
    });
    const createObjectURL = vi.fn(() => "blob:finished");
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });

    render(<RenderedVideoCard job={job} />);
    fireEvent.click(screen.getByText("下载"));

    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    const anchor = clicked as HTMLAnchorElement | null;
    expect(anchor?.download).toBe("验证画面.mp4");
    expect(anchor?.href).toBe("blob:finished");
  });

  it("renders a 720p rendition link after upscaling a review cut", async () => {
    mockFetch((url) => {
      if (url.endsWith("/api/videogen/jobs/job-1/upscale")) {
        return new Response(
          JSON.stringify({
            jobId: "job-1",
            url: "/api/files/jobs/abc-720p.mp4",
            sourceUrl: "/api/files/jobs/abc.mp4",
            resolution: 720,
            width: 1280,
            height: 720,
            aspectRatio: "16:9",
            durationSec: 3,
            codec: "h264",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return undefined;
    });

    render(<RenderedVideoCard job={approvedJob} />);
    fireEvent.click(screen.getByText("转 720p 发布版"));

    expect(await screen.findByLabelText("720p 发布版")).toBeTruthy();
    expect(screen.getByText(/720p 发布版 · 1280×720/)).toBeTruthy();
  });

  it("gates 720p upscale behind 480p review approval", () => {
    const fetchMock = mockFetch();
    render(<RenderedVideoCard job={job} />);
    const button = screen.getByText("转 720p 发布版").closest("button");
    expect(button?.disabled).toBe(true);
    expect(screen.getByLabelText("720p 门禁提示").textContent).toContain("请先审核 480p 审片成片");
    fireEvent.click(screen.getByText("转 720p 发布版"));
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/upscale"))).toBe(false);
  });

  it("submits manual review and unlocks 720p after approval", async () => {
    mockFetch((url, init) => {
      if (url.endsWith("/api/videogen/jobs/job-1/review") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ ...job, reviewStatus: "approved", reviewNotes: "画面通过", reviewedAt: "2026-12-24T00:00:00.000Z" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return undefined;
    });
    render(<RenderedVideoCard job={job} />);
    fireEvent.change(screen.getByLabelText("审核备注"), { target: { value: "画面通过" } });
    fireEvent.click(screen.getByText("审核通过"));

    await waitFor(() => expect(screen.getByLabelText("480p 审片审核").textContent).toContain("已通过"));
    const button = screen.getByText("转 720p 发布版").closest("button");
    expect(button?.disabled).toBe(false);
  });

  it("renders 9:16 short clip links after slicing the finished video", async () => {
    const fetchMock = mockFetch((url) => {
      if (url.endsWith("/api/videogen/jobs/job-1/clips")) {
        return new Response(
          JSON.stringify({
            jobId: "job-1",
            sourceUrl: "/api/files/jobs/abc.mp4",
            aspectRatio: "9:16",
            targetDurationSec: 60,
            clips: [
              {
                index: 0,
                title: "验证画面 · 切片 1",
                url: "/api/files/jobs/abc-clip-1-9x16.mp4",
                startSec: 0,
                endSec: 60,
                durationSec: 60,
                aspectRatio: "9:16",
                width: 720,
                height: 1280,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return undefined;
    });

    render(<RenderedVideoCard job={job} />);
    fireEvent.click(screen.getByText("切 ≤5 分钟短视频"));

    expect(await screen.findByLabelText("短视频切片")).toBeTruthy();
    expect(screen.getByText(/验证画面 · 切片 1 · 1:00/)).toBeTruthy();
    const post = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/api/videogen/jobs/job-1/clips"));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ count: 1, targetDurationSec: 300, aspectRatio: "9:16", loudness: "short-video" });
  });

  it("passes loudness=false when the AI Studio loudness normalization toggle is off", async () => {
    const fetchMock = mockFetch((url) => {
      if (url.endsWith("/api/videogen/jobs/job-1/clips")) {
        return new Response(JSON.stringify({ clips: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return undefined;
    });
    render(<RenderedVideoCard job={job} />);
    fireEvent.click(screen.getByLabelText("720p 与切片响度标准化"));
    fireEvent.click(screen.getByText("切 ≤5 分钟短视频"));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/api/videogen/jobs/job-1/clips"));
      expect(post).toBeTruthy();
      expect(JSON.parse(String(post?.[1]?.body)).loudness).toBe(false);
    });
  });

  it("slices stored long videos into ≤5 minute clips when 5 分钟 is selected", async () => {
    const longJob = { ...job, durationSec: 720 } as unknown as VideogenJobDTO;
    const fetchMock = mockFetch((url) => {
      if (url.endsWith("/api/videogen/jobs/job-1/clips")) {
        return new Response(JSON.stringify({ clips: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return undefined;
    });
    render(<RenderedVideoCard job={longJob} />);
    fireEvent.click(screen.getByLabelText("切片时长").querySelector("button:nth-of-type(2)")!);
    fireEvent.click(screen.getByText("切 3 分钟短视频"));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/api/videogen/jobs/job-1/clips"));
      expect(post).toBeTruthy();
      expect(JSON.parse(String(post?.[1]?.body))).toEqual({ count: 4, targetDurationSec: 180, aspectRatio: "9:16", loudness: "short-video" });
    });
  });

  it("publishes the finished video to YouTube and Bilibili with explicit manual confirmation", async () => {
    const fetchMock = mockFetch((url, init) => {
      if (url.endsWith("/api/publish") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            id: `rec-${body.connectorId}`,
            connectorId: body.connectorId,
            platform: body.connectorId.replace("publish-", ""),
            state: "awaiting_manual_confirm",
            title: body.title,
            videoPath: "jobs/abc-720p.mp4",
            url: `https://example.com/${body.connectorId}`,
            createdAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T00:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return undefined;
    });

    render(<RenderedVideoCard job={approvedJob} />);
    fireEvent.click(screen.getByText("提交待确认 · YouTube"));
    expect(await screen.findByText(/YouTube · 待确认/)).toBeTruthy();
    fireEvent.click(screen.getByText("提交待确认 · B站"));
    expect(await screen.findByText(/B站 · 待确认/)).toBeTruthy();

    const posts = fetchMock.mock.calls
      .filter(([input]) => String(input).endsWith("/api/publish"))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts[0]).toMatchObject({
      connectorId: "publish-youtube",
      videogenJobId: "job-1",
      title: "验证画面",
      privacy: "public",
      manualConfirm: false,
    });
    expect(posts[1]).toMatchObject({
      connectorId: "publish-bilibili",
      videogenJobId: "job-1",
      manualConfirm: false,
    });
  });

  it("publishes a sliced clip to Kuaishou and Douyin via its clip url", async () => {
    const fetchMock = mockFetch((url, init) => {
      if (url.endsWith("/api/videogen/jobs/job-1/clips")) {
        return new Response(
          JSON.stringify({
            jobId: "job-1",
            sourceUrl: "/api/files/jobs/abc.mp4",
            aspectRatio: "9:16",
            targetDurationSec: 300,
            clips: [
              {
                index: 0,
                title: "验证画面 · 切片 1",
                url: "/api/files/jobs/abc-clip-1-9x16.mp4",
                startSec: 0,
                endSec: 3,
                durationSec: 3,
                aspectRatio: "9:16",
                width: 720,
                height: 1280,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/publish") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            id: `rec-${body.connectorId}`,
            connectorId: body.connectorId,
            platform: body.connectorId.replace("publish-", ""),
            state: "awaiting_manual_confirm",
            title: body.title,
            videoPath: body.videoPath,
            url: `https://example.com/${body.connectorId}`,
            createdAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T00:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return undefined;
    });

    render(<RenderedVideoCard job={job} />);
    fireEvent.click(screen.getByText("切 ≤5 分钟短视频"));
    fireEvent.click(await screen.findByText("申请发布快手"));
    expect(await screen.findByText("待确认")).toBeTruthy();
    fireEvent.click(screen.getByText("申请发布抖音"));
    await waitFor(() => expect(screen.getAllByText("待确认").length).toBe(2));

    const posts = fetchMock.mock.calls
      .filter(([input]) => String(input).endsWith("/api/publish"))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({
      connectorId: "publish-kuaishou",
      videoPath: "/api/files/jobs/abc-clip-1-9x16.mp4",
      title: "验证画面 · 切片 1",
      manualConfirm: false,
    });
    expect(posts[1]).toMatchObject({
      connectorId: "publish-douyin",
      videoPath: "/api/files/jobs/abc-clip-1-9x16.mp4",
      manualConfirm: false,
    });
  });

  it("inserts a finished video as separate caption, music and video layers", async () => {
    const layeredJob = {
      ...job,
      plan: {
        ...job.plan,
        scenes: [
          { index: 0, narration: "开场旁白", subtitle: "开场字幕", durationSec: 3, visualPrompt: "远景", motion: "static" },
        ],
      },
    } as unknown as VideogenJobDTO;

    useProjectStore.setState({
      hasOpenProject: true,
      project: {
        id: "project-1",
        timeline: {
          tracks: [{
            id: "video-track",
            clips: [{ id: "clip-1", mediaId: "media-1", startTime: 0, metadata: {} }],
          }],
        },
      },
    } as never);

    const importMedia = vi.spyOn(useProjectStore.getState(), "importMedia")
      .mockResolvedValue({ success: true, actionId: "media-1" } as never);
    const addClip = vi.spyOn(useProjectStore.getState(), "addClipToNewTrack")
      .mockResolvedValue({ success: true } as never);
    const addSubtitle = vi.spyOn(useProjectStore.getState(), "addSubtitle")
      .mockResolvedValue(undefined);
    const separateAudio = vi.spyOn(useProjectStore.getState(), "separateAudio")
      .mockImplementation(async () => {
        useProjectStore.setState((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              tracks: [
                {
                  id: "music-track",
                  clips: [{ id: "audio-clip", mediaId: "audio-1", startTime: 0, metadata: { separatedFromClipId: "clip-1" } }],
                },
                ...state.project.timeline.tracks,
              ],
            },
          },
        }) as never);
        return { success: true } as never;
      });
    const renameTrack = vi.spyOn(useProjectStore.getState(), "renameTrack")
      .mockResolvedValue({ success: true } as never);
    const reorderTrack = vi.spyOn(useProjectStore.getState(), "reorderTrack")
      .mockResolvedValue({ success: true } as never);

    render(<RenderedVideoCard job={layeredJob} />);
    fireEvent.click(screen.getByText("插入时间线"));

    await waitFor(() => expect(importMedia).toHaveBeenCalledTimes(1));
    expect(addClip).toHaveBeenCalledWith("media-1", 0);
    expect(addSubtitle).toHaveBeenCalledWith(
      expect.objectContaining({ text: "开场字幕" }),
      expect.objectContaining({ captionSource: "videogen" }),
    );
    expect(separateAudio).toHaveBeenCalledWith("clip-1");
    expect(renameTrack).toHaveBeenCalledWith(expect.any(String), "背景音乐");
    expect(reorderTrack).toHaveBeenCalled();
  });
});
