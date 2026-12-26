import { useEffect, useRef, useState, type JSX } from "react";
import { ImagePlus, Loader2, Radio, Upload, X } from "@/icons/lucide-compat";
import { useProjectStore } from "../../../stores/project-store";
import { apiRequest } from "../../../services/server-ai/api";
import { uploadSourceFile } from "../../../services/server-ai/agents";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { useSkillsStore } from "../../../stores/skills-store";
import { RenderJobChip } from "./RenderJobChip";

interface PresetOption {
  id: string;
  label: string;
}

interface LivePresets {
  defaults: { person: string; outfit: string; scene: string };
  personas: PresetOption[];
  outfits: PresetOption[];
  scenes: PresetOption[];
}

interface SavedFace {
  id: string;
  name: string;
  file: string;
  url: string;
  byteSize: number;
  createdAt: string;
}

const DEFAULT_PRESETS: LivePresets = {
  defaults: { person: "pro-host-f", outfit: "casual", scene: "studio" },
  personas: [
    { id: "pro-host-f", label: "职业主播（女）" },
    { id: "pro-host-m", label: "职业主播（男）" },
    { id: "blogger-casual", label: "生活博主" },
    { id: "tech-reviewer", label: "科技测评博主" },
    { id: "course-teacher", label: "课程讲师" },
  ],
  outfits: [
    { id: "casual", label: "休闲" },
    { id: "business", label: "商务" },
    { id: "street", label: "潮流街头" },
    { id: "tech", label: "科技主播" },
    { id: "traditional", label: "新中式" },
  ],
  scenes: [
    { id: "studio", label: "清洁演播室" },
    { id: "living", label: "温馨客厅" },
    { id: "tech-desk", label: "科技桌面" },
    { id: "classroom", label: "教室/办公室" },
  ],
};

export function LiveStudioPanel(): JSX.Element {
  const projectId = useProjectStore((s) => s.project.id);
  const loadJobs = useVideogenJobsStore((s) => s.loadJobs);
  const [face, setFace] = useState<{ name: string; url: string } | null>(null);
  const [presets, setPresets] = useState<LivePresets>(DEFAULT_PRESETS);
  const [savedFaces, setSavedFaces] = useState<SavedFace[]>([]);
  const [person, setPerson] = useState(DEFAULT_PRESETS.defaults.person);
  const [outfit, setOutfit] = useState(DEFAULT_PRESETS.defaults.outfit);
  const [scene, setScene] = useState(DEFAULT_PRESETS.defaults.scene);
  const [text, setText] = useState("");
  const [aspect, setAspect] = useState<"9:16" | "16:9" | "1:1">("9:16");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const trackedJob = useVideogenJobsStore((s) => (jobId ? s.jobs[jobId] : undefined));
  const [lipSync, setLipSync] = useState<{ ready: boolean; reason?: string } | null>(null);
  const faceRef = useRef<HTMLInputElement>(null);
  const mdRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ lipSyncReady?: boolean; lipSyncReason?: string }>("/videogen/comfyui/environment")
      .then((env) => {
        if (!cancelled) setLipSync({ ready: Boolean(env.lipSyncReady), reason: env.lipSyncReason });
      })
      .catch(() => {
        if (!cancelled) setLipSync({ ready: false, reason: "无法读取 ComfyUI 环境，口型驱动按未配置处理" });
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ presets?: Partial<LivePresets>; faces?: SavedFace[] }>("/videogen/live/presets")
      .then((data) => {
        if (cancelled) return;
        const next = data.presets;
        if (next?.personas?.length && next?.outfits?.length && next?.scenes?.length && next.defaults) {
          setPresets({
            defaults: next.defaults,
            personas: next.personas,
            outfits: next.outfits,
            scenes: next.scenes,
          });
          setPerson((current) => next.personas!.some((p) => p.id === current) ? current : next.defaults!.person);
          setOutfit((current) => next.outfits!.some((o) => o.id === current) ? current : next.defaults!.outfit);
          setScene((current) => next.scenes!.some((s) => s.id === current) ? current : next.defaults!.scene);
        }
        if (Array.isArray(data.faces)) setSavedFaces(data.faces);
      })
      .catch(() => { /* fall back to built-in presets */ });
    return () => { cancelled = true; };
  }, []);

  const pickFace = async (file: File | null) => {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const up = await uploadSourceFile(file);
      try {
        const saved = await apiRequest<SavedFace>("/videogen/live/faces", {
          method: "POST",
          body: JSON.stringify({ url: up.url, name: up.filename }),
        });
        setSavedFaces((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
        setFace({ name: saved.name, url: saved.url });
      } catch {
        setFace({ name: up.filename, url: up.url });
      }
    } catch (e) { setError(e instanceof Error ? e.message : "上传失败"); }
    finally { setBusy(false); }
  };

  const pickMd = async (file: File | null) => {
    if (!file) return;
    setText(await file.text());
  };

  const generate = async () => {
    if (!text.trim()) { setError("请输入口播文案或上传 MD/文本"); return; }
    setBusy(true); setError(null); setMsg(null);
    try {
      const job = await apiRequest<{ id: string }>("/videogen/live", {
        method: "POST",
        body: JSON.stringify({
          text,
          faceImage: face?.url,
          person,
          outfit,
          scene,
          aspectRatio: aspect,
          projectId,
          skills: useSkillsStore.getState().activeSkillInputs("oral"),
        }),
      });
      setJobId(job.id);
      setMsg(`已创建数字人口播任务：${job.id.slice(0, 8)}…（可中断，已完成分段可继续生成）`);
      await loadJobs(projectId);
      useVideogenJobsStore.getState().subscribe(job.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-3 text-[11px]">
      <div>
        <div className="font-medium text-fg">数字人成片</div>
        <p className="mt-1 leading-relaxed text-fg-muted">上传人脸照 + 选择服装风格，输入文案/MD后自动生成口播视频（分段生成，可预览）。本机 M6：默认生成 480p 审片成片，审核通过后再转 720p 发布版。</p>
        {lipSync && !lipSync.ready && (
          <div role="note" aria-label="口型驱动未配置" className="mt-2 rounded border border-status-warning/30 bg-status-warning/10 px-2 py-1 text-[10px] leading-relaxed text-fg-muted">
            口型驱动（MuseTalk）：未配置 — 已禁止派发占位口型工作流；当前使用参考人像 + 分镜 I2V/TTS 生成演示型口播。
            {lipSync.reason ? `（${lipSync.reason}）` : ""}
          </div>
        )}
        {lipSync?.ready && (
          <div role="note" aria-label="口型驱动已配置" className="mt-2 rounded border border-accent/30 bg-accent-soft px-2 py-1 text-[10px] leading-relaxed text-accent">
            口型驱动：已配置，可派发本地 lipsync 工作流。
          </div>
        )}
      </div>

      <div className="space-y-1">
        <div className="text-fg-muted">人脸/角色参考（用于换头/身份一致）</div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => faceRef.current?.click()} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1.5 text-fg hover:bg-bg-2">
            <ImagePlus size={12} /> {face ? "更换照片" : "上传人脸照"}
          </button>
          {face && <span className="inline-flex items-center gap-1 rounded bg-bg-2 px-2 py-1 text-fg-muted">{face.name}<button type="button" onClick={() => setFace(null)}><X size={10}/></button></span>}
          <input ref={faceRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => { void pickFace(e.target.files?.[0] ?? null); e.target.value=""; }} />
        </div>
        {savedFaces.length > 0 && (
          <select
            aria-label="已保存人脸"
            value={face ? savedFaces.find((item) => item.url === face.url)?.id ?? "" : ""}
            onChange={(e) => {
              const picked = savedFaces.find((item) => item.id === e.target.value);
              setFace(picked ? { name: picked.name, url: picked.url } : null);
            }}
            className="mt-1 w-full rounded border border-border bg-bg-2 px-2 py-1.5"
          >
            <option value="">选择已保存人脸…</option>
            {savedFaces.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </select>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1">
          <div className="text-fg-muted">推荐人物（形象预设）</div>
          <select value={person} onChange={(e) => setPerson(e.target.value)} className="w-full rounded border border-border bg-bg-2 px-2 py-1.5">
            {presets.personas.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label className="space-y-1">
          <div className="text-fg-muted">服装/风格（自动换装）</div>
          <select value={outfit} onChange={(e) => setOutfit(e.target.value)} className="w-full rounded border border-border bg-bg-2 px-2 py-1.5">
            {presets.outfits.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
      </div>
      <label className="space-y-1 block">
        <div className="text-fg-muted">场景/背景</div>
        <select aria-label="场景/背景" value={scene} onChange={(e) => setScene(e.target.value)} className="w-full rounded border border-border bg-bg-2 px-2 py-1.5">
          {presets.scenes.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
      </label>
      <label className="space-y-1 block">
        <div className="text-fg-muted">画幅</div>
        <select value={aspect} onChange={(e) => setAspect(e.target.value as "9:16" | "16:9" | "1:1")} className="w-full rounded border border-border bg-bg-2 px-2 py-1.5">
          <option value="9:16">9:16 竖屏口播</option>
          <option value="16:9">16:9 横屏</option>
          <option value="1:1">1:1 方形</option>
        </select>
      </label>

      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <div className="text-fg-muted">口播文案 / Markdown</div>
          <button type="button" className="inline-flex items-center gap-1 text-accent" onClick={() => mdRef.current?.click()}><Upload size={12}/>上传 .md/.txt</button>
          <input ref={mdRef} type="file" accept=".md,.txt,text/plain,text/markdown" className="hidden" onChange={(e) => { void pickMd(e.target.files?.[0] ?? null); e.target.value=""; }} />
        </div>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} placeholder="输入要口播的内容（支持 Markdown）。系统会自动改成口语化台词、生成分镜并合成数字人口播视频…" className="w-full resize-y rounded-md border border-border bg-bg-2 p-2 text-[11px] leading-relaxed text-fg outline-none" />
      </div>

      {error && <div className="rounded border border-status-error/30 bg-status-error/10 px-2 py-1 text-status-error">{error}</div>}
      {msg && <div className="rounded border border-accent/30 bg-accent-soft px-2 py-1 text-accent">{msg}</div>}
      {trackedJob && <RenderJobChip job={trackedJob} />}

      <button type="button" disabled={busy} onClick={() => void generate()} className="inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-accent-fg disabled:opacity-50">
        {busy ? <Loader2 size={12} className="animate-spin" /> : <Radio size={12} />} 生成数字人口播视频
      </button>
      <p className="text-[10px] leading-relaxed text-fg-muted">说明：本机为 Intel CPU 无独显，采用分段离线渲染（非实时推流）。换头/换装通过参考图+提示词在 ComfyUI 本地生成；若未启动 ComfyUI，将回退到可用的本地合成链路。</p>
    </div>
  );
}
