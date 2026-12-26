import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceExportMatch } from "../../services/export-source-match";
import { ExportDialog } from "./ExportDialog";
import { checkBrowserExportCapability } from "@openreel/core";

vi.mock("@openreel/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openreel/core")>();
  return {
    ...actual,
    checkBrowserExportCapability: vi.fn(() => new Promise<never>(() => undefined)),
    estimateExportTime: vi.fn(() => null),
    getCodecRecommendations: vi.fn(() => []),
    getDeviceProfile: vi.fn(() => new Promise<never>(() => undefined)),
  };
});

const SOURCE_MATCH: SourceExportMatch = {
  width: 4000,
  height: 2400,
  frameRate: 30,
  bitrate: 60_000,
  sourceName: "source-match.mp4",
};

describe("ExportDialog", () => {
  afterEach(() => {
    cleanup();
    vi.mocked(checkBrowserExportCapability).mockImplementation(() => new Promise<never>(() => undefined));
  });

  it("keeps the source-match shortcut in the presets view", () => {
    render(
      <ExportDialog
        isOpen
        onClose={vi.fn()}
        onExport={vi.fn()}
        duration={1}
        sourceMatch={SOURCE_MATCH}
      />,
    );

    expect(screen.getByTestId("quick-export-card")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "自定义设置" }));

    expect(screen.queryByTestId("quick-export-card")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "画质与编码" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "音频" })).toBeInTheDocument();
    expect(screen.getByText("响度标准化")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "画质增强" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "可中断导出" }),
    ).toBeInTheDocument();
  });

  it("passes the segmented option through to onExport when enabled", () => {
    const onClose = vi.fn();
    const onExport = vi.fn();

    render(
      <ExportDialog
        isOpen
        onClose={onClose}
        onExport={onExport}
        duration={1}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: "自定义设置" }));
    fireEvent.click(screen.getByRole("switch", { name: "分段可续传导出" }));
    fireEvent.click(screen.getByRole("button", { name: /导出/i }));

    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport.mock.calls[0][0].segmented).toEqual({ resume: true });
  });

  it("omits the segmented option when the switch stays off", () => {
    const onExport = vi.fn();

    render(
      <ExportDialog
        isOpen
        onClose={vi.fn()}
        onExport={onExport}
        duration={1}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: "自定义设置" }));
    fireEvent.click(screen.getByRole("button", { name: /导出/i }));

    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport.mock.calls[0][0].segmented).toBeUndefined();
  });

  it("exports source settings from the quick action", () => {
    const onClose = vi.fn();
    const onExport = vi.fn();

    render(
      <ExportDialog
        isOpen
        onClose={onClose}
        onExport={onExport}
        duration={1}
        sourceMatch={SOURCE_MATCH}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "快速导出" }));

    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "mp4",
        codec: "h264",
        width: 4000,
        height: 2400,
        frameRate: 30,
        bitrate: 60_000,
      }),
      "download",
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("defaults to the project's dimensions and frame rate with a usable export action", () => {
    const onExport = vi.fn();
    render(<ExportDialog isOpen onClose={vi.fn()} onExport={onExport} duration={5} projectWidth={1080} projectHeight={1920} frameRate={24} />);
    fireEvent.click(screen.getByRole("button", { name: "导出视频" }));
    expect(onExport).toHaveBeenCalledWith(expect.objectContaining({ width: 1080, height: 1920, frameRate: 24, format: "mp4", codec: "h264" }), "download");
  });

  it("updates custom output dimensions when switching to a different project", () => {
    const onExport = vi.fn();
    const { rerender } = render(<ExportDialog isOpen onClose={vi.fn()} onExport={onExport} duration={5} />);
    fireEvent.click(screen.getByRole("radio", { name: "自定义设置" }));
    rerender(<ExportDialog isOpen onClose={vi.fn()} onExport={onExport} duration={5} projectWidth={1080} projectHeight={1920} frameRate={60} />);
    fireEvent.click(screen.getByRole("button", { name: "导出视频" }));
    expect(onExport).toHaveBeenCalledWith(expect.objectContaining({ width: 1080, height: 1920, frameRate: 60 }), "download");
  });

  it("prevents empty timeline exports through both normal and quick actions", () => {
    const onExport = vi.fn();
    render(<ExportDialog isOpen onClose={vi.fn()} onExport={onExport} duration={0} sourceMatch={SOURCE_MATCH} />);
    expect(screen.getByRole("button", { name: "导出视频" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "快速导出" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Add a clip");
    expect(onExport).not.toHaveBeenCalled();
  });

  it("exports the chosen In/Out section through the normal and quick actions", () => {
    const onExport = vi.fn();
    render(<ExportDialog isOpen onClose={vi.fn()} onExport={onExport} duration={6} markedRange={{ startTime: 2, endTime: 4 }} sourceMatch={SOURCE_MATCH} />);
    fireEvent.click(screen.getByRole("radio", { name: "标记的入出点" }));
    fireEvent.click(screen.getByRole("button", { name: "导出视频" }));
    expect(onExport).toHaveBeenLastCalledWith(expect.objectContaining({ range: { startTime: 2, endTime: 4 } }), "download");
    fireEvent.click(screen.getByRole("button", { name: "快速导出" }));
    expect(onExport).toHaveBeenLastCalledWith(expect.objectContaining({ range: { startTime: 2, endTime: 4 } }), "download");
    fireEvent.click(screen.getByRole("radio", { name: "整个时间线" }));
    fireEvent.click(screen.getByRole("button", { name: "导出视频" }));
    expect(onExport).toHaveBeenLastCalledWith(expect.objectContaining({ range: undefined }), "download");
  });

  it("disables section export until valid In and Out points exist", () => {
    const { rerender } = render(<ExportDialog isOpen onClose={vi.fn()} onExport={vi.fn()} duration={6} />);
    expect(screen.getByRole("radio", { name: "标记的入出点" })).toBeDisabled();
    rerender(<ExportDialog isOpen onClose={vi.fn()} onExport={vi.fn()} duration={6} markedRange={{ startTime: 2, endTime: 7 }} />);
    expect(screen.getByRole("radio", { name: "标记的入出点" })).toBeDisabled();
  });

  it("keeps audio-only presets out of the video export flow", () => {
    render(<ExportDialog isOpen onClose={vi.fn()} onExport={vi.fn()} duration={5} />);
    expect(screen.queryByText("Audio", { selector: "button" })).not.toBeInTheDocument();
    expect(screen.queryByText("MP3 High Quality")).not.toBeInTheDocument();
  });

  it("shows the browser's codec failure and blocks the export action", async () => {
    vi.mocked(checkBrowserExportCapability).mockResolvedValue({ supported: false, reason: "This browser cannot encode H.264. Try WebM." });
    const onExport = vi.fn();
    render(<ExportDialog isOpen onClose={vi.fn()} onExport={onExport} duration={5} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Try WebM"));
    expect(screen.getByRole("button", { name: "导出视频" })).toBeDisabled();
    expect(onExport).not.toHaveBeenCalled();
  });

  it("recommends a small source without upscaling or suggesting native-only codecs", () => {
    render(<ExportDialog isOpen onClose={vi.fn()} onExport={vi.fn()} duration={5} projectWidth={640} projectHeight={360} frameRate={24} />);
    expect(screen.getByRole("checkbox", { name: "项目设置" })).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "YouTube 4K" })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "4K ProRes HQ" })).not.toBeInTheDocument();
  });
});
