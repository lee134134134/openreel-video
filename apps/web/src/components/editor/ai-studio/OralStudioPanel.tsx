import { useState, type JSX } from "react";
import { ToolcraftSegmentedControl } from "@openreel/ui";
import { LiveStudioPanel } from "./LiveStudioPanel";
import { AvatarPresenterPanel } from "../inspector/AvatarPresenterPanel";

type OralMode = "digital" | "live";

const MODES: ReadonlyArray<{ value: OralMode; label: string }> = [
  { value: "digital", label: "数字人直播台" },
  { value: "live", label: "真人口播" },
];

/**
 * 口播的统一入口：文本驱动的数字人成片与摄像头驱动的真人分身录制
 * 合并到同一个页签，避免两处重复的“口播”功能。
 */
export function OralStudioPanel(): JSX.Element {
  const [mode, setMode] = useState<OralMode>("digital");

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border/70 px-3 py-2">
        <ToolcraftSegmentedControl
          ariaLabel="口播模式"
          options={MODES}
          value={mode}
          onChange={setMode}
          className="[&_button]:h-7 [&_button]:px-2 [&_button]:text-[11px]"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {mode === "digital" ? <LiveStudioPanel /> : <AvatarPresenterPanel />}
      </div>
    </div>
  );
}

export default OralStudioPanel;
