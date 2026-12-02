import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ToolcraftButton as Button,
  ToolcraftCard as Card,
  ToolcraftText as Text,
} from "@openreel/ui";
import { AlertCircle, Camera, Circle, Mic, Square } from "@/icons/lucide-compat";
import { useProjectStore } from "../../../stores/project-store";
import { useTimelineStore } from "../../../stores/timeline-store";
import { toast } from "../../../stores/notification-store";
import {
  AVATAR_STYLES,
  audioDrivenFace,
  blendFace,
  smoothFace,
  type AvatarStyleId,
  type FaceSignals,
} from "../../../services/avatar-presenter/avatar-model";
import { renderAvatar, renderAvatarIdle } from "../../../services/avatar-presenter/avatar-renderer";
import { startFaceTracker, type FaceTrackerHandle } from "../../../services/avatar-presenter/face-tracker";

const AVATAR_WIDTH = 1280;
const AVATAR_HEIGHT = 720;
const MAX_RECORDING_MS = 5 * 60 * 1000;

type Phase = "idle" | "preview" | "countdown" | "recording" | "saving";

export function selectPresenterMimeType(
  supports: (mimeType: string) => boolean = MediaRecorder.isTypeSupported,
): { mimeType: string; extension: string } | null {
  // MP4 first: it carries a duration header, so the editor can import and
  // trim the clip reliably. WebM from MediaRecorder often reports Infinity.
  const candidates = [
    { mimeType: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", extension: "mp4" },
    { mimeType: "video/mp4", extension: "mp4" },
    { mimeType: "video/webm;codecs=vp9,opus", extension: "webm" },
    { mimeType: "video/webm;codecs=vp8,opus", extension: "webm" },
    { mimeType: "video/webm", extension: "webm" },
  ];
  return candidates.find((candidate) => supports(candidate.mimeType)) ?? null;
}

function formatElapsed(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1_000);
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60)
    .toString()
    .padStart(2, "0")}`;
}

/**
 * 真人口播 → 卡通分身。摄像头画面只在本机处理：MediaPipe 驱动表情与头部姿态，
 * 语音能量驱动口型，最终录制的是 canvas 里的卡通主播，真人不会进入成片。
 */
export const AvatarPresenterPanel: React.FC = () => {
  const importMedia = useProjectStore((state) => state.importMedia);
  const playheadPosition = useTimelineStore((state) => state.playheadPosition);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraRef = useRef<MediaStream | null>(null);
  const micRef = useRef<MediaStream | null>(null);
  const trackerRef = useRef<FaceTrackerHandle | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioDataRef = useRef<Uint8Array | null>(null);
  const faceRef = useRef<FaceSignals | null>(null);
  const confidenceRef = useRef(0);
  const smoothedRef = useRef<FaceSignals | null>(null);
  const styleRef = useRef(AVATAR_STYLES[0]);
  const phaseRef = useRef<Phase>("idle");
  const startedAtRef = useRef(0);
  const stopTimerRef = useRef<number | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);

  const [styleId, setStyleId] = useState<AvatarStyleId>("anchor-f");
  const [phase, setPhase] = useState<Phase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trackingNote, setTrackingNote] = useState<string | null>(null);
  const [hasCamera, setHasCamera] = useState(false);

  const setPhaseSafe = useCallback((next: Phase) => {
    phaseRef.current = next;
    if (!unmountedRef.current) setPhase(next);
  }, []);

  const style = AVATAR_STYLES.find((entry) => entry.id === styleId) ?? AVATAR_STYLES[0];
  styleRef.current = style;

  const readAudioLevel = useCallback((): number => {
    const analyser = analyserRef.current;
    const data = audioDataRef.current;
    if (!analyser || !data) return 0;
    analyser.getByteTimeDomainData(data as Uint8Array<ArrayBuffer>);
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) {
      const value = (data[i] - 128) / 128;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / data.length);
    return Math.min(1, rms * 4.2);
  }, []);

  const drawFrame = useCallback(() => {
    if (unmountedRef.current) return;
    // A frame already queued when the camera stops must not keep the loop
    // alive after the preview is closed.
    if (!cameraRef.current) {
      rafRef.current = null;
      return;
    }
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const now = performance.now();
    const level = readAudioLevel();
    const idle = audioDrivenFace(level, now);
    const live = faceRef.current;
    const target = live ? blendFace(live, idle, confidenceRef.current) : idle;
    smoothedRef.current = smoothFace(smoothedRef.current, target, 0.4);
    renderAvatar(ctx, canvas.width, canvas.height, styleRef.current, smoothedRef.current, now);
    rafRef.current = window.requestAnimationFrame(drawFrame);
  }, [readAudioLevel]);

  const stopPreview = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    trackerRef.current?.stop();
    trackerRef.current = null;
    cameraRef.current?.getTracks().forEach((track) => track.stop());
    cameraRef.current = null;
    const video = videoRef.current;
    if (video) {
      video.srcObject = null;
    }
    faceRef.current = null;
    confidenceRef.current = 0;
    smoothedRef.current = null;
    if (phaseRef.current === "preview") setPhaseSafe("idle");
    setHasCamera(false);
  }, [setPhaseSafe]);

  const startPreview = useCallback(async (): Promise<boolean> => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("此浏览器不支持摄像头访问，无法驱动卡通分身。");
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
        audio: false,
      });
      if (unmountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      cameraRef.current = stream;
      const video = videoRef.current;
      if (!video) return false;
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play().catch(() => undefined);
      setHasCamera(true);
      setTrackingNote(null);
      try {
        trackerRef.current = await startFaceTracker(video, (frame) => {
          faceRef.current = frame.signals;
          confidenceRef.current = frame.confidence;
        });
      } catch {
        setTrackingNote("表情追踪模型未能加载，已改用语音口型与自然微动作驱动。");
      }
      if (rafRef.current === null) rafRef.current = window.requestAnimationFrame(drawFrame);
      if (phaseRef.current !== "recording") setPhaseSafe("preview");
      return true;
    } catch (reason) {
      const denied = reason instanceof DOMException && (reason.name === "NotAllowedError" || reason.name === "SecurityError");
      setError(denied ? "请允许摄像头访问，才能把真人替换成卡通分身。" : "无法启动摄像头。");
      return false;
    }
  }, [drawFrame, setPhaseSafe]);

  const stopMicrophone = useCallback(() => {
    micRef.current?.getTracks().forEach((track) => track.stop());
    micRef.current = null;
    analyserRef.current = null;
    audioDataRef.current = null;
    const context = audioContextRef.current;
    audioContextRef.current = null;
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
  }, []);

  const saveClip = useCallback(async (blob: Blob, extension: string) => {
    if (blob.size === 0) throw new Error("录制结果为空，请重新录制。");
    setPhaseSafe("saving");
    const before = new Set(
      useProjectStore.getState().project.mediaLibrary.items.map((item) => item.id),
    );
    const file = new File(
      [blob],
      `卡通主播 ${new Date().toISOString().replace(/[:.]/g, "-")}.${extension}`,
      { type: blob.type || `video/${extension}`, lastModified: Date.now() },
    );
    const imported = await importMedia(file);
    if (!imported.success) throw new Error(imported.error?.message ?? "无法导入数字人视频。");
    const item = useProjectStore
      .getState()
      .project.mediaLibrary.items.find((entry) => !before.has(entry.id));
    if (!item) throw new Error("导入后找不到数字人视频。");

    const findTrack = () => useProjectStore.getState().project.timeline.tracks.find(
      (track) => track.type === "video" && track.name === "数字主播" && !track.locked,
    );
    let track = findTrack();
    if (!track) {
      const created = await useProjectStore.getState().addTrack("video", 0, { name: "数字主播" });
      if (!created.success) throw new Error(created.error?.message ?? "无法创建数字主播轨道。");
      track = findTrack();
    }
    if (!track) throw new Error("无法找到数字主播轨道。");
    const added = await useProjectStore.getState().addClip(track.id, item.id, playheadPosition);
    if (!added.success) throw new Error(added.error?.message ?? "无法把数字人视频加入时间轴。");
    toast.success("卡通分身已加入时间线", "嘴型与表情跟随你的录制，真人画面没有进入成片。");
  }, [importMedia, playheadPosition, setPhaseSafe]);

  const finishRecording = useCallback(async () => {
    if (stopTimerRef.current !== null) {
      window.clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    recorderRef.current = null;
    stopMicrophone();
    stopPreview();
    setElapsed(0);
    setPhaseSafe("idle");
  }, [setPhaseSafe, stopMicrophone, stopPreview]);

  const beginRecording = useCallback(async () => {
    setError(null);
    if (!canvasRef.current) return;
    const format = selectPresenterMimeType();
    if (!format) {
      setError("此浏览器不支持数字人视频录制（MediaRecorder / canvas.captureStream）。");
      setPhaseSafe("preview");
      return;
    }
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      micRef.current = mic;
      const AudioCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtor) {
        const context = new AudioCtor();
        audioContextRef.current = context;
        const source = context.createMediaStreamSource(mic);
        const analyser = context.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        analyserRef.current = analyser;
        audioDataRef.current = new Uint8Array(analyser.fftSize);
      }

      const canvasStream = canvasRef.current.captureStream(30);
      for (const track of mic.getAudioTracks()) canvasStream.addTrack(track);
      const recorder = new MediaRecorder(canvasStream, {
        mimeType: format.mimeType,
        videoBitsPerSecond: 6_000_000,
        audioBitsPerSecond: 128_000,
      });
      chunksRef.current = [];
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        setError("数字人录制意外停止。");
        void finishRecording();
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: format.mimeType });
        chunksRef.current = [];
        void saveClip(blob, format.extension)
          .catch((reason) => setError(reason instanceof Error ? reason.message : "无法保存数字人视频。"))
          .finally(() => { void finishRecording(); });
      };
      recorder.start(250);
      startedAtRef.current = Date.now();
      setElapsed(0);
      setPhaseSafe("recording");
      stopTimerRef.current = window.setTimeout(() => {
        recorderRef.current?.stop();
      }, MAX_RECORDING_MS);
    } catch (reason) {
      stopMicrophone();
      setPhaseSafe("preview");
      const denied = reason instanceof DOMException && reason.name === "NotAllowedError";
      setError(denied ? "请允许麦克风访问，才能录制口播并驱动口型。" : "无法开始数字人录制。");
    }
  }, [finishRecording, saveClip, setPhaseSafe, stopMicrophone]);

  const handleRecord = useCallback(async () => {
    if (phase !== "idle" && phase !== "preview") return;
    if (!canvasRef.current) return;
    if (!videoRef.current?.srcObject) {
      const ok = await startPreview();
      if (!ok) return;
    }
    // 3 秒倒计时，方便出镜者就位；录制期间相机与麦克风同时工作。
    let remaining = 3;
    setCountdown(remaining);
    setPhaseSafe("countdown");
    countdownTimerRef.current = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        if (countdownTimerRef.current !== null) {
          window.clearInterval(countdownTimerRef.current);
          countdownTimerRef.current = null;
        }
        setCountdown(null);
        void beginRecording();
      } else {
        setCountdown(remaining);
      }
    }, 1000);
  }, [beginRecording, phase, setPhaseSafe, startPreview]);

  const handleStop = useCallback(() => {
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }, []);

  const togglePreview = useCallback(async () => {
    if (hasCamera) {
      if (phaseRef.current === "preview") {
        stopPreview();
        setPhaseSafe("idle");
      }
      return;
    }
    await startPreview();
  }, [hasCamera, setPhaseSafe, startPreview, stopPreview]);

  useEffect(() => {
    if (phase !== "recording") return;
    const timer = window.setInterval(() => setElapsed(Date.now() - startedAtRef.current), 200);
    return () => window.clearInterval(timer);
  }, [phase]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) renderAvatarIdle(ctx, canvas.width, canvas.height, styleRef.current);
  }, [styleId]);

  useEffect(() => {
    return () => {
      unmountedRef.current = true;
      if (countdownTimerRef.current !== null) window.clearInterval(countdownTimerRef.current);
      if (stopTimerRef.current !== null) window.clearTimeout(stopTimerRef.current);
      if (recorderRef.current?.state !== "inactive") recorderRef.current?.stop();
      stopMicrophone();
      stopPreview();
    };
  }, [stopMicrophone, stopPreview]);

  return (
    <div className="space-y-3">
      <Card variant="muted" padding={3} className="flex items-start justify-between gap-2 border border-border bg-bg-1">
        <div className="min-w-0">
          <Text type="supporting" weight="bold" className="block text-[12px] text-fg">
            真人口播 · 卡通分身
          </Text>
          <Text type="supporting" color="secondary" className="block text-[11px] leading-relaxed">
            摄像头只在本机读取表情与头部姿态；成片里出现的是卡通主播，口型跟随声音，表情跟随你的脸。
          </Text>
        </div>
        <span className={`shrink-0 font-mono text-sm ${phase === "recording" ? "text-status-error" : "text-fg-2"}`}>
          {formatElapsed(elapsed)}
        </span>
      </Card>

      <div className="relative overflow-hidden rounded-xl border border-border bg-black">
        <canvas
          ref={canvasRef}
          width={AVATAR_WIDTH}
          height={AVATAR_HEIGHT}
          className="block aspect-video w-full"
          aria-label="卡通主播预览"
        />
        {!hasCamera && phase === "idle" ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-0.5 bg-gradient-to-t from-black/75 via-black/25 to-transparent px-3 pb-3 pt-10 text-center">
            <span className="flex items-center gap-1 text-[11px] font-medium text-white/90">
              <Camera size={13} aria-hidden />
              开启镜头后，表情与口型会跟随你
            </span>
            <span className="text-[10px] text-white/55">画面不上传，只在本机合成</span>
          </div>
        ) : null}
        {countdown !== null ? (
          <div className="absolute inset-0 grid place-items-center bg-black/45 text-5xl font-semibold text-white" role="status" aria-live="assertive">
            {countdown}
          </div>
        ) : null}
        {phase === "recording" ? (
          <div className="absolute left-2 top-2 flex items-center gap-1 rounded-full bg-black/55 px-2 py-1 text-[10px] font-medium text-white">
            <Circle size={7} className="fill-status-error text-status-error" aria-hidden />
            录制中
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {AVATAR_STYLES.map((entry) => (
          <Button
            key={entry.id}
            label={entry.label}
            size="sm"
            variant={entry.id === styleId ? "primary" : "secondary"}
            isDisabled={phase === "recording" || phase === "saving"}
            onClick={() => setStyleId(entry.id)}
          />
        ))}
      </div>

      {trackingNote ? (
        <Text type="supporting" color="secondary" className="block text-[11px]">
          {trackingNote}
        </Text>
      ) : null}

      {error ? (
        <Card variant="muted" padding={2} className="flex items-start gap-2 border border-status-error/30 bg-status-error/10">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-status-error" aria-hidden />
          <Text type="supporting" className="text-[11px] text-status-error">{error}</Text>
        </Card>
      ) : null}

      <div className="flex gap-2">
        {phase === "recording" ? (
          <Button
            label="停止并加入时间轴"
            icon={<Square size={13} aria-hidden />}
            variant="primary"
            size="md"
            onClick={handleStop}
            className="flex-1 justify-center"
          />
        ) : (
          <Button
            label={phase === "saving" ? "正在加入时间轴…" : phase === "countdown" ? "准备录制…" : "录制数字人口播"}
            icon={<Mic size={14} aria-hidden />}
            variant="primary"
            size="md"
            isDisabled={phase === "saving" || phase === "countdown"}
            onClick={() => { void handleRecord(); }}
            className="flex-1 justify-center"
          />
        )}
        <Button
          label={hasCamera ? "关闭镜头" : "预览分身"}
          variant="secondary"
          size="md"
          isDisabled={phase === "recording" || phase === "saving" || phase === "countdown"}
          onClick={() => { void togglePreview(); }}
        />
      </div>

      <video ref={videoRef} className="hidden" playsInline muted aria-hidden />
      <Text type="supporting" color="secondary" className="block text-[11px] leading-relaxed">
        录完会作为视频片段放到「数字主播」轨道，可继续在时间线上裁剪、改时长，或直接让 AI 编辑替换画面。
      </Text>
    </div>
  );
};

export default AvatarPresenterPanel;
