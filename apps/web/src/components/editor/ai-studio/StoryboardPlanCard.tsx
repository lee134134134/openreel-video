import { useEffect, useState, type JSX } from "react";
import { Check, Clapperboard, Music2, Pencil, Play } from "@/icons/lucide-compat";
import {
  ToolcraftButton as Button,
  ToolcraftNumberInputControl,
  ToolcraftSelectControl,
  ToolcraftTextAreaControl,
} from "@openreel/ui";
import type { VideogenPlan, VideogenScenePlan } from "@openreel/plugin-sdk";
import { useServerChatStore, type PlanArtifact } from "../../../stores/server-chat-store";
import { useVideogenJobsStore } from "../../../stores/videogen-jobs-store";
import { toast } from "../../../stores/notification-store";
import { listUploads, type UploadDTO } from "../../../services/server-ai/agents";
import { apiRequest, resolveServerUrl } from "../../../services/server-ai/api";

type SceneAudit = { index: number; status: "pass" | "warn" | "fail"; issues: string[]; suggestion?: string };
type PlanAudit = { ok: boolean; score: number; mode: string; summary: string; scenes: SceneAudit[] };

export function StoryboardPlanCard({ artifact }: { artifact: PlanArtifact }): JSX.Element {
  const [draft, setDraft] = useState<VideogenPlan>(artifact.plan);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [uploads, setUploads] = useState<UploadDTO[]>([]);
  const [voices, setVoices] = useState<Array<{ value: string; label: string }>>([]);
  const [preflight, setPreflight] = useState<{ tts?: string[]; llmModel?: string; warnings: string[] } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [audit, setAudit] = useState<PlanAudit | null>(null);
  const [auditing, setAuditing] = useState(false);
  const updatePlan = useServerChatStore((state) => state.updatePlan);
  const startJob = useVideogenJobsStore((state) => state.startJob);
  const starting = useVideogenJobsStore((state) => state.starting);
  const submitted = useVideogenJobsStore((state) => Object.values(state.planIds).includes(artifact.id));

  useEffect(() => { void listUploads().then(setUploads).catch(() => undefined); }, []);
  useEffect(() => { void (async () => { try { const data = await apiRequest<Array<{ adapterLabel?: string; voices?: Array<{ id?: string; label?: string }> }>>("/tts/voices"); const opts: Array<{value:string;label:string}> = []; for (const g of (Array.isArray(data)?data:[])) { for (const v of (Array.isArray(g.voices)?g.voices:[])) { const id = String(v.id ?? ""); if (!id) continue; opts.push({ value: id, label: `${String(g.adapterLabel ?? "TTS")}: ${String(v.label ?? id)}` }); if (opts.length>=120) break; } if (opts.length>=120) break; } setVoices(opts); } catch {} })(); }, []);
  useEffect(() => {
    if (!confirming) return;
    void (async () => {
      const warnings: string[] = [];
      let tts: string[] = [];
      let llmModel: string | undefined;
      try {
        const data = await apiRequest<Array<{ id?: string }>>("/tts/adapters");
        tts = Array.isArray(data) ? data.map((x) => String(x.id)).filter(Boolean) : [];
      } catch {}
      try {
        const data = await apiRequest<{ model?: string }>("/llm/connection");
        llmModel = String(data.model ?? "");
      } catch {}
      if (!tts.length) warnings.push("未检测到 TTS 适配器，将无法生成旁白。");
      else if (tts.length === 1 && tts[0] === "mock") warnings.push("当前仅有 mock TTS，成片旁白会是测试音。");
      if (!draft.options.bgmRef) warnings.push("未选择背景音乐（可选，不影响生成）。");
      setPreflight({ tts, llmModel, warnings });
    })();
  }, [confirming, draft.options.bgmRef]);

  const updateScene = (index: number, patch: Partial<VideogenScenePlan>) => {
    setAudit(null);
    setDraft((current) => ({
      ...current,
      scenes: current.scenes.map((scene) => scene.index === index ? { ...scene, ...patch } : scene),
    }));
  };
  const finishEditing = () => {
    const estimatedDurationSec = draft.scenes.reduce((sum, scene) => sum + scene.durationSec, 0);
    const next = { ...draft, estimatedDurationSec };
    setDraft(next);
    updatePlan(artifact.id, next);
    setEditing(false);
    setAudit(null);
  };
  const bgmOptions = [
    { value: "", label: "无背景音乐" },
    { value: "calm", label: "自动BGM · 舒缓（无版权本地生成）" },
    { value: "uplifting", label: "自动BGM · 轻快（无版权本地生成）" },
    { value: "cinematic", label: "自动BGM · 电影感（无版权本地生成）" },
    ...uploads.filter((u) => /\.(mp3|wav|m4a|aac|ogg)$/i.test(u.filename)).map((u) => ({ value: u.url, label: `上传：${u.filename}` })),
  ];
  const render = async () => {
    try {
      await startJob(draft, artifact.id);
      setConfirming(false);
      toast.success("生成任务已创建", draft.options.title);
    } catch (error) {
      toast.error("无法创建生成任务", error instanceof Error ? error.message : undefined);
    }
  };

  const runAudit = async () => {
    setAuditing(true);
    try {
      const res = await apiRequest<PlanAudit>("/videogen/plans/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: draft, semantic: true }),
      });
      setAudit(res);
      if (res.ok) toast.success("分镜 Pre-flight 通过", res.summary);
      else toast.warning("分镜 Pre-flight 发现问题", res.summary);
    } catch (error) {
      toast.error("分镜审核失败", error instanceof Error ? error.message : undefined);
    } finally {
      setAuditing(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-lg border border-accent/25 bg-bg-2/70" aria-label={`分镜大纲：${draft.options.title}`}>
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Clapperboard size={14} className="text-accent" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] font-semibold text-fg">{draft.options.title}</div>
          <div className="text-[10px] text-fg-muted">{draft.scenes.length} 个镜头 · {Math.round(draft.estimatedDurationSec)} 秒 · {draft.options.aspectRatio}{draft.options.bgmRef ? " · BGM" : ""}</div>
        </div>
        <Button
          label={editing ? "完成调整" : "调整大纲"}
          size="sm"
          variant="ghost"
          onClick={() => editing ? finishEditing() : setEditing(true)}
          icon={<Pencil size={12} aria-hidden />}
        />
      </div>
      <div className="max-h-80 space-y-2 overflow-y-auto p-2.5">
        {audit && (
          <div className={`rounded-md border px-2 py-1.5 text-[10px] ${audit.ok ? "border-status-success/30 bg-status-success/10 text-status-success" : "border-status-warning/30 bg-status-warning/10 text-status-warning"}`}>
            <div className="font-medium">Pre-flight 审核：{audit.ok ? "通过" : "需调整"} · {audit.score}分 · {audit.mode}</div>
            <div className="mt-0.5 text-fg-muted">{audit.summary}</div>
          </div>
        )}
        {!!draft.characters?.length && (
          <div className="rounded-md border border-accent/20 bg-accent-soft/40 p-2" aria-label="角色形象锁定">
            <div className="mb-1 text-[10px] font-medium text-accent">角色形象锁定 · {draft.characters.length} 人</div>
            <div className="space-y-1">
              {draft.characters.map((character) => (
                <div key={character.id} className="text-[10px] leading-relaxed text-fg-2">
                  <span className="font-medium text-fg">{character.name}</span>
                  <span className="text-fg-muted">（{character.id}）：{character.appearance}</span>
                </div>
              ))}
            </div>
            <p className="mt-1 text-[9px] leading-relaxed text-fg-muted">每次生成都会复用同一份外观描述与锚点肖像，避免换脸与服装漂移。</p>
          </div>
        )}
        {editing && (
          <div className="rounded-md border border-border bg-bg-1 p-2 space-y-2">
            <div className="flex items-center gap-1 text-[10px] font-medium text-fg-muted"><Music2 size={12} aria-hidden />音频设置</div>
            <ToolcraftSelectControl aria-label="配音音色" label="配音音色" value={draft.options.ttsVoiceId ?? ""} onChange={(ttsVoiceId) => setDraft((c) => ({ ...c, options: { ...c.options, ttsVoiceId: ttsVoiceId || undefined } }))} options={[{ value: "", label: "自动选择" }, ...voices]} size="sm" />
            <ToolcraftSelectControl aria-label="背景音乐" label="BGM" value={draft.options.bgmRef ?? ""} onChange={(bgmRef) => setDraft((c) => ({ ...c, options: { ...c.options, bgmRef: bgmRef || undefined } }))} options={bgmOptions} size="sm" />
            <ToolcraftNumberInputControl aria-label="BGM 音量" label="BGM 音量" min={0} max={1} step={0.05} value={draft.options.bgmVolume ?? 0.18} onChange={(bgmVolume) => setDraft((c) => ({ ...c, options: { ...c.options, bgmVolume: Math.max(0, Math.min(1, bgmVolume ?? 0.18)) } }))} size="sm" />
            <Button label={previewing ? "试听中…" : "试听旁白"} size="sm" variant="secondary" isDisabled={previewing || !draft.scenes[0]?.narration?.trim()} onClick={() => { void (async () => { setPreviewing(true); try { const data = await apiRequest<{ url: string }>("/tts/synthesize", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: draft.scenes[0]?.narration ?? "", voiceId: draft.options.ttsVoiceId, adapterId: "indextts2" }) }); const url = String(data.url ?? ""); if (!url) throw new Error("服务器未返回音频地址"); const audio = new Audio(resolveServerUrl(url)); await audio.play(); } catch (e) { toast.error("试听失败", e instanceof Error ? e.message : undefined); } finally { setPreviewing(false); } })(); }} />
          </div>
        )}
        {draft.scenes.map((scene, position) => {
          const sceneAudit = audit?.scenes?.find((s) => s.index === scene.index) ?? audit?.scenes?.[position];
          return (
          <div key={`${scene.index}-${position}`} className={`rounded-md border bg-bg-1 p-2 ${sceneAudit?.status === "fail" ? "border-status-error/40" : sceneAudit?.status === "warn" ? "border-status-warning/40" : "border-border"}`}>
            <div className="mb-1.5 flex items-center gap-2 text-[10px] font-medium text-fg-muted">
              <span>第 {position + 1} 个镜头</span><span>·</span><span>{scene.durationSec}s</span>
              {sceneAudit && (
                <span className={`rounded px-1 py-0.5 text-[9px] ${sceneAudit.status === "pass" ? "bg-status-success/15 text-status-success" : sceneAudit.status === "warn" ? "bg-status-warning/15 text-status-warning" : "bg-status-error/15 text-status-error"}`}>
                  {sceneAudit.status === "pass" ? "通过" : sceneAudit.status === "warn" ? "风险" : "阻断"}
                </span>
              )}
            </div>
            {sceneAudit?.issues?.length ? (
              <div className="mb-1.5 space-y-0.5">
                {sceneAudit.issues.slice(0, 3).map((issue, i) => <div key={i} className="text-[9px] text-status-warning">⚠ {issue}</div>)}
                {sceneAudit.suggestion ? <div className="text-[9px] text-fg-muted">建议：{sceneAudit.suggestion}</div> : null}
              </div>
            ) : null}
            {editing ? (
              <div className="space-y-2">
                <ToolcraftTextAreaControl ariaLabel={`第 ${position + 1} 个镜头旁白`} label="解说旁白" rows={2} value={scene.narration} onChange={(narration) => updateScene(scene.index, { narration })} inputClassName="text-[11px]" />
                <ToolcraftTextAreaControl ariaLabel={`第 ${position + 1} 个镜头画面`} label="画面描述" rows={2} value={scene.visualPrompt} onChange={(visualPrompt) => updateScene(scene.index, { visualPrompt })} inputClassName="text-[11px]" />
                <ToolcraftNumberInputControl ariaLabel={`第 ${position + 1} 个镜头时长`} label="时长（秒）" min={1} max={120} value={scene.durationSec} onChange={(durationSec) => updateScene(scene.index, { durationSec: Math.max(1, durationSec || 1) })} size="sm" />
              </div>
            ) : (
              <>
                <p className="text-[11px] leading-relaxed text-fg-2">{scene.narration}</p>
                <p className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-fg-muted">{scene.visualPrompt}</p>
              </>
            )}
          </div>
        );
        })}
      </div>
      <div className="border-t border-border p-2.5">
        {confirming && !submitted ? (
          <div className="rounded-md border border-status-warning/30 bg-status-warning/10 p-2.5">
            <div className="text-[11px] font-medium text-fg">确认生成摘要</div>
            <p className="mt-1 text-[10px] leading-relaxed text-fg-muted">将按 {draft.scenes.length} 个镜头生成约 {Math.round(draft.estimatedDurationSec)} 秒、{draft.options.resolution}p 审片成片（审核通过后可转 720p 发布版），并自动配上解说旁白{draft.options.bgmRef ? "和背景音乐（自动闪避）" : ""}。已配置图像/视频模型时使用 AI 电影画面；未配置时自动降级为本地可用的图文成片，确保一句话也能出片。</p>
            {preflight && (
              <div className="mt-2 space-y-1 text-[10px] text-fg-muted">
                <div>LLM：{preflight.llmModel || "未知"} · TTS：{preflight.tts?.join(", ") || "未检测"}</div>
                {preflight.warnings.map((w, i) => <div key={i} className="text-status-warning">⚠ {w}</div>)}
              </div>
            )}
            <div className="mt-2 flex justify-end gap-2">
              <Button label="返回调整" size="sm" variant="ghost" onClick={() => { setConfirming(false); setEditing(true); }} />
              <Button label="生成电影" size="sm" variant="primary" isLoading={starting} onClick={() => void render()} icon={<Play size={12} aria-hidden />} />
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <Button label={auditing ? "审核中…" : (audit ? "重新审核分镜" : "Pre-flight 审核分镜")} size="sm" variant="ghost" className="w-full" isDisabled={editing || auditing || submitted} onClick={() => void runAudit()} />
            <Button label={submitted ? "已提交生成" : "确认生成"} size="sm" variant="primary" className="w-full" isDisabled={editing || submitted} onClick={() => setConfirming(true)} icon={<Check size={12} aria-hidden />} />
          </div>
        )}
      </div>
    </section>
  );
}
