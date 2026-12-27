import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import { ChevronDown, Film, Loader2, RefreshCw, Search, Sparkles, Trash2, Wand2 } from "@/icons/lucide-compat";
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
import { resolveServerUrl } from "../../../services/server-ai/api";
import { RenderJobChip } from "./RenderJobChip";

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

/**
 * 爆款复刻（原「参考拆解」）：粘贴爆款文案或填参考片路径 → 拆解钩子/节奏/运镜/
 * 声音/留存/复刻公式入库 → 检索爆款库 → 以新主题复刻出可渲染的分镜计划并直接排队。
 */
export function ReferenceLibraryPanel(): JSX.Element {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<ReferenceAnalysis[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<ReferenceAnalysis | null>(null);

  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [videoPath, setVideoPath] = useState("");
  const [tags, setTags] = useState("");
  const [analyzing, setAnalyzing] = useState(false);

  const [topic, setTopic] = useState("");
  const [remixing, setRemixing] = useState(false);
  const [plan, setPlan] = useState<RemixPlanWithFidelity | null>(null);
  const [planOwnerId, setPlanOwnerId] = useState<string | null>(null);
  const [queueing, setQueueing] = useState(false);
  const [remixJobId, setRemixJobId] = useState<string | null>(null);
  const remixJob = useVideogenJobsStore((s) => (remixJobId ? s.jobs[remixJobId] : undefined));
  const startJob = useVideogenJobsStore((s) => s.startJob);
  const [editingPlan, setEditingPlan] = useState(false);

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
      setItems(await listReferenceAnalyses(q));
    } catch (error) {
      toast.error("爆款复刻库加载失败", error instanceof Error ? error.message : "无法连接服务器");
    } finally {
      setLoading(false);
    }
  }, []);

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

  const handleAnalyze = async (): Promise<void> => {
    if (analyzing) { if (analyzeAbortRef.current) analyzeAbortRef.current.aborted = true; setAnalyzing(false); toast.info("已中断拆解", "输入已保留，可修改后继续。"); return; }
    if (!text.trim() && !videoPath.trim()) {
      toast.warning("缺少参考内容", "请粘贴文案/转写，或填写本地参考视频路径。");
      return;
    }
    const ticket = { aborted: false }; analyzeAbortRef.current = ticket;
    setAnalyzing(true);
    try {
      const analysis = await analyzeReference({
        title: title.trim() || undefined,
        text: text.trim() || undefined,
        videoPath: videoPath.trim() || undefined,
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
    try {
      await deleteReferenceAnalysis(id);
      setItems((prev) => prev.filter((item) => item.id !== id));
      if (selected?.id === id) setSelected(null);
    } catch (error) {
      toast.error("删除失败", error instanceof Error ? error.message : "未知错误");
    }
  };

  const handleRemixPlan = async (): Promise<void> => {
    if (remixing) { if (remixAbortRef.current) remixAbortRef.current.aborted = true; setRemixing(false); toast.info("已中断生成", "输入已保留，可修改后继续。"); return; }
    if (!selected || !topic.trim()) {
      toast.warning("缺少主题", "先选一条爆款复刻记录并填写新主题。");
      return;
    }
    const ticket = { aborted: false }; remixAbortRef.current = ticket;
    setRemixing(true);
    try {
      const next = await remixReferencePlan({ analysisId: selected.id, topic: topic.trim() });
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
    if (!selected || !topic.trim()) return;
    setQueueing(true);
    try {
      const job = plan
        ? await startJob(plan)
        : (await remixReferenceJob({ analysisId: selected.id, topic: topic.trim() })).job;
      setRemixJobId(job.id);
      toast.success("已创建成片任务", `任务 ${job.id.slice(0, 8)} 已排队，可中断/继续，进度见下方。`);
    } catch (error) {
      toast.error("创建任务失败", error instanceof Error ? error.message : "未知错误");
    } finally {
      setQueueing(false);
    }
  };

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
            placeholder="粘贴爆款文案 / 字幕 / 转写文本…"
            className={`${inputClass} mb-1.5 resize-y leading-relaxed`}
          />
          <input value={videoPath} onChange={(event) => setVideoPath(event.target.value)} placeholder="参考视频路径（可选，/api/files/... 或绝对路径）" className={`${inputClass} mb-1.5`} />
          <div className="flex items-center gap-1.5">
            <input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="标签，空格分隔" className={inputClass} />
            <button type="button" className={primaryButton} onClick={() => void handleAnalyze()}>
              {analyzing ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Sparkles size={12} aria-hidden />} {analyzing ? "中断拆解（可恢复）" : "拆解入库"}
            </button>
          </div>
          {busy && (
            <div className="mt-2 rounded-md border border-accent/30 bg-accent-soft px-2 py-1.5 text-[10px] text-accent">
              正在{analyzing ? "拆解" : "生成复刻计划"}… 已用 {Math.floor(busyElapsedSec / 60)}分{busyElapsedSec % 60}秒 · 可中断，输入已保留可继续修改后重试。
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
                        <button type="button" className={ghostButton} onClick={() => void handleRemixPlan()} disabled={!remixing && !topic.trim()}>
                          {remixing ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Wand2 size={12} aria-hidden />} {remixing ? "中断生成（可恢复）" : "生成计划"}
                        </button>
                        <button type="button" className={primaryButton} onClick={() => void handleRemixJob()} disabled={queueing || !topic.trim()}>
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
                      className="mt-2 inline-flex items-center gap-1 text-[10px] text-fg-muted transition-colors hover:text-status-error"
                    >
                      <Trash2 size={10} aria-hidden /> 删除这条爆款复刻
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
