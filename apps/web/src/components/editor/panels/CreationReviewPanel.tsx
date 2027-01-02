import React, { useMemo } from "react";
import { ToolcraftIconButton as IconButton } from "@openreel/ui";
import { Boxes, AlertTriangle, CheckCircle2, Info, X } from "@/icons/lucide-compat";
import type { MotionComposition } from "@openreel/core/motion/types";
import { useProjectStore } from "../../../stores/project-store";
import {
  reviewCreationState,
  type CreationIssueSeverity,
  type CreationSceneReview,
} from "./creation-review";

interface CreationReviewPanelProps {
  onClose?: () => void;
}

const EMPTY_MOTION_COMPOSITIONS: readonly MotionComposition[] = [];

const SEVERITY_ICON: Record<CreationIssueSeverity, React.ReactNode> = {
  error: <AlertTriangle className="h-3.5 w-3.5 text-status-error" />,
  warning: <AlertTriangle className="h-3.5 w-3.5 text-primary" />,
  info: <Info className="h-3.5 w-3.5 text-primary" />,
};

const SceneCard: React.FC<{ scene: CreationSceneReview; active: boolean }> = ({
  scene,
  active,
}) => (
  <div
    className={`rounded-lg border p-3 ${
      active ? "border-primary/50 bg-primary/5" : "border-white/10 bg-white/5"
    }`}
  >
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-2">
        <Boxes className="h-4 w-4 text-white/70" />
        <span className="text-sm font-medium text-white/90">{scene.name}</span>
      </div>
      {scene.ok ? (
        <CheckCircle2 className="h-4 w-4 text-status-success" />
      ) : (
        <AlertTriangle className="h-4 w-4 text-status-error" />
      )}
    </div>
    <div className="mt-1 text-xs text-white/50">
      {scene.objectCount} 个对象 · {scene.cameraCount} 台相机 · {scene.animationCount}{" "}
      个动画
    </div>
    {scene.issues.length > 0 && (
      <ul className="mt-2 space-y-1">
        {scene.issues.map((issue, index) => (
          <li key={`${issue.code}-${index}`} className="flex items-center gap-2 text-xs text-white/70">
            {SEVERITY_ICON[issue.severity]}
            <span>{issue.message}</span>
          </li>
        ))}
      </ul>
    )}
  </div>
);

export const CreationReviewPanel: React.FC<CreationReviewPanelProps> = ({ onClose }) => {
  const creation = useProjectStore((state) => state.project.creation);
  const motionCompositions = useProjectStore(
    (state) => state.project.motionCompositions ?? EMPTY_MOTION_COMPOSITIONS,
  );
  const review = useMemo(
    () => reviewCreationState(creation, motionCompositions),
    [creation, motionCompositions],
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <div className="flex items-center gap-2">
          <Boxes className="h-4 w-4 text-white/80" />
          <span className="text-sm font-semibold text-white/90">创作检查</span>
        </div>
        {onClose && (
          <IconButton
            label="关闭创作检查"
            icon={<X className="h-4 w-4" aria-hidden />}
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="rounded p-1 text-white/50 hover:bg-white/10 hover:text-white"
          />
        )}
      </div>

      {!review.available ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-white/50">
          还没有 AI 创建的 3D 场景。使用创作工具来构建产品、角色或场景。
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-4">
          <div className="mb-3 text-xs text-white/50">
            {review.assetCount} 个素材 · {review.sceneCount} 个场景
          </div>
          <div className="space-y-2">
            {review.scenes.map((scene) => (
              <SceneCard
                key={scene.sceneId}
                scene={scene}
                active={scene.sceneId === review.activeSceneId}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
