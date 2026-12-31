/**
 * CMX3600 EDL 导出器（OpenFilm P1 借鉴：与专业 NLE 互导）。
 *
 * 本文件刻意保持**零依赖**（不 import 任何模块）：server 以 vendored 字节一致
 * 副本方式共享（见 apps/server/src/projects/edl.sync.test.ts，与 project-document
 * 同一先例），core 侧的类型通过结构性兼容传入。改动必须先改本文件再同步副本。
 *
 * 产出视频-only 的单轨 conform，可被 DaVinci Resolve / Final Cut / Premiere 导入，
 * 用于把本仓库时间线交给下游工具精修（回批调色、音频混音、成片验收）。
 *
 * 约定（与 docs/openfilm-borrow-todo.md 一致）：
 * - 源时间码基 01:00:00:00（广播惯例，避免 0 小时与磁带零点冲突）；记录时间码基 00:00:00:00。
 * - 匀速变速：sourceOut = inPoint + recordSpan * speed；reversed / speedKeyframes /
 *   freezeFrames 无法用 CMX3600 表达，导出为正向并记入 issues。
 * - crossfade / dipToBlack / dipToWhite → D（dissolve），采用头化 dissolve：本片段的
 *   D 事件占据记录区间 [recStart - T, recStart]（源取本片段开头 T*speed 秒），
 *   前一事件的 recordOut 相应截到 recStart - T；其余转场降级为 C + issue。
 * - 重叠片段：当前事件 recordOut 截到下一片段的 startTime（CMX3600 不支持叠画记录）。
 * - 事件号 %03d，超过 999 转为 %04d。
 * - 只导出第一条未隐藏、含片段的视频轨（可用 trackId 显式指定）；音频轨不导出。
 */

/** 结构性最小类型：与 core 的 Project/Track/Clip/Transition 结构兼容（只读子集）。 */
export interface EdlMediaRef {
  readonly id: string;
  readonly name?: string;
  readonly sourceFile?: { readonly name?: string };
}

export interface EdlTransitionRef {
  readonly id: string;
  readonly clipAId: string;
  readonly clipBId?: string;
  readonly type: string;
  readonly duration: number;
}

export interface EdlClipRef {
  readonly id: string;
  readonly mediaId: string;
  readonly startTime: number;
  readonly duration: number;
  readonly inPoint: number;
  readonly speed?: number;
  readonly reversed?: boolean;
  readonly speedKeyframes?: readonly unknown[];
  readonly freezeFrames?: readonly unknown[];
}

export interface EdlTrackRef {
  readonly id: string;
  readonly type: string;
  readonly hidden: boolean;
  readonly clips: readonly EdlClipRef[];
  readonly transitions: readonly EdlTransitionRef[];
}

export interface EdlProjectRef {
  readonly name?: string;
  readonly settings?: { readonly frameRate?: number };
  readonly mediaLibrary: { readonly items: readonly EdlMediaRef[] };
  readonly timeline: { readonly tracks: readonly EdlTrackRef[] };
}

export interface EdlExportIssue {
  readonly trackId?: string;
  readonly clipId?: string;
  readonly transitionId?: string;
  readonly code: string;
  readonly message: string;
}

export interface EdlExportResult {
  /** CMX3600 EDL 文本（UTF-8，\n 换行）。 */
  readonly edl: string;
  /** 事件块数（每个 C/D 计一次）。 */
  readonly events: number;
  readonly issues: EdlExportIssue[];
}

export interface EdlExportOptions {
  /** 显式指定导出轨道；缺省取第一条未隐藏且含片段的视频轨。 */
  trackId?: string;
}

const DISSOLVE_TYPES = new Set(["crossfade", "dipToBlack", "dipToWhite"]);
const DEFAULT_FPS = 24;
/** 源时间码基：01:00:00:00（广播惯例）。 */
const SOURCE_TC_BASE_SECONDS = 3600;

/** 1..999 → "001"；≥1000 → 4 位。 */
export function formatEdlEventNumber(event: number): string {
  const width = event <= 999 ? 3 : 4;
  return String(event).padStart(width, "0");
}

/** 秒 → HH:MM:SS:FF。fps 取整为每 TC 秒帧数（23.976 之类的分数帧率按 24 处理）。 */
export function formatEdlTimecode(seconds: number, fps: number): string {
  const framesPerSecond = Math.max(1, Math.round(fps));
  const totalFrames = Math.max(0, Math.round(seconds * framesPerSecond));
  const frame = totalFrames % framesPerSecond;
  const totalSeconds = Math.floor(totalFrames / framesPerSecond);
  if (totalSeconds >= 24 * 3600) {
    // 超过 24h 的源按广播惯例钳制到最大合法时间码。
    return `23:59:59:${String(framesPerSecond - 1).padStart(2, "0")}`;
  }
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  return [hh, mm, ss, frame].map((part) => String(part).padStart(2, "0")).join(":");
}

/** CMX3600 reel 名：≤8 字符、大写、仅 [A-Z0-9_.-]，空值回退 AX。 */
export function formatEdlReel(name: string | undefined): string {
  const reel = (name ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9_.-]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 8);
  return reel || "AX";
}

function secondsToFrames(seconds: number, fps: number): number {
  return Math.max(0, Math.round(seconds * Math.max(1, Math.round(fps))));
}

interface ClipEvent {
  readonly clip: EdlClipRef;
  /** 片段在时间线上的记录入点（= startTime）。 */
  readonly recStart: number;
  /** 记录出点；被重叠/头化 dissolve 截断后可能小于 startTime + duration。 */
  recEnd: number;
  /** 头化 dissolve 时长（秒），>0 表示本片段前有 D 事件。 */
  readonly dissolveIn: number;
  readonly dissolveTransition?: EdlTransitionRef;
  readonly speed: number;
}

function pickTrack(project: EdlProjectRef, options?: EdlExportOptions): EdlTrackRef | undefined {
  const tracks = project.timeline.tracks;
  if (options?.trackId) return tracks.find((track) => track.id === options.trackId);
  return tracks.find(
    (track) =>
      (track.type === "video" || track.type === "image") && !track.hidden && track.clips.length > 0,
  );
}

function findMedia(project: EdlProjectRef, mediaId: string): EdlMediaRef | undefined {
  return project.mediaLibrary.items.find((item) => item.id === mediaId);
}

function clipName(project: EdlProjectRef, clip: EdlClipRef): string {
  const media = findMedia(project, clip.mediaId);
  return media?.name || clip.id;
}

function clipReel(project: EdlProjectRef, clip: EdlClipRef): string {
  const media = findMedia(project, clip.mediaId);
  return formatEdlReel(media?.sourceFile?.name || media?.name || undefined);
}

/** 解析片段序列：按 startTime 排序、截断重叠、解析头化 dissolve 与速度。 */
function planClipEvents(track: EdlTrackRef, fps: number, issues: EdlExportIssue[]): ClipEvent[] {
  const clips = [...track.clips].sort((a, b) => a.startTime - b.startTime);
  const incomingDissolve = new Map<string, { duration: number; transition: EdlTransitionRef }>();
  for (const transition of track.transitions) {
    if (!transition.clipBId) {
      issues.push({
        trackId: track.id,
        transitionId: transition.id,
        code: "transition-no-target",
        message: `转场 ${transition.id}（${transition.type}）缺少 clipBId，无法定位边界，EDL 忽略`,
      });
      continue;
    }
    if (!DISSOLVE_TYPES.has(transition.type)) {
      issues.push({
        trackId: track.id,
        transitionId: transition.id,
        code: "transition-downgraded",
        message: `转场 ${transition.id}（${transition.type}）在 CMX3600 无对应类型，降级为硬切`,
      });
      continue;
    }
    if (incomingDissolve.has(transition.clipBId)) {
      issues.push({
        trackId: track.id,
        transitionId: transition.id,
        code: "transition-duplicate",
        message: `片段 ${transition.clipBId} 已有入点转场，忽略重复的 ${transition.id}`,
      });
      continue;
    }
    incomingDissolve.set(transition.clipBId, { duration: Math.max(0, transition.duration), transition });
  }

  const events: ClipEvent[] = [];
  clips.forEach((clip, index) => {
    let speed = clip.speed ?? 1;
    if (!Number.isFinite(speed) || speed <= 0) {
      issues.push({
        trackId: track.id,
        clipId: clip.id,
        code: "speed-invalid",
        message: `片段 ${clip.id} 的 speed=${clip.speed} 非法，按 1.0 导出`,
      });
      speed = 1;
    }
    if (clip.reversed) {
      issues.push({
        trackId: track.id,
        clipId: clip.id,
        code: "reversed-unsupported",
        message: `片段 ${clip.id} 为倒放，CMX3600 不支持，按正向导出`,
      });
    }
    if ((clip.speedKeyframes?.length ?? 0) > 0) {
      issues.push({
        trackId: track.id,
        clipId: clip.id,
        code: "speed-keyframes-unsupported",
        message: `片段 ${clip.id} 含变速曲线，EDL 只导出匀速近似`,
      });
    }
    if ((clip.freezeFrames?.length ?? 0) > 0) {
      issues.push({
        trackId: track.id,
        clipId: clip.id,
        code: "freeze-frames-unsupported",
        message: `片段 ${clip.id} 含冻结帧，EDL 无法表达冻结段落`,
      });
    }

    const next = clips[index + 1];
    let recEnd = clip.startTime + clip.duration;
    if (next && next.startTime < recEnd) {
      const overlap = recEnd - next.startTime;
      recEnd = next.startTime;
      issues.push({
        trackId: track.id,
        clipId: clip.id,
        code: "record-overlap-clipped",
        message: `片段 ${clip.id} 与 ${next.id} 在记录时间上重叠 ${overlap.toFixed(3)}s，recordOut 截到 ${next.startTime.toFixed(3)}s`,
      });
    }

    let dissolveIn = 0;
    let dissolveTransition: EdlTransitionRef | undefined;
    const dissolve = incomingDissolve.get(clip.id);
    if (dissolve) {
      if (index === 0) {
        issues.push({
          trackId: track.id,
          clipId: clip.id,
          transitionId: dissolve.transition.id,
          code: "dissolve-on-first-clip",
          message: `片段 ${clip.id} 是轨道首个片段，入点 dissolve 无前一事件可截断，降级为硬切`,
        });
      } else {
        dissolveIn = Math.min(dissolve.duration, clip.duration);
        if (secondsToFrames(dissolveIn, fps) < 1) {
          issues.push({
            trackId: track.id,
            clipId: clip.id,
            transitionId: dissolve.transition.id,
            code: "dissolve-too-short",
            message: `片段 ${clip.id} 的 dissolve ${dissolve.duration}s 不足 1 帧，降级为硬切`,
          });
          dissolveIn = 0;
        } else {
          dissolveTransition = dissolve.transition;
          // 头化 dissolve：前一事件的记录区间让出 [recStart - T, recStart]。
          const previous = events[events.length - 1];
          const trimmed = Math.min(previous.recEnd, clip.startTime - dissolveIn);
          if (trimmed < previous.recEnd) {
            previous.recEnd = trimmed;
          }
        }
      }
    }

    events.push({ clip, recStart: clip.startTime, recEnd, dissolveIn, dissolveTransition, speed });
  });
  return events;
}

function formatEventLines(
  eventNumber: number,
  reel: string,
  transition: "C" | "D",
  dissolveFrames: number,
  srcIn: string,
  srcOut: string,
  recIn: string,
  recOut: string,
): string {
  const number = formatEdlEventNumber(eventNumber);
  const reelColumn = reel.padEnd(8, " ");
  const transitionColumn = transition === "D"
    ? `D    ${String(dissolveFrames).padStart(3, "0")}  `
    : "C        ";
  return `${number}  ${reelColumn} V     ${transitionColumn} ${srcIn} ${srcOut} ${recIn} ${recOut}`;
}

/** 导出 project 为 CMX3600 EDL 文本。 */
export function exportProjectToEdl(project: EdlProjectRef, options?: EdlExportOptions): EdlExportResult {
  const issues: EdlExportIssue[] = [];
  const fps = project.settings?.frameRate ?? DEFAULT_FPS;
  const track = pickTrack(project, options);
  const headerLines = [
    `TITLE: ${(project.name ?? "OpenReel Project").replace(/\r?\n/g, " ")}`,
    "FCM: NON-DROP FRAME",
    "* NOTE: VIDEO-ONLY CONFORM (AUDIO NOT INCLUDED)",
    "",
  ];

  if (!track) {
    issues.push({
      code: "no-video-track",
      message: "未找到含片段的视频轨，EDL 仅含头信息",
    });
    return { edl: headerLines.join("\n"), events: 0, issues };
  }

  const events = planClipEvents(track, fps, issues);
  const lines: string[] = [];
  let eventNumber = 1;

  events.forEach((event, index) => {
    const { clip } = event;
    if (event.recEnd <= event.recStart) {
      issues.push({
        trackId: track.id,
        clipId: clip.id,
        code: "empty-record-range",
        message: `片段 ${clip.id} 记录区间为空（被重叠或 dissolve 完全吃掉），跳过`,
      });
      return;
    }
    const reel = clipReel(project, clip);
    const name = clipName(project, clip);
    const recordSpan = event.recEnd - event.recStart;

    if (event.dissolveIn > 0) {
      const dissolveFrames = secondsToFrames(event.dissolveIn, fps);
      const previousClip = events[index - 1].clip;
      lines.push(
        formatEventLines(
          eventNumber,
          reel,
          "D",
          dissolveFrames,
          formatEdlTimecode(SOURCE_TC_BASE_SECONDS + clip.inPoint, fps),
          formatEdlTimecode(SOURCE_TC_BASE_SECONDS + clip.inPoint + event.dissolveIn * event.speed, fps),
          formatEdlTimecode(event.recStart - event.dissolveIn, fps),
          formatEdlTimecode(event.recStart, fps),
        ),
      );
      lines.push(`* FROM CLIP NAME: ${clipName(project, previousClip)}`);
      lines.push(`* TO CLIP NAME: ${name}`);
      lines.push(`* SOURCE FILE: ${reel}`);
      lines.push("");
      eventNumber += 1;
    }

    const srcIn = clip.inPoint + event.dissolveIn * event.speed;
    lines.push(
      formatEventLines(
        eventNumber,
        reel,
        "C",
        0,
        formatEdlTimecode(SOURCE_TC_BASE_SECONDS + srcIn, fps),
        formatEdlTimecode(SOURCE_TC_BASE_SECONDS + srcIn + recordSpan * event.speed, fps),
        formatEdlTimecode(event.recStart, fps),
        formatEdlTimecode(event.recEnd, fps),
      ),
    );
    lines.push(`* FROM CLIP NAME: ${name}`);
    lines.push(`* SOURCE FILE: ${reel}`);
    lines.push("");
    eventNumber += 1;
  });

  const body = lines.length ? `${lines.join("\n").replace(/\n+$/, "")}\n` : "";
  return { edl: headerLines.join("\n") + body, events: eventNumber - 1, issues };
}

/** 导出文件名约定：清洗项目名，小写化交给调用方（EDL 本身不区分大小写）。 */
export function edlFileName(projectName: string): string {
  const stem = projectName.trim().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "") || "project";
  return `${stem}.edl`;
}
