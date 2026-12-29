import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import { ChevronDown, Film, Loader2, RefreshCw, Search, Sparkles, Trash2, Wand2 } from "@/icons/lucide-compat";

import { uploadSourceFile } from "../../../services/server-ai/agents";
import { toast } from "../../../stores/notification-store";
import {
  analyzeReference,
  deleteReferenceAnalysis,
  listReferenceAnalyses,
  remixReferenceJob,
  remixReferencePlan,
  type ReferenceAnalysis,
  type RemixPlanWithFidelity,
} from "../../../services/server-ai/reference";
import type { VideogenScenePlan } from "@openreel/plugin-sdk";

import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { apiRequest, resolveServerUrl } from "../../../services/server-ai/api";
import { RenderJobChip } from "./RenderJobChip";
import { useProjectStore } from "../../../stores/project-store";

const inputClass =
  "w-full rounded-md border border-border bg-bg-1 px-2 py-1.5 text-[11px] text-fg outline-none placeholder:text-fg-muted focus:border-accent/60";
const primaryButton =
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-accent px-2.5 py-1.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50";
const ghostButton =
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-bg-1 px-2.5 py-1.5 text-[11px] text-fg-2 transition-colors hover:text-fg disabled:opacity-50";

function referenceMediaUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const marker = "/uploads/reference/";
  const markerIndex = raw.lastIndexOf(marker);
  if (markerIndex < 0) return undefined;
  const relative = raw.slice(markerIndex + 1);
  if (!/^uploads\/reference\/[A-Za-z0-9._/-]+$/.test(relative) || relative.split("/").includes("..")) return undefined;
  return resolveServerUrl(`/api/files/${relative.split("/").map(encodeURIComponent).join("/")}`);
}

function isLocalAbsolutePath(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (/^[a-zA-Z]:[\\/]/.test(v)) return true; // Windows absolute path
  return v.startsWith("/") && !v.startsWith("/api/");
}

function validateReferenceVideoPathInput(value: string): { ok: true; normalized: string } | { ok: false; message: string; confirm?: string } {
  const normalized = value.trim();
  if (!normalized) return { ok: true, normalized: "" };
  if (normalized.includes("..")) {
    return { ok: false, message: "参考视频路径包含“..”，请使用已上传素材路径（/api/files/...）或可访问的 http(s) URL。" };
  }
  if (/^https?:\/\//i.test(normalized) || normalized.startsWith("/api/files/")) {
    return { ok: true, normalized };
  }
  if (isLocalAbsolutePath(normalized)) {
    return {
      ok: false,
      message: "检测到本机绝对路径，普通浏览器/服务器环境可能无法访问。",
      confirm: `你填写的是本机路径：\n${normalized}\n\n服务端可能无法访问该路径。建议改用已上传素材路径（/api/files/...）。仍要继续吗？`,
    };
  }
  return {
    ok: false,
    message: "参考视频路径格式不明确。请使用 /api/files/... 或 http(s) URL；不建议手填本机路径。",
    confirm: `参考视频路径格式不明确：\n${normalized}\n\n建议改用已上传素材路径（/api/files/...）。仍要继续吗？`,
  };
}

/**
 * 爆款复刻（原「参考拆解」）：粘贴爆款文案或填参考片路径 → 拆解钩子/节奏/运镜/
 * 声音/留存/复刻公式入库 → 检索爆款库 → 以新主题复刻出可渲染的分镜计划并直接排队。
 */
export function ReferenceLibraryPanel(): JSX.Element {
  const projectId = useProjectStore((state) => state.hasOpenProject ? state.project.id : undefined);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<ReferenceAnalysis[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<ReferenceAnalysis | null>(null);

  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [videoPath, setVideoPath] = useState("");
  const [videoPathName, setVideoPathName] = useState("");
  const [videoPathCheck, setVideoPathCheck] = useState<string | null>(null);
  const [checkingVideoPath, setCheckingVideoPath] = useState(false);
  const [videoMeta, setVideoMeta] = useState<{ durationSec?: number; width?: number; height?: number } | null>(null);
  const [tags, setTags] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [uploadsOpen, setUploadsOpen] = useState(false);
  const [uploadsLoading, setUploadsLoading] = useState(false);
  const [uploadsQuery, setUploadsQuery] = useState("");
  const [uploadedVideos, setUploadedVideos] = useState<Array<{ id: string; filename: string; url: string; createdAt?: string }>>([]);
  const videoFileRef = useRef<HTMLInputElement>(null);

  const [topic, setTopic] = useState("");
  const [remixing, setRemixing] = useState(false);
  const [plan, setPlan] = useState<RemixPlanWithFidelity | null>(null);
  const [planOwnerId, setPlanOwnerId] = useState<string | null>(null);
  const [queueing, setQueueing] = useState(false);
  const [remixJobId, setRemixJobId] = useState<string | null>(null);
  const remixJob = useVideogenJobsStore((s) => (remixJobId ? s.jobs[remixJobId] : undefined));
  const startJob = useVideogenJobsStore((s) => s.startJob);
  const [editingPlan, setEditingPlan] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const analyzeAbortRef = useRef<{ aborted: boolean } | null>(null);
  const remixAbortRef = useRef<{ aborted: boolean } | null>(null);
  const [busyElapsedSec, setBusyElapsedSec] = useState(0);
  const busy = analyzing || remixing;
  useEffect(() => {
    if (!busy) { setBusyElapsedSec(0); return; }
    const started = Date.now();
    const t = window.setInterval(() => setBusyElapsedSec(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(t);
  }, [busy]);

  const reload = useCallback(async (q?: string) => {
    setLoading(true);
    try {
      setItems(await listReferenceAnalyses(q, projectId));
    } catch (error) {
      toast.error("爆款复刻库加载失败", error instanceof Error ? error.message : "无法连接服务器");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!selected) return;
    try {
      const saved = window.localStorage.getItem(`openreel:remix-plan:${selected.id}`);
      if (saved) {
        const parsed = JSON.parse(saved) as RemixPlanWithFidelity;
        if (Array.isArray(parsed.scenes) && parsed.scenes.length) {
          setPlanOwnerId(selected.id);
          setPlan(parsed);
        }
      }
    } catch { /* malformed or unavailable local storage: keep server-backed state */ }
  }, [selected?.id]);

  useEffect(() => {
    if (!selected || !plan || planOwnerId !== selected.id) return;
    try {
      window.localStorage.setItem(`openreel:remix-plan:${selected.id}`, JSON.stringify(plan));
    } catch { /* storage is optional; edits remain in component state */ }
  }, [selected?.id, plan, planOwnerId]);

  const editScene = (index: number, patch: Partial<VideogenScenePlan>): void => {
    setPlan((current) => {
      if (!current) return current;
      const scenes = current.scenes.map((scene) => scene.index === index ? { ...scene, ...patch } : scene);
      return {
        ...current,
        fidelity: undefined,
        scenes,
        estimatedDurationSec: scenes.reduce((sum, scene) => sum + scene.durationSec, 0),
      };
    });
  };

  const loadUploadedVideos = useCallback(async (): Promise<void> => {
    setUploadsLoading(true);
    try {
      const rows = await apiRequest<Array<{ id?: string; filename?: string; kind?: string; url?: string; createdAt?: string }>>("/uploads");
      const videos = (Array.isArray(rows) ? rows : [])
        .filter((row) => {
          const name = `${row.filename ?? ""} ${row.url ?? ""}`.toLowerCase();
          return /\.(mp4|mov|m4v|webm|mkv|avi)(\?|$)/.test(name) || row.kind === "media" || row.kind === "video";
        })
        .map((row) => ({
          id: String(row.id ?? row.url ?? row.filename ?? Math.random()),
          filename: String(row.filename ?? row.url ?? "未命名视频"),
          url: String(row.url ?? ""),
          createdAt: row.createdAt,
        }))
        .filter((row) => row.url.startsWith("/api/files/") || /^https?:\/\//i.test(row.url))
        .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
      setUploadedVideos(videos.slice(0, 30));
      setUploadsOpen(true);
      if (videos.length === 0) toast.info("未找到已上传视频素材，可先上传。");
    } catch (e) {
      toast.error(`加载已上传素材失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setUploadsLoading(false);
    }
  }, []);

  const pickReferenceVideo = useCallback(async (file: File | null): Promise<void> => {
    if (!file) return;
    if (!file.type.startsWith("video/")) {
      toast.warning("请选择视频文件（mp4/mov/webm 等）。");
      return;
    }
    setUploadingVideo(true);
    setVideoPathCheck(null);
    setVideoMeta(null);
    try {
      const uploaded = await uploadSourceFile(file);
      if (!uploaded?.url) throw new Error("上传成功但未返回可用路径");
      setVideoPath(uploaded.url);
      setVideoPathName(uploaded.filename || file.name || "已上传视频");
      toast.success(`参考视频已上传：${uploaded.filename || "已保存"}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "参考视频上传失败");
    } finally {
      setUploadingVideo(false);
      if (videoFileRef.current) videoFileRef.current.value = "";
    }
  }, []);

  const clearReferenceVideo = useCallback((): void => {
    setVideoPath("");
    setVideoPathName("");
    setVideoPathCheck(null);
    setVideoMeta(null);
    if (videoFileRef.current) videoFileRef.current.value = "";
  }, []);

  const checkReferenceVideo = useCallback(async (): Promise<void> => {
    const raw = videoPath.trim();
    if (!raw) { setVideoPathCheck("未填写参考视频路径。"); return; }
    if (raw.includes("..")) {
      setVideoPathCheck("路径包含“..”，不安全。请使用 /api/files/... 或 http(s) URL。");
      return;
    }
    if (isLocalAbsolutePath(raw)) {
      setVideoPathCheck("本机路径无法由浏览器直接校验可访问性；请上传到项目素材后再使用。");
      return;
    }
    if (!/^https?:\/\//i.test(raw) && !raw.startsWith("/api/files/")) {
      setVideoPathCheck("路径格式不明确，无法检查。请使用 /api/files/... 或 http(s) URL。");
      return;
    }
    setCheckingVideoPath(true);
    setVideoPathCheck(null);
    try {
      // Server-managed files: use server-side probe (avoids CORS false negatives).
      if (raw.startsWith("/api/files/")) {
        const probe = await apiRequest<{
          ok: boolean;
          exists: boolean;
          byteSize?: number;
          ext?: string;
          message?: string;
        }>(`/uploads/check?path=${encodeURIComponent(raw)}`);
        if (probe.ok && probe.exists) {
          const size = typeof probe.byteSize === "number"
            ? `，${probe.byteSize >= 1024 * 1024 ? `${(probe.byteSize / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(probe.byteSize / 1024))} KB`}`
            : "";
          const ext = probe.ext ? `，${probe.ext}` : "";
          setVideoPathCheck(`服务端可访问${ext}${size}。`);
        } else {
          setVideoPathCheck(probe.message || "服务端检查未通过（文件不存在或不可访问）。");
        }
        return;
      }
      const url = raw;
      let res = await fetch(url, { method: "HEAD" });
      if (!res.ok && res.status !== 206) {
        res = await fetch(url, { method: "GET", headers: { Range: "bytes=0-0" } });
      }
      if (res.ok || res.status === 206) {
        setVideoPathCheck("可访问（URL 已响应）。");
      } else {
        setVideoPathCheck(`不可访问（HTTP ${res.status}）。请确认路径或重新上传。`);
      }
    } catch (error) {
      setVideoPathCheck(`检查失败：${error instanceof Error ? error.message : String(error)}（跨域 URL 可能被浏览器拦截）`);
    } finally {
      setCheckingVideoPath(false);
    }
  }, [videoPath]);

  const handleAnalyze = async (): Promise<void> => {
    if (analyzing) { if (analyzeAbortRef.current) analyzeAbortRef.current.aborted = true; setAnalyzing(false); toast.info("已停止等待", "已停止本地等待；服务端若仍在处理，结果可能稍后出现。输入已保留。"); return; }
    if (!text.trim() && !videoPath.trim()) {
      toast.warning("缺少参考内容", "请粘贴文案/转写（推荐）；如需关联视频，请填写已上传素材路径。");
      return;
    }
    const videoPathCheck = validateReferenceVideoPathInput(videoPath);
    if (!videoPathCheck.ok) {
      if (!videoPathCheck.confirm || !window.confirm(videoPathCheck.confirm)) {
        toast.warning("参考视频路径需确认", videoPathCheck.message);
        return;
      }
    }
    const normalizedVideoPath = videoPath.trim();
    const ticket = { aborted: false }; analyzeAbortRef.current = ticket;
    setAnalyzing(true);
    try {
      const analysis = await analyzeReference({
        projectId,
        title: title.trim() || undefined,
        text: text.trim() || undefined,
        videoPath: normalizedVideoPath || undefined,
        tags: tags.split(/[,，\s]+/).map((tag) => tag.trim()).filter(Boolean),
      });
      if (ticket.aborted) return;
      setItems((prev) => [analysis, ...prev]);
      setSelected(analysis);
      setTitle("");
      setText("");
      setVideoPath("");
      setTags("");
      toast.success("爆款复刻拆解已入库", `${analysis.rhythm.length} 拍 · ${analysis.pacing} 节奏`);
    } catch (error) {
      if (ticket.aborted) return;
      toast.error("爆款复刻拆解失败", error instanceof Error ? error.message : "未知错误");
    } finally {
      if (analyzeAbortRef.current === ticket) { analyzeAbortRef.current = null; setAnalyzing(false); }
    }
  };

  const handleDelete = async (id: string): Promise<void> => {
    if (deletingId) return;
    const target = items.find((item) => item.id === id);
    const label = target?.title?.trim() || "这条爆款复刻记录";
    if (typeof window !== "undefined" && !window.confirm(`确认删除「${label}」？删除后无法恢复。`)) return;
    setDeletingId(id);
    try {
      await deleteReferenceAnalysis(id, projectId);
      setItems((prev) => prev.filter((item) => item.id !== id));
      if (selected?.id === id) setSelected(null);
      toast.success("已删除", "爆款复刻记录已删除。");
    } catch (error) {
      toast.error("删除失败", error instanceof Error ? error.message : "未知错误");
    } finally {
      setDeletingId(null);
    }
  };

  const handleRemixPlan = async (): Promise<void> => {
    if (remixing) { if (remixAbortRef.current) remixAbortRef.current.aborted = true; setRemixing(false); toast.info("已停止等待", "已停止本地等待；服务端若仍在处理，结果可能稍后出现。输入已保留。"); return; }
    if (!selected || !topic.trim()) {
      toast.warning("缺少主题", "先选一条爆款复刻记录并填写新主题。");
      return;
    }
    const ticket = { aborted: false }; remixAbortRef.current = ticket;
    setRemixing(true);
    try {
      const next = await remixReferencePlan({ projectId, analysisId: selected.id, topic: topic.trim() });
      if (ticket.aborted) return;
      setPlanOwnerId(selected.id);
      setPlan((current) => {
        if (!current) return next;
        const locked = new Map(current.scenes.filter((scene) => scene.locked).map((scene) => [scene.index, scene]));
        const scenes = next.scenes.map((scene) => locked.get(scene.index) ?? scene);
        return {
          ...next,
          fidelity: locked.size ? undefined : next.fidelity,
          scenes,
          estimatedDurationSec: scenes.reduce((sum, scene) => sum + scene.durationSec, 0),
        };
      });
    } catch (error) {
      if (ticket.aborted) return;
      toast.error("复刻失败", error instanceof Error ? error.message : "未知错误");
    } finally {
      if (remixAbortRef.current === ticket) { remixAbortRef.current = null; setRemixing(false); }
    }
  };

  const handleRemixJob = async (): Promise<void> => {
    if (!selected || !topic.trim() || queueing || remixing) return;
    const confirmed = window.confirm(`将按当前参考与主题提交生成任务（主题：${topic.trim()}）。会创建新的服务端任务，是否继续？`);
    if (!confirmed) return;
    setQueueing(true);
    try {
      const job = plan
        ? await startJob(plan)
        : (await remixReferenceJob({ projectId, analysisId: selected.id, topic: topic.trim() })).job;
      setRemixJobId(job.id);
      toast.success("已创建成片任务", `任务 ${job.id.slice(0, 8)} 已排队，可在任务中心查看进度/取消/重试（以实际支持为准）。`);
    } catch (error) {
      toast.error("创建任务失败", error instanceof Error ? error.message : "未知错误");
    } finally {
      setQueueing(false);
    }
  };

  const videoPathTrimmed = videoPath.trim();
  const videoPathWarning = !videoPathTrimmed
    ? null
    : videoPathTrimmed.includes("..")
      ? "路径包含“..”，请使用已上传素材路径。"
      : isLocalAbsolutePath(videoPathTrimmed)
        ? "检测到本机绝对路径：服务端可能无法访问，建议改用 /api/files/... 已上传素材路径。"
        : (/^https?:\/\//i.test(videoPathTrimmed) || videoPathTrimmed.startsWith("/api/files/"))
          ? null
          : "路径格式不明确，建议使用 /api/files/... 或 http(s) URL。";
  const videoPathPreviewUrl = videoPathTrimmed.startsWith("/api/files/")
    ? resolveServerUrl(videoPathTrimmed)
    : (/^https?:\/\//i.test(videoPathTrimmed) ? videoPathTrimmed : null);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-border/70 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-fg-muted" aria-hidden />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") void reload(query); }}
              placeholder="搜索标题 / 标签 / 摘要"
              className={`${inputClass} pl-7`}
            />
          </div>
          <button type="button" className={ghostButton} onClick={() => void reload(query)} disabled={loading} title="刷新">
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} aria-hidden />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        <section className="mb-3 rounded-lg border border-border bg-bg-2/50 p-2.5">
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-fg">
            <Film size={12} aria-hidden /> 新建爆款复刻拆解
          </div>
          <p className="mb-1.5 text-[10px] leading-relaxed text-fg-muted">
            拆解维度：开头钩子 · 叙事结构 · 镜头节奏 · 运镜与画面 · 声音/字幕 · 留存设计 · CTA · 复刻公式。
          </p>
          <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="标题（可选）" className={`${inputClass} mb-1.5`} />
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={3}
            placeholder="粘贴爆款文案 / 字幕 / 转写文本（推荐）…"
            className={`${inputClass} mb-1.5 resize-y leading-relaxed`}
          />
          <div className="mb-1.5 flex items-center gap-1.5">
            <input
              value={videoPath}
              onChange={(event) => { setVideoPath(event.target.value); setVideoPathName(""); setVideoPathCheck(null); setVideoMeta(null); }}
              placeholder="高级：已上传素材路径（/api/files/...）；不建议手填本机路径"
              className={`${inputClass} ${videoPathWarning ? "" : ""}`}
              title="推荐先粘贴文案/转写；如需关联视频，请使用已上传素材路径。手填本机绝对路径可能不可访问。"
            />
            <input
              ref={videoFileRef}
              type="file"
              accept="video/*"
              className="hidden"
              onChange={(event) => void pickReferenceVideo(event.target.files?.[0] ?? null)}
            />
            <button
              type="button"
              className={ghostButton}
              disabled={uploadingVideo || analyzing}
              onClick={() => videoFileRef.current?.click()}
              title="上传视频到项目素材并自动填入路径（推荐）"
            >
              {uploadingVideo ? <Loader2 size={12} className="animate-spin" /> : null}
              {uploadingVideo ? "上传中" : "上传视频"}
            </button>
            <button
              type="button"
              className={ghostButton}
              disabled={uploadingVideo || analyzing || uploadsLoading}
              onClick={() => void loadUploadedVideos()}
              title="从已上传素材中选择视频（只读列表）"
            >
              {uploadsLoading ? <Loader2 size={12} className="animate-spin" /> : null}
              {uploadsLoading ? "加载中" : "选择已上传"}
            </button>
            {videoPath.trim() && (
              <button type="button" className={ghostButton} disabled={analyzing || uploadingVideo} onClick={clearReferenceVideo} title="清除参考视频路径">
                清除
              </button>
            )}
          </div>
          {uploadsOpen && (() => {
            const q = uploadsQuery.trim().toLowerCase();
            const filtered = q
              ? uploadedVideos.filter((v) => `${v.filename} ${v.url}`.toLowerCase().includes(q))
              : uploadedVideos;
            return (
            <div className="mb-1.5 rounded-md border border-border bg-bg-1 p-1.5">
              <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-fg-muted">
                <span>已上传素材（点击填入路径）</span>
                <button type="button" className="text-accent hover:underline" onClick={() => setUploadsOpen(false)}>收起</button>
              </div>
              <div className="mb-1.5 flex items-center gap-1.5">
                <input
                  value={uploadsQuery}
                  onChange={(event) => setUploadsQuery(event.target.value)}
                  placeholder="按文件名筛选"
                  className={`${inputClass} flex-1`}
                />
                {uploadsQuery.trim() ? (
                  <button type="button" className="shrink-0 text-[10px] text-fg-muted hover:text-fg" onClick={() => setUploadsQuery("")}>清空</button>
                ) : null}
              </div>
              {uploadedVideos.length === 0 ? (
                <p className="px-1 py-2 text-[10px] text-fg-muted">暂无可选视频素材。</p>
              ) : filtered.length === 0 ? (
                <p className="px-1 py-2 text-[10px] text-fg-muted">没有匹配“{uploadsQuery.trim()}”的素材。</p>
              ) : (
                <div className="max-h-28 space-y-1 overflow-y-auto">
                  {filtered.map((v) => {
                    const ext = (v.filename.split(".").pop() || "").toLowerCase();
                    const showExt = ext && ext !== v.filename.toLowerCase();
                    return (
                    <button
                      key={v.id}
                      type="button"
                      className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-[10px] text-fg-2 hover:bg-bg-2"
                      onClick={() => { setVideoPath(v.url); setVideoPathName(v.filename); setVideoPathCheck(null); setVideoMeta(null); setUploadsOpen(false); }}
                      title={v.url}
                    >
                      <span className="min-w-0 flex-1 truncate">{v.filename}</span>
                      {showExt ? <span className="shrink-0 text-[9px] text-fg-muted">{ext.toUpperCase()}</span> : null}
                      {v.createdAt ? <span className="shrink-0 text-[9px] text-fg-muted">{new Date(v.createdAt).toLocaleDateString()}</span> : null}
                      <span className="shrink-0 text-fg-muted">选用</span>
                    </button>
                    );
                  })}
                </div>
              )}
            </div>
            );
          })()}
          {(videoPathName || videoPath.trim()) && (
            <div className="mb-1.5 flex items-center gap-2 text-[10px] text-fg-muted">
              <span className="truncate">{videoPathName ? `已选：${videoPathName}` : "已填写参考视频路径"}</span>
              <button type="button" className="shrink-0 text-accent hover:underline disabled:opacity-50" disabled={checkingVideoPath || !videoPath.trim()} onClick={() => void checkReferenceVideo()}>
                {checkingVideoPath ? "检查中..." : "检查可访问性"}
              </button>
              {videoPathPreviewUrl && <a href={videoPathPreviewUrl} target="_blank" rel="noreferrer" className="shrink-0 text-accent hover:underline">新窗口打开</a>}
            </div>
          )}
          {videoPathCheck && (
            <p className={`mb-1.5 text-[10px] leading-relaxed ${videoPathCheck.includes("可访问") && !videoPathCheck.startsWith("不可访问") && !videoPathCheck.startsWith("检查失败") ? "text-status-success" : "text-status-warning"}`}>{videoPathCheck}</p>
          )}
          {videoPathWarning && (
            <p className="mb-1.5 text-[10px] leading-relaxed text-status-warning">{videoPathWarning}</p>
          )}
          {videoPathPreviewUrl && (
            <div className="mb-1.5 overflow-hidden rounded-md border border-border bg-black/20">
              <video
                src={videoPathPreviewUrl}
                controls
                preload="metadata"
                className="max-h-32 w-full bg-black object-contain"
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  const durationSec = Number.isFinite(v.duration) ? Math.round(v.duration) : undefined;
                  const width = v.videoWidth || undefined;
                  const height = v.videoHeight || undefined;
                  setVideoMeta({ durationSec, width, height });
                }}
                onError={() => setVideoMeta(null)}
              />
              <div className="border-t border-border px-2 py-1 text-[10px] text-fg-muted">
                <span className="text-fg-2">素材信息</span>
                <span className="ml-1 text-fg-muted/70">（浏览器读取；缩略图/项目归属待上传元数据扩展）</span>
                {videoMeta ? (
                  <span className="ml-2">
                    {videoMeta.durationSec !== undefined ? `时长 ${Math.floor(videoMeta.durationSec / 60)}:${String(videoMeta.durationSec % 60).padStart(2, "0")}` : "时长未知"}
                    {videoMeta.width && videoMeta.height ? ` · ${videoMeta.width}×${videoMeta.height}` : ""}
                  </span>
                ) : (
                  <span className="ml-2">加载元数据后显示时长/分辨率</span>
                )}
              </div>
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="标签，空格分隔" className={inputClass} />
            <button
              type="button"
              className={primaryButton}
              disabled={uploadingVideo || checkingVideoPath}
              title={uploadingVideo ? "视频上传中，请稍候" : checkingVideoPath ? "正在检查参考视频可访问性" : analyzing ? "点击停止本地等待（服务端可能仍在处理）" : "拆解并入库参考内容"}
              onClick={() => void handleAnalyze()}
            >
              {analyzing ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Sparkles size={12} aria-hidden />} {analyzing ? "停止等待" : "拆解入库"}
            </button>
          </div>
          {busy && (
            <div className="mt-2 rounded-md border border-accent/30 bg-accent-soft px-2 py-1.5 text-[10px] text-accent">
              正在{analyzing ? "拆解" : "生成复刻计划"}… 已用 {Math.floor(busyElapsedSec / 60)}分{busyElapsedSec % 60}秒 · 可停止本地等待，输入已保留；服务端可能仍在处理。
            </div>
          )}
        </section>

        {items.length === 0 && !loading && (
          <p className="px-1 py-6 text-center text-[11px] leading-relaxed text-fg-muted">爆款复刻库为空。贴一段爆款文案或填参考片路径，先拆一条节奏骨架与复刻公式。</p>
        )}

        <ul className="space-y-1.5">
          {items.map((item) => {
            const open = selected?.id === item.id;
            return (
              <li key={item.id} className="overflow-hidden rounded-lg border border-border bg-bg-1">
                <button
                  type="button"
                  onClick={() => {
                    setSelected(open ? null : item);
                    setPlan(null);
                    setPlanOwnerId(null);
                    setEditingPlan(false);
                  }}
                  className="flex w-full items-center gap-2 px-2.5 py-2 text-left"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] font-medium text-fg">{item.title}</span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[10px] text-fg-muted">
                      <span className="rounded bg-bg-2 px-1 py-0.5">{item.pacing}</span>
                      <span>{item.rhythm.length} 拍</span>
                      {item.durationSec ? <span>{Math.round(item.durationSec)}s</span> : null}
                      {item.tags.slice(0, 2).map((tag) => <span key={tag} className="rounded bg-bg-2 px-1 py-0.5">{tag}</span>)}
                    </span>
                  </span>
                  <ChevronDown size={12} className={`shrink-0 text-fg-muted transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
                </button>

                {open && (
                  <div className="border-t border-border/70 px-2.5 py-2">
                    {item.summary && <p className="mb-2 text-[10px] leading-relaxed text-fg-muted">{item.summary}</p>}
                    {referenceMediaUrl(item.contactSheetPath) && (
                      <figure className="mb-2">
                        <img
                          src={referenceMediaUrl(item.contactSheetPath)}
                          alt="参考视频逐拍关键帧联系表"
                          className="max-h-40 w-full rounded border border-border/70 object-contain"
                          loading="lazy"
                        />
                        <figcaption className="mt-0.5 text-[9px] text-fg-muted">
                          本地抽取的逐拍关键帧（仅画面联系表，未做多模态自动标签）
                        </figcaption>
                      </figure>
                    )}
                    {!!item.transcriptSegments?.length && (
                      <details className="mb-2 rounded border border-border/70 px-2 py-1">
                        <summary className="cursor-pointer text-[9px] text-fg-muted">
                          本地语音转写 · {item.transcriptSegments.length} 段
                        </summary>
                        <ol className="mt-1 max-h-28 space-y-0.5 overflow-y-auto text-[9px] text-fg-2">
                          {item.transcriptSegments.slice(0, 40).map((segment, i) => (
                            <li key={`${segment.startSec}-${i}`}>
                              {segment.startSec.toFixed(1)}–{segment.endSec.toFixed(1)}s · {segment.text}
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                    {item.replicationFormula && (
                      <p className="mb-2 rounded-md border border-accent/25 bg-accent-soft px-2 py-1 text-[10px] leading-relaxed text-accent">
                        复刻公式：{item.replicationFormula}
                      </p>
                    )}
                    <ol className="mb-2 space-y-1">
                      {item.rhythm.map((beat) => (
                        <li key={beat.index} className="rounded-md bg-bg-2/60 px-2 py-1.5">
                          <div className="flex items-center gap-1.5 text-[10px] text-fg-muted">
                            <span className="rounded bg-bg-1 px-1 py-0.5 font-medium text-fg-2">{beat.role}</span>
                            <span>{beat.durationSec}s</span>
                            {beat.camera && <span className="truncate">· {beat.camera}</span>}
                            <span className="ml-auto shrink-0">{Math.round(beat.tension * 100)}%</span>
                          </div>
                          <div className="mt-1 text-[11px] leading-snug text-fg">{beat.beat}</div>
                          <div className="mt-1 h-0.5 overflow-hidden rounded bg-bg-1">
                            <div className="h-full rounded bg-accent" style={{ width: `${Math.round(beat.tension * 100)}%` }} />
                          </div>
                        </li>
                      ))}
                    </ol>
                    {item.retentionTricks.length > 0 && (
                      <p className="mb-2 text-[10px] leading-relaxed text-fg-muted">留存手法：{item.retentionTricks.join(" · ")}</p>
                    )}

                    <div className="rounded-md border border-border/70 bg-bg-2/40 p-2">
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-fg"><Wand2 size={12} aria-hidden /> 一键复刻</div>
                      <input value={topic} onChange={(event) => setTopic(event.target.value)} placeholder="新主题，例如：三分钟讲清 AI 剪辑" className={`${inputClass} mb-1.5`} />
                      <div className="flex items-center gap-1.5">
                        <button type="button" className={ghostButton} onClick={() => void handleRemixPlan()} disabled={queueing || (!remixing && (!topic.trim() || !selected))} title={!selected && !remixing ? "请先选择一条爆款复刻记录" : remixing ? "停止等待（服务端可能仍在处理）" : "根据参考结构生成复刻计划"}>
                          {remixing ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Wand2 size={12} aria-hidden />} {remixing ? "停止等待" : "生成计划"}
                        </button>
                        <button type="button" className={primaryButton} onClick={() => void handleRemixJob()} disabled={queueing || remixing || !topic.trim() || !selected} title={!selected ? "请先选择一条爆款复刻记录" : queueing ? "正在提交生成任务" : remixing ? "请等待计划生成结束或先停止等待" : "按当前参考与主题提交生成任务"}>
                          {queueing ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Sparkles size={12} aria-hidden />} 直接出片
                        </button>
                      </div>
                      {plan && (
                        <div className="mt-2 rounded-md bg-bg-1 px-2 py-1.5 text-[10px] leading-relaxed text-fg-muted">
                          <div className="flex items-center gap-2">
                            <div className="font-medium text-fg">{plan.options.title}</div>
                            {plan.fidelity && (
                              <span className={`rounded px-1.5 py-0.5 text-[9px] font-medium ${plan.fidelity.score >= 80 ? "bg-status-success/15 text-status-success" : plan.fidelity.score >= 60 ? "bg-status-warning/15 text-status-warning" : "bg-status-error/15 text-status-error"}`}>
                                对齐 {plan.fidelity.score} 分
                              </span>
                            )}
                          </div>
                          <div>{plan.scenes.length} 个镜头 · 约 {Math.round(plan.estimatedDurationSec)}s · {plan.options.aspectRatio} · {plan.options.fps}fps</div>
                          {plan.fidelity?.issues?.length ? (
                            <div className="mt-1 space-y-0.5">
                              {plan.fidelity.issues.slice(0, 4).map((issue, i) => (
                                <div key={i} className="text-[9px] text-status-warning">⚠ {issue}</div>
                              ))}
                            </div>
                          ) : null}
                          {selected && (
                            <div className="mt-2 overflow-x-auto">
                              <div className="mb-1 text-[9px] font-medium text-fg-muted">原片拍 ↔ 复刻镜（对照）</div>
                              <table className="w-full min-w-[320px] border-collapse text-[9px]">
                                <thead>
                                  <tr className="text-left text-fg-muted">
                                    <th className="border-b border-border/60 py-1 pr-1 font-medium">#</th>
                                    <th className="border-b border-border/60 py-1 pr-1 font-medium">原片拍</th>
                                    <th className="border-b border-border/60 py-1 pr-1 font-medium">复刻镜头</th>
                                    <th className="border-b border-border/60 py-1 font-medium">时长</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {Array.from({ length: Math.max(selected.rhythm.length, plan.scenes.length) }).slice(0, 12).map((_, i) => {
                                    const beat = selected.rhythm[i];
                                    const scene = plan.scenes[i];
                                    const delta = beat && scene ? Math.abs(scene.durationSec - beat.durationSec) / Math.max(0.3, beat.durationSec) : 0;
                                    return (
                                      <tr key={i} className="align-top">
                                        <td className="border-b border-border/30 py-1 pr-1 text-fg-muted">{i + 1}</td>
                                        <td className="border-b border-border/30 py-1 pr-1 text-fg-muted">{beat ? `${beat.role} · ${beat.beat.slice(0, 28)}` : "—"}</td>
                                        <td className="border-b border-border/30 py-1 pr-1 text-fg">{scene ? String(scene.narration ?? scene.visualPrompt ?? "").slice(0, 28) : "—"}</td>
                                        <td className={`border-b border-border/30 py-1 ${delta > 0.2 ? "text-status-warning" : "text-fg-muted"}`}>{beat ? `${beat.durationSec}s` : "—"} → {scene ? `${scene.durationSec}s` : "—"}</td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                          <div className="mt-2 flex justify-end">
                            <button type="button" className={ghostButton} onClick={() => setEditingPlan((value) => !value)}>
                              {editingPlan ? "完成逐拍调整" : "编辑复刻计划"}
                            </button>
                          </div>
                          {editingPlan && (
                            <ol className="mt-2 space-y-1.5">
                              {plan.scenes.map((scene, i) => (
                                <li key={scene.index} className="rounded border border-border/70 p-1.5">
                                  <div className="mb-1 flex items-center justify-between text-[9px] text-fg-muted">
                                    <span>第 {i + 1} 拍 · {scene.locked ? "已锁定" : "未锁定"}</span>
                                    <button type="button" className="text-accent" onClick={() => editScene(scene.index, { locked: !scene.locked })}>
                                      {scene.locked ? "解锁" : "锁定此拍"}
                                    </button>
                                  </div>
                                  <label className="mb-1 block text-[9px] text-fg-muted">
                                    时长（秒）
                                    <input
                                      aria-label={`第 ${i + 1} 拍时长`}
                                      type="number"
                                      min={1}
                                      max={120}
                                      step={0.5}
                                      className={`${inputClass} mt-0.5`}
                                      value={scene.durationSec}
                                      onChange={(event) => editScene(scene.index, {
                                        durationSec: Math.max(1, Math.min(120, Number(event.target.value) || 1)),
                                      })}
                                    />
                                  </label>
                                  <textarea
                                    aria-label={`第 ${i + 1} 拍旁白`}
                                    className={`${inputClass} mb-1`}
                                    value={scene.narration}
                                    onChange={(event) => editScene(scene.index, { narration: event.target.value })}
                                  />
                                  <textarea
                                    aria-label={`第 ${i + 1} 拍画面描述`}
                                    className={inputClass}
                                    value={scene.visualPrompt}
                                    onChange={(event) => editScene(scene.index, { visualPrompt: event.target.value })}
                                  />
                                </li>
                              ))}
                            </ol>
                          )}
                        </div>
                      )}
                      {remixJob && <div className="mt-2"><RenderJobChip job={remixJob} /></div>}
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleDelete(item.id)}
                      disabled={deletingId === item.id}
                      title="删除后无法恢复（需确认）"
                      className="mt-2 inline-flex items-center gap-1 text-[10px] text-fg-muted transition-colors hover:text-status-error disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {deletingId === item.id ? <Loader2 size={10} className="animate-spin" aria-hidden /> : <Trash2 size={10} aria-hidden />}
                      {deletingId === item.id ? "删除中" : "删除这条爆款复刻"}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

export default ReferenceLibraryPanel;
