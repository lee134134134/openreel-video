import { useState, type JSX } from "react";
import { ToolcraftSegmentedControl } from "@openreel/ui";
import { PptStudioPanel } from "./PptStudioPanel";
import { LiveStudioPanel } from "./LiveStudioPanel";
import { AvatarPresenterPanel } from "../inspector/AvatarPresenterPanel";

type DigitalHumanMode = "ppt" | "live" | "avatar";

const MODES: ReadonlyArray<{ value: DigitalHumanMode; label: string }> = [
  { value: "ppt", label: "PPT 数字人" },
  { value: "live", label: "数字人成片" },
  { value: "avatar", label: "真人出镜" },
];

/**
 * 数字人视频统一入口：
 *  - PPT 数字人：MD → PPT 背景 + 角落数字人小窗 + 口播稿（合并原「PPT + 口播」）
 *  - 数字人成片：人脸照 + 文案 → 口播视频（原「数字人口播」）
 *  - 真人出镜：摄像头录制真人分身
 */
export function DigitalHumanStudioPanel({ newSessionNonce = 0 }: { newSessionNonce?: number }): JSX.Element {
  const [mode, setMode] = useState<DigitalHumanMode>("ppt");

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border/70 px-3 py-2">
        <ToolcraftSegmentedControl
          ariaLabel="数字人视频模式"
          options={MODES}
          value={mode}
          onChange={setMode}
          className="[&_button]:h-7 [&_button]:px-2 [&_button]:text-[11px]"
        />
      </div>
      {mode === "ppt" && (
        <div className="min-h-0 flex-1 overflow-hidden">
          <PptStudioPanel key={`ppt-${newSessionNonce}`} />
        </div>
      )}
      {mode === "live" && (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <LiveStudioPanel key={`live-${newSessionNonce}`} />
        </div>
      )}
      {mode === "avatar" && (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <AvatarPresenterPanel key={`avatar-${newSessionNonce}`} />
        </div>
      )}
    </div>
  );
}

export default DigitalHumanStudioPanel;
