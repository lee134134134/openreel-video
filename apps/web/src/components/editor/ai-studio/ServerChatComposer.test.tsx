import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ServerChatComposer } from "./ServerChatComposer";
import { adaptArticle, uploadSourceFile } from "../../../services/server-ai/agents";

vi.mock("../../../stores/notification-store", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

const chatState = {
  chatRevision: 0,
  sending: false,
  health: { ok: true },
  quote: null,
  send: vi.fn(),
  stop: vi.fn(),
  addPlan: vi.fn(),
  setQuote: vi.fn(),
};

vi.mock("../../../stores/server-chat-store", () => ({
  useServerChatStore: (selector: (state: typeof chatState) => unknown) => selector(chatState),
}));

vi.mock("../../../stores/skills-store", () => ({
  useSkillsStore: {
    getState: () => ({ activeSkillInputs: () => [{ id: "fde-video-script" }] }),
  },
}));

vi.mock("../../../services/server-ai/agents", () => ({
  adaptArticle: vi.fn(),
  describeImage: vi.fn(),
  uploadSourceFile: vi.fn(),
}));

const adaptArticleMock = vi.mocked(adaptArticle);
const uploadSourceFileMock = vi.mocked(uploadSourceFile);

const uploaded = {
  id: "upload-1",
  filename: "face.png",
  url: "/api/files/uploads/face.png",
  path: "uploads/face.png",
  byteSize: 10,
  kind: "image",
};

describe("ServerChatComposer key image modes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    uploadSourceFileMock.mockResolvedValue(uploaded as never);
    adaptArticleMock.mockResolvedValue({
      script: { title: "测试分镜" },
      plan: { options: {}, scenes: [], estimatedDurationSec: 0 },
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the four image-purpose options in article mode", () => {
    render(<ServerChatComposer />);
    fireEvent.click(screen.getByRole("button", { name: /文章改编/ }));

    expect(screen.getByText(/上传图片的用途/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "自动判断" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "数字人 / 角色参考" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "画面风格 / 精致度参考" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "逐镜关键帧" })).toBeTruthy();
  });

  it("passes the selected keyImageMode and uploaded image to adaptArticle", async () => {
    const { container } = render(<ServerChatComposer />);
    fireEvent.click(screen.getByRole("button", { name: /文章改编/ }));

    const imageInput = container.querySelector(
      'input[type="file"][accept="image/png,image/jpeg,image/webp"]',
    ) as HTMLInputElement;
    const file = new File(["img"], "face.png", { type: "image/png" });
    fireEvent.change(imageInput, { target: { files: [file] } });

    await waitFor(() => expect(screen.getByText("face.png")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "数字人 / 角色参考" }));
    expect(screen.getByRole("button", { name: "数字人 / 角色参考" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.change(screen.getByLabelText("粘贴文章/MD全文"), {
      target: { value: "一段要改编成视频的文章。" },
    });
    fireEvent.click(screen.getByRole("button", { name: "改编" }));

    await waitFor(() => expect(adaptArticleMock).toHaveBeenCalledTimes(1));
    expect(adaptArticleMock).toHaveBeenCalledWith({
      article: "一段要改编成视频的文章。",
      title: undefined,
      targetDurationSec: undefined,
      narrationChars: 3500,
      speechRatio: 0.88,
      narrationProfile: "通用解说/图文 · 自然节奏 · 说话占 88%",
      skills: [{ id: "fde-video-script" }],
      keyImages: ["/api/files/uploads/face.png"],
      keyImageMode: "character",
    });
  });

  it("omits keyImageMode when no images are attached", async () => {
    render(<ServerChatComposer />);
    fireEvent.click(screen.getByRole("button", { name: /文章改编/ }));
    fireEvent.change(screen.getByLabelText("粘贴文章/MD全文"), {
      target: { value: "纯文字文章。" },
    });
    fireEvent.click(screen.getByRole("button", { name: "改编" }));

    await waitFor(() => expect(adaptArticleMock).toHaveBeenCalledTimes(1));
    expect(adaptArticleMock).toHaveBeenCalledWith({
      article: "纯文字文章。",
      title: undefined,
      targetDurationSec: undefined,
      narrationChars: 3500,
      speechRatio: 0.88,
      narrationProfile: "通用解说/图文 · 自然节奏 · 说话占 88%",
      skills: [{ id: "fde-video-script" }],
      keyImages: undefined,
      keyImageMode: undefined,
    });
  });
});
